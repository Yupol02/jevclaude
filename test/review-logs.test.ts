import { describe, expect, it } from "vitest";
import type { DeviceReading, DeviceSetKind, StateKind } from "../src/device/state.js";
import { parseFlow } from "../src/engine/flow.js";
import { Runner } from "../src/engine/runner.js";
import { parsePlan, parseStep } from "../src/plan/parse.js";
import { formatPlanReport } from "../src/plan/run.js";
import { FakeDriver, FakeJev, screen, yes } from "./helpers.js";

/** A device with a log buffer, settings and a chat that answers after a delay. */
class Phone extends FakeDriver {
  log: string[] = [];
  settings: Record<string, string> = { wifi: "on", brightness: "128" };
  shared: string[] = [];
  notes: string[] = [];
  replyAfterMs = 0;
  async readLogs(opts: { tag?: string } = {}) {
    return this.log.filter((l) => !opts.tag || l.includes(` ${opts.tag}:`)).join("\n");
  }
  async readDeviceState(kind: StateKind): Promise<DeviceReading | undefined> {
    return kind in this.settings ? { value: this.settings[kind]! } : undefined;
  }
  async setDeviceState(kind: DeviceSetKind, value: string) {
    this.settings[kind] = value;
  }
  async shareText(text: string) {
    this.shared.push(text);
  }
  async postNotification(title: string) {
    this.notes.push(title);
  }
  override async pressKey(k: string) {
    await super.pressKey(k);
    if (k === "enter") {
      setTimeout(() => {
        this.current = screen([
          { text: "", desc: "Mesaj", id: "input", cls: "EditText", clickable: true, b: [0, 2000, 1080, 2100] },
          { text: "Saat 14.05", b: [0, 500, 1080, 600] },
        ]);
      }, this.replyAfterMs);
    }
  }
}

const CHAT = screen([{ text: "", desc: "Mesaj", id: "input", cls: "EditText", clickable: true, b: [0, 2000, 1080, 2100] }]);
const config = { riskGuard: false, checkErrorsEveryStep: false, assertTimeoutMs: 600, deviceTimeoutMs: 300 };
const jev = () => new FakeJev(() => yes(0.9)); // the reply "confirms it was done"
const run = (d: FakeDriver, steps: unknown[]) => new Runner(d, jev(), { config }).start(parseFlow({ app: "com.example.shop", steps }));

describe("log checks", () => {
  it("finds a line (optionally in one tag) and checks a line never appeared", async () => {
    const d = new Phone(CHAT);
    d.log = ["11-29 10:00:00.100 I TurnTiming: yol=LOCAL ms=420", "11-29 10:00:00.200 W Other: Bulut kullanımı yok"];
    const r = await run(d, [
      { log: "yol=LOCAL", tag: "TurnTiming" },
      { log: "Bulut kullan", absent: true },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(["passed", "failed"]);
    expect(r.steps[1]!.detail).toContain("log has it");
  });
});

describe("reply time", () => {
  it("measures from submit to the reply and checks a limit", async () => {
    const fast = new Phone(CHAT);
    const ok = await run(fast, [{ command: "saat kaç", into: { id: "input" }, timeout: 2000 }, { response_within: 1000 }]);
    expect(ok.steps[0]!.detail).toMatch(/reply in \d\.\d s/);
    expect(ok.steps[1]!.status).toBe("passed");

    const slow = new Phone(CHAT);
    slow.replyAfterMs = 1500;
    const bad = await run(slow, [{ command: "saat kaç", into: { id: "input" }, timeout: 3000 }, { response_within: 1000 }]);
    expect(bad.steps[1]!.status).toBe("failed");
    expect(bad.steps[1]!.detail).toMatch(/reply took 1\.\d s \(limit 1\.0 s\)/);
  });
});

describe("settings, sharing and notifications", () => {
  it("changes a setting, shares text and posts a notification", async () => {
    const d = new Phone(CHAT);
    const r = await run(d, [{ set: { wifi: "off" } }, { share: "yarin gelicemm" }, { notify: { title: "Hatırlatma", text: "Su iç" } }]);
    expect(r.status).toBe("passed");
    expect(d.settings.wifi).toBe("off");
    expect(d.shared).toEqual(["yarin gelicemm"]);
    expect(d.notes).toEqual(["Hatırlatma"]);
  });
});

describe("visual and manual checks", () => {
  it("never pass: the run goes on and the test ends as 'review'", async () => {
    const d = new Phone(CHAT);
    const r = await run(d, [{ visual: "the mascot wears a propeller hat" }, { manual: 'say "Hey asistan"' }, { see: "Mesaj" }]);
    expect(r.status).toBe("review");
    expect(r.steps.map((s) => s.status)).toEqual(["review", "review", "passed"]);
    expect(r.steps[0]!.shot).toBeDefined(); // the screenshot Claude will judge
    expect(r.steps[1]!.shot).toBeUndefined(); // nothing to look at for a manual step

    const plan = parsePlan('uygulama: com.example.shop\n## SO-19\n1. Görsel: maskot pervaneli şapka takıyor\n2. Elle: "Hey asistan" de\n');
    const text = formatPlanReport("p.md", plan, [r], undefined, 1, { shots: new Map([[r.steps[0]!, "reports/x/test-01-step-01.png"]]) });
    expect(text).toContain("1 waiting for review");
    expect(text).toContain("Visual checks for you, Claude (1)");
    expect(text).toContain("the mascot wears a propeller hat → reports/x/test-01-step-01.png");
    expect(text).toContain('- [ ] com.example.shop: say "Hey asistan"');
  });

  it("reads Görsel: / Elle: / Visual: / Manual: lines", () => {
    expect(parseStep("Görsel: maskot göz kırpıyor")).toEqual([{ visual: "maskot göz kırpıyor" }]);
    expect(parseStep("Manual: plug in headphones and listen")).toEqual([{ manual: "plug in headphones and listen" }]);
  });
});

describe("checks found weak by converting a real QA checklist", () => {
  it("a sentence about the reply stays a Jev check even if it names a device feature", async () => {
    const { parseCheck } = await import("../src/plan/parse.js");
    expect(parseCheck("yanıt zamanlayıcı kurulduğunu söylüyor, alarm değil", false)).toEqual([
      { expect: "yanıt zamanlayıcı kurulduğunu söylüyor, alarm değil" },
    ]);
    expect(parseCheck("alarm yok", false)).toEqual([{ device: { alarm: "none" } }]);
    expect(parseCheck("telefon şarj oluyor", false)).toEqual([{ device: { charging: "yes" } }]);
  });

  it("battery facts from dumpsys and ${PIL} in a plan", async () => {
    const { parseBattery } = await import("../src/device/state.js");
    expect(parseBattery("Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  level: 87\n")).toEqual({
      level: 87,
      charging: true,
    });
    const d = new Phone(screen([{ text: "Pilin %87", b: [0, 100, 1080, 200] }]));
    d.settings.charging = "yes";
    d.readDeviceState = async (kind) => (kind === "charging" ? { value: "yes", percent: 87 } : undefined);
    const r = await run(d, [{ see: "%${PIL}" }]);
    expect(r.status).toBe("passed");
  });
});

describe("commands followed by the plan's own checks", () => {
  it("don't judge the reply themselves (a question back can be the expected answer)", () => {
    const plan = parsePlan(
      'uygulama: a.b.c\nkomut alanı: "Mesaj"\n## SO-11\n1. Komut: bu yaz tatilini hatırlat\n2. Kontrol: yanıt saat soruyor\n3. Komut: feneri aç\n',
    );
    const steps = plan.tests[0]!.flow.steps;
    expect(steps[0]).toEqual({ command: "bu yaz tatilini hatırlat", into: "Mesaj", verify: false });
    expect(steps[2]).toEqual({ command: "feneri aç", into: "Mesaj" }); // nothing after it: checked by its own rule
  });
});
