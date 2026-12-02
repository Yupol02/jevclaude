import type { UiElement, UiSnapshot } from "../core/uitree.js";
import type { DeviceReading, DeviceSetKind, StateKind } from "../device/state.js";

export type Platform = "android" | "ios";

/** Everything the runner needs from a device. Android (adb / UiAutomator2) and iOS (WebDriverAgent) implement it. */
export interface Driver {
  readonly platform: Platform;
  /** adb serial or simulator UDID. */
  readonly id: string;
  /** Short description for reports, e.g. "android/uia2 R58M123". */
  readonly name: string;

  snapshot(): Promise<UiSnapshot>;
  tap(x: number, y: number): Promise<void>;
  swipe(x1: number, y1: number, x2: number, y2: number, durationMs?: number): Promise<void>;
  /**
   * Types into the focused field. `target` is the field that was just tapped; drivers that can set a
   * field's text directly (UiAutomator2) use it, because Compose fields don't always report focus.
   * Unicode support depends on the driver (see `unicodeInput`).
   */
  typeText(text: string, target?: UiElement): Promise<void>;
  readonly unicodeInput: boolean;
  /** True when snapshot() is cheap (≈0.2 s), so the runner can afford stability double-checks. */
  readonly fastSnapshot: boolean;
  /** Logical keys: "enter", "back", "home", "tab", "delete", "search", or an Android KEYCODE_* name/number. */
  pressKey(key: string): Promise<void>;
  back(): Promise<void>;
  hideKeyboard(): Promise<void>;
  /** Whether the on-screen keyboard is showing (optional; used to avoid tapping under it). */
  keyboardShown?(): Promise<boolean>;

  launch(app: string): Promise<void>;
  /** Open a URL or deep link, in `app` when given (Android: VIEW intent; iOS: WebDriverAgent /url). */
  openUrl(url: string, app?: string): Promise<void>;
  stop(app: string): Promise<void>;
  /** The app currently in the foreground (package / bundle id), if the driver can tell. */
  foregroundApp(): Promise<string | undefined>;

  /** Mark "now" so crashLogs only reports crashes after this point. */
  markLogs(): Promise<void>;
  /** Crash / ANR descriptions for `app` since the last markLogs(). */
  crashLogs(app: string): Promise<string[]>;

  screenshot(): Promise<Buffer>;
  startRecording?(): Promise<void>;
  /** Stops a recording and saves it to `path`; returns the path or undefined if nothing was recorded. */
  stopRecording?(path: string): Promise<string | undefined>;

  /**
   * Read a device state for a `device:` check (flashlight, call, alarm, …). Undefined when the
   * driver can't tell. `want` is passed for checks that search (notification text).
   */
  readDeviceState?(kind: StateKind, want: string): Promise<DeviceReading | undefined>;
  /**
   * Log lines since the last markLogs(): one tag, one app's process, and/or a minimum level.
   * (Android: logcat; nothing is cleared.)
   */
  readLogs?(opts?: { tag?: string; app?: string; level?: "E" | "W" | "I" | "D" | "V" }): Promise<string>;
  /** Change a device setting (airplane, Wi-Fi, brightness %, …) for a `set:` step. */
  setDeviceState?(kind: DeviceSetKind, value: string): Promise<void>;
  /** Raw values of the settings `set:` can change, and putting them back (returns what was restored). */
  saveSettings?(): Promise<Record<string, string>>;
  restoreSettings?(saved: Record<string, string>): Promise<string[]>;
  /** Share plain text to an app (Android share intent). */
  shareText?(text: string, app?: string): Promise<void>;
  /** Post a test notification. */
  postNotification?(title: string, text: string): Promise<void>;
  /** Between tests: restore a faster connection lost to a USB drop. Returns true if it came back. */
  recover?(): Promise<boolean>;
  /** End an ongoing phone call. */
  endCall?(): Promise<void>;

  close?(): Promise<void>;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
