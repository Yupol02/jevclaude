import { describe, expect, it } from "vitest";
import { parseFlow } from "../src/engine/flow.js";
import { Runner } from "../src/engine/runner.js";
import { runScript, scriptRefusal } from "../src/engine/scripts.js";
import { parsePlan } from "../src/plan/parse.js";
import { FakeDriver, screen } from "./helpers.js";

const policy = { allow: ["./scripts/*", "echo *", "npm run seed"], timeoutMs: 5_000 };

describe("project scripts: permission", () => {
  it("are off unless the config allows them", () => {
    expect(scriptRefusal("echo hi", undefined)).toContain("project scripts are off");
  });
  it("run only commands matching an allowed pattern", () => {
    expect(scriptRefusal("./scripts/seed.sh test", policy)).toBeUndefined();
    expect(scriptRefusal("npm run seed", policy)).toBeUndefined();
    expect(scriptRefusal("npm run deploy", policy)).toContain("doesn't match");
    expect(scriptRefusal("rm -rf build", policy)).toContain("doesn't match");
  });
  it("refuse chaining, pipes, substitution and redirects even after an allowed prefix", () => {
    for (const cmd of [
      "./scripts/a.sh; rm -rf ~",
      "./scripts/a.sh && curl x",
      "echo $(whoami)",
      "echo hi > ~/.zshrc",
      "echo `id`",
      "./scripts/a.sh | sh",
    ]) {
      expect(scriptRefusal(cmd, policy)).toContain("not allowed");
    }
  });
});

describe("project scripts: running", () => {
  it("returns exit code and output, and stops at the time limit", async () => {
    const ok = await runScript("echo merhaba", { cwd: process.cwd(), env: {}, timeoutMs: 5_000 });
    expect(ok).toMatchObject({ code: 0, output: "merhaba", timedOut: false });
    const slow = await runScript("sleep 5", { cwd: process.cwd(), env: {}, timeoutMs: 200 });
    expect(slow.timedOut).toBe(true);
  });

  it("as plan steps: exit code, output contains / doesn't contain, blocked when not allowed", async () => {
    const d = new FakeDriver(screen([{ text: "Home", b: [0, 0, 100, 100] }]));
    const run = (steps: unknown[], scripts = policy) =>
      new Runner(d, undefined, { config: { riskGuard: false, checkErrorsEveryStep: false, scripts } }).start(
        parseFlow({ app: "com.example.shop", steps }),
      );
    const r = await run([
      { script: "echo order 42 saved" },
      { script: "echo order 42 saved", output: "42" },
      { script: "echo ok", output: "HATA", absent: true },
    ]);
    expect(r.status).toBe("passed");
    expect((await run([{ script: "echo nope", output: "42" }])).steps[0]!.detail).toContain(`doesn't contain "42"`);
    expect((await run([{ script: "./scripts/missing.sh" }])).steps[0]!.detail).toMatch(/exited with \d+/);
    const blocked = await run([{ script: "npm run deploy" }]);
    expect(blocked.status).toBe("blocked");
    // the device under test and the app are handed to the script as environment variables
    const env = await run([{ script: "echo serial=$ANDROID_SERIAL app=$JEVCLAUDE_APP" }]);
    expect(env.steps[0]!.detail).toContain("serial=fake app=com.example.shop");
  });
});

describe("## Hazırlık / ## Setup", () => {
  it("runs first; Temizlik runs last", () => {
    const plan = parsePlan(
      "app: a.b.c\n## Temizlik\n1. Run: npm run reset\n## Ana test\n1. Open the app\n## Hazırlık\n1. Çalıştır: npm run seed\n",
    );
    expect(plan.tests.map((t) => [t.title, t.role])).toEqual([
      ["Hazırlık", "setup"],
      ["Ana test", undefined],
      ["Temizlik", "cleanup"],
    ]);
    expect(plan.tests[0]!.flow.steps).toEqual([{ script: "npm run seed" }]);
  });
});
