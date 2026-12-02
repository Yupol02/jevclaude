import { describe, expect, it } from "vitest";
import { parseFlow } from "../src/engine/flow.js";
import { Runner } from "../src/engine/runner.js";
import type { JevQuestion } from "../src/jev/client.js";
import { parsePlan } from "../src/plan/parse.js";
import { FakeDriver, FakeJev, pick, screen, yes } from "./helpers.js";

const HOME = screen([
  { text: "Sohbet", clickable: true, b: [0, 2000, 270, 2100] },
  { text: "Rutinler", clickable: true, b: [270, 2000, 540, 2100] },
]);
const ROUTINES = screen([
  { text: "Rutinler", b: [0, 100, 1080, 200] },
  { text: "Yeni rutin", clickable: true, b: [0, 300, 1080, 400] },
]);
const FORM = screen([
  { text: "", desc: "Rutin adı", id: "name", cls: "EditText", clickable: true, b: [0, 300, 1080, 400] },
  { text: "Kaydet", clickable: true, b: [0, 600, 1080, 700] },
]);
const SAVED = screen([
  { text: "Rutinler", b: [0, 100, 1080, 200] },
  { text: "Sabah", clickable: true, b: [0, 300, 1080, 400] },
]);

/** Jev that does what a sensible model would: pick the option whose label mentions `want`. */
function sensibleJev(d: FakeDriver) {
  return new FakeJev((q, req) => {
    const screenText = JSON.stringify(req.state);
    if (q === "done") return yes(d.current === SAVED && screenText.includes("Sabah") ? 0.95 : 0.05);
    if (q === "risk") return yes(0.02);
    const options = Object.entries((req.questions.next as JevQuestion).criteria as Record<string, string>);
    const want = d.current === HOME ? "Rutinler" : d.current === ROUTINES ? "Yeni rutin" : d.typed.length ? "Kaydet" : 'type "Sabah"';
    if (d.current === SAVED) return pick("none");
    return pick(options.find(([, label]) => label.includes(want))![0]);
  });
}

describe("goal mode (experimental)", () => {
  it("reaches a goal through tabs, a form and save, one Jev call per screen", async () => {
    const d = new FakeDriver(HOME);
    d.onTap = (_x, y, dd) => {
      if (dd.current === HOME && y > 1900) dd.current = ROUTINES;
      else if (dd.current === ROUTINES) dd.current = FORM;
      else if (dd.current === FORM && y > 500 && dd.typed.includes("Sabah")) dd.current = SAVED;
    };
    const jev = sensibleJev(d);
    const r = await new Runner(d, jev, { config: { checkErrorsEveryStep: false } }).start(
      parseFlow({ app: "com.example.shop", steps: [{ goal: 'Create a routine named "Sabah"' }] }),
    );
    expect(r.status).toBe("passed");
    expect(d.typed).toEqual(["Sabah"]);
    expect(r.steps[0]!.detail).toMatch(/goal reached after 4 action\(s\)/);
  });

  it("stops instead of looping when nothing it tries changes the screen", async () => {
    const d = new FakeDriver(HOME); // taps change nothing
    const jev = new FakeJev((q, req) => {
      if (q === "done" || q === "risk") return yes(0.05);
      return pick(Object.keys((req.questions.next as JevQuestion).criteria as object)[0]!);
    });
    const r = await new Runner(d, jev, { config: { checkErrorsEveryStep: false } }).start(
      parseFlow({ app: "com.example.shop", steps: [{ goal: "Open the settings", max_steps: 4 }] }),
    );
    // every action on the screen was tried without effect: it stops and hands the decision back
    expect(r.status).toBe("uncertain");
    expect(r.steps[0]!.detail).toMatch(/^stuck/);
    // an action that changed nothing isn't offered again on the same screen
    expect(new Set(d.taps.map(([x, y]) => `${x},${y}`)).size).toBe(d.taps.length);
  });

  it("plans read Hedef: / Goal: lines", () => {
    const plan = parsePlan('uygulama: a.b.c\nHedef: "Sabah" adlı bir rutin oluştur\nGoal: open the settings\n');
    expect(plan.tests.map((t) => t.flow.steps)).toEqual([
      ["launch", { goal: '"Sabah" adlı bir rutin oluştur' }],
      ["launch", { goal: "open the settings" }],
    ]);
  });
});
