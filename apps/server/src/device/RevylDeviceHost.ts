/**
 * Alpha: Revyl cloud devices on an agent-device daemon per session, with the panel served from
 * Revyl's WHEP stream. Persistent Revyl Macs (Revyl screen actions) and the organization's web apps
 * (cloud browsers on Revyl's device proxy) have no agent-device target, so agents drive them by `act`.
 */
import {
  DeviceActionUnavailableError,
  DeviceBootError,
  type DeviceHostSummary,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type DeviceScreenAction,
  type MobileDevicePlatform,
  type RevylDeviceHostConfig,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { truncate } from "@t3tools/shared/String";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { AGENT_DEVICE_VERSION } from "./DeviceToolchain.ts";
import * as RevylOAuth from "./RevylOAuth.ts";
import type { AgentDeviceCli } from "./SimlockDeviceHost.ts";

const REVYL_API = "https://backend.revyl.ai";
const PLUGIN = "@agent-device/revyl";
const REQUEST_TIMEOUT = Duration.seconds(15);
/** An agent's input waits for Revyl to find a described target and for the screen to settle. */
const AGENT_ACTION_TIMEOUT = Duration.seconds(60);
// The plugin waits up to four minutes for Revyl to report the device connected.
const OPEN_TIMEOUT = Duration.minutes(5);
const COMMAND_TIMEOUT = Duration.minutes(2);
const LONG_PRESS_MS = 500;
// A late WHEP viewer of a static Android screen receives no frame until the publisher sends one.
const ANDROID_FRAME_REFRESH_DELAYS = [Duration.seconds(1), Duration.seconds(4)];

const API_PATH = "/vendor/serve-sim/api";
const SCREENSHOT_PATH = "/vendor/serve-sim/api/screenshot";
const INPUT_PATH = "/vendor/serve-sim/helper/ws";
const STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.(avcc|mjpeg)$/;
const WEBRTC_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/webrtc\/(offer|close)$/;

const IOS_MSG_TOUCH = 0x03;
const IOS_MSG_BUTTON = 0x04;
const IOS_MSG_KEY = 0x06;
const IOS_MSG_ORIENTATION = 0x07;
const IOS_TAG_SCREEN_CONFIG = 0x82;
const IOS_TAG_INPUT_ADMITTED = 0x83;

const MAC_CATALOG_ID = "revyl:macos";
const MAC_START_ATTEMPTS = 8;
const MAC_START_RETRY = Duration.seconds(15);
const MAC_POLL = Duration.seconds(3);
/** Revyl has taken over 15 minutes to start a stopped Mac again. */
const MAC_START_TIMEOUT = Duration.minutes(20);
const MAC_IDLE_CHECK = Duration.minutes(1);
const WEB_CATALOG_PREFIX = "revyl:web:";
const WEB_POLL = Duration.seconds(2);
const LIVE_SESSION_STATES = new Set(["queued", "starting", "running"]);
/** agent-device holds a cloud device for 5 minutes past its last command; this keeps a watched one. */
const LEASE_HEARTBEAT = Duration.minutes(1);

const IceServer = Schema.Struct({
  urls: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  username: Schema.optionalKey(Schema.String),
  credential: Schema.optionalKey(Schema.String),
});
const decodeWorkerConnection = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.String,
    whep_url: Schema.NullOr(Schema.String),
    ice_servers: Schema.optional(Schema.NullOr(Schema.Array(IceServer))),
  }),
);
const PersistentComputer = Schema.Struct({
  computer_id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  run_session_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const MAC_CREATED = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

/** A Mac's own name, else when it was created, so the panel never lists a bare computer id. */
const macName = (computer: typeof PersistentComputer.Type) => {
  if (computer.name) return computer.name;
  return Option.match(Option.flatMap(Option.fromNullishOr(computer.created_at), DateTime.make), {
    onNone: () => `Revyl Mac ${computer.computer_id.slice(0, 8)}`,
    onSome: (created) =>
      `Revyl Mac from ${MAC_CREATED.format(DateTime.toEpochMillis(created))} UTC`,
  });
};
const decodePersistentComputers = Schema.decodeUnknownEffect(
  Schema.Struct({ computers: Schema.Array(PersistentComputer) }),
);
const decodeComputer = Schema.decodeUnknownEffect(
  Schema.Struct({ persistent: Schema.optional(Schema.NullOr(PersistentComputer)) }),
);
const decodeScreenFeed = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.optional(Schema.NullOr(Schema.String)),
    error_message: Schema.optional(Schema.NullOr(Schema.String)),
    workflow_run_id: Schema.optional(Schema.NullOr(Schema.String)),
    whep_url: Schema.optional(Schema.NullOr(Schema.String)),
    screen_width: Schema.optional(Schema.NullOr(Schema.Number)),
    screen_height: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);
const decodeWebApps = Schema.decodeUnknownEffect(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) }),
);
const decodeStartedDevice = Schema.decodeUnknownEffect(
  Schema.Struct({
    session_id: Schema.NullOr(Schema.String),
    workflow_run_id: Schema.NullOr(Schema.String),
    error: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeViewerIceServers = Schema.decodeUnknownEffect(
  Schema.Struct({ ice_servers: Schema.Array(IceServer) }),
);
const decodeScreenshot = Schema.decodeUnknownEffect(Schema.Struct({ png: Schema.String }));
const decodeApiError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ detail: Schema.String })),
);
const decodeHealth = Schema.decodeUnknownEffect(
  Schema.Struct({
    screen_width: Schema.Number,
    screen_height: Schema.Number,
    supports_precise_orientation: Schema.optional(Schema.Boolean),
  }),
);
const decodeDaemonInfo = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ httpPort: Schema.Int, token: Schema.String })),
);
const decodeOpened = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ device: Schema.String }) })),
);
const decodeCliFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ message: Schema.String, hint: Schema.optional(Schema.String) }),
    }),
  ),
);
const decodeOffer = Schema.decodeUnknownEffect(
  Schema.Struct({ sdp: Schema.String, sessionId: Schema.String }),
);
const decodeClose = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));
const decodeTouch = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["begin", "move", "end"]),
      x: Schema.Finite,
      y: Schema.Finite,
    }),
  ),
);
const decodeButton = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ button: Schema.String })),
);
const decodeKey = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literals(["down", "up"]), usage: Schema.Int }),
  ),
);
const Orientation = Schema.Literals([
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
]);
type Orientation = typeof Orientation.Type;
const decodeOrientation = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ orientation: Orientation })),
);

interface Screen {
  readonly width: number;
  readonly height: number;
}

interface PanelScreen extends Screen {
  readonly orientation: Orientation;
}

interface Lease {
  /** Revyl's workflow run id, which is also the device id T3 lists. */
  readonly runId: string;
  readonly platform: MobileDevicePlatform;
  readonly session: string;
  /** agent-device state of the lease's own daemon. */
  readonly dir: string;
  readonly installDirectory: string;
  readonly daemon: DeviceHost.AgentDaemonEndpoint;
  /** The key the session was started with; ending it must not depend on reading the secret again. */
  readonly apiKey: string;
  /** Changes when the panel rotates the device. */
  screen: PanelScreen;
  /** Without it, Revyl rotates to portrait and one landscape only. */
  readonly preciseOrientation: boolean;
  readonly whepUrl: string;
  readonly iceServers: ReadonlyArray<typeof IceServer.Type>;
  /** Open WebRTC views, by the client's session id, to their WHEP resource. */
  readonly views: Map<string, string>;
}

/** A persistent Revyl Mac this server started or attached to, while it runs. */
interface Mac {
  /** The computer's id, which stays the same across starts and is the device id T3 lists. */
  readonly computerId: string;
  readonly platform: "macos";
  /** The API key it opened with, or null when it opened signed in with Revyl. */
  readonly credential: string | null;
  readonly screen: PanelScreen;
  /** Read after each start: a start opens a new run session with a new stream. */
  readonly whepUrl: string;
  readonly iceServers: ReadonlyArray<typeof IceServer.Type>;
  readonly views: Map<string, string>;
  /** When someone last opened its screen or sent it input. */
  activeAt: number;
}

/** A cloud browser Revyl opened on one of the organization's web apps, while it runs. */
interface WebSession {
  /** The web app's catalog id, which T3 lists, so each app has one browser at a time. */
  readonly deviceId: string;
  /** Revyl's device session, which stopping ends. */
  readonly sessionId: string;
  /** Revyl's workflow run, whose device proxy takes the browser's input. */
  readonly runId: string;
  readonly platform: "web";
  readonly apiKey: string;
  /** The page's viewport, in the CSS pixels its input uses. */
  readonly screen: PanelScreen;
  readonly whepUrl: string;
  readonly iceServers: ReadonlyArray<typeof IceServer.Type>;
  readonly views: Map<string, string>;
}

/** A Revyl screen action: a click, drag, key chord, or typed text, in the Mac's screen pixels. */
export type MacScreenAction =
  | {
      readonly action: "click";
      readonly x: number;
      readonly y: number;
      readonly button?: "right";
    }
  | {
      readonly action: "drag";
      readonly start_x: number;
      readonly start_y: number;
      readonly end_x: number;
      readonly end_y: number;
    }
  | { readonly action: "key"; readonly keys: string }
  | { readonly action: "type"; readonly text: string };

type PanelInput =
  | { readonly kind: "act"; readonly action: string; readonly body?: unknown }
  | { readonly kind: "touch"; readonly gesture: ReturnType<typeof touchAction> }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "rotate"; readonly orientation: Orientation };

interface TouchPoint {
  readonly x: number;
  readonly y: number;
}

/** The device-proxy action one panel touch becomes, in the device's own screen units. */
export const touchAction = (start: TouchPoint, end: TouchPoint, heldMs: number, screen: Screen) => {
  const at = (point: TouchPoint) => ({
    x: Math.round(Math.min(Math.max(point.x, 0), 1) * screen.width),
    y: Math.round(Math.min(Math.max(point.y, 0), 1) * screen.height),
  });
  const from = at(start);
  const to = at(end);
  if (Math.hypot(to.x - from.x, to.y - from.y) > Math.max(screen.width, screen.height) * 0.02) {
    return {
      action: "drag",
      body: { start_x: from.x, start_y: from.y, end_x: to.x, end_y: to.y },
    } as const;
  }
  return heldMs >= LONG_PRESS_MS
    ? ({ action: "longpress", body: { ...from, duration_ms: Math.round(heldMs) } } as const)
    : ({ action: "tap", body: from } as const);
};

/** A panel touch on a Mac: a click, a right click for a long press, or a drag. */
export const macTouchAction = (
  start: TouchPoint,
  end: TouchPoint,
  heldMs: number,
  screen: Screen,
): MacScreenAction => {
  const gesture = touchAction(start, end, heldMs, screen);
  switch (gesture.action) {
    case "drag":
      return { action: "drag", ...gesture.body };
    case "longpress":
      return { action: "click", x: gesture.body.x, y: gesture.body.y, button: "right" };
    case "tap":
      return { action: "click", ...gesture.body };
  }
};

const BUTTON_ACTIONS: Readonly<Record<string, string>> = { home: "go_home", back: "back" };

const HID_SHIFT = new Set([0xe1, 0xe5]);
/** Control, Option, and Command, whose shortcuts type nothing on the device. */
const HID_SHORTCUT = new Set([0xe0, 0xe2, 0xe3, 0xe4, 0xe6, 0xe7]);
const HID_KEYS: Readonly<Record<number, "ENTER" | "BACKSPACE">> = {
  0x28: "ENTER",
  0x58: "ENTER",
  0x2a: "BACKSPACE",
};
type HidKey = readonly [usage: number, keys: readonly [plain: string, shifted: string]];
const HID_TEXT = new Map<number, readonly [string, string]>([
  ...Array.from("abcdefghijklmnopqrstuvwxyz", (letter, index): HidKey => [
    0x04 + index,
    [letter, letter.toUpperCase()],
  ]),
  ...Array.from("1234567890", (digit, index): HidKey => [
    0x1e + index,
    [digit, "!@#$%^&*()"[index]!],
  ]),
  [0x2c, [" ", " "]],
  [0x2d, ["-", "_"]],
  [0x2e, ["=", "+"]],
  [0x2f, ["[", "{"]],
  [0x30, ["]", "}"]],
  [0x31, ["\\", "|"]],
  [0x33, [";", ":"]],
  [0x34, ["'", '"']],
  [0x35, ["`", "~"]],
  [0x36, [",", "<"]],
  [0x37, [".", ">"]],
  [0x38, ["/", "?"]],
]);

/** The text a key types on a US layout, or null for a key that types nothing. */
const hidText = (usage: number, shifted: boolean) => HID_TEXT.get(usage)?.[shifted ? 1 : 0] ?? null;

const MAC_MODIFIERS: Readonly<Record<number, "ctrl" | "shift" | "alt" | "cmd">> = {
  0xe0: "ctrl",
  0xe1: "shift",
  0xe2: "alt",
  0xe3: "cmd",
  0xe4: "ctrl",
  0xe5: "shift",
  0xe6: "alt",
  0xe7: "cmd",
};
const MAC_NAMED_KEYS = new Map<number, string>([
  [0x28, "enter"],
  [0x58, "enter"],
  [0x29, "escape"],
  [0x2a, "backspace"],
  [0x2b, "tab"],
  [0x4a, "home"],
  [0x4b, "pageup"],
  [0x4c, "delete"],
  [0x4d, "end"],
  [0x4e, "pagedown"],
  [0x4f, "right"],
  [0x50, "left"],
  [0x51, "down"],
  [0x52, "up"],
  ...Array.from({ length: 12 }, (_, index): readonly [number, string] => [
    0x3a + index,
    `f${index + 1}`,
  ]),
]);

const isModifierKey = (usage: number) => MAC_MODIFIERS[usage] !== undefined;

/**
 * The screen action one key press becomes on a Mac, given the modifier keys held: text for a plain
 * or shifted key, and a chord such as `cmd+c` or `shift+tab` for a shortcut or a named key.
 */
export const macKeyAction = (usage: number, held: ReadonlySet<number>): MacScreenAction | null => {
  const modifiers = [...new Set([...held].flatMap((key) => MAC_MODIFIERS[key] ?? []))];
  const named = MAC_NAMED_KEYS.get(usage);
  if (named) return { action: "key", keys: [...modifiers, named].join("+") };
  const shifted = modifiers.includes("shift");
  const text = hidText(usage, shifted);
  if (text === null) return null;
  if (modifiers.every((modifier) => modifier === "shift")) return { action: "type", text };
  const plain = hidText(usage, false)!;
  return { action: "key", keys: [...modifiers, plain === " " ? "space" : plain].join("+") };
};

type WebModifier = "ctrl" | "shift" | "alt" | "meta";

/** A device-proxy action on a cloud browser's page, in the page's CSS pixels. */
export type WebPageAction =
  | { readonly action: "tap"; readonly body: { readonly x: number; readonly y: number } }
  | {
      readonly action: "longpress";
      readonly body: { readonly x: number; readonly y: number; readonly duration_ms: number };
    }
  | {
      readonly action: "scroll";
      readonly body: {
        readonly x: number;
        readonly y: number;
        readonly dx: number;
        readonly dy: number;
      };
    }
  | { readonly action: "input"; readonly body: { readonly text: string } }
  | {
      readonly action: "key" | "hotkey";
      readonly body: { readonly key: string; readonly modifiers: ReadonlyArray<WebModifier> };
    };

/** A panel touch on a page: a tap, a long press, or a scroll the way a finger drags the page. */
export const webTouchAction = (
  start: TouchPoint,
  end: TouchPoint,
  heldMs: number,
  screen: Screen,
): WebPageAction => {
  const gesture = touchAction(start, end, heldMs, screen);
  switch (gesture.action) {
    case "drag": {
      const { start_x: x, start_y: y, end_x, end_y } = gesture.body;
      return { action: "scroll", body: { x, y, dx: x - end_x, dy: y - end_y } };
    }
    case "longpress":
      return {
        action: "longpress",
        body: { ...gesture.body, duration_ms: Math.min(gesture.body.duration_ms, 5_000) },
      };
    case "tap":
      return gesture;
  }
};

const WEB_MODIFIERS: Readonly<Record<number, WebModifier>> = {
  0xe0: "ctrl",
  0xe1: "shift",
  0xe2: "alt",
  0xe3: "meta",
  0xe4: "ctrl",
  0xe5: "shift",
  0xe6: "alt",
  0xe7: "meta",
};
const WEB_NAMED_KEYS = new Map<number, string>([
  [0x28, "ENTER"],
  [0x58, "ENTER"],
  [0x29, "ESCAPE"],
  [0x2a, "BACKSPACE"],
  [0x2b, "TAB"],
  [0x4f, "ARROWRIGHT"],
  [0x50, "ARROWLEFT"],
  [0x51, "ARROWDOWN"],
  [0x52, "ARROWUP"],
]);
/** The shortcuts Revyl's browser takes: select all, copy, and paste, with Control on any host. */
const WEB_HOTKEYS = new Set(["a", "c", "v"]);

/**
 * The device-proxy action one key press becomes in a cloud browser: text typed into the focused
 * field, a named key, or select all, copy, or paste from Control or Command. Other shortcuts type
 * nothing.
 */
export const webKeyAction = (usage: number, held: ReadonlySet<number>): WebPageAction | null => {
  const modifiers = [...new Set([...held].flatMap((key) => WEB_MODIFIERS[key] ?? []))];
  const named = WEB_NAMED_KEYS.get(usage);
  if (named) return { action: "key", body: { key: named, modifiers } };
  const text = hidText(usage, modifiers.includes("shift"));
  if (text === null) return null;
  if (modifiers.every((modifier) => modifier === "shift"))
    return { action: "input", body: { text } };
  const plain = hidText(usage, false)!;
  const shortcut = modifiers.length === 1 && (modifiers[0] === "ctrl" || modifiers[0] === "meta");
  return shortcut && WEB_HOTKEYS.has(plain)
    ? { action: "hotkey", body: { key: plain.toUpperCase(), modifiers: ["ctrl"] } }
    : null;
};

/** A Revyl request: the action, and the JSON body it takes. */
export interface RevylAgentAction {
  readonly action: string;
  readonly body: Readonly<Record<string, unknown>>;
}

const point = (input: DeviceScreenAction) =>
  input.target !== undefined ? { target: input.target } : { x: input.x, y: input.y };

/**
 * The screen action an agent's input becomes on a Mac, in screenshot pixels, or null for one a Mac
 * does not take. Inputs arrive with the fields their action needs.
 */
const macAgentAction = (input: DeviceScreenAction): RevylAgentAction | null => {
  switch (input.action) {
    case "click":
    case "double_click":
    case "right_click":
      return {
        action: "click",
        body: {
          action: "click",
          ...point(input),
          ...(input.action === "right_click" ? { button: "right" } : {}),
          ...(input.action === "double_click" ? { count: 2 } : {}),
        },
      };
    case "drag":
      return {
        action: "drag",
        body: {
          action: "drag",
          start_x: input.x,
          start_y: input.y,
          end_x: input.toX,
          end_y: input.toY,
        },
      };
    case "scroll":
      return {
        action: "scroll",
        body: {
          action: "scroll",
          x: input.x,
          y: input.y,
          direction: input.direction,
          amount: input.amount ?? 3,
        },
      };
    case "type":
      return { action: "type", body: { action: "type", text: input.text } };
    case "key":
      return { action: "key", body: { action: "key", keys: input.keys } };
    case "navigate":
      return null;
  }
};

const WEB_SCROLL_STEP = 120;
const WEB_AGENT_KEYS: Readonly<Record<string, string>> = {
  enter: "ENTER",
  return: "ENTER",
  tab: "TAB",
  backspace: "BACKSPACE",
  escape: "ESCAPE",
  esc: "ESCAPE",
  up: "ARROWUP",
  down: "ARROWDOWN",
  left: "ARROWLEFT",
  right: "ARROWRIGHT",
  arrowup: "ARROWUP",
  arrowdown: "ARROWDOWN",
  arrowleft: "ARROWLEFT",
  arrowright: "ARROWRIGHT",
};
const WEB_AGENT_MODIFIERS: Readonly<Record<string, WebModifier>> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  cmd: "meta",
  command: "meta",
  meta: "meta",
};

/** A key chord such as `cmd+v` or `shift+tab` in a cloud browser, or null for one it does not take. */
const webAgentKey = (keys: string): RevylAgentAction | null => {
  const parts = keys.toLowerCase().split("+");
  const key = parts.at(-1)!;
  const modifiers = parts.slice(0, -1).map((part) => WEB_AGENT_MODIFIERS[part]);
  if (modifiers.some((modifier) => modifier === undefined)) return null;
  const held = [...new Set(modifiers as ReadonlyArray<WebModifier>)];
  const named = WEB_AGENT_KEYS[key];
  if (named) return { action: "key", body: { key: named, modifiers: held } };
  if (held.length === 1 && (held[0] === "ctrl" || held[0] === "meta") && WEB_HOTKEYS.has(key))
    return { action: "hotkey", body: { key: key.toUpperCase(), modifiers: ["ctrl"] } };
  return held.length === 0 && key.length === 1
    ? { action: "input", body: { text: key, clear_first: false } }
    : null;
};

/**
 * The device-proxy request an agent's input becomes in a cloud browser, in page pixels, or null for
 * one a browser does not take. Inputs arrive with the fields their action needs.
 */
export const webAgentAction = (input: DeviceScreenAction): RevylAgentAction | null => {
  switch (input.action) {
    case "click":
    case "right_click": {
      const button = input.action === "right_click" ? { button: "right" } : {};
      return input.target !== undefined
        ? { action: "tap_target", body: { target: input.target, ...button } }
        : { action: "tap", body: { x: input.x, y: input.y, ...button } };
    }
    case "double_click":
      return input.target !== undefined
        ? null
        : { action: "double_tap", body: { x: input.x, y: input.y } };
    case "drag":
      return {
        action: "drag",
        body: { start_x: input.x, start_y: input.y, end_x: input.toX, end_y: input.toY },
      };
    case "scroll": {
      const distance = (input.amount ?? 3) * WEB_SCROLL_STEP;
      const [dx, dy] = {
        up: [0, -distance],
        down: [0, distance],
        left: [-distance, 0],
        right: [distance, 0],
      }[input.direction ?? "down"];
      return { action: "scroll", body: { x: input.x, y: input.y, dx, dy } };
    }
    case "type":
      return { action: "input", body: { text: input.text, clear_first: false } };
    case "key":
      return webAgentKey(input.keys ?? "");
    case "navigate":
      return { action: "navigate", body: { url: input.url } };
  }
};

/** The orientation Revyl can rotate to that is nearest the one the panel asked for. */
export const revylOrientation = (requested: Orientation, precise: boolean) => {
  if (precise)
    return {
      orientation: requested,
      body: { orientation: requested === "portrait_upside_down" ? "upside_down" : requested },
    };
  return requested.startsWith("landscape")
    ? { orientation: "landscape_right" as const, body: { orientation: "landscape" } }
    : { orientation: "portrait" as const, body: { orientation: "portrait" } };
};

const tagged = (tag: number, payload?: unknown) => {
  const json =
    payload === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(payload));
  const out = new Uint8Array(1 + json.length);
  out[0] = tag;
  out.set(json, 1);
  return out;
};

const catalogId = (platform: MobileDevicePlatform) => `revyl:${platform}`;
const platformName = (platform: MobileDevicePlatform) => (platform === "ios" ? "iOS" : "Android");
const deviceKind = (platform: MobileDevicePlatform) =>
  platform === "ios" ? "iOS simulator" : "Android emulator";
/** A device id from a hub path segment, or null for one that is not valid percent-encoding. */
const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};
const RUN_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** REVYL_API_URL, or Revyl's API, when it is a bare https origin; otherwise null. */
export const revylApiOrigin = (environment: Readonly<Record<string, string | undefined>>) => {
  const configured = environment.REVYL_API_URL?.trim() || REVYL_API;
  const parsed = URL.canParse(configured) ? new URL(configured) : null;
  return parsed?.protocol === "https:" && parsed.href === `${parsed.origin}/`
    ? parsed.origin
    : null;
};

export const make = Effect.fn("RevylDeviceHost.make")(function* (
  config: RevylDeviceHostConfig,
  agentDeviceCli: AgentDeviceCli,
  accounts: RevylOAuth.RevylAccounts,
) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const server = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const secrets = yield* SecretResolver.SecretResolver;
  const hostScope = yield* Scope.Scope;
  const hostId = config.id;
  const hostDir = path.join(server.stateDir, "device", "revyl", hostId);
  const agentHome = path.join(hostDir, "home");
  const leases = new Map<string, Lease>();
  const macs = new Map<string, Mac>();
  /** Macs this server created or started; only these are stopped when T3 lets go of them. */
  const macsStartedHere = new Set<string>();
  const webs = new Map<string, WebSession>();
  let starting = 0;
  // Bumped by every stop, so an open that finishes after one ends its session instead of keeping it.
  let stops = 0;
  const slotLock = yield* Semaphore.make(1);
  const maxAge = yield* FiberMap.make<string>();
  let ready: DeviceHost.DeviceHostReady | null = null;
  let cli: { readonly nodePath: string; readonly entryPath: string } | null = null;
  const apiOrigin = revylApiOrigin(environment);
  const appUrls: Readonly<Record<MobileDevicePlatform, string | undefined>> = {
    ios: config.iosAppUrl,
    android: config.androidAppUrl,
  };

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  // Read on each use, so a rotated or unlocked secret applies without rebuilding the host.
  const currentApiKey = Effect.gen(function* () {
    if (apiOrigin === null)
      return yield* unavailable(`REVYL_API_URL must be an https origin, such as ${REVYL_API}.`);
    if (config.apiKey !== "")
      return yield* requireSettingsSecret(secrets, config.apiKey).pipe(
        Effect.mapError((error) => unavailable(error.message, error)),
      );
    const machine = environment.REVYL_API_KEY?.trim();
    if (machine) return machine;
    return yield* unavailable(
      `Add a Revyl API key for ${config.label} in Settings, or set REVYL_API_KEY.`,
    );
  });

  const revyl = (apiKey: string, request: HttpClientRequest.HttpClientRequest) =>
    http
      .execute(request.pipe(HttpClientRequest.bearerToken(apiKey)))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.timeout(REQUEST_TIMEOUT));

  const apiRequest = (method: "GET" | "POST", route: string, body?: unknown) =>
    method === "GET"
      ? HttpClientRequest.get(`${apiOrigin}${route}`)
      : HttpClientRequest.post(`${apiOrigin}${route}`).pipe(
          HttpClientRequest.bodyJsonUnsafe(body ?? {}),
        );

  const revylJson = (apiKey: string, method: "GET" | "POST", route: string, body?: unknown) =>
    revyl(apiKey, apiRequest(method, route, body)).pipe(
      Effect.flatMap((response) => response.json),
      Effect.scoped,
    );

  const signedInToken = Effect.fnUntraced(function* (rejected?: string) {
    const token = yield* accounts
      .accessToken(config, apiOrigin ?? REVYL_API, rejected)
      .pipe(Effect.mapError((error) => unavailable(error.reason, error)));
    if (Option.isNone(token))
      return yield* unavailable(
        `Signed out of Revyl. Sign in with Revyl for ${config.label} again, or close this Mac.`,
      );
    return token.value;
  });

  /**
   * What Mac requests authenticate with: null while signed in with Revyl, whose token each request
   * reads, otherwise the API key. A Mac never falls back from the sign-in to the key.
   */
  const macCredential = Effect.gen(function* () {
    if (apiOrigin === null)
      return yield* unavailable(`REVYL_API_URL must be an https origin, such as ${REVYL_API}.`);
    const signedIn = yield* accounts
      .accessToken(config, apiOrigin)
      .pipe(Effect.mapError((error) => unavailable(error.reason, error)));
    return Option.isSome(signedIn) ? null : yield* currentApiKey;
  });

  /**
   * Sends a Mac request with its credential. Signed in, a 401 refreshes the token and retries once,
   * and a 403 fails with Revyl's reason instead of trying the API key.
   */
  const macSend = Effect.fn("RevylDeviceHost.macSend")(function* (
    credential: string | null,
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Input = REQUEST_TIMEOUT,
  ) {
    const send = (bearer: string) =>
      http
        .execute(request.pipe(HttpClientRequest.bearerToken(bearer)))
        .pipe(Effect.timeout(timeout));
    if (credential !== null) return yield* send(credential);
    const token = yield* signedInToken();
    let response = yield* send(token);
    if (response.status === 401) response = yield* send(yield* signedInToken(token));
    if (response.status === 403)
      return yield* unavailable(RevylOAuth.refusalReason(yield* response.text));
    return response;
  });

  const macJson = (
    credential: string | null,
    method: "GET" | "POST",
    route: string,
    body?: unknown,
  ) =>
    macSend(credential, apiRequest(method, route, body)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.scoped,
    );

  const isUnavailable = Schema.is(DeviceHostUnavailableError);
  const isOperationError = Schema.is(DeviceOperationError);

  const proxyRoute = (lease: Pick<Lease, "runId">, action: string) =>
    `/api/v1/execution/device-proxy/${encodeURIComponent(lease.runId)}/${action}`;

  const deviceAction = (lease: Lease, action: string, body?: unknown) =>
    revylJson(lease.apiKey, "POST", proxyRoute(lease, action), body);

  const proxyScreenshot = (target: Pick<Lease, "runId" | "apiKey">) =>
    revyl(
      target.apiKey,
      HttpClientRequest.get(`${apiOrigin}${proxyRoute(target, "screenshot")}`),
    ).pipe(
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.map((buffer) => new Uint8Array(buffer)),
      Effect.scoped,
    );

  const screenshotOf = (lease: Lease) =>
    proxyScreenshot(lease).pipe(
      Effect.tapError((error) =>
        HttpClientError.isHttpClientError(error) &&
        error.reason._tag === "StatusCodeError" &&
        error.reason.response.status === 404
          ? Effect.logInfo("Revyl ended the session", { runId: lease.runId }).pipe(
              Effect.andThen(FiberMap.remove(maxAge, lease.runId)),
              Effect.andThen(releaseLease(lease)),
            )
          : Effect.void,
      ),
    );

  const computerRoute = (computerId: string, action = "") =>
    `/api/v1/computer-runs/${encodeURIComponent(computerId)}${action}`;

  const readComputer = (credential: string | null, computerId: string) =>
    macJson(credential, "GET", computerRoute(computerId)).pipe(
      Effect.flatMap(decodeComputer),
      Effect.map(({ persistent }) => persistent ?? null),
    );

  /** The organization's persistent Macs, or null with why when Revyl did not list them. */
  const listMacs = macCredential.pipe(
    Effect.flatMap((credential) =>
      macJson(credential, "GET", "/api/v1/computer-runs/persistent?limit=50"),
    ),
    Effect.flatMap(decodePersistentComputers),
    Effect.map(({ computers }) => ({ computers, detail: undefined })),
    Effect.catch((cause) =>
      Effect.logDebug("Revyl did not list persistent Macs", { cause }).pipe(
        Effect.as({ computers: null, detail: isUnavailable(cause) ? cause.reason : undefined }),
      ),
    ),
  );

  const createMac = Effect.fn("RevylDeviceHost.createMac")(function* (
    credential: string | null,
    computerId: string,
  ) {
    yield* macJson(credential, "POST", "/api/v1/computer-runs", {
      computer_session_id: computerId,
      os: "macos",
      persistent: true,
      ...(config.macSnapshot ? { from_snapshot: config.macSnapshot } : {}),
    });
    yield* Effect.logInfo("Created a Revyl Mac", { computerId });
  });

  /**
   * Starts a stopped Mac. Revyl refuses a start while the last run is still ending, so that
   * conflict is retried; a Mac that is already starting or running needs no start. Returns
   * whether this call started it.
   */
  const startMac = Effect.fn("RevylDeviceHost.startMac")(function* (
    credential: string | null,
    computerId: string,
    onStartSent: Effect.Effect<void>,
  ) {
    const before = yield* readComputer(credential, computerId).pipe(
      Effect.catchIf(
        (error) => !isUnavailable(error),
        () => Effect.succeed(null),
      ),
    );
    if (before?.state === "starting" || before?.state === "running") return false;
    for (let attempt = 1; ; attempt++) {
      yield* onStartSent;
      const answer = yield* macSend(
        credential,
        HttpClientRequest.post(`${apiOrigin}${computerRoute(computerId, "/start")}`),
      ).pipe(
        Effect.flatMap((response) =>
          response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
        ),
        Effect.scoped,
      );
      if (answer.status < 300) return true;
      const detail = Option.match(decodeApiError(answer.text), {
        onNone: () => `status ${answer.status}`,
        onSome: (error) => error.detail,
      });
      const current = yield* readComputer(credential, computerId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (current?.state === "starting" || current?.state === "running") return false;
      if (detail !== "run_conflict" || attempt >= MAC_START_ATTEMPTS)
        return yield* unavailable(
          detail === "saved_disk_expired"
            ? "This Mac's saved disk has expired. Delete it and open a new Revyl Mac."
            : `Revyl did not start the Mac (${detail}).`,
        );
      yield* Effect.sleep(MAC_START_RETRY);
    }
  });

  /** Waits for the Mac to run, then reads its current run's stream; the URL is never logged. */
  const attachMac = Effect.fn("RevylDeviceHost.attachMac")(function* (
    credential: string | null,
    computerId: string,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(MAC_START_TIMEOUT);
    // A restarted Mac reports running while it still names its last run, whose session has ended,
    // so each poll reads the computer again and takes only a live session's stream.
    const readFeed = Effect.gen(function* () {
      const computer = yield* readComputer(credential, computerId);
      if (computer?.state !== "running" || !computer.run_session_id) return null;
      const feed = yield* macJson(
        credential,
        "GET",
        `/api/v1/execution/device-sessions/${encodeURIComponent(computer.run_session_id)}?include_computers=true`,
      ).pipe(Effect.flatMap(decodeScreenFeed));
      if (!feed.whep_url || (feed.status && !LIVE_SESSION_STATES.has(feed.status))) return null;
      return { ...feed, whep_url: feed.whep_url };
    });
    const feed = yield* Effect.gen(function* () {
      while ((yield* Clock.currentTimeMillis) < deadline) {
        const feed = yield* readFeed.pipe(
          Effect.catchIf(
            (error) => !isUnavailable(error),
            () => Effect.succeed(null),
          ),
        );
        if (feed !== null) return feed;
        yield* Effect.sleep(MAC_POLL);
      }
      return yield* unavailable("The Revyl Mac did not start in time.");
    });
    const iceServers = yield* macJson(
      credential,
      "GET",
      "/api/v1/execution/streaming/viewer-ice-servers",
    ).pipe(
      Effect.flatMap(decodeViewerIceServers),
      Effect.map(({ ice_servers }) => ice_servers),
      Effect.catchIf(
        (error) => !isUnavailable(error),
        () => Effect.succeed([]),
      ),
    );
    const width = feed.screen_width ?? 1280;
    const height = feed.screen_height ?? 800;
    const mac: Mac = {
      computerId,
      platform: "macos",
      credential,
      screen: { width, height, orientation: width > height ? "landscape_left" : "portrait" },
      whepUrl: feed.whep_url,
      iceServers,
      views: new Map(),
      activeAt: yield* Clock.currentTimeMillis,
    };
    return mac;
  });

  /** Stops a Mac, which saves its disk; a stop that fails leaves the run to its lifetime limit. */
  const stopMac = (credential: string | null, computerId: string) =>
    macSend(
      credential,
      HttpClientRequest.post(`${apiOrigin}${computerRoute(computerId, "/stop")}`),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.scoped,
      Effect.andThen(Effect.logInfo("Stopped a Revyl Mac", { computerId })),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not stop a Revyl Mac", { computerId, cause }),
      ),
      Effect.ignore,
    );

  const releaseMac = (mac: Mac) =>
    Effect.suspend(() => {
      macs.delete(mac.computerId);
      return macsStartedHere.delete(mac.computerId)
        ? stopMac(mac.credential, mac.computerId)
        : Effect.void;
    });

  const macIdleKey = (computerId: string) => `mac:${computerId}`;

  yield* accounts.onSignOut(
    hostId,
    Effect.suspend(() =>
      Effect.forEach(
        [...macs.values()].filter((mac) => mac.credential === null),
        (mac) =>
          FiberMap.remove(maxAge, macIdleKey(mac.computerId)).pipe(Effect.andThen(releaseMac(mac))),
        { discard: true },
      ),
    ),
  );

  const openMac = Effect.fn("RevylDeviceHost.openMac")(
    function* (device: DeviceHost.HostDevice) {
      const credential = yield* macCredential;
      const stopsAtOpen = stops;
      const creating = device.id === MAC_CATALOG_ID;
      const computerId = creating
        ? yield* Effect.sync(() => SecureRandom.uuidV4Unsafe())
        : device.id;
      // Set before each create or start request, so an open that fails or is interrupted after
      // sending one stops the Mac instead of leaving it running untracked.
      let startedHere = false;
      const markStarted = Effect.sync(() => {
        startedHere = true;
      });
      return yield* Effect.gen(function* () {
        if (creating) {
          yield* markStarted;
          yield* createMac(credential, computerId);
        } else {
          startedHere = yield* startMac(credential, computerId, markStarted);
        }
        const mac = yield* attachMac(credential, computerId);
        if (stops !== stopsAtOpen)
          return yield* unavailable("Device support stopped while the Mac was opening.");
        macs.set(computerId, mac);
        if (startedHere) macsStartedHere.add(computerId);
        const idleMs = config.macIdleMinutes * 60_000;
        yield* FiberMap.run(
          maxAge,
          macIdleKey(computerId),
          Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(MAC_IDLE_CHECK);
              if ((yield* Clock.currentTimeMillis) - mac.activeAt < idleMs) continue;
              yield* Effect.logInfo("Stopping an idle Revyl Mac", { computerId });
              return yield* releaseMac(mac);
            }
          }),
        );
        return computerId;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (exit._tag === "Success" || !startedHere) return Effect.void;
            macs.delete(computerId);
            macsStartedHere.delete(computerId);
            return stopMac(credential, computerId);
          }),
        ),
      );
    },
    Effect.mapError((error) =>
      error._tag === "DeviceHostUnavailableError"
        ? error
        : unavailable("Revyl did not answer.", error),
    ),
  );

  const macScreenshot = (mac: Mac) =>
    macJson(mac.credential, "GET", computerRoute(mac.computerId, "/screen/screenshot")).pipe(
      Effect.flatMap(decodeScreenshot),
      Effect.map(({ png }) => new Uint8Array(Buffer.from(png, "base64"))),
    );

  const touchMac = (mac: Mac) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        mac.activeAt = now;
      }),
    );

  /** An agent's input, failing with what Revyl said when it refuses one. */
  const agentAct = <E>(
    sent: Effect.Effect<HttpClientResponse.HttpClientResponse, E, Scope.Scope>,
  ) =>
    sent.pipe(
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? Effect.void
          : response.text.pipe(
              Effect.orElseSucceed(() => ""),
              Effect.flatMap((text) =>
                Effect.fail(
                  new DeviceOperationError({
                    operation: "input",
                    reason: "command_failed",
                    cause: `Revyl answered ${response.status}${text ? `: ${truncate(text, 300)}` : ""}`,
                  }),
                ),
              ),
            ),
      ),
      Effect.timeout(AGENT_ACTION_TIMEOUT),
      Effect.scoped,
      Effect.mapError((cause) =>
        isOperationError(cause)
          ? cause
          : new DeviceOperationError({
              operation: "input",
              reason: isUnavailable(cause) ? "command_failed" : "request_failed",
              cause: isUnavailable(cause) ? cause.reason : cause,
            }),
      ),
    );

  const macAct = (mac: Mac, action: MacScreenAction) =>
    macJson(mac.credential, "POST", computerRoute(mac.computerId, "/screen/actions"), {
      action,
      screenshot: false,
    });

  /** The organization's Revyl web apps, or null when Revyl did not list them. */
  const listWebApps = currentApiKey.pipe(
    Effect.flatMap((apiKey) => revylJson(apiKey, "GET", "/api/v1/apps/?platform=web&limit=50")),
    Effect.flatMap(decodeWebApps),
    Effect.map(({ items }) => items),
    Effect.tapError((cause) => Effect.logDebug("Revyl did not list web apps", { cause })),
    Effect.orElseSucceed(() => null),
  );

  /** Ends a cloud browser session; one that fails to stop ends at Revyl's own idle limit. */
  const stopWeb = (apiKey: string, sessionId: string) =>
    revylJson(
      apiKey,
      "POST",
      `/api/v1/execution/device/sessions/${encodeURIComponent(sessionId)}/stop`,
    ).pipe(
      Effect.andThen(Effect.logInfo("Stopped a Revyl web session", { sessionId })),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not stop a Revyl web session", { sessionId, cause }),
      ),
      Effect.ignore,
    );

  const releaseWeb = (web: WebSession) =>
    Effect.suspend(() => {
      webs.delete(web.deviceId);
      return stopWeb(web.apiKey, web.sessionId);
    });

  /** Starts a cloud browser on a web app and waits until Revyl publishes its page. */
  const openWeb = Effect.fn("RevylDeviceHost.openWeb")(
    function* (device: DeviceHost.HostDevice) {
      const apiKey = yield* currentApiKey;
      const stopsAtOpen = stops;
      const started = yield* revylJson(apiKey, "POST", "/api/v1/execution/start_device", {
        platform: "web",
        app_id: device.id.slice(WEB_CATALOG_PREFIX.length),
        is_simulation: false,
      }).pipe(Effect.flatMap(decodeStartedDevice));
      const sessionId = started.session_id;
      if (!sessionId)
        return yield* unavailable(
          `Revyl did not open the browser (${started.error ?? "no session"}).`,
        );
      return yield* Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(OPEN_TIMEOUT);
        const feed = yield* Effect.gen(function* () {
          while (true) {
            const feed = yield* revylJson(
              apiKey,
              "GET",
              `/api/v1/execution/device-sessions/${encodeURIComponent(sessionId)}`,
            ).pipe(Effect.flatMap(decodeScreenFeed));
            if (feed.whep_url) return { ...feed, whep_url: feed.whep_url };
            if (feed.status && !LIVE_SESSION_STATES.has(feed.status))
              return yield* unavailable(
                `The Revyl browser ${feed.status}${feed.error_message ? `: ${feed.error_message}` : "."}`,
              );
            if ((yield* Clock.currentTimeMillis) >= deadline)
              return yield* unavailable("The Revyl browser did not open in time.");
            yield* Effect.sleep(WEB_POLL);
          }
        });
        const runId = feed.workflow_run_id ?? started.workflow_run_id;
        if (!runId) return yield* unavailable("Revyl named no run for the browser.");
        const iceServers = yield* revylJson(
          apiKey,
          "GET",
          "/api/v1/execution/streaming/viewer-ice-servers",
        ).pipe(
          Effect.flatMap(decodeViewerIceServers),
          Effect.map(({ ice_servers }) => ice_servers),
          Effect.orElseSucceed(() => []),
        );
        const width = feed.screen_width ?? 1280;
        const height = feed.screen_height ?? 800;
        const web: WebSession = {
          deviceId: device.id,
          sessionId,
          runId,
          platform: "web",
          apiKey,
          screen: { width, height, orientation: width > height ? "landscape_left" : "portrait" },
          whepUrl: feed.whep_url,
          iceServers,
          views: new Map(),
        };
        if (stops !== stopsAtOpen)
          return yield* unavailable("Device support stopped while the browser was opening.");
        webs.set(web.deviceId, web);
        yield* FiberMap.run(
          maxAge,
          web.deviceId,
          Effect.sleep(Duration.minutes(config.maxSessionMinutes)).pipe(
            Effect.andThen(
              Effect.logInfo("Ending Revyl web session at its maximum age", { sessionId }),
            ),
            Effect.andThen(releaseWeb(web)),
          ),
        );
        return web.deviceId;
      }).pipe(
        Effect.onExit((exit) =>
          exit._tag === "Success" ? Effect.void : stopWeb(apiKey, sessionId),
        ),
      );
    },
    Effect.mapError((error) =>
      error._tag === "DeviceHostUnavailableError"
        ? error
        : unavailable("Revyl did not answer.", error),
    ),
  );

  const webAct = (web: WebSession, { action, body }: WebPageAction) =>
    revylJson(web.apiKey, "POST", proxyRoute(web, action), {
      ...body,
      ...(action === "input" ? { clear_first: false } : {}),
      skip_settle: true,
    });

  const agentEnvironment = (apiKey: string, stateDir: string): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(
      Object.entries(environment).filter(
        ([name]) =>
          !/^AGENT_DEVICE_(DAEMON_BASE_URL|DAEMON_AUTH_TOKEN|CONFIG|STATE_DIR|SESSION)$/.test(name),
      ),
    ),
    ELECTRON_RUN_AS_NODE: "1",
    AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    AGENT_DEVICE_HOME: agentHome,
    AGENT_DEVICE_STATE_DIR: stateDir,
    // Agents reach the daemon over HTTP with the token it writes to daemon.json.
    AGENT_DEVICE_DAEMON_SERVER_MODE: "http",
    // The lease, not the daemon, bounds the session: a daemon that idled out would end it early.
    AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "0",
    AGENT_DEVICE_LEASE_TTL_MS: String(config.maxSessionMinutes * 60_000),
    AGENT_DEVICE_LEASE_MAX_TTL_MS: String(config.maxSessionMinutes * 60_000),
    REVYL_API_KEY: apiKey,
    REVYL_API_URL: apiOrigin ?? REVYL_API,
  });

  /** Runs T3's own agent-device CLI on a lease's daemon; its failure message is the reason. */
  const agentDevice = Effect.fn("RevylDeviceHost.agentDevice")(function* (
    lease: Pick<Lease, "session" | "dir" | "apiKey">,
    args: ReadonlyArray<string>,
    options: { readonly cwd?: string; readonly timeout?: Duration.Input } = {},
  ) {
    if (!cli) return yield* unavailable(`${config.label} is not ready.`);
    const result = yield* runner
      .run({
        command: cli.nodePath,
        args: [cli.entryPath, ...args, "--session", lease.session, "--json"],
        env: agentEnvironment(lease.apiKey, lease.dir),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        timeout: options.timeout ?? COMMAND_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => unavailable("agent-device could not run.", cause)));
    if (result.code !== 0) {
      return yield* unavailable(
        Option.match(decodeCliFailure(result.stdout), {
          onNone: () => `agent-device ${args[0]} failed (exit code ${result.code ?? "none"}).`,
          onSome: ({ error }) => [error.message, error.hint].filter(Boolean).join(" "),
        }),
      );
    }
    return result.stdout;
  });

  /**
   * Ends the Revyl session through its agent-device session, then stops the lease's daemon, whose
   * shutdown ends any Revyl session it still holds.
   */
  const release = Effect.fn("RevylDeviceHost.release")(function* (
    lease: Pick<Lease, "session" | "dir" | "apiKey">,
  ) {
    yield* agentDevice(lease, ["close"]).pipe(Effect.ignore);
    yield* agentDevice(lease, ["disconnect"]).pipe(Effect.ignore);
    yield* stopDaemon(lease);
  });

  /** `daemon stop` never starts a daemon, so it is safe on a state directory with none running. */
  const stopDaemon = Effect.fn("RevylDeviceHost.stopDaemon")(function* (
    lease: Pick<Lease, "session" | "dir" | "apiKey">,
  ) {
    if (!cli) return;
    yield* runner
      .run({
        command: cli.nodePath,
        args: [cli.entryPath, "daemon", "stop", "--state-dir", lease.dir, "--json"],
        env: agentEnvironment(lease.apiKey, lease.dir),
        timeout: COMMAND_TIMEOUT,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not stop the daemon of a Revyl session", {
            session: lease.session,
            cause,
          }),
        ),
        Effect.ignore,
      );
    yield* fs.remove(lease.dir, { recursive: true, force: true }).pipe(Effect.ignore);
  });

  const releaseLease = (lease: Lease) =>
    Effect.suspend(() => {
      leases.delete(lease.runId);
      return release(lease);
    });

  const reserveSlot = slotLock.withPermit(
    Effect.suspend(() => {
      if (leases.size + macs.size + webs.size + starting >= config.maxSessions) {
        return Effect.fail(
          unavailable(
            `${config.label} is limited to ${config.maxSessions} ${config.maxSessions === 1 ? "device" : "devices"} at once. Close one in the Device panel first.`,
          ),
        );
      }
      starting++;
      return Effect.void;
    }),
  );

  const openLease = Effect.fn("RevylDeviceHost.openLease")(function* (
    device: DeviceHost.HostDevice,
    context: DeviceHost.DeviceOpenContext | undefined,
  ) {
    const platform = (["ios", "android"] as const).find((each) => catalogId(each) === device.id);
    if (!platform) return yield* unavailable("This Revyl session has ended. Open a device again.");
    const appUrl = appUrls[platform];
    if (!appUrl)
      return yield* unavailable(
        `Set an ${platformName(platform)} app URL for ${config.label}; Revyl installs it on every new device.`,
      );
    const apiKey = yield* currentApiKey;
    const suffix = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
    const pending = { session: `t3-${suffix}`, dir: path.join(hostDir, suffix), apiKey };
    yield* fs
      .makeDirectory(pending.dir, { recursive: true })
      .pipe(
        Effect.mapError((cause) => unavailable("Could not create the session directory.", cause)),
      );
    // agent-device ties installs to the directory that opened the session.
    const installDirectory = context?.workspaceRoot
      ? yield* fs.realPath(context.workspaceRoot).pipe(Effect.orElseSucceed(() => pending.dir))
      : pending.dir;
    const stopsAtOpen = stops;
    return yield* Effect.gen(function* () {
      yield* agentDevice(pending, [
        "connect",
        "revyl",
        "--platform",
        platform,
        "--provider-app",
        appUrl,
      ]);
      const opened = yield* agentDevice(pending, ["open", "--platform", platform], {
        cwd: installDirectory,
        timeout: OPEN_TIMEOUT,
      });
      const runId = Option.flatMap(decodeOpened(opened), ({ data }) =>
        Option.fromNullishOr(RUN_ID.exec(data.device)?.[1]),
      );
      if (Option.isNone(runId)) return yield* unavailable("agent-device named no Revyl session.");
      const daemon = yield* fs.readFileString(path.join(pending.dir, "daemon.json")).pipe(
        Effect.flatMap(decodeDaemonInfo),
        Effect.mapError((cause) => unavailable("agent-device recorded no HTTP daemon.", cause)),
      );
      const connection = yield* revylJson(
        apiKey,
        "GET",
        `/api/v1/execution/streaming/worker-connection/${encodeURIComponent(runId.value)}`,
      ).pipe(
        Effect.flatMap(decodeWorkerConnection),
        Effect.mapError((cause) =>
          unavailable("Revyl did not describe the device's stream.", cause),
        ),
      );
      if (!connection.whep_url)
        return yield* unavailable("Revyl offers no stream for this device.");
      const health = yield* revylJson(
        apiKey,
        "GET",
        proxyRoute({ runId: runId.value }, "health"),
      ).pipe(
        Effect.flatMap(decodeHealth),
        Effect.mapError((cause) => unavailable("Revyl did not report the device's screen.", cause)),
      );
      const lease: Lease = {
        runId: runId.value,
        platform,
        session: pending.session,
        dir: pending.dir,
        installDirectory,
        daemon: { baseUrl: `http://127.0.0.1:${daemon.httpPort}`, token: daemon.token },
        apiKey,
        screen: {
          width: health.screen_width,
          height: health.screen_height,
          orientation: health.screen_width > health.screen_height ? "landscape_left" : "portrait",
        },
        preciseOrientation: health.supports_precise_orientation === true,
        whepUrl: connection.whep_url,
        iceServers: connection.ice_servers ?? [],
        views: new Map(),
      };
      if (stops !== stopsAtOpen)
        return yield* unavailable("Device support stopped while the device was opening.");
      leases.set(lease.runId, lease);
      const heartbeat = Effect.sleep(LEASE_HEARTBEAT).pipe(
        Effect.andThen(() =>
          lease.views.size > 0 ? agentDevice(lease, ["appstate"]).pipe(Effect.ignore) : Effect.void,
        ),
        Effect.forever,
      );
      yield* FiberMap.run(
        maxAge,
        lease.runId,
        Effect.sleep(Duration.minutes(config.maxSessionMinutes)).pipe(
          Effect.raceFirst(heartbeat),
          Effect.andThen(
            Effect.logInfo("Ending Revyl session at its maximum age", { runId: lease.runId }),
          ),
          Effect.andThen(releaseLease(lease)),
        ),
      );
      return lease.runId;
    }).pipe(
      // A failed or interrupted open may still hold a session: end it either way.
      Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : release(pending))),
    );
  });

  const operationError = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({ operation, reason: "request_failed", cause });
  const leaseFor = (deviceId: string | null) =>
    deviceId === null ? Option.none<Lease>() : Option.fromNullishOr(leases.get(deviceId));

  const phoneDevices = () => [
    ...(["ios", "android"] as const)
      .filter((platform) => appUrls[platform] !== undefined)
      .map((platform): DeviceHost.HostDevice => ({
        id: catalogId(platform),
        platform,
        name: `Revyl ${deviceKind(platform)}`,
        version: platformName(platform),
        booted: false,
        physical: false,
      })),
    ...[...leases.values()].map((lease): DeviceHost.HostDevice => ({
      id: lease.runId,
      platform: lease.platform,
      name: `Revyl ${deviceKind(lease.platform)} ${lease.runId.slice(0, 8)}`,
      version: platformName(lease.platform),
      booted: true,
      physical: false,
    })),
  ];

  const devices: DeviceHost.DeviceOperations = {
    list: Effect.gen(function* () {
      const { computers: listedMacs, detail } = config.macs
        ? yield* listMacs
        : { computers: [], detail: undefined };
      const webApps = config.webApps ? yield* listWebApps : [];
      const incompletePlatforms = [
        ...(listedMacs === null ? ["macos" as const] : []),
        ...(webApps === null ? ["web" as const] : []),
      ];
      return {
        devices: [
          ...phoneDevices(),
          ...(listedMacs === null || !config.macs
            ? []
            : [
                {
                  id: MAC_CATALOG_ID,
                  platform: "macos" as const,
                  name: "New Revyl Mac",
                  version: "macOS",
                  booted: false,
                  physical: false,
                },
                ...listedMacs.map((computer): DeviceHost.HostDevice => ({
                  id: computer.computer_id,
                  platform: "macos",
                  name: macName(computer),
                  version: "macOS",
                  booted:
                    macs.has(computer.computer_id) ||
                    computer.state === "starting" ||
                    computer.state === "running",
                  physical: false,
                })),
              ]),
          ...(webApps ?? []).map((app): DeviceHost.HostDevice => {
            const id = `${WEB_CATALOG_PREFIX}${app.id}`;
            return {
              id,
              platform: "web",
              name: app.name,
              version: "Browser",
              booted: webs.has(id),
              physical: false,
            };
          }),
        ],
        detail,
        ...(incompletePlatforms.length > 0 ? { incompletePlatforms } : {}),
      };
    }),
    boot: (device, context) =>
      leases.has(device.id) || macs.has(device.id) || webs.has(device.id)
        ? Effect.succeed(device.id)
        : Effect.acquireUseRelease(
            reserveSlot,
            () =>
              device.platform === "macos"
                ? openMac(device)
                : device.platform === "web"
                  ? openWeb(device)
                  : openLease(device, context),
            () => Effect.sync(() => void starting--),
          ).pipe(
            Effect.mapError(
              (error) =>
                new DeviceBootError({
                  hostId,
                  deviceId: device.id,
                  reason: "launch_failed",
                  diagnostics: truncate(error.reason, 1_997),
                  cause: new Error(error.reason),
                }),
            ),
          ),
    attach: () => Effect.void,
    shutdown: Effect.fn("RevylDeviceHost.shutdown")(function* (device) {
      const web = webs.get(device.id);
      if (web) {
        yield* FiberMap.remove(maxAge, device.id);
        return yield* releaseWeb(web);
      }
      const mac = macs.get(device.id);
      if (mac) {
        yield* FiberMap.remove(maxAge, macIdleKey(mac.computerId));
        return yield* releaseMac(mac);
      }
      if (device.platform === "macos")
        return yield* macCredential.pipe(
          Effect.flatMap((credential) => stopMac(credential, device.id)),
          Effect.ignore,
        );
      const lease = leases.get(device.id);
      if (!lease) return;
      yield* FiberMap.remove(maxAge, lease.runId);
      yield* releaseLease(lease);
    }),
    screenshot: (device) => {
      const mac = macs.get(device.id);
      if (mac)
        return touchMac(mac).pipe(
          Effect.andThen(macScreenshot(mac)),
          Effect.mapError(operationError("screenshot")),
        );
      const web = webs.get(device.id);
      if (web) return proxyScreenshot(web).pipe(Effect.mapError(operationError("screenshot")));
      return Option.match(leaseFor(device.id), {
        onNone: () =>
          Effect.fail(operationError("screenshot")(new Error("The Revyl session has ended"))),
        onSome: (lease) => screenshotOf(lease).pipe(Effect.mapError(operationError("screenshot"))),
      });
    },
    act: Effect.fn("RevylDeviceHost.act")(function* (device, input) {
      const mac = macs.get(device.id);
      const web = webs.get(device.id);
      const request = mac ? macAgentAction(input) : web ? webAgentAction(input) : null;
      if (!request)
        return yield* new DeviceActionUnavailableError({
          operation: input.action === "key" ? `key ${input.keys}` : input.action,
          platform: device.platform,
          reason: "unsupported",
        });
      if (mac) {
        yield* touchMac(mac);
        return yield* agentAct(
          macSend(
            mac.credential,
            apiRequest("POST", computerRoute(mac.computerId, "/screen/actions"), {
              action: request.body,
              screenshot: false,
            }),
            AGENT_ACTION_TIMEOUT,
          ),
        );
      }
      return yield* agentAct(
        http.execute(
          apiRequest("POST", proxyRoute(web!, request.action), request.body).pipe(
            HttpClientRequest.bearerToken(web!.apiKey),
          ),
        ),
      );
    }),
    agentEndpoint: (deviceId) =>
      macs.has(deviceId) || webs.has(deviceId)
        ? Effect.fail(
            unavailable(
              `agent-device cannot drive a Revyl ${macs.has(deviceId) ? "Mac" : "web browser"}; use device_input.`,
            ),
          )
        : Option.match(leaseFor(deviceId), {
            onNone: () => Effect.fail(unavailable("This Revyl session has ended.")),
            onSome: (lease) =>
              Effect.succeed({
                ...lease.daemon,
                agentDeviceId: null,
                session: lease.session,
                stateDir: lease.dir,
                installDirectory: lease.installDirectory,
              }),
          }),
    endsDevices: true,
  };

  /** Starts a WebRTC view: the client's JSON offer goes to Revyl's WHEP endpoint as SDP. */
  const offer = Effect.fn("RevylDeviceHost.offer")(function* (
    lease: Lease | Mac | WebSession,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const { sdp, sessionId } = yield* request.json.pipe(Effect.flatMap(decodeOffer));
    const answer = yield* http
      .execute(
        HttpClientRequest.post(lease.whepUrl).pipe(
          HttpClientRequest.bodyText(sdp, "application/sdp"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) =>
          response.text.pipe(Effect.map((sdp) => ({ sdp, location: response.headers.location }))),
        ),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
      );
    if (answer.location) lease.views.set(sessionId, new URL(answer.location, lease.whepUrl).href);
    if (lease.platform === "android")
      yield* Effect.forEach(
        ANDROID_FRAME_REFRESH_DELAYS,
        (delay) =>
          Effect.sleep(delay).pipe(
            Effect.andThen(deviceAction(lease, "reset_video")),
            Effect.ignore,
          ),
        { discard: true },
      ).pipe(Effect.forkIn(hostScope));
    return HttpServerResponse.jsonUnsafe({ type: "answer", sdp: answer.sdp });
  });

  const closeView = Effect.fn("RevylDeviceHost.closeView")(function* (
    lease: Lease | Mac | WebSession,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const { sessionId } = yield* request.json.pipe(Effect.flatMap(decodeClose));
    const resource = lease.views.get(sessionId);
    lease.views.delete(sessionId);
    if (resource)
      yield* http
        .execute(HttpClientRequest.delete(resource))
        .pipe(Effect.scoped, Effect.timeout(REQUEST_TIMEOUT), Effect.ignore);
    return HttpServerResponse.jsonUnsafe({});
  });

  /**
   * serve-sim's input socket. Touches become taps, long presses, and drags through Revyl's device
   * proxy; the home and back buttons its navigation actions; keys text typed into the field last
   * tapped, or Enter and Backspace; and rotation its nearest orientation. Requests go one at a time,
   * in the order the panel sent them.
   */
  const input = Effect.fn("RevylDeviceHost.input")(function* (
    lease: Lease,
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const socket = yield* request.upgrade;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        const { pull } = yield* socket.reader;
        const queued = yield* Queue.unbounded<PanelInput>();
        const act = (action: string, body?: unknown) =>
          deviceAction(lease, action, body).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Revyl did not take panel input", { action, cause }),
            ),
            Effect.ignore,
          );
        const held: Array<PanelInput> = [];
        let field: { readonly x: number; readonly y: number } | null = null;
        const next = Effect.gen(function* () {
          const item = held.shift() ?? (yield* Queue.take(queued));
          switch (item.kind) {
            case "act":
              return yield* act(item.action, item.body);
            case "touch":
              if (item.gesture.action === "tap") field = item.gesture.body;
              return yield* act(item.gesture.action, item.gesture.body);
            case "rotate": {
              const target = revylOrientation(item.orientation, lease.preciseOrientation);
              // Revyl reports the screen in the units its taps use: an iOS simulator keeps its
              // portrait framebuffer, which the panel turns, and an Android emulator turns its own.
              lease.screen = yield* deviceAction(lease, "set_orientation", target.body).pipe(
                Effect.andThen(revylJson(lease.apiKey, "GET", proxyRoute(lease, "health"))),
                Effect.flatMap(decodeHealth),
                Effect.map((health): PanelScreen => ({
                  width: health.screen_width,
                  height: health.screen_height,
                  orientation: target.orientation,
                })),
                Effect.tapError((cause) =>
                  Effect.logWarning("Revyl did not rotate the device", { cause }),
                ),
                Effect.orElseSucceed(() => lease.screen),
              );
              return yield* write(tagged(IOS_TAG_SCREEN_CONFIG, lease.screen));
            }
            case "text": {
              // Revyl types at a point, tapping it first, so keys typed meanwhile go in one request.
              held.push(...(yield* Queue.clear(queued)));
              const typing = held.findIndex((later) => later.kind !== "text");
              const text = [item, ...held.splice(0, typing === -1 ? held.length : typing)]
                .flatMap((typed) => (typed.kind === "text" ? [typed.text] : []))
                .join("");
              if (!field) return yield* Effect.logDebug("Dropped panel typing before any tap");
              return yield* act("input", { ...field, text, clear_first: false });
            }
          }
        });
        yield* Effect.forkScoped(Effect.forever(next));

        yield* write(tagged(IOS_TAG_INPUT_ADMITTED));
        yield* write(tagged(IOS_TAG_SCREEN_CONFIG, lease.screen));
        let touch: { readonly start: TouchPoint; readonly at: number } | null = null;
        const modifiers = new Set<number>();
        while (true) {
          for (const frame of yield* pull) {
            if (typeof frame === "string" || frame.length < 2) continue;
            const json = new TextDecoder().decode(frame.subarray(1));
            const panelInput = yield* Effect.gen(function* (): Effect.fn.Return<PanelInput | null> {
              switch (frame[0]) {
                case IOS_MSG_BUTTON: {
                  const action = Option.flatMap(decodeButton(json), ({ button }) =>
                    Option.fromNullishOr(BUTTON_ACTIONS[button]),
                  );
                  return Option.isSome(action) ? { kind: "act", action: action.value } : null;
                }
                case IOS_MSG_ORIENTATION:
                  return Option.match(decodeOrientation(json), {
                    onNone: () => null,
                    onSome: ({ orientation }) => ({ kind: "rotate", orientation }),
                  });
                case IOS_MSG_KEY: {
                  const key = decodeKey(json);
                  if (Option.isNone(key)) return null;
                  const { type, usage } = key.value;
                  if (HID_SHIFT.has(usage) || HID_SHORTCUT.has(usage)) {
                    if (type === "down") modifiers.add(usage);
                    else modifiers.delete(usage);
                    return null;
                  }
                  if (type !== "down" || [...modifiers].some((held) => HID_SHORTCUT.has(held)))
                    return null;
                  const named = HID_KEYS[usage];
                  if (named) return { kind: "act", action: "key", body: { key: named } };
                  const text = hidText(
                    usage,
                    [...modifiers].some((held) => HID_SHIFT.has(held)),
                  );
                  return text === null ? null : { kind: "text", text };
                }
                case IOS_MSG_TOUCH: {
                  const event = decodeTouch(json);
                  if (Option.isNone(event)) return null;
                  const now = yield* Clock.currentTimeMillis;
                  if (event.value.type === "begin") touch = { start: event.value, at: now };
                  if (event.value.type !== "end" || !touch) return null;
                  const gesture = touchAction(
                    touch.start,
                    event.value,
                    now - touch.at,
                    lease.screen,
                  );
                  touch = null;
                  return { kind: "touch", gesture };
                }
                default:
                  return null;
              }
            });
            if (panelInput) yield* Queue.offer(queued, panelInput);
          }
        }
      }),
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  });

  /**
   * serve-sim's input socket for a desktop screen: a Mac's, or a cloud browser's page. Touches and
   * key presses become the screen's own actions, which go one at a time, in order; text typed
   * while one is in flight goes together.
   */
  const screenInput = Effect.fn("RevylDeviceHost.screenInput")(function* <
    A extends { readonly action: string },
  >(
    request: HttpServerRequest.HttpServerRequest,
    target: {
      readonly screen: PanelScreen;
      readonly touch: (start: TouchPoint, end: TouchPoint, heldMs: number, screen: Screen) => A;
      readonly key: (usage: number, held: ReadonlySet<number>) => A | null;
      /** The text an action types, or null for one that types nothing. */
      readonly typed: (action: A) => string | null;
      readonly type: (text: string) => A;
      readonly send: (action: A) => ReturnType<typeof macJson>;
      readonly onInput?: (at: number) => void;
    },
  ) {
    const socket = yield* request.upgrade;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        const { pull } = yield* socket.reader;
        const queued = yield* Queue.unbounded<A>();
        const held: Array<A> = [];
        const next = Effect.gen(function* () {
          let action = held.shift() ?? (yield* Queue.take(queued));
          const first = target.typed(action);
          if (first !== null) {
            held.push(...(yield* Queue.clear(queued)));
            const typing = held.findIndex((later) => target.typed(later) === null);
            const rest = held
              .splice(0, typing === -1 ? held.length : typing)
              .map((typed) => target.typed(typed) ?? "");
            action = target.type([first, ...rest].join(""));
          }
          const sent = action;
          yield* target.send(sent).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Revyl did not take screen input", {
                action: sent.action,
                cause,
              }),
            ),
            Effect.ignore,
          );
        });
        yield* Effect.forkScoped(Effect.forever(next));

        yield* write(tagged(IOS_TAG_INPUT_ADMITTED));
        yield* write(tagged(IOS_TAG_SCREEN_CONFIG, target.screen));
        let touch: { readonly start: TouchPoint; readonly at: number } | null = null;
        const modifiers = new Set<number>();
        while (true) {
          for (const frame of yield* pull) {
            if (typeof frame === "string" || frame.length < 2) continue;
            const json = new TextDecoder().decode(frame.subarray(1));
            const now = yield* Clock.currentTimeMillis;
            let action: A | null = null;
            if (frame[0] === IOS_MSG_KEY) {
              const key = decodeKey(json);
              if (Option.isNone(key)) continue;
              const { type, usage } = key.value;
              if (isModifierKey(usage)) {
                if (type === "down") modifiers.add(usage);
                else modifiers.delete(usage);
                continue;
              }
              if (type === "down") action = target.key(usage, modifiers);
            } else if (frame[0] === IOS_MSG_TOUCH) {
              const event = decodeTouch(json);
              if (Option.isNone(event)) continue;
              if (event.value.type === "begin") touch = { start: event.value, at: now };
              if (event.value.type === "end" && touch) {
                action = target.touch(touch.start, event.value, now - touch.at, target.screen);
                touch = null;
              }
            }
            if (!action) continue;
            target.onInput?.(now);
            yield* Queue.offer(queued, action);
          }
        }
      }),
    ).pipe(Effect.ignoreCause);
    return HttpServerResponse.empty();
  });

  const macInput = (mac: Mac, request: HttpServerRequest.HttpServerRequest) =>
    screenInput<MacScreenAction>(request, {
      screen: mac.screen,
      touch: macTouchAction,
      key: macKeyAction,
      typed: (action) => (action.action === "type" ? action.text : null),
      type: (text) => ({ action: "type", text }),
      send: (action) => macAct(mac, action),
      onInput: (at) => {
        mac.activeAt = at;
      },
    });

  const webInput = (web: WebSession, request: HttpServerRequest.HttpServerRequest) =>
    screenInput<WebPageAction>(request, {
      screen: web.screen,
      touch: webTouchAction,
      key: webKeyAction,
      typed: (action) => (action.action === "input" ? action.body.text : null),
      type: (text) => ({ action: "input", body: { text } }),
      send: (action) => webAct(web, action),
    });

  const serve: NonNullable<DeviceHost.DeviceHostReady["serve"]> = Effect.fn(
    "RevylDeviceHost.serve",
  )(function* (request, hubPath, search) {
    const stream = STREAM_PATH.exec(hubPath);
    const webrtc = WEBRTC_PATH.exec(hubPath);
    const segment = stream?.[1] ?? webrtc?.[1];
    const deviceId = segment === undefined ? search.get("device") : decodeSegment(segment);
    const notFound = HttpServerResponse.text("Not Found", { status: 404 });
    const mac = deviceId === null ? undefined : macs.get(deviceId);
    const web = deviceId === null ? undefined : webs.get(deviceId);
    const lease = Option.getOrUndefined(leaseFor(deviceId));
    const target = mac ?? web ?? lease;
    if (!target) return notFound;
    if (hubPath === API_PATH)
      return HttpServerResponse.jsonUnsafe({
        streamSettings: { transport: "webrtc", iceServers: target.iceServers },
      });
    // The client asks for AVCC or MJPEG first; this answer moves it to WebRTC.
    if (stream)
      return HttpServerResponse.jsonUnsafe(
        { error: "stream_transport_locked", transport: "webrtc" },
        { status: 409 },
      );
    if (mac) mac.activeAt = yield* Clock.currentTimeMillis;
    const answer = Effect.gen(function* () {
      if (hubPath === SCREENSHOT_PATH)
        return HttpServerResponse.uint8Array(
          mac
            ? yield* macScreenshot(mac)
            : web
              ? yield* proxyScreenshot(web)
              : yield* screenshotOf(lease!),
          {
            contentType: "image/png",
            headers: { "cache-control": "no-store, no-transform" },
          },
        );
      if (webrtc?.[2] === "offer") return yield* offer(target, request);
      if (webrtc?.[2] === "close") return yield* closeView(target, request);
      if (hubPath !== INPUT_PATH) return notFound;
      return mac
        ? yield* macInput(mac, request)
        : web
          ? yield* webInput(web, request)
          : yield* input(lease!, request);
    });
    return yield* answer.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Revyl device request failed", { hubPath, cause }).pipe(
          Effect.as(HttpServerResponse.text("Revyl did not answer.", { status: 502 })),
        ),
      ),
    );
  });

  const installPlugin = Effect.fn("RevylDeviceHost.installPlugin")(function* (tool: {
    readonly nodePath: string;
    readonly entryPath: string;
  }) {
    const failed = (cause: unknown) =>
      new DeviceHost.DeviceHostError({ hostId, step: "installing the Revyl plugin", cause });
    const installed = yield* fs
      .readFileString(path.join(agentHome, "config.json"))
      .pipe(Effect.orElseSucceed(() => ""));
    if (installed.includes(`"${PLUGIN}"`) && installed.includes(`"${AGENT_DEVICE_VERSION}"`))
      return;
    const result = yield* runner
      .run({
        command: tool.nodePath,
        args: [tool.entryPath, "plugins", "add", `${PLUGIN}@${AGENT_DEVICE_VERSION}`, "--json"],
        env: agentEnvironment("", hostDir),
        timeout: COMMAND_TIMEOUT,
      })
      .pipe(Effect.mapError(failed));
    if (result.code !== 0)
      return yield* failed(new Error(truncate(result.stdout || result.stderr, 500)));
  });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "RevylDeviceHost.ensureReady",
  )(function* (onPhase) {
    if (ready) return ready;
    yield* onPhase("installing");
    const tool = yield* agentDeviceCli;
    yield* installPlugin(tool);
    cli = tool;
    // Sessions a crashed or killed server left open still bill until their daemons stop.
    const apiKey = yield* currentApiKey.pipe(Effect.orElseSucceed(() => ""));
    const leftovers = yield* fs.readDirectory(hostDir).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      leftovers.filter((name) => name !== "home"),
      (name) => stopDaemon({ session: `t3-${name}`, dir: path.join(hostDir, name), apiKey }),
      { discard: true, concurrency: 4 },
    );
    ready = {
      nodePath: tool.nodePath,
      hub: { origin: apiOrigin ?? REVYL_API },
      devices,
      serve,
      run: () =>
        Effect.succeed({
          stdout: "",
          stderr: "Revyl devices cannot run host commands.",
          code: 127,
        }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return ready;
  });

  const stopAll = Effect.gen(function* () {
    stops++;
    yield* FiberMap.clear(maxAge);
    yield* Effect.forEach([...leases.values()], releaseLease, { discard: true, concurrency: 4 });
    yield* Effect.forEach([...macs.values()], releaseMac, { discard: true, concurrency: 4 });
    yield* Effect.forEach([...webs.values()], releaseWeb, { discard: true, concurrency: 4 });
  }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stopAll);

  const platformAvailability = (platform: DevicePlatform) =>
    (platform === "macos" ? macCredential : currentApiKey).pipe(
      Effect.map((): DevicePlatformAvailability =>
        (
          platform === "macos"
            ? config.macs
            : platform === "web"
              ? config.webApps
              : appUrls[platform]
        )
          ? { platform, available: true }
          : {
              platform,
              available: false,
              reason:
                platform === "macos"
                  ? `Turn on Revyl Macs for ${config.label}.`
                  : platform === "web"
                    ? `Turn on Revyl web apps for ${config.label}.`
                    : `Set an ${platformName(platform)} app URL for ${config.label}.`,
            },
      ),
      Effect.catch((error) =>
        Effect.succeed<DevicePlatformAvailability>({
          platform,
          available: false,
          reason: error.reason,
        }),
      ),
    );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.gen(function* () {
    return {
      id: hostId,
      label: config.label,
      kind: "revyl" as const,
      platforms: [
        yield* platformAvailability("ios"),
        yield* platformAvailability("android"),
        yield* platformAvailability("macos"),
        yield* platformAvailability("web"),
      ],
      hubInstalled: true,
      agentDeviceInstalled: true,
    };
  });

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("RevylDeviceHost.ensureAgentReady")(function* (onPhase) {
      return { ...(yield* ensureReady(onPhase)), agentDevice: null };
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop: stopAll,
  });
});
