import { describe, expect, it } from "vitest";
import { commandCheck } from "../src/engine/command.js";

describe("what a command should change", () => {
  it.each([
    ["Ekran parlaklığını %10 arttır", { kind: "level", level: "brightness", direction: "up" }],
    ["Ekran parlaklığını %10 azalt", { kind: "level", level: "brightness", direction: "down" }],
    ["medya sesini %10 azalt", { kind: "level", level: "volume", direction: "down" }],
    ["Turn the volume up", { kind: "level", level: "volume", direction: "up" }],
    ["Feneri aç", { kind: "state", check: { torch: "on" } }],
    ["Feneri kapat", { kind: "state", check: { torch: "off" } }],
    ["Müslüm Gürsesten Affet şarkısını çal", { kind: "state", check: { media: "playing" } }],
    ["Şarkıyı durdur", { kind: "state", check: { media: "stopped" } }],
    ["Wi-Fi'ı kapat", { kind: "state", check: { wifi: "off" } }],
    ["Yarın 7'de alarm kur", { kind: "state", check: { alarm: "set" } }],
    ["sessize al", { kind: "state", check: { ringer: "silent" } }],
    ["telefonu titreşime al", { kind: "state", check: { ringer: "vibrate" } }],
    ["rahatsız etmeyi aç", { kind: "state", check: { dnd: "on" } }],
    ["insan mısın", { kind: "reply" }],
    ["Bana bir fıkra anlat", { kind: "reply" }],
  ])("%s", (text, expected) => {
    expect(commandCheck(text)).toEqual(expected);
  });
});

import type { DeviceReading, StateKind } from "../src/device/state.js";
import { parseFlow } from "../src/engine/flow.js";
import { Runner } from "../src/engine/runner.js";
import { FakeDriver, screen } from "./helpers.js";

/** An assistant: typing a command changes the device state the way `effect` says. */
class Assistant extends FakeDriver {
  state: Record<string, string> = { brightness: "100", torch: "off", call: "idle" };
  effect: (text: string, s: Record<string, string>) => void = () => {};
  async readDeviceState(kind: StateKind): Promise<DeviceReading | undefined> {
    return kind in this.state ? { value: this.state[kind]! } : undefined;
  }
  override async typeText(t: string) {
    await super.typeText(t);
    this.effect(t, this.state);
  }
}

const CHAT = screen([{ text: "", desc: "Mesaj", id: "input", cls: "EditText", clickable: true, b: [0, 2000, 1080, 2100] }]);
const run = (d: FakeDriver, command: string) =>
  new Runner(d, undefined, { config: { riskGuard: false, checkErrorsEveryStep: false, deviceTimeoutMs: 300 } }).start(
    parseFlow({ app: "com.example.shop", steps: [{ command, into: { id: "input" }, timeout: 1200 }] }),
  );

// Each command waits out its reply window; two commands per test run close to vitest's 5 s default.
describe("command step", { timeout: 20_000 }, () => {
  it("compares a level before and after the command", async () => {
    const up = new Assistant(CHAT);
    up.effect = (_t, s) => {
      s.brightness = "125";
    };
    const ok = await run(up, "Parlaklığı artır");
    expect(ok.status).toBe("passed");
    expect(ok.steps[0]!.detail).toBe("brightness 100 → 125");

    const wrong = new Assistant(CHAT);
    wrong.effect = (_t, s) => {
      s.brightness = "125"; // asked to lower, it raised it
    };
    const bad = await run(wrong, "Parlaklığı azalt");
    expect(bad.status).toBe("failed");
    expect(bad.steps[0]!.detail).toBe("expected brightness down, it went the other way: 100 → 125");
  });

  it("says when a state was already true before the command", async () => {
    const d = new Assistant(CHAT);
    const r = await run(d, "Feneri kapat");
    expect(r.status).toBe("passed");
    expect(r.steps[0]!.detail).toContain("already like this before the command");
  });
});
