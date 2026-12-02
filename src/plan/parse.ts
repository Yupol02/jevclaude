/**
 * Test plans: a Markdown / text file Claude Code writes in plain Turkish or English
 * ("CihazdaTestEdilecek.md"), turned into flows by rules — no model call.
 *
 *   uygulama: com.example.app
 *   izin: arama                      (optional, plan-wide: calls, permissions)
 *
 *   ## Fener komutu
 *   1. Uygulamayı aç
 *   2. "Yaz ya da konuş" alanına "feneri aç" yaz ve gönder
 *   3. Kontrol: fener açık
 *   4. Kontrol: asistan feneri açtığını söylüyor
 *
 * Each `##` section is one test. List items are steps; other prose is ignored as notes. A step
 * that matches no rule is an error (with its line number), so the plan is fixed rather than guessed.
 */
import type { DeviceCheck } from "../device/state.js";
import type { Flow, Step } from "../engine/flow.js";
import { FlowSchema } from "../engine/flow.js";
import { fold } from "./fold.js";

export { fold };

export interface PlanTest {
  title: string;
  /** 1-based line of the heading. */
  line: number;
  flow: Flow;
  /** "setup" runs first and, if it fails, the other tests don't run; "cleanup" always runs last. */
  role?: "setup" | "cleanup";
}

export interface Plan {
  app: string;
  platform?: "android" | "ios";
  device?: string;
  tests: PlanTest[];
}

export class PlanError extends Error {}

/** `"npm run seed"` → `npm run seed` (a plan may quote the whole command, or put it in backticks). */
const unquote = (s: string) =>
  s
    .trim()
    .replace(/^["“«](.*)["”»]$/, "$1")
    .trim();

const QUOTE = /["“”«»]([^"“”«»]+)["“”«»]/g;
const quotes = (s: string) => [...s.matchAll(QUOTE)].map((m) => m[1]!.trim()).filter(Boolean);
const withoutQuotes = (s: string) => s.replace(QUOTE, " ").replace(/\s+/g, " ").trim();

const has = (folded: string, re: RegExp) => re.test(folded);

// ---------- checks ----------

const ON = /\b(acik|acildi|aktif|yaniyor|calisiyor|bagli|on|enabled|turned on|connected)\b/;
const OFF = /\b(kapali|kapandi|kapatildi|sonuk|devre disi|bagli degil|baglanti yok|off|disabled|turned off|not connected|disconnected)\b/;
const NOT_SHOWN =
  /\b(gorunmuyor|gorunmemeli|gorunmez|yok|yazmiyor|cikmiyor|not shown|not visible|isn'?t shown|is not shown|doesn'?t (show|appear)|does not (show|appear)|absent|not displayed|gone)\b/;
const SHOWN = /\b(gorunuyor|gorunmeli|gorunur|yaziyor|yazmali|cikiyor|var|shown|visible|appears|is displayed|displays|shows)\b/;

function onOff(f: string): "on" | "off" | undefined {
  if (OFF.test(f)) return "off";
  if (ON.test(f)) return "on";
  return undefined;
}

/** A device-state check, if the sentence is about one. */
function deviceCheck(text: string): DeviceCheck | undefined {
  // Keywords count only outside quotes: `asistan "fener açıldı" diyor` is about the screen, not the torch.
  const f = fold(withoutQuotes(text));
  // A sentence about what the app says or shows is judged on the screen, even if it names a device
  // feature ("yanıt zamanlayıcı kurduğunu söylüyor, alarm değil").
  if (/\b(yanit\w*|cevap\w*|soyluyor|soyler|diyor|der|yaziyor|reply|answer|says|mesaj\w*)\b/.test(f)) return undefined;
  if (has(f, /\b(fener|flas|el feneri|flashlight|torch)/)) {
    const v = onOff(f);
    if (v) return { torch: v };
  }
  // "arama" is also "search" in Turkish: only call words or a call-state verb make it a call check.
  const callWord =
    has(f, /\b(cagri|telefon aramasi|sesli arama|phone call|call)\b/) ||
    has(f, /\barama(si)?\b.*\b(basladi|baslatildi|basliyor|yapiliyor|suruyor|baglandi|bitti|sonlandi|yok)\b/);
  if (callWord && !has(f, /\bsonuc/)) {
    if (has(f, /\b(bitti|sonlandi|kapandi|yok|idle|ended|no call|not (active|started))\b/)) return { call: "idle" };
    return { call: "active" };
  }
  if (has(f, /\balarm/)) {
    const t = text.match(/\b(\d{1,2})[:.](\d{2})\b/);
    if (t) return { alarm: `${t[1]!.padStart(2, "0")}:${t[2]}` };
    if (has(f, /\b(yok|kurulu degil|none|not set|no alarm)\b/)) return { alarm: "none" };
    return { alarm: "set" };
  }
  if (has(f, /\b(muzik|medya|sarki|music|media|song)\b/)) {
    if (has(f, /\b(durdu|calmiyor|duraklatildi|stopped|paused|not playing)\b/)) return { media: "stopped" };
    if (has(f, /\b(caliyor|oynatiliyor|playing)\b/)) return { media: "playing" };
  }
  if (/\b(sessiz(e alin\w*|de|kipte|da)?|silent)\b/.test(f) && !/\bsesli\b/.test(f) && /\b(sessiz\w*|silent)\b/.test(f))
    return { ringer: "silent" };
  if (/\b(titresim\w*|vibrat\w*)\b/.test(f)) return { ringer: "vibrate" };
  if (/\bsarj (olmuyor|edilmiyor)|\bnot charging\b/.test(f)) return { charging: "no" };
  if (/\bsarj (oluyor|ediliyor)|\bcharging\b/.test(f)) return { charging: "yes" };
  if (/\b(zil sesi acik|zil normal|ringer normal|sound on)\b/.test(f)) return { ringer: "normal" };
  const pct = f.match(/%\s*(\d{1,3})|(\d{1,3})\s*%/);
  if (pct && /\b(parlakli[gk]\w*|brightness)\b/.test(f)) return { brightness: `${pct[1] ?? pct[2]}%` };
  if (pct && /\b((medya )?ses\w*|volume)\b/.test(f) && !/\bsesli\b/.test(f)) return { volume: `${pct[1] ?? pct[2]}%` };
  for (const [re, key] of [
    [/\b(wi-?fi|kablosuz)\b/, "wifi"],
    [/\bbluetooth\b/, "bluetooth"],
    [/\b(ucak (modu|kipi)\w*|airplane mode|flight mode)\b/, "airplane"],
    [/\b(mobil veri\w*|mobile data)\b/, "data"],
    [/\b(rahatsiz etme\w*|do not disturb|dnd)\b/, "dnd"],
    [/\b(konum\w*|location)\b/, "location"],
    [/\bnfc\w*/, "nfc"],
  ] as const) {
    if (has(f, re)) {
      const v = onOff(f);
      if (v) return { [key]: v } as DeviceCheck;
    }
  }
  const q = quotes(text);
  if (has(f, /\b(bildirim|notification)/) && q[0]) return { notification: q[0] };
  const pkg = q.find((x) => /^[a-z][\w]*(\.[a-z_][\w]*){2,}$/i.test(x));
  if (pkg && has(f, /\b(on planda|onde|foreground|in front)\b/)) return { app: pkg };
  return undefined;
}

/** `Kontrol: …` → device check, see / not_see for quoted screen text, otherwise a Jev expectation. */
export function parseCheck(text: string, optional: boolean): Step[] {
  const opt = optional ? { optional: true } : {};

  // Project command: `çalıştır ./scripts/x.sh 42` · `… çıktı "OK"` · `… çıktı yok "HATA"` · `run ./x.sh output "OK"`
  const run = text.match(/^\s*(?:çalıştır|calistir|run)\s+(.+)$/i);
  if (run) {
    const m = run[1]!.match(
      /^(.*?)\s+(?:çıktı(?:sı|sında)?|ciktisi|cikti|output)(\s+(?:yok|has no|without|not))?\s+["“«]([^"”»]+)["”»]\s*(?:yok|içeriyor|var|contains)?\s*$/i,
    );
    if (m) {
      const absent = Boolean(m[2]) || /\s(yok)\s*$/i.test(run[1]!);
      return [{ script: unquote(m[1]!), output: m[3]!, ...(absent ? { absent: true } : {}), ...opt }];
    }
    return [{ script: unquote(run[1]!), ...opt }];
  }
  const f0 = fold(withoutQuotes(text));
  const q0 = quotes(text);

  // Logs: `log "TurnTiming" "yol=LOCAL"` · `log TurnTiming "yol=LOCAL"` · `log yok "Bulut kullan"` · `log has no "X"`
  const logLine = text.match(/^\s*(?:log|logcat|logda|log'da)\b\s*([A-Za-z][\w.-]*)?/i);
  if (logLine && q0.length) {
    const absent = /\b(yok|olmamali|dusmez|dusmemeli|gorunmez|has no|never|absent|not)\b/.test(f0);
    const tagWord = logLine[1] && !/^(yok|has|never|has|should|icinde|içinde)$/i.test(logLine[1]) ? logLine[1] : undefined;
    const tag = q0.length >= 2 ? q0[0] : tagWord;
    const needle = q0.length >= 2 ? q0[1]! : q0[0]!;
    return [{ log: needle, ...(tag ? { tag } : {}), ...(absent ? { absent: true } : {}), ...opt }];
  }

  // Reply time: `yanıt 1 sn içinde` · `cevap ≤ 2 sn` · `reply within 1.5 s`
  const resp = f0.match(/\b(yanit|cevap|reply|response)\b.*?(\d+(?:[.,]\d+)?)\s*(ms|sn|saniye|s|sec|seconds?)\b/);
  if (resp) {
    const n = Number(resp[2]!.replace(",", "."));
    return [{ response_within: Math.round(resp[3] === "ms" ? n : n * 1000), ...opt }];
  }

  const dev = deviceCheck(text);
  if (dev) return [{ device: dev, ...opt }];
  const plain = fold(withoutQuotes(text));
  const levelWord = /\b(parlakli[gk]\w*|brightness|(medya )?ses(i|in|ini)?|volume)\b/.test(plain) && !/\bsesli\b/.test(plain);
  if (levelWord && /(%|\d|\b(artti|azaldi|yukseldi|dustu|seviye\w*|level|increased|decreased|higher|lower)\b)/.test(plain)) {
    throw new PlanError(
      `"Kontrol: ${text}": brightness and volume can't be read from the screen. Check them around a command instead (\`Komut: Sesi %10 azalt\` compares the level before and after).`,
    );
  }
  const f = fold(withoutQuotes(text));
  const q = quotes(text);
  const fuzzy = /\b(gibi|benzeri|like|similar|something like)\b/.test(f);
  if (q.length && !fuzzy) {
    if (NOT_SHOWN.test(f)) return q.map((t) => ({ not_see: t, ...opt }));
    // Quoted text with a "shown" verb, or nothing but the quote(s) and "ekranda"/"on screen".
    const rest = f
      .replace(/\b(ekranda|ekranin|sayfada|on (the )?screen|metni|yazisi|text|the)\b/g, "")
      .replace(SHOWN, "")
      .trim();
    if (SHOWN.test(f) || rest === "" || rest === "ve" || rest === "and") return q.map((t) => ({ see: t, ...opt }));
  }
  return [{ expect: text.trim(), ...opt }];
}

// ---------- actions ----------

const SUBMIT = /\b(ve gonder|gonder|enter'?a bas|ve enter|submit|and send|send it|and press enter|press enter)\b/;

/** Strip the verb and filler from a tap target written in prose ("Ayarlar sekmesine dokun"). */
function tapTarget(text: string): string {
  return (
    text
      .replace(
        /(^|\s)(dokun|bas|tikla|tıkla|sec|seç|git|gir|aç|ac|işaretle|isaretle|tap( on)?|click( on)?|press|select|open|go to|navigate to|switch to|check)(?=\s|$)/gi,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.,;:]$/, "")
      .replace(/['’](a|e|ya|ye|na|ne)$/i, "") // "Ayarlar'a" → "Ayarlar"
      // "Rutinler sekmesine" → "Rutinler": the UI noun only says what kind of element it is.
      .replace(/\s+(sekme|menü|menu|buton|düğme|dugme|sayfa|ekran|bölüm|bolum|anahtar|kutu|seçenek|secenek)\S*$/i, "")
      .replace(/\s+(tab|menu|button|page|screen|section|switch|checkbox|option)$/i, "")
      .replace(/^the\s+/i, "")
  );
}

/** Words that name a UI element; with them, "aç"/"open" means "tap it", not "do it". */
const UI_NOUN = /\b(sekme\w*|menu\w*|sayfa\w*|ekran\w*|buton\w*|dugme\w*|tab|page|screen|button|link\w*|bolum\w*|section)\b/;

const SET_ON = /\b(ac|etkinlestir|turn on|enable|switch on)\b/;
const SET_OFF = /\b(kapat|devre disi birak|turn off|disable|switch off)\b/;

/** "Uçak kipini aç", "Wi-Fi'ı kapat", "Parlaklığı %40 yap", "Ekranı kilitle", `"metin"i paylaş`, test notification. */
function settingStep(f: string, q: string[]): Step | undefined {
  if (/\b(paylas|share)\b/.test(f) && q[0]) return { share: q[0] };
  if (/\b(bildirim\w* gonder|test bildirimi|post (a )?(test )?notification|send (a )?(test )?notification)\b/.test(f) && q[0]) {
    return { notify: { title: q[0], text: q[1] ?? q[0] } };
  }
  if (q.length) return undefined; // quoted text belongs to taps, typing and commands
  if (/\b(ekrani kilitle|telefonu kilitle|lock the (screen|phone))\b/.test(f)) return { set: { lock: "on" } };
  if (/\b(ekran kilidini ac|kilidi ac|unlock the (screen|phone)|wake the (screen|phone))\b/.test(f)) return { set: { lock: "off" } };
  const pct = f.match(/%\s*(\d{1,3})|(\d{1,3})\s*%/);
  const absolute = pct && /\b(yap|ayarla|getir|set|make)\b/.test(f);
  if (absolute && /\b(parlakli[gk]\w*|brightness)\b/.test(f)) return { set: { brightness: `${pct![1] ?? pct![2]}%` } };
  if (absolute && /\b((medya )?ses\w*|volume)\b/.test(f) && !/\bsesli\b/.test(f)) return { set: { volume: `${pct![1] ?? pct![2]}%` } };
  const on = SET_ON.test(f);
  const off = SET_OFF.test(f);
  if (on === off) return undefined;
  const v = on ? "on" : "off";
  if (/\b(ucak (modu|kipi)\w*|airplane mode)\b/.test(f)) return { set: { airplane: v } };
  if (/\bwi-?fi\w*/.test(f)) return { set: { wifi: v } };
  if (/\bbluetooth\w*/.test(f)) return { set: { bluetooth: v } };
  if (/\b(mobil veri\w*|mobile data)\b/.test(f)) return { set: { data: v } };
  if (/\b(rahatsiz etme\w*|do not disturb)\b/.test(f)) return { set: { dnd: v } };
  return undefined;
}

const APP_WORD = /\buygulama(yi|ya|nin)?\b|\bthe app\b|\bapp\b/;

/** One plan line (without its list marker) → flow steps. Undefined when no rule matches. */
export function parseStep(raw: string, commandField?: string): Step[] | undefined {
  let text = raw.trim().replace(/^\[[ xX]\]\s*/, "");
  // Trailing modifiers, in any order: "(isteğe bağlı)", "(20 sn içinde)" / "(within 20 s)".
  let optional = false;
  let timeout: number | undefined;
  for (;;) {
    const opt = text.match(/\s*\((isteğe bağlı|istege bagli|opsiyonel|optional)\)\s*$/i);
    const within = text.match(
      /\s*\((\d+(?:[.,]\d+)?)\s*(?:sn|saniye|s|sec|seconds?)\s*(?:içinde|icinde)?\)\s*$|\s*\(within (\d+(?:[.,]\d+)?)\s*(?:s|sec|seconds?)\)\s*$/i,
    );
    if (opt) {
      optional = true;
      text = text.slice(0, opt.index);
    } else if (within) {
      timeout = Math.min(120_000, Math.round(Number((within[1] ?? within[2])!.replace(",", ".")) * 1000));
      text = text.slice(0, within.index);
    } else break;
  }
  const steps = parseBare(text, optional, commandField);
  if (!steps || timeout === undefined) return steps;
  return steps.map((st) => (typeof st === "object" && TIMED.some((k) => k in st) ? ({ ...st, timeout } as Step) : st));
}

const TIMED = ["tap", "type", "see", "not_see", "wait_for", "expect", "device", "command", "goal"];

function parseBare(input: string, optional: boolean, commandField?: string): Step[] | undefined {
  let text = input.trim();
  // "N kez / defa / times": repeat an action ("Geri tuşuna 2 kez bas").
  let times = 1;
  const rep = text.match(/\s*\b(\d{1,2})\s*(kez|defa|kere|times)\b/i);
  if (
    rep &&
    !/^(kontrol|dogrula|doğrula|check|verify|expect|komut|command|söyle|soyle|say|görsel|gorsel|visual|elle|manuel|manual)\b/i.test(text)
  ) {
    times = Math.min(Number(rep[1]), 10);
    text = (text.slice(0, rep.index) + text.slice(rep.index! + rep[0].length)).trim();
  }
  const one = parseOne(text, optional, commandField);
  if (!one || times === 1) return one;
  return Array.from({ length: times }, () => one).flat();
}

function parseOne(text: string, optional: boolean, commandField?: string): Step[] | undefined {
  const opt = optional ? { optional: true } : {};
  const f = fold(text);
  const q = quotes(text);

  const check = text.match(/^(kontrol( et)?|dogrula|doğrula|beklenen|check|verify|expect|assert)\s*:\s*(.+)$/i);
  if (check) return parseCheck(check[3]!, optional);

  // A project command on this computer (allowed in jevclaude.config.yaml): "Çalıştır: npm run seed"
  const run = text.match(/^(çalıştır|calistir|run|script)\s*:\s*(.+)$/i);
  if (run) return [{ script: unquote(run[2]!), ...opt }];

  // Checks only a screenshot can answer go to Claude; things the runner can't do go to a person.
  const review = text.match(/^(görsel|gorsel|visual|ekran görüntüsü|screenshot)\s*:\s*(.+)$/i);
  if (review) return [{ visual: review[2]!.trim() }];
  const manual = text.match(/^(elle|manuel|manual|by hand|insan)\s*:\s*(.+)$/i);
  if (manual) return [{ manual: manual[2]!.trim() }];

  // A goal Jev pursues on its own, without written steps ("Hedef: "Sabah" adlı bir rutin oluştur").
  const goal = text.match(/^(hedef|goal)\s*:\s*(.+)$/i);
  if (goal) return [{ goal: goal[2]!.trim(), ...opt }];

  // A command typed into an assistant app's input ("Komut: Feneri aç").
  const cmd = text.match(/^(komut|command|söyle|soyle|say)\s*:\s*(.+)$/i);
  if (cmd) {
    if (!commandField) throw new PlanError(`"${text}": a command needs \`komut alanı: "<input field>"\` at the top of the plan`);
    return [{ command: cmd[2]!.trim(), into: commandField, ...opt }];
  }

  // App lifecycle
  if (APP_WORD.test(f) && /\b(yeniden baslat|restart|relaunch)\b/.test(f)) return ["stop", "launch"];
  if (APP_WORD.test(f) && /\b(ac|baslat|calistir|open|launch|start)\b/.test(f) && !q.length) return ["stop", "launch"];
  if (APP_WORD.test(f) && /\b(kapat|durdur|close|stop|kill)\b/.test(f) && !q.length) return ["stop"];

  // Calls
  if (/\b(aramayi|cagriyi)\s+(kapat|sonlandir|bitir)|\b(end the call|hang up)\b/.test(f)) return [{ key: "KEYCODE_ENDCALL" }];

  // Device settings the test changes itself (put back after the plan)
  const setting = settingStep(f, q);
  if (setting) return [setting];

  // URL / deep link
  const url = text.match(/\b([a-z][\w+.-]*:\/\/\S+?)(?=["”»]?(\s|$))/i);
  if (url && /\b(ac|git|open|go to|visit)\b/.test(f)) return [{ open: url[1]! }];

  // Waiting
  const until = /\b(gorunene kadar|cikana kadar|gelene kadar|until|wait for)\b/.test(f);
  if (/\b(bekle|wait)\b/.test(f) && until && q[0]) return [{ wait_for: q[0], ...opt }];
  if (/\b(bekle|wait)\b/.test(f) && q[0] && !/\d\s*(sn|saniye|s|ms|seconds?)\b/.test(f)) return [{ wait_for: q[0], ...opt }];
  const secs = f.match(/(\d+(?:[.,]\d+)?)\s*(sn|saniye|seconds?|secs?|s)\b/);
  const ms = f.match(/(\d+)\s*ms\b/);
  if (/\b(bekle|wait)\b/.test(f) && (secs || ms)) {
    const n = ms ? Number(ms[1]) : Math.round(Number(secs![1]!.replace(",", ".")) * 1000);
    return [{ wait: Math.min(n, 60_000) }];
  }

  // Keyboard, navigation, scrolling
  if (/\bklavye(yi)?\b.*\b(kapat|gizle|indir)\b|\b(hide|close|dismiss) the keyboard\b/.test(f)) return ["hide_keyboard"];
  if (/^(geri( don| git| gel)?|geri tusuna bas|go back|press back|back)\b/.test(f)) return ["back"];
  if (/\b(ana ekrana (don|git)|home tusuna bas|go home|press home)\b/.test(f)) return [{ key: "home" }];
  if (/^(enter'?a bas|enter tusuna bas|press enter)\b/.test(f)) return [{ key: "enter" }];
  const dirWord = f.match(/\b(asagi|yukari|sola|saga|down|up|left|right)\b/)?.[1];
  if (dirWord && /\b(kaydir|scroll|swipe)\b/.test(f)) {
    const dir = ({ asagi: "down", yukari: "up", sola: "left", saga: "right" } as Record<string, string>)[dirWord] ?? dirWord;
    // "Scroll down" / "aşağı kaydır" means "show what's below": the finger swipes up. "Swipe up" is literal.
    const literal = /\bswipe\b/.test(f) || dir === "left" || dir === "right";
    const swipe = (literal ? dir : dir === "down" ? "up" : "down") as "up" | "down" | "left" | "right";
    return [{ swipe }];
  }

  // Typing: `"Alan" alanına "metin" yaz [ve gönder]` / `Type "text" into "Field" [and send]`
  if (/\b(yaz|yazin|yaziniz|gir|girin|giriniz|type|enter)\b/.test(f) && q.length) {
    const submit = SUBMIT.test(f);
    const en = text.match(
      /^\s*(type|enter)\s+["“«]([^"”»]+)["”»]\s+(?:into the|into|in the|in)\s+(.+?)(\s+and\s+(send|submit|press enter).*)?$/i,
    );
    if (en) {
      const field = quotes(en[3]!)[0] ?? en[3]!.replace(/[.]$/, "").trim();
      return [{ type: { into: field, text: en[2]!, ...(submit ? { submit } : {}) }, ...opt }];
    }
    if (q.length >= 2) return [{ type: { into: q[0]!, text: q[1]!, ...(submit ? { submit } : {}) }, ...opt }];
    // One quote: the field is described in prose before it ("Mesaj alanına "merhaba" yaz").
    const before = text.slice(0, text.search(/["“«]/)).trim();
    if (before) return [{ type: { into: before, text: q[0]!, ...(submit ? { submit } : {}) }, ...opt }];
  }

  // Conditional tap: `Varsa "Daha sonra"ya dokun` / `If "Not now" is shown, tap it`
  if (/^(varsa|gorunurse|cikarsa|if)\b/.test(f) && q[0]) {
    return [{ if_visible: q[0], then: [{ tap: q[0] }] }]; // label match covers text and description
  }

  // Long press: "Sil"e uzun bas / "X"e basılı tut / Long press "X"
  if (/\b(uzun bas|uzun dokun|basili tut|long[- ]press|press and hold)\b/.test(f)) {
    const target = q[0] ?? tapTarget(text.replace(/\b(uzun|basılı tut|basili tut|long[- ]press|press and hold)\b/gi, ""));
    if (target) return [{ tap: target, long: true, ...opt }];
  }

  // Tapping, opening a tab / menu / page, toggles and checkboxes
  const tapVerb = /\b(dokun|bas|tikla|sec|isaretle|tap|click|press|select|go to|navigate to|switch to|toggle)\b/.test(f);
  const navVerb = /\b(git|gir)\b/.test(f) && !/\b(alan\w*|kutu\w*|field|box)\b/.test(f);
  const openUi =
    /\b(ac|open|kapat|close|check)\b/.test(f) && (q.length > 0 || UI_NOUN.test(f) || /\b(anahtar\w*|switch|checkbox|kutu\w*)\b/.test(f));
  if (tapVerb || navVerb || openUi) {
    const target = q[0] ?? tapTarget(text);
    if (target) return [{ tap: target, ...opt }];
  }
  return undefined;
}

// ---------- the file ----------

const LIST_ITEM = /^\s*(?:\d+[.)]|[-*+•])\s+(.*)$/;
const HEADER = /^\s*(uygulama|app|platform|cihaz|device|izin|izinler|allow|permissions?|komut alan[ıi]|command field)\s*:\s*(.+)$/i;

function permissions(value: string) {
  const f = fold(value);
  return {
    calls: /\b(arama|aramalar|cagri|calls?|phone)\b/.test(f),
    dialogs: /\b(izinler|izin pencereleri|permissions|dialogs)\b/.test(f),
  };
}

export function parsePlan(text: string): Plan {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let app: string | undefined;
  let platform: "android" | "ios" | undefined;
  let device: string | undefined;
  let planPerms = { calls: false, dialogs: false };
  /** Where commands are typed ("komut alanı"). Then lines that aren't steps are commands to the app. */
  let commandField: string | undefined;
  let headings = false;
  const tests: Array<{ title: string; line: number; steps: Step[]; perms: { calls: boolean; dialogs: boolean } }> = [];
  const errors: string[] = [];

  lines.forEach((raw, i) => {
    const line = raw.replace(/\*\*/g, "").replace(/`/g, '"').trimEnd();
    const heading = line.match(/^\s*#{2,4}\s+(.+)$/);
    if (heading) {
      headings = true;
      tests.push({ title: heading[1]!.trim(), line: i + 1, steps: [], perms: { calls: false, dialogs: false } });
      return;
    }
    const header = line.match(HEADER);
    if (header && !LIST_ITEM.test(line)) {
      const key = fold(header[1]!);
      const value = header[2]!.trim().replace(/^["“]|["”]$/g, "");
      if (key === "uygulama" || key === "app") app = value;
      else if (key === "platform") platform = /ios/i.test(value) ? "ios" : "android";
      else if (key === "cihaz" || key === "device") device = value;
      else if (key.startsWith("komut") || key === "command field") commandField = value;
      else {
        const p = permissions(value);
        const current = tests.at(-1);
        if (current) current.perms = { calls: current.perms.calls || p.calls, dialogs: current.perms.dialogs || p.dialogs };
        else planPerms = { calls: planPerms.calls || p.calls, dialogs: planPerms.dialogs || p.dialogs };
      }
      return;
    }
    // "Komut: …" / "Kontrol: …" lines are steps even without a list marker; other prose is notes.
    const item =
      line.match(LIST_ITEM) ??
      line.match(
        /^\s*((?:komut|command|söyle|soyle|say|hedef|goal|görsel|gorsel|visual|elle|manuel|manual|çalıştır|calistir|run|kontrol(?: et)?|doğrula|dogrula|check|verify)\s*:.+)$/i,
      );
    if (!item) return; // prose, titles and blank lines are notes
    const current = tests.at(-1);
    if (!current) {
      tests.push({ title: "Test", line: i + 1, steps: [], perms: { calls: false, dialogs: false } });
    }
    const text = item[1]!.trim();
    let steps: Step[] | undefined;
    try {
      steps = parseStep(text, commandField);
    } catch (e) {
      errors.push(`line ${i + 1}: ${(e as Error).message}`);
      return;
    }
    if (!steps) {
      errors.push(
        `line ${i + 1}: can't read "${text}"${commandField ? " (to say it to the assistant, write `Komut: …`; for work on the screen, write the steps)" : ""}`,
      );
      return;
    }
    const isCommand = steps.some((st) => typeof st === "object" && ("command" in st || "goal" in st));
    if (isCommand && !headings) {
      // A plain list of commands: each is its own test, so one failure doesn't skip the rest.
      const last = tests.at(-1)!;
      if (last.steps.length === 0 && last.title === "Test") tests.pop();
      const title = text.replace(/^(komut|command|söyle|soyle|say|hedef|goal)\s*:\s*/i, "");
      tests.push({ title, line: i + 1, steps: ["launch", ...steps], perms: { calls: false, dialogs: false } });
    } else {
      tests.at(-1)!.steps.push(...steps);
    }
  });

  if (!app) errors.unshift('missing "uygulama: <package>" (or "app: <package>") at the top');
  const empty = tests.filter((t) => t.steps.length === 0);
  for (const t of empty) errors.push(`line ${t.line}: test "${t.title}" has no steps`);
  if (tests.length === 0) errors.push("no tests: add a `## Test name` heading followed by numbered steps");
  if (errors.length) throw new PlanError(`Test plan has problems:\n- ${errors.join("\n- ")}\n\n${PLAN_HINT}`);
  // A command followed by the plan's own checks (before the next action) leaves judging to them.
  for (const t of tests) {
    t.steps.forEach((st, i) => {
      if (typeof st !== "object" || !("command" in st)) return;
      const next = t.steps
        .slice(i + 1)
        .find((n) => !(typeof n === "object" && ("response_within" in n || "visual" in n || "manual" in n || "log" in n)));
      if (
        next &&
        typeof next === "object" &&
        ("expect" in next || "see" in next || "not_see" in next || "device" in next || "wait_for" in next)
      ) {
        (st as { verify?: boolean }).verify = false;
      }
    });
  }
  // Cleanup sections ("## Temizlik" / "## Cleanup") always run last, after every other test.
  const roleOf = (title: string): "setup" | "cleanup" | undefined =>
    /^(haz[ıi]rl[ıi]k|setup|set up|before|[öo]nce)\b/i.test(title)
      ? "setup"
      : /^(temizlik|cleanup|clean up|teardown|sonras[ıi])\b/i.test(title)
        ? "cleanup"
        : undefined;
  const order = (t: { title: string }) => {
    const role = roleOf(t.title);
    return role === "setup" ? 0 : role === "cleanup" ? 2 : 1;
  };
  tests.sort((a, b) => order(a) - order(b));

  return {
    app: app!,
    ...(platform ? { platform } : {}),
    ...(device ? { device } : {}),
    tests: tests.map((t) => {
      const calls = planPerms.calls || t.perms.calls;
      const dialogs = planPerms.dialogs || t.perms.dialogs;
      const flow = FlowSchema.parse({
        name: t.title,
        app: app!,
        ...(platform ? { platform } : {}),
        calls: calls ? "allow" : "block",
        permissions: dialogs ? "allow" : "stop",
        steps: t.steps,
      });
      const role = roleOf(t.title);
      return { title: t.title, line: t.line, flow, ...(role ? { role } : {}) };
    }),
  };
}

export const PLAN_HINT = `Step forms (Turkish or English, quotes for exact texts):
  Uygulamayı aç | Uygulamayı kapat | Geri dön | Klavyeyi kapat | Aşağı kaydır | 2 saniye bekle | "Tamam" görünene kadar bekle
  "Ayarlar" sekmesine dokun | Varsa "Daha sonra"ya dokun | "Mesaj" alanına "merhaba" yaz ve gönder | Aramayı kapat
  Kontrol: fener açık | Kontrol: arama başladı | Kontrol: alarm 07:00 | Kontrol: müzik çalıyor | Kontrol: Wi-Fi kapalı
  Kontrol: bildirim "Hatırlatma" | Kontrol: "Kaydedildi" görünüyor | Kontrol: "Hata" görünmüyor | Kontrol: <any sentence, judged by Jev>
  Modifiers at the end of a step: (isteğe bağlı) · (20 sn içinde) · "2 kez" repeats it · "uzun bas" long-presses
Assistant apps: \`komut alanı: "<input field>"\` at the top, then \`Komut: Feneri aç\` lines: typed there, result checked
  (flashlight, media, brightness/volume up or down, otherwise the reply). "## Temizlik" / "## Cleanup" runs last.`;
