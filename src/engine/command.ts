/**
 * Commands for assistant-style apps ("Feneri aç", "Ekran parlaklığını %10 arttır"): what result
 * should be checked after the command is sent. Pure rules, no model.
 */
import type { DeviceCheck } from "../device/state.js";
import { fold } from "../plan/fold.js";

export type CommandCheck =
  | { kind: "state"; check: DeviceCheck }
  /** A numeric level that must move in this direction (compared with the value before the command). */
  | { kind: "level"; level: "brightness" | "volume"; direction: "up" | "down" }
  /** Nothing readable on the device: Jev checks that the reply says it was done. */
  | { kind: "reply" }
  /** The plan checks the result itself. */
  | { kind: "none" };

const UP = /\b(arttir|artir|yukselt|ac|ac[ia]|increase|raise|turn up|up)\b/;
const DOWN = /\b(azalt|dusur|kis|kapat|decrease|lower|turn down|down|mute)\b/;
const ON = /\b(ac|yak|calistir|turn on|on|enable)\b/;
const OFF = /\b(kapat|sondur|kapa|turn off|off|disable)\b/;

export function commandCheck(text: string): CommandCheck {
  const f = fold(text);
  if (/\bparlaklig|\bparlaklik|\bbrightness\b/.test(f)) {
    if (DOWN.test(f)) return { kind: "level", level: "brightness", direction: "down" };
    if (UP.test(f)) return { kind: "level", level: "brightness", direction: "up" };
  }
  if (/\b(medya )?ses(i|ini)?\b|\bvolume\b/.test(f) && !/\bsesli\b/.test(f)) {
    if (DOWN.test(f)) return { kind: "level", level: "volume", direction: "down" };
    if (UP.test(f)) return { kind: "level", level: "volume", direction: "up" };
  }
  if (/\b(fener|flas|flashlight|torch)/.test(f)) {
    if (OFF.test(f)) return { kind: "state", check: { torch: "off" } };
    if (ON.test(f)) return { kind: "state", check: { torch: "on" } };
  }
  if (/\b(sarki|muzik|parca|song|music|track)/.test(f) || /\b(cal|play)\b/.test(f)) {
    if (/\b(durdur|duraklat|kapat|stop|pause)\b/.test(f)) return { kind: "state", check: { media: "stopped" } };
    if (/\b(cal|oynat|play)\b/.test(f)) return { kind: "state", check: { media: "playing" } };
  }
  if (/\bsessiz\w*\b/.test(f) && !/\bsessizden cik|sessizi kapat\b/.test(f)) return { kind: "state", check: { ringer: "silent" } };
  if (/\btitresim\w*/.test(f)) return { kind: "state", check: { ringer: "vibrate" } };
  if (/\b(sessizden cik|sessizi kapat|zil sesini ac|sesi geri ac)\b/.test(f)) return { kind: "state", check: { ringer: "normal" } };
  for (const [re, key] of [
    [/\b(wi-?fi|kablosuz)\b/, "wifi"],
    [/\bbluetooth\b/, "bluetooth"],
    [/\b(ucak modu|ucak kipi|airplane mode)\b/, "airplane"],
    [/\b(rahatsiz etme\w*|do not disturb)\b/, "dnd"],
    [/\b(mobil veri\w*|mobile data)\b/, "data"],
    [/\bkonum\w*\b|\blocation\b/, "location"],
    [/\bnfc\w*/, "nfc"],
  ] as const) {
    if (re.test(f)) {
      if (OFF.test(f)) return { kind: "state", check: { [key]: "off" } as DeviceCheck };
      if (ON.test(f)) return { kind: "state", check: { [key]: "on" } as DeviceCheck };
    }
  }
  if (/\balarm/.test(f) && /\b(kur|ayarla|set)\b/.test(f)) return { kind: "state", check: { alarm: "set" } };
  return { kind: "reply" };
}

export function describeCommandCheck(c: CommandCheck): string {
  if (c.kind === "level") return `${c.level} ${c.direction}`;
  if (c.kind === "state") return Object.entries(c.check).map(([k, v]) => `${k} ${v}`)[0]!;
  if (c.kind === "none") return "the plan's own checks";
  return "reply says it was done";
}
