import { tapPoint } from "../core/tap.js";
import {
  center,
  describeSnapshot,
  exactLabelMatch,
  findBySelector,
  isLoading,
  labelOf,
  looksLikeError,
  screenContains,
  type UiElement,
  type UiSnapshot,
  uniqueSelector,
  webContentHidden,
} from "../core/uitree.js";
import { hitsNativeUi } from "../core/web.js";
import { checkKind, type DeviceCheck, describeCheck, matches } from "../device/state.js";
import { type Driver, sleep } from "../driver/types.js";
import type { JevAnswer, JevClient } from "../jev/client.js";
import {
  actionRiskQuestion,
  afterActionRequest,
  beforeActionRequest,
  candidatesFor,
  goalOptions,
  goalRequest,
  NONE_OPTION,
  optionKey,
  permissionButtonQuestion,
  screenState,
} from "../jev/questions.js";
import { SelectorCache } from "./cache.js";
import { commandCheck, describeCommandCheck } from "./command.js";
import { describeStep, describeTarget, type Flow, interpolate, type Step, type Target } from "./flow.js";
import { runScript, type ScriptPolicy, scriptRefusal } from "./scripts.js";

export interface RunnerConfig {
  /**
   * `expect:` passes at noul ≥ pass. 0.75: on two real phones correct screens scored 0.70–0.99 (several
   * at 0.77–0.84) while wrong ones scored ≤ 0.19, so higher thresholds sent correct screens to Claude.
   */
  pass: number;
  /** "Is an error visible?" fails the step at noul ≥ errorFail (kept stricter: field hints score up to ~0.7). */
  errorFail: number;
  /** noul ≤ fail ⇒ failed; anything between is "uncertain" and goes back to Claude. */
  fail: number;
  /** Minimum choice confidence to act on Jev's element pick. */
  minPickConfidence: number;
  /** Risk probability at or above which a tap/type is blocked. */
  riskBlock: number;
  /** Ask Jev about risk before every tap/type. */
  riskGuard: boolean;
  /** Ask Jev whether an error is visible after every action. */
  checkErrorsEveryStep: boolean;
  /**
   * "auto": ask Jev about visible errors only when the screen shows an error hint (error/failed/
   * hata/… text or an alert dialog); "always": after every action (slower, ~0.25 s per step).
   */
  errorCheck: "auto" | "always";
  /** Wait after an action before reading the screen. */
  settleMs: number;
  /** Settle wait for fast drivers (UiAutomator2 / WebDriverAgent), which double-check stability anyway. */
  fastSettleMs: number;
  /** Upper bound for waiting until the screen stops changing. */
  settleMaxMs: number;
  /** How long to wait while a progress indicator is visible. */
  loadingTimeoutMs: number;
  /** Default retry window for see / expect / not_see. */
  assertTimeoutMs: number;
  /** Default window for wait_for. */
  waitForTimeoutMs: number;
  /** Max swipes while searching for a tap/type target. */
  maxScrolls: number;
  /** How long launch waits for the app to reach the foreground. */
  launchTimeoutMs: number;
  /** Screenshot after every step (for HTML reports). */
  trace: boolean;
  /** Default retry window for `device:` checks (a flashlight or call can take a moment to change). */
  deviceTimeoutMs: number;
  /** Commands plans may run on the computer (from jevclaude.config.yaml `scripts:`); undefined = off. */
  scripts?: ScriptPolicy;
  /** Window for `device: { call: … }`: an assistant may ask, answer and dial before the call starts. */
  callTimeoutMs: number;
}

/** After a launch or URL open, the screen must hold still this long (see settle()). */
const LAUNCH_HOLD_MS = 700;

export const DEFAULT_CONFIG: RunnerConfig = {
  pass: 0.75,
  errorFail: 0.85,
  fail: 0.15,
  minPickConfidence: 0.6,
  riskBlock: 0.5,
  riskGuard: true,
  checkErrorsEveryStep: true,
  errorCheck: "auto",
  settleMs: 350,
  fastSettleMs: 100,
  settleMaxMs: 4_000,
  loadingTimeoutMs: 15_000,
  assertTimeoutMs: 6_000,
  waitForTimeoutMs: 10_000,
  maxScrolls: 5,
  launchTimeoutMs: 10_000,
  trace: false,
  deviceTimeoutMs: 8_000,
  callTimeoutMs: 20_000,
};

/** "review": waits for Claude (a visual check with a screenshot) or a person (a manual step); never a pass. */
export type StepStatus = "passed" | "failed" | "uncertain" | "blocked" | "skipped" | "review";
export type DecidedBy = "deterministic" | "cache" | "jev" | "claude" | "none";

export interface StepResult {
  index: number;
  step: string;
  status: StepStatus;
  /** Which layer made the decision. */
  decidedBy: DecidedBy;
  detail?: string;
  /** Element acted on, as a short label. */
  element?: string;
  probability?: number;
  confidence?: number;
  /** A cached selector no longer matched and Jev re-resolved the target. */
  healed?: boolean;
  /** Optional step that failed without stopping the flow. */
  optional?: boolean;
  scrolls?: number;
  ms: number;
  /** For "review" steps: who has to judge it. */
  review?: "visual" | "manual";
  /** Screenshot after the step (trace mode / failure). Not serialised into report.json. */
  shot?: Buffer;
}

/** "review": every automated step passed, but some visual or manual steps still need a verdict. */
export type RunStatus = "passed" | "failed" | "uncertain" | "blocked" | "running" | "review";

export interface RunResult {
  flow: string;
  app: string;
  device: string;
  status: RunStatus;
  steps: StepResult[];
  /** The run stopped on a step Claude can decide with resume (pass / fail / retry). */
  resumable: boolean;
  /** Compact screen at the point of failure (only on non-passed runs). */
  failureScreen?: string;
  crashes: string[];
  totalMs: number;
  /** Things the runner did on its own that the reader should know (e.g. it ended a phone call). */
  notes?: string[];
  /** The app's error-level log lines since the test started (only on non-passed runs; last 12). */
  errorLog?: string[];
}

class Outcome {
  constructor(
    readonly status: StepStatus,
    readonly decidedBy: DecidedBy,
    readonly detail?: string,
    readonly extra: Partial<StepResult> = {},
  ) {}
}

export interface RunnerOptions {
  config?: Partial<RunnerConfig>;
  log?: (msg: string) => void;
  env?: Record<string, string | undefined>;
  cache?: SelectorCache;
}

export class Runner {
  readonly config: RunnerConfig;
  private readonly log: (m: string) => void;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly cache?: SelectorCache;

  private flow?: Flow;
  private env: Record<string, string | undefined> = {};
  private queue: Step[] = [];
  private results: StepResult[] = [];
  private allowRiskyNext = false;
  /** Set after we typed or tapped a text field; only then is it worth asking whether the keyboard is up. */
  private keyboardMaybeUp = false;
  /** The current snapshot was accepted without a confirmation read (screen looked unchanged). */
  private quickSettled = false;
  private last?: UiSnapshot;
  /** `last` reflects the current screen (no action since it was taken). */
  private fresh = false;
  private t0 = 0;
  /** A phone call was already going on when the flow started (then it's never ended by us). */
  private callAtStart = false;
  /** When the last command was submitted, and how long its reply took to appear (ms). */
  private lastSubmitAt?: number;
  private lastResponseMs?: number;

  constructor(
    private readonly driver: Driver,
    private readonly jev: JevClient | undefined,
    opts: RunnerOptions = {},
  ) {
    this.config = { ...DEFAULT_CONFIG, ...opts.config };
    this.log = opts.log ?? (() => {});
    this.baseEnv = opts.env ?? process.env;
    this.cache = opts.cache;
  }

  /** Read the screen (reusing the last read if nothing happened since). */
  async snapshot(force = false): Promise<UiSnapshot> {
    if (!force && this.fresh && this.last) return this.last;
    this.last = await this.driver.snapshot();
    this.fresh = true;
    return this.last;
  }

  private invalidate() {
    this.fresh = false;
  }

  /** Start a flow and run until it ends or stops on a step that needs a decision. */
  async start(flow: Flow): Promise<RunResult> {
    this.flow = flow;
    this.env = { ...flow.env, ...(await this.deviceVariables()), ...this.baseEnv };
    this.queue = [...flow.steps];
    this.results = [];
    this.t0 = performance.now();
    this.callAtStart = false;
    await Promise.all([this.driver.markLogs(), flow.fresh_start ? this.driver.stop(flow.app) : undefined]);
    if (flow.calls) this.callAtStart = (await this.callState()) === "active";
    return this.loop();
  }

  /**
   * Continue a stopped run. `pass`: accept the stopped step and go on; `retry`: run it again
   * (e.g. after fixing the app); `fail`: finish the run as failed.
   */
  async resume(decision: "pass" | "fail" | "retry"): Promise<RunResult> {
    if (!this.flow) throw new Error("nothing to resume");
    const lastResult = this.results.at(-1);
    if (decision === "fail") {
      this.queue = [];
      return this.finish();
    }
    if (decision === "pass") {
      if (lastResult) {
        lastResult.status = "passed";
        lastResult.decidedBy = "claude";
        lastResult.detail = `${lastResult.detail ? `${lastResult.detail}; ` : ""}accepted by Claude`;
      }
      this.queue.shift();
    } else if (lastResult) {
      this.results.pop();
    }
    this.invalidate();
    return this.loop();
  }

  private async loop(): Promise<RunResult> {
    while (this.queue.length > 0) {
      const step = this.queue[0]!;
      const result = await this.exec(step);
      this.results.push(result);
      this.log(`${result.status.padEnd(9)} ${result.step}${result.detail ? ` — ${result.detail}` : ""}`);
      if (result.status === "passed" || result.status === "review" || result.optional) {
        this.queue.shift();
        if (typeof step === "object" && "if_visible" in step && result.status === "passed") {
          const branch = result.detail === "visible" ? step.then : (step.else ?? []);
          this.queue.unshift(...branch);
        }
        continue;
      }
      // Stop here; the step stays at the head of the queue so resume() can pass/retry it.
      return this.finish();
    }
    return this.finish();
  }

  private async finish(): Promise<RunResult> {
    const flow = this.flow!;
    const notes: string[] = [];
    if (flow.calls && !this.callAtStart && (await this.callState()) === "active") {
      this.log("a phone call started by this flow is still going on; ending it");
      const ended = await this.endCallAndWait();
      notes.push(
        ended
          ? "a phone call started during this test was still going on at the end and was ended"
          : "a phone call started during this test is still going on: ending it failed, end it on the phone",
      );
    }
    const crashes = await this.driver.crashLogs(flow.app).catch(() => []);
    const stopped = this.queue.length > 0 ? this.results.at(-1) : undefined;
    let status: RunStatus = stopped ? (stopped.status as RunStatus) : "passed";
    if (!stopped && this.results.some((r) => r.status !== "passed" && r.status !== "review" && !r.optional)) status = "failed";
    if (status === "passed" && this.results.some((r) => r.status === "review")) status = "review";
    if (crashes.length && status === "passed") status = "failed";

    const remaining = stopped ? this.queue.slice(1) : [];
    const skipped: StepResult[] = remaining.map((s, i) => ({
      index: this.results.length + i,
      step: describeStep(s),
      status: "skipped",
      decidedBy: "none",
      ms: 0,
    }));

    let failureScreen: string | undefined;
    let errorLog: string[] | undefined;
    if (status !== "passed" && this.driver.readLogs) {
      const lines = (await this.driver.readLogs({ app: flow.app, level: "E" }).catch(() => ""))
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !LOG_NOISE.test(l));
      if (lines.length) errorLog = lines.slice(-12);
    }
    if (status !== "passed") {
      const snap = this.last ?? (await this.snapshot(true).catch(() => undefined));
      failureScreen = snap ? describeSnapshot(snap, 80) : undefined;
    }
    this.cache?.save();
    return {
      flow: flow.name ?? flow.app,
      app: flow.app,
      device: this.driver.name,
      status,
      steps: [...this.results, ...skipped],
      resumable: Boolean(stopped),
      failureScreen,
      crashes,
      totalMs: Math.round(performance.now() - this.t0),
      ...(notes.length ? { notes } : {}),
      ...(errorLog ? { errorLog } : {}),
    };
  }

  private async exec(step: Step): Promise<StepResult> {
    const s0 = performance.now();
    const label = describeStep(step);
    const optional = typeof step === "object" && "optional" in step && step.optional === true;
    let out: Outcome;
    try {
      out = await this.runStep(step);
      if (out.status === "passed") out = (await this.guardCalls(step)) ?? out;
    } catch (err) {
      out = new Outcome("failed", "none", `error: ${(err as Error).message}`);
    }
    if (out.status !== "passed") {
      // Crash logs are read only when something went wrong (and once at the end), not after every step.
      const crashes = await this.driver.crashLogs(this.flow!.app).catch(() => []);
      if (crashes.length) out = new Outcome("failed", "deterministic", `crash: ${crashes[0]!.split("\n")[0]}`);
    }
    const result: StepResult = {
      index: this.results.length,
      step: label,
      status: out.status,
      decidedBy: out.decidedBy,
      ...(out.detail ? { detail: out.detail } : {}),
      ...out.extra,
      ...(optional && out.status !== "passed" ? { optional: true } : {}),
      ms: Math.round(performance.now() - s0),
    };
    if (this.config.trace || (result.status !== "passed" && !optional && result.review !== "manual")) {
      result.shot = await this.driver.screenshot().catch(() => undefined);
    }
    return result;
  }

  private async runStep(step: Step): Promise<Outcome> {
    const flow = this.flow!;
    if (step === "launch") return this.launch(flow.app);
    if (step === "stop") {
      this.keyboardMaybeUp = false;
      await this.driver.stop(flow.app);
      this.invalidate();
      return new Outcome("passed", "deterministic");
    }
    if (step === "back") {
      this.keyboardMaybeUp = false;
      await this.driver.back();
      return this.afterAction();
    }
    if (step === "hide_keyboard") {
      this.keyboardMaybeUp = false;
      await this.driver.hideKeyboard();
      return this.afterAction();
    }
    if ("launch" in step) return this.launch(step.launch);
    if ("open" in step) {
      this.keyboardMaybeUp = false;
      await this.driver.openUrl(interpolate(step.open, this.env), flow.app);
      this.invalidate();
      return this.afterAction(false, LAUNCH_HOLD_MS);
    }
    if ("allow_risky" in step) {
      this.allowRiskyNext = true;
      return new Outcome("passed", "deterministic", "next tap/type may be risky");
    }
    if ("wait" in step) {
      await sleep(step.wait);
      this.invalidate();
      return new Outcome("passed", "deterministic");
    }
    if ("key" in step) {
      await this.driver.pressKey(step.key);
      return this.afterAction();
    }
    if ("swipe" in step) {
      await this.swipe(step.swipe);
      return this.afterAction();
    }
    if ("see" in step) return this.see(step.see, true, step.timeout ?? this.config.assertTimeoutMs);
    if ("wait_for" in step) return this.see(step.wait_for, true, step.timeout ?? this.config.waitForTimeoutMs);
    if ("not_see" in step) return this.see(step.not_see, false, step.timeout ?? this.config.assertTimeoutMs);
    if ("expect" in step) return this.expect(step.expect, step.timeout ?? this.config.assertTimeoutMs);
    if ("script" in step) return this.runProjectScript(step);
    if ("visual" in step) return new Outcome("review", "none", `for Claude: ${interpolate(step.visual, this.env)}`, { review: "visual" });
    if ("manual" in step) return new Outcome("review", "none", `for you: ${interpolate(step.manual, this.env)}`, { review: "manual" });
    if ("set" in step) {
      if (!this.driver.setDeviceState) return new Outcome("failed", "none", `changing settings isn't supported on ${this.driver.platform}`);
      const [kind, value] = Object.entries(step.set)[0] as [keyof typeof step.set, string];
      await this.driver.setDeviceState(kind, value);
      this.invalidate();
      await sleep(kind === "airplane" || kind === "wifi" || kind === "data" ? 1_500 : 300);
      return this.afterAction();
    }
    if ("share" in step) {
      if (!this.driver.shareText) return new Outcome("failed", "none", `sharing isn't supported on ${this.driver.platform}`);
      await this.driver.shareText(interpolate(step.share, this.env), flow.app);
      this.invalidate();
      return this.afterAction(false, LAUNCH_HOLD_MS);
    }
    if ("notify" in step) {
      if (!this.driver.postNotification) return new Outcome("failed", "none", `notifications aren't supported on ${this.driver.platform}`);
      await this.driver.postNotification(interpolate(step.notify.title, this.env), interpolate(step.notify.text, this.env));
      return new Outcome("passed", "deterministic", "posted (dismiss it on the phone when done)");
    }
    if ("log" in step)
      return this.checkLog(interpolate(step.log, this.env), step.tag, step.absent === true, step.timeout ?? this.config.assertTimeoutMs);
    if ("response_within" in step) {
      if (this.lastResponseMs === undefined)
        return new Outcome("failed", "none", "no reply time measured: put this check right after a `Komut:` / command");
      const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
      return this.lastResponseMs <= step.response_within
        ? new Outcome("passed", "deterministic", `reply in ${s(this.lastResponseMs)}`)
        : new Outcome("failed", "deterministic", `reply took ${s(this.lastResponseMs)} (limit ${s(step.response_within)})`);
    }
    if ("goal" in step) return this.goal(interpolate(step.goal, this.env), step.max_steps ?? 15);
    if ("command" in step) return this.command(interpolate(step.command, this.env), step.into, step.timeout, step.verify !== false);
    if ("device" in step) {
      const window = "call" in step.device && step.device.call ? this.config.callTimeoutMs : this.config.deviceTimeoutMs;
      return this.checkDevice(step.device, step.timeout ?? window);
    }
    if ("if_visible" in step) {
      const snap = await this.snapshot();
      const visible = screenContains(snap, interpolate(step.if_visible, this.env));
      return new Outcome("passed", "deterministic", visible ? "visible" : "not visible");
    }
    if ("tap" in step) return this.act("tap", step.tap, undefined, step.scroll, step.long);
    if ("type" in step) return this.act("type", step.type.into, step.type, step.scroll);
    if ("run" in step) return new Outcome("failed", "none", "run: steps must be inlined when the flow is loaded");
    return new Outcome("failed", "none", "unknown step");
  }

  /**
   * End the call and make sure it ended: while a call is still dialing, the end-call key can be
   * ignored (seen on a Galaxy S22), so it is pressed again until the device reports no call.
   */
  private async endCallAndWait(): Promise<boolean> {
    if (!this.driver.endCall) return false;
    for (let attempt = 0; attempt < 4; attempt++) {
      await this.driver.endCall().catch(() => {});
      for (let i = 0; i < 5; i++) {
        await sleep(300);
        if ((await this.callState()) !== "active") return true;
      }
    }
    return false;
  }

  /**
   * Facts about the device a plan can compare the app's answers with: `${PIL}` / `${BATTERY}` (battery %),
   * `${SARJ}` / `${CHARGING}` ("Evet"/"Hayır" and "yes"/"no"). Read once per test; unknown ones are left out.
   */
  private async deviceVariables(): Promise<Record<string, string>> {
    const r = await this.driver.readDeviceState?.("charging", "").catch(() => undefined);
    if (!r || r.percent === undefined) return {};
    return { PIL: String(r.percent), BATTERY: String(r.percent), SARJ: r.value === "yes" ? "Evet" : "Hayır", CHARGING: r.value };
  }

  private async callState(): Promise<string | undefined> {
    if (!this.driver.readDeviceState) return undefined;
    return (await this.driver.readDeviceState("call", "active").catch(() => undefined))?.value;
  }

  /**
   * With `calls: block`, a call the app starts is ended at once and the step that caused it is
   * blocked. Checked after every step, so a call started a moment after an action (e.g. once a
   * voice assistant has answered) is still caught on the next step.
   */
  private async guardCalls(step: Step): Promise<Outcome | undefined> {
    const flow = this.flow!;
    if (flow.calls !== "block" || this.callAtStart) return undefined;
    if (typeof step === "object" && ("allow_risky" in step || "device" in step)) return undefined;
    if ((await this.callState()) !== "active") return undefined;
    await this.endCallAndWait();
    this.invalidate();
    return new Outcome(
      "blocked",
      "deterministic",
      "a phone call started and was ended at once: calls aren't allowed in this test (plan: `izin: arama` / flow: `calls: allow`)",
    );
  }

  /**
   * Experimental goal mode: Jev drives. Each round is one Jev call (is it done? which action next?),
   * then the action, then the usual settle. Actions that changed nothing on a screen aren't offered
   * again on that screen; the risk guard still applies to taps and typing.
   */
  private async goal(goal: string, maxSteps: number): Promise<Outcome> {
    const jev = this.requireJev();
    const history: string[] = [];
    const tried = new Map<string, Set<string>>(); // screen fingerprint → action labels without effect
    for (let i = 0; i <= maxSteps; i++) {
      const snap = await this.snapshot(true);
      const triedHere = tried.get(snap.fingerprint) ?? new Set<string>();
      const options = goalOptions(snap, goal, triedHere, this.keyboardMaybeUp);
      const res = await jev.ask(goalRequest(snap, goal, history, options));
      const pDone = noul(res.answers.done);
      if (pDone >= this.config.pass) {
        return new Outcome("passed", "jev", `goal reached after ${history.length} action(s): ${history.join(" → ") || "none"}`, {
          probability: pDone,
        });
      }
      if (i === maxSteps) break;
      const next = res.answers.next;
      if (next?.type !== "choice") throw new Error("Jev returned no action choice");
      const option = options.find((o) => o.key === next.choice);
      if (!option || next.confidence < 0.3) {
        return new Outcome("uncertain", "jev", `stuck: no action looks right (after ${history.join(" → ") || "no actions"})`, {
          confidence: next.confidence,
        });
      }
      if ((option.kind === "tap" || option.kind === "type") && this.config.riskGuard) {
        const risk = await jev.ask({ state: screenState(snap), questions: { risk: actionRiskQuestion(option.label) } });
        const p = noul(risk.answers.risk);
        if (p >= this.config.riskBlock && !this.allowRiskyNext) {
          return new Outcome("blocked", "jev", `next action "${option.label}" looks risky (p=${p.toFixed(2)}); ask the user`, {
            probability: p,
          });
        }
      }
      const before = snap.hash;
      if (option.kind === "tap" || option.kind === "type") {
        const { x, y } = tapPoint(snap, option.element!);
        await this.driver.tap(x, y);
        if (option.element!.editable) this.keyboardMaybeUp = true;
        if (option.kind === "type") {
          await sleep(250);
          await this.driver.typeText(option.text!, option.element);
        }
      } else if (option.kind === "scroll_down") await this.swipe("up");
      else if (option.kind === "scroll_up") await this.swipe("down");
      else if (option.kind === "back") {
        await this.driver.back();
        this.keyboardMaybeUp = false;
      } else if (option.kind === "hide_keyboard") {
        await this.driver.hideKeyboard();
        this.keyboardMaybeUp = false;
      } else await this.driver.pressKey("enter");
      this.invalidate();
      history.push(option.label.replace(/\s*\{[^}]*\}$/, "").slice(0, 80));
      const after = await this.afterAction();
      if (after.status !== "passed") return after;
      if (this.last?.hash === before) {
        triedHere.add(option.label);
        tried.set(snap.fingerprint, triedHere);
      }
    }
    return new Outcome("failed", "jev", `goal not reached in ${maxSteps} actions: ${history.join(" → ")}`);
  }

  /**
   * Send a command to an assistant app and check what it should have changed. Levels (brightness,
   * volume) are compared with the value read just before the command.
   */
  private async command(text: string, into: Target, timeoutMs = 15_000, verify = true): Promise<Outcome> {
    // `verify: false`: the plan checks the result itself in the next lines; only send and time the reply.
    const check = verify ? commandCheck(text) : ({ kind: "none" } as const);
    const read = this.driver.readDeviceState?.bind(this.driver);
    let before: number | undefined;
    if (check.kind === "level" && read) before = Number((await read(check.level, "").catch(() => undefined))?.value);
    // A state that already holds proves nothing about the command: say so in the result.
    let already = false;
    if (check.kind === "state" && read) {
      const { kind, want } = checkKind(check.check);
      const r = await read(kind, want).catch(() => undefined);
      already = Boolean(r && matches(check.check, r));
    }

    const beforeTexts = screenTexts(await this.snapshot());
    this.lastResponseMs = undefined;
    const sent = await this.act("type", into, { text, submit: true });
    if (sent.status !== "passed") return sent;
    this.lastResponseMs = await this.waitForReply(beforeTexts, text, Math.min(timeoutMs, 15_000));
    const reply = this.lastResponseMs === undefined ? "" : ` · reply in ${(this.lastResponseMs / 1000).toFixed(1)} s`;
    if (check.kind === "none") {
      return new Outcome(
        "passed",
        "deterministic",
        this.lastResponseMs === undefined ? "sent (no reply seen)" : `sent · reply in ${(this.lastResponseMs / 1000).toFixed(1)} s`,
      );
    }
    const out = await this.commandResult(text, check, before, already, read, timeoutMs);
    return reply ? new Outcome(out.status, out.decidedBy, `${out.detail ?? ""}${reply}`.replace(/^ · /, ""), out.extra) : out;
  }

  /**
   * Time from submitting a command until new text (not the command itself) shows up and holds for
   * one more read. Undefined if nothing new appears in the window.
   */
  private async waitForReply(before: Set<string>, command: string, windowMs: number): Promise<number | undefined> {
    if (this.lastSubmitAt === undefined) return undefined;
    const deadline = this.lastSubmitAt + windowMs;
    const cmd = command.toLocaleLowerCase();
    let firstSeen: number | undefined;
    let lastNew = "";
    while (performance.now() < deadline) {
      // The reply was on screen by the time this read started; stamping the read's start keeps the
      // read's own duration (~0.2–0.4 s) out of the measured reply time.
      const readStart = performance.now();
      const snap = await this.snapshot(true);
      const fresh = [...screenTexts(snap)].filter(
        (t) => !before.has(t) && !t.toLocaleLowerCase().includes(cmd) && !/dinliyorum|listening/i.test(t),
      );
      const key = fresh.sort().join("|");
      if (fresh.length) {
        if (key === lastNew && firstSeen !== undefined) return Math.round(firstSeen - this.lastSubmitAt);
        if (firstSeen === undefined) firstSeen = readStart;
        lastNew = key;
      }
      await sleep(120);
    }
    return firstSeen === undefined ? undefined : Math.round(firstSeen - this.lastSubmitAt);
  }

  private async commandResult(
    text: string,
    check: Exclude<ReturnType<typeof commandCheck>, { kind: "none" }>,
    before: number | undefined,
    already: boolean,
    read: Driver["readDeviceState"],
    timeoutMs: number,
  ): Promise<Outcome> {
    if (check.kind === "state") {
      const out = await this.checkDevice(check.check, timeoutMs);
      if (out.status === "passed" && already) {
        return new Outcome(
          "passed",
          "deterministic",
          `${out.detail ?? ""} (it was already like this before the command, so this proves little)`.trim(),
        );
      }
      return out;
    }
    if (check.kind === "level") {
      if (!read || before === undefined || Number.isNaN(before))
        return new Outcome("failed", "none", `couldn't read ${check.level} on this device`);
      const deadline = performance.now() + timeoutMs;
      let now = before;
      for (;;) {
        await sleep(500);
        const r = await read(check.level, "").catch(() => undefined);
        if (r) now = Number(r.value);
        if (check.direction === "up" ? now > before : now < before) {
          return new Outcome("passed", "deterministic", `${check.level} ${before} → ${now}`);
        }
        if (performance.now() > deadline) break;
      }
      const moved = now === before ? `it stayed at ${now}` : `it went the other way: ${before} → ${now}`;
      return new Outcome("failed", "deterministic", `expected ${describeCommandCheck(check)}, ${moved}`);
    }
    return this.expect(
      `The app's latest reply properly handles the user's message "${text}": it answers the question or confirms the request was done (not an error, a refusal, a question back or an unrelated reply)`,
      timeoutMs,
    );
  }

  /**
   * A project command on this computer. ANDROID_SERIAL / JEVCLAUDE_DEVICE point `adb` in the script at
   * the device under test; JEVCLAUDE_APP is the app's package; plan variables are passed through.
   */
  private async runProjectScript(step: { script: string; output?: string; absent?: boolean; timeout?: number }): Promise<Outcome> {
    const cmd = interpolate(step.script, this.env).trim();
    const refusal = scriptRefusal(cmd, this.config.scripts);
    if (refusal) return new Outcome("blocked", "deterministic", refusal);
    const env: Record<string, string> = {
      JEVCLAUDE_DEVICE: this.driver.id,
      JEVCLAUDE_APP: this.flow!.app,
      ...(this.driver.platform === "android" ? { ANDROID_SERIAL: this.driver.id } : {}),
    };
    const r = await runScript(cmd, { cwd: process.cwd(), env, timeoutMs: step.timeout ?? this.config.scripts!.timeoutMs });
    this.invalidate(); // a script may have changed what the app shows
    const tail = r.output ? ` — output: ${r.output.slice(-300)}` : "";
    if (r.timedOut) return new Outcome("failed", "deterministic", `timed out after ${(r.ms / 1000).toFixed(0)} s${tail}`);
    if (r.code !== 0) return new Outcome("failed", "deterministic", `exited with ${r.code}${tail}`);
    if (step.output !== undefined) {
      const has = r.output.toLocaleLowerCase().includes(interpolate(step.output, this.env).toLocaleLowerCase());
      if (has === Boolean(step.absent)) {
        return new Outcome("failed", "deterministic", `output ${step.absent ? "contains" : "doesn't contain"} "${step.output}"${tail}`);
      }
    }
    return new Outcome(
      "passed",
      "deterministic",
      `ok in ${(r.ms / 1000).toFixed(1)} s${r.output ? `: ${r.output.split("\n").at(-1)!.slice(0, 120)}` : ""}`,
    );
  }

  /** A log line since the test started: present (re-read until it shows up) or absent. */
  private async checkLog(needle: string, tag: string | undefined, absent: boolean, timeoutMs: number): Promise<Outcome> {
    const read = this.driver.readLogs?.bind(this.driver);
    if (!read) return new Outcome("failed", "none", `log checks aren't supported on ${this.driver.platform}`);
    const n = needle.toLocaleLowerCase();
    const find = async () => (await read(tag ? { tag } : {}).catch(() => "")).split("\n").find((l) => l.toLocaleLowerCase().includes(n));
    if (absent) {
      await sleep(500); // let lines from the last action reach the log
      const hit = await find();
      return hit
        ? new Outcome("failed", "deterministic", `log has it: ${hit.trim().slice(0, 200)}`)
        : new Outcome("passed", "deterministic", `no "${needle}" in the log`);
    }
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const hit = await find();
      if (hit) return new Outcome("passed", "deterministic", hit.trim().slice(0, 200));
      if (performance.now() > deadline) break;
      await sleep(500);
    }
    return new Outcome("failed", "deterministic", `no log line with "${needle}"${tag ? ` (tag ${tag})` : ""}`);
  }

  /** A device state (flashlight, call, alarm, …), re-read until it matches or the window ends. */
  private async checkDevice(check: DeviceCheck, timeoutMs: number): Promise<Outcome> {
    const read = this.driver.readDeviceState?.bind(this.driver);
    if (!read) return new Outcome("failed", "none", `device checks aren't supported on ${this.driver.platform}`);
    const { kind, want } = checkKind(check);
    const deadline = performance.now() + timeoutMs;
    let last = "unknown";
    for (;;) {
      const r = await read(kind, interpolate(want, this.env)).catch(() => undefined);
      if (r) last = r.value;
      if (r && matches(check, r)) {
        // A call is only ever confirmed, never kept going: end it right after the check.
        if (kind === "call" && want === "active" && !this.callAtStart) {
          const ended = await this.endCallAndWait();
          this.invalidate();
          return new Outcome(
            "passed",
            "deterministic",
            ended ? "call confirmed, then ended" : "call confirmed; ending it failed, end it on the phone",
          );
        }
        return new Outcome("passed", "deterministic", `${kind}: ${r.value}`);
      }
      if (performance.now() > deadline) break;
      await sleep(400);
    }
    return new Outcome(
      "failed",
      "deterministic",
      last === "unknown" ? `couldn't read ${kind} on this device` : `expected ${describeCheck(check)}, device reports ${last}`,
    );
  }

  private async swipe(dir: "up" | "down" | "left" | "right") {
    const snap = this.last ?? (await this.snapshot());
    const { width: w, height: h } = snap.screen.width ? snap.screen : { width: 1080, height: 2000 };
    const v = {
      up: [w / 2, h * 0.72, w / 2, h * 0.3],
      down: [w / 2, h * 0.3, w / 2, h * 0.72],
      left: [w * 0.85, h / 2, w * 0.15, h / 2],
      right: [w * 0.15, h / 2, w * 0.85, h / 2],
    }[dir] as [number, number, number, number];
    await this.driver.swipe(...v);
    this.invalidate();
  }

  private async launch(app: string): Promise<Outcome> {
    this.keyboardMaybeUp = false;
    await this.driver.launch(app);
    this.invalidate();
    // Cold starts can take a few seconds: poll the (cheap) foreground check before reading the screen.
    const deadline = performance.now() + this.config.launchTimeoutMs;
    let fg = await this.driver.foregroundApp();
    while (fg && fg !== app && performance.now() < deadline) {
      await sleep(400);
      fg = await this.driver.foregroundApp();
    }
    const settled = await this.settle(undefined, undefined, LAUNCH_HOLD_MS);
    if (fg && fg !== app && !settled.packages.includes(app)) {
      return new Outcome(
        "failed",
        "deterministic",
        `${app} is not in the foreground after ${this.config.launchTimeoutMs / 1000}s (saw ${fg})`,
      );
    }
    return this.afterAction(true);
  }

  private requireJev(): JevClient {
    if (!this.jev) throw new Error("this step needs Jev but no Jev provider is configured");
    return this.jev;
  }

  /**
   * Resolve a target: exact selector/label → replay cache → Jev choice, scrolling to find it
   * if needed. Risk is checked in the same Jev call when possible.
   */
  private async act(
    kind: "tap" | "type",
    target: Target,
    typing?: { text: string; submit?: boolean },
    scroll = true,
    long = false,
  ): Promise<Outcome> {
    const targetText = describeTarget(target);
    const key = SelectorCache.key(kind, targetText);
    const cached = this.cache?.get(key);
    let healed = false;
    let scrolls = 0;
    let exhausted = false;
    /** Search downwards first; if the target isn't there, search back upwards (e.g. a toolbar hidden on scroll). */
    let direction: "up" | "down" = "up";

    for (;;) {
      const snap = await this.snapshot();
      let element: UiElement | undefined;
      let decidedBy: DecidedBy = "deterministic";
      let confidence: number | undefined;

      if (typeof target === "string") {
        element = exactLabelMatch(snap, target, kind);
      } else {
        const hits = findBySelector(snap, target);
        if (hits.length === 1) element = hits[0];
      }
      // A cached selector is trusted only on the same screen it was learned on (same fingerprint).
      // On a different screen the same selector can mean something else (e.g. Chrome's "search your
      // tabs" box vs the address bar), so Jev confirms it and the cache is updated.
      let cacheCandidate = false;
      if (!element && cached) {
        const hits = findBySelector(snap, cached.selector);
        if (hits.length === 1 && cached.fingerprint === snap.fingerprint) {
          element = hits[0];
          decidedBy = "cache";
          this.cache?.hit(key);
        } else if (hits.length === 1) {
          cacheCandidate = true;
        } else {
          healed = true;
        }
      }

      if (!element && this.quickSettled) {
        // The previous action was accepted on a single read; the screen may have changed since.
        this.quickSettled = false;
        await sleep(150);
        await this.snapshot(true);
        continue;
      }
      const canScrollMore = scroll && !exhausted && scrolls < this.config.maxScrolls && snap.elements.some((e) => e.scrollable);
      // With a cache entry we know what to look for: search intermediate screens deterministically and
      // ask Jev (to heal) only on the first screen and once scrolling is exhausted.
      const deferPick = Boolean(cached) && !cacheCandidate && scrolls > 0 && canScrollMore;
      // Exact selectors fall back to Jev only when it is configured; plain text targets always need it.
      // Exact selectors are exact: they are searched (and scrolled to) deterministically and never
      // handed to Jev, which could pick a "similar" element (seen on a translated page).
      const askPick = !element && !deferPick && typeof target === "string";
      const knownSafe = cached?.risk !== undefined && cached.risk < this.config.riskBlock && decidedBy === "cache";
      // Only judge risk when we are about to act (an element is known, or Jev may pick one now).
      const askRisk = this.config.riskGuard && !this.allowRiskyNext && !knownSafe && Boolean(this.jev) && (Boolean(element) || askPick);
      let risk: number | undefined = knownSafe ? cached?.risk : undefined;

      if (askPick || askRisk) {
        const plan = beforeActionRequest(snap, targetText, kind, {
          askPick,
          askRisk,
          actionText: `${kind} ${targetText}`,
        });
        const res = await this.requireJev().ask(plan.request);
        if (askRisk) risk = noul(res.answers.risk);
        if (askPick) {
          const ans = res.answers.pick;
          if (ans?.type !== "choice") throw new Error("Jev returned no element choice");
          if (ans.choice !== NONE_OPTION && ans.confidence >= this.config.minPickConfidence) {
            element = candidatesFor(snap, kind).find((el) => optionKey(el) === ans.choice);
            decidedBy = "jev";
            confidence = ans.confidence;
          } else if (ans.choice !== NONE_OPTION) {
            return new Outcome(
              "uncertain",
              "jev",
              `low confidence picking "${targetText}" — top options: ${topOptions(ans.probabilities, snap)}`,
              { confidence: ans.confidence },
            );
          }
        }
      }

      if (!element) {
        if (canScrollMore) {
          const before = snap.hash;
          await this.swipe(direction);
          await sleep(this.config.settleMs);
          const after = await this.holdStill(await this.snapshot(true));
          scrolls += 1;
          if (after.hash !== before) continue;
          // End of the list. If Jev was skipped on this screen, give it one look before failing.
          exhausted = true;
          if (deferPick) continue;
        }
        if (scroll && direction === "up" && scrolls > 0 && snap.elements.some((e) => e.scrollable)) {
          // Nothing below: go back up (the target may be above, or hidden with a collapsing toolbar).
          direction = "down";
          exhausted = false;
          scrolls = 0;
          continue;
        }
        return new Outcome("failed", askPick ? "jev" : "deterministic", `no element matches "${targetText}"${webHint(snap)}`, {
          ...(scrolls ? { scrolls } : {}),
        });
      }

      if (risk !== undefined && risk >= this.config.riskBlock) {
        return new Outcome(
          "blocked",
          "jev",
          `"${kind} ${targetText}" looks risky (p=${risk.toFixed(2)}); ask the user, then add \`- allow_risky: true\` before it`,
          { probability: risk, element: labelOf(element) },
        );
      }
      this.allowRiskyNext = false;

      if (this.cache && decidedBy !== "cache") {
        const selector = typeof target === "object" ? target : uniqueSelector(snap, element);
        if (selector) {
          this.cache.set(key, {
            selector,
            label: labelOf(element),
            fingerprint: snap.fingerprint,
            ...(risk !== undefined ? { risk } : {}),
          });
        }
      }

      element = await this.avoidKeyboard(snap, element);
      const { x, y } = tapPoint(snap, element);
      if (element.cls.startsWith("Web.")) {
        const native = hitsNativeUi(snap, x, y);
        if (native) {
          return new Outcome(
            "uncertain",
            decidedBy,
            `not tapping: the web element "${labelOf(element)}" maps onto the browser's own UI ("${labelOf(native)}"); the page position looks stale, retry`,
          );
        }
      }
      if (long) await this.driver.swipe(x, y, x, y, 900);
      else await this.driver.tap(x, y);
      this.invalidate();
      if (element.editable) this.keyboardMaybeUp = true;
      if (kind === "type" && typing) {
        const text = interpolate(typing.text, this.env);
        // Web inputs are typed through Chrome DevTools, which handles Unicode on any backend.
        // On the slow path after a USB drop, try to get the Unicode-capable server back first.
        if (!this.driver.unicodeInput && !element.cls.startsWith("Web.") && /[^\x20-\x7e]/.test(text)) {
          await this.driver.recover?.().catch(() => false);
        }
        if (!this.driver.unicodeInput && !element.cls.startsWith("Web.") && /[^\x20-\x7e]/.test(text)) {
          return new Outcome(
            "failed",
            "none",
            `this driver can't type non-ASCII text (${this.driver.name}); run \`jevclaude setup android\``,
          );
        }
        await sleep(200);
        await this.driver.typeText(text, element);
        if (typing.submit) {
          await this.driver.pressKey("enter");
          this.lastSubmitAt = performance.now();
        }
      }
      const after = await this.afterAction();
      return new Outcome(after.status, after.status === "passed" ? decidedBy : after.decidedBy, after.detail, {
        element: labelOf(element),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(healed && decidedBy === "jev" ? { healed: true } : {}),
        ...(scrolls ? { scrolls } : {}),
        ...after.extra,
      });
    }
  }

  /**
   * If the target sits in the lower half of the screen while the keyboard is up, the tap would hit the
   * keyboard: hide it first and re-locate the same element (its position may move).
   */
  private async avoidKeyboard(snap: UiSnapshot, element: UiElement): Promise<UiElement> {
    if (!this.keyboardMaybeUp || !this.driver.keyboardShown || !snap.screen.height) return element;
    if (center(element.bounds).y < snap.screen.height * 0.5) return element;
    if (!(await this.driver.keyboardShown())) return element;
    const selector = uniqueSelector(snap, element);
    await this.driver.hideKeyboard();
    this.keyboardMaybeUp = false;
    await sleep(this.config.settleMs);
    const fresh = await this.snapshot(true);
    const hits = selector ? findBySelector(fresh, selector) : [];
    this.log(`keyboard was covering "${labelOf(element)}"; hid it before tapping`);
    return hits.length === 1 ? hits[0]! : element;
  }

  /**
   * Wait for the screen to settle after an action. Fast drivers double-check stability; slow
   * ones (uiautomator dump) re-read only while the screen hasn't changed yet or is loading.
   *
   * `holdMs`: how long the screen (text with digits masked, and element positions) must stay
   * unchanged. Counting identical reads isn't enough after a launch or URL open: Samsung
   * Calculator's keypad slides in in stages and pauses ~300 ms between them.
   */
  private async settle(prevHash: string | undefined, prev?: UiSnapshot, holdMs = 0): Promise<UiSnapshot> {
    // Unless a confirmation read matches below, the returned screen is "unconfirmed": if the next
    // step can't find its target on it, act() re-reads once before asking Jev or scrolling.
    this.quickSettled = true;
    await sleep(this.driver.fastSnapshot ? this.config.fastSettleMs : this.config.settleMs);
    const deadline = performance.now() + this.config.settleMaxMs;
    const loadingDeadline = performance.now() + this.config.loadingTimeoutMs;
    let snap = await this.snapshot(true);
    let rereads = 0;
    let stableSince = performance.now();
    const same = (a: UiSnapshot, b: UiSnapshot) => a.settleHash === b.settleHash && a.layoutHash === b.layoutHash;
    for (;;) {
      if (isLoading(snap) && performance.now() < loadingDeadline) {
        await sleep(300);
        snap = await this.snapshot(true);
        continue;
      }
      if (performance.now() > deadline) return snap;
      if (this.driver.fastSnapshot) {
        // Same structure as before the action (only digits/values changed, e.g. a calculator key):
        // nothing is transitioning, so the confirmation read is skipped.
        if (prev && holdMs === 0 && same(snap, prev)) return snap;
        // Otherwise require two identical reads in a row (text and positions), `holdMs` apart at least.
        await sleep(100);
        const next = await this.snapshot(true);
        if (!same(next, snap)) stableSince = performance.now();
        else if (performance.now() - stableSince >= holdMs) {
          this.quickSettled = false;
          return next;
        }
        snap = next;
        continue;
      }
      // Slow reads: only re-read (a couple of times) while the screen hasn't changed yet.
      if (snap.hash !== prevHash || rereads >= 2) return snap;
      await sleep(400);
      snap = await this.snapshot(true);
      rereads += 1;
    }
  }

  /**
   * A list can still be coasting after a swipe: re-read until two reads agree on element positions,
   * so a tap doesn't land where the target was a moment ago. Fast drivers only (slow reads lag anyway).
   */
  private async holdStill(snap: UiSnapshot): Promise<UiSnapshot> {
    if (!this.driver.fastSnapshot) return snap;
    for (let i = 0; i < 8; i++) {
      await sleep(80);
      const next = await this.snapshot(true);
      if (next.layoutHash === snap.layoutHash && next.settleHash === snap.settleHash) return next;
      snap = next;
    }
    return snap;
  }

  /** After any action: settle, handle permission dialogs, check crashes and (optionally) visible errors. */
  private async afterAction(skipSettle = false, holdMs = 0): Promise<Outcome> {
    const prev = this.last?.hash;
    const before = this.last;
    let snap = skipSettle && this.fresh && this.last ? this.last : await this.settle(prev, before, holdMs);

    const dialog = await this.handlePermissionDialog(snap);
    if (dialog) {
      if (dialog.status !== "passed") return dialog;
      snap = await this.settle(snap.hash);
    }

    if (!this.config.checkErrorsEveryStep || !this.jev) return new Outcome("passed", "deterministic");
    if (this.config.errorCheck === "auto" && !looksLikeError(snap)) return new Outcome("passed", "deterministic");
    const res = await this.jev.ask(afterActionRequest(snap, { checkErrors: true }));
    const p = noul(res.answers.error);
    if (p >= this.config.errorFail) return new Outcome("failed", "jev", `error visible on screen (p=${p.toFixed(2)})`, { probability: p });
    return new Outcome("passed", "jev", undefined, { probability: 1 - p });
  }

  /** Detect a system permission dialog and apply the flow's policy. Returns undefined when none is shown. */
  private async handlePermissionDialog(snap: UiSnapshot): Promise<Outcome | undefined> {
    const android = snap.packages.some((p) => /permissioncontroller/.test(p));
    const ios =
      snap.elements.some((e) => e.cls === "Alert") && snap.elements.some((e) => e.clickable && PERMISSION_ALLOW.test(e.text || e.desc));
    if (!android && !ios) return undefined;
    const policy = this.flow!.permissions ?? "stop";
    if (policy === "stop") {
      return new Outcome(
        "blocked",
        "deterministic",
        "a system permission dialog is showing; set `permissions: allow` or `deny` in the flow",
      );
    }
    const re = policy === "allow" ? PERMISSION_ALLOW : PERMISSION_DENY;
    let button = snap.elements.find((e) => e.clickable && re.test(e.text || e.desc || e.childText));
    let decidedBy: DecidedBy = "deterministic";
    if (!button && this.jev) {
      const res = await this.jev.ask(permissionButtonQuestion(snap, policy));
      const ans = res.answers.button;
      if (ans?.type === "choice" && ans.choice !== NONE_OPTION && ans.confidence >= this.config.minPickConfidence) {
        button = snap.elements.find((e) => optionKey(e) === ans.choice);
        decidedBy = "jev";
      }
    }
    if (!button) return new Outcome("uncertain", decidedBy, `permission dialog: could not find the "${policy}" button`);
    const { x, y } = center(button.bounds);
    await this.driver.tap(x, y);
    this.invalidate();
    this.log(`permission dialog → ${policy} (${labelOf(button)})`);
    return new Outcome("passed", decidedBy);
  }

  /** Deterministic text presence check, re-polled until the timeout. */
  private async see(text: string, shouldSee: boolean, timeoutMs: number): Promise<Outcome> {
    const needle = interpolate(text, this.env);
    const deadline = performance.now() + timeoutMs;
    for (let first = true; ; first = false) {
      const snap = await this.snapshot(!first);
      if (screenContains(snap, needle) === shouldSee) return new Outcome("passed", "deterministic");
      if (performance.now() > deadline) {
        return new Outcome(
          "failed",
          "deterministic",
          shouldSee ? `"${text}" not on screen${webHint(snap)}` : `"${text}" is still on screen`,
        );
      }
      await sleep(this.driver.fastSnapshot ? 250 : 500);
    }
  }

  /** Fuzzy expectation judged by Jev; re-asked only when the screen changes, until the timeout. */
  private async expect(expectation: string, timeoutMs: number): Promise<Outcome> {
    const jev = this.requireJev();
    const deadline = performance.now() + timeoutMs;
    let lastHash = "";
    let last: Outcome | undefined;
    for (let first = true; ; first = false) {
      const snap = await this.snapshot(!first);
      if (snap.hash !== lastHash) {
        lastHash = snap.hash;
        const res = await jev.ask(afterActionRequest(snap, { expectation: interpolate(expectation, this.env), checkErrors: true }));
        const p = noul(res.answers.expect);
        const err = noul(res.answers.error);
        if (p >= this.config.pass) return new Outcome("passed", "jev", undefined, { probability: p });
        const detail = `p=${p.toFixed(2)}${err >= this.config.errorFail ? `, error visible (p=${err.toFixed(2)})` : ""}`;
        last = new Outcome(p <= this.config.fail ? "failed" : "uncertain", "jev", detail, { probability: p });
      }
      if (performance.now() > deadline) return last!;
      await sleep(this.driver.fastSnapshot ? 400 : 700);
    }
  }
}

const PERMISSION_ALLOW =
  /^(allow|while using|only this time|allow (once|while using)|ok|izin ver|uygulamayı kullanırken|yalnızca bu sefer|sadece bu kez|tamam)/i;
const PERMISSION_DENY = /^(deny|don.?t allow|do not allow|reddet|izin verme|izin vermeyin)/i;

/**
 * Error lines every app process prints that say nothing about the app under test (graphics, memory,
 * binder housekeeping, missing-resource warnings from overlays). Left out of a test's error summary.
 */
const LOG_NOISE =
  /\sE\s+(ashmem|libEGL|OpenGLRenderer|Adreno[\w-]*|[Gg]ralloc\w*|qdgralloc|chatty|BLASTBufferQueue|SurfaceComposerClient|HWUI|IPCThreadState|ServiceManager|vndksupport|FrameEvents|GoogleApiManager|DynamiteModule|Choreographer)\s*:|No package ID [0-9a-f]+ found for resource ID/;

/** Every text, description and lifted child text on screen, for "what's new" comparisons. */
function screenTexts(snap: UiSnapshot): Set<string> {
  const out = new Set<string>();
  for (const el of snap.elements) for (const t of [el.text, el.desc, el.childText]) if (t) out.add(t);
  return out;
}

function noul(a: JevAnswer | undefined): number {
  if (a?.type !== "noul") throw new Error("Jev returned no yes/no answer");
  return a.noul;
}

function topOptions(probs: Record<string, number>, snap: UiSnapshot): string {
  return Object.entries(probs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, p]) => {
      const el = snap.elements.find((e) => optionKey(e) === k);
      return `${el ? JSON.stringify(labelOf(el)) : k} ${p.toFixed(2)}`;
    })
    .join(", ");
}

function webHint(snap: UiSnapshot): string {
  return webContentHidden(snap)
    ? " (the page is a web view whose content isn't exposed to UiAutomator right now; see README › Status and limits)"
    : "";
}
