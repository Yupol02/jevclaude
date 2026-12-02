/**
 * Project scripts: commands a plan may run on the computer (not the phone) to prepare test data or
 * check what the screen can't show (a database row, an API call, a file). Off unless the project's
 * jevclaude.config.yaml lists allowed command patterns — a plan file must never be able to run
 * arbitrary commands on its own.
 */
import { spawn } from "node:child_process";

export interface ScriptPolicy {
  /** Allowed commands; `*` matches anything ("./scripts/*", "npm run seed:*"). */
  allow: string[];
  timeoutMs: number;
}

/** Shell syntax that would let an allowed prefix run something else (chaining, pipes, substitution, redirects). */
const CONTROL = /[;&|`<>\n]|\$\(/;

/** Why `cmd` may not run under `policy`, or undefined when it may. */
export function scriptRefusal(cmd: string, policy: ScriptPolicy | undefined): string | undefined {
  if (!policy || policy.allow.length === 0) {
    return 'project scripts are off: allow them in jevclaude.config.yaml (scripts: { allow: ["./scripts/*"] })';
  }
  if (CONTROL.test(cmd))
    return "chaining, pipes, substitution and redirects are not allowed in a plan's command; put them in a script file";
  const ok = policy.allow.some((p) => globToRegExp(p).test(cmd.trim()));
  return ok ? undefined : `"${cmd}" doesn't match any allowed pattern (${policy.allow.join(", ")})`;
}

export function globToRegExp(pattern: string): RegExp {
  const esc = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${esc}$`);
}

export interface ScriptResult {
  code: number;
  /** stdout + stderr, trimmed to the last 4 KB. */
  output: string;
  ms: number;
  timedOut: boolean;
}

/** Run one command with `sh -c` in `cwd`; never throws. */
export function runScript(cmd: string, opts: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<ScriptResult> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", cmd], { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
    let out = "";
    const add = (b: Buffer) => {
      out = (out + b.toString("utf8")).slice(-4096);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    const done = (code: number) => {
      clearTimeout(timer);
      resolve({ code, output: out.trim(), ms: Math.round(performance.now() - t0), timedOut });
    };
    child.on("close", (code) => done(code ?? -1));
    child.on("error", (e) => {
      out += String(e.message);
      done(-1);
    });
  });
}
