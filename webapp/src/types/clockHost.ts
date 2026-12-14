export type IndicatorId = "internet" | "status";
export type IndicatorMode = "off" | "on" | "blink_fast" | "blink_slow" | "breathe";

export type ButtonId = "wifi" | "color" | "light";
export type ButtonAction =
  | "pressed"
  | "press_released"
  | "held"
  | "repeat"
  | "hold_released";

export type WifiMode = "off" | "connecting" | "connected" | "ap_portal" | "error";
export type Jp1Mode = "button" | "sensor";

export interface DateTimeTable {
  year: number;
  month: number;
  day: number;
  hour: number;
  min: number;
  sec: number;
  wday: number;
  valid: boolean;
  batteryLow: boolean;
}

export interface NetStateTable {
  mode: WifiMode;
  staConnected: boolean;
  apActive: boolean;
  portalActive: boolean;
  ip: string;
  ssid: string;
  hasSavedCredentials: boolean;
  jp1Mode: Jp1Mode;
}

export interface HttpResponseTable {
  status: number;
  contentType?: string;
  body: string;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export type TimeDisplayMode = "floor" | "nearest";
export type BirthdayEffect = "rainbow" | "snake" | "pulse" | "solid";
export type TransitionEffect =
  | "terminal"
  | "snake_fade"
  | "matrix_drop"
  | "cipher_roll"
  | "ember_dissolve"
  | "none";

export interface BirthdayEntry {
  month: number;
  day: number;
  label: string;
  words: string[];
  effect: BirthdayEffect;
  primaryColor: RgbColor;
  secondaryColor: RgbColor;
}

export interface SettingsData {
  version: number;
  timeDisplayMode?: TimeDisplayMode;
  prefixColor: RgbColor;
  hourColor: RgbColor;
  transitionEffect?: TransitionEffect;
  transitionCharStepMs?: number;
  transitionDecayMs?: number;
  cursorBlinkCount?: number;
  manualBrightnessPct: number;
  nightDimEnabled: boolean;
  ambientMinPct: number;
  ambientMaxPct: number;
  scheduledSyncEnabled: boolean;
  scheduledSyncHour: number;
  birthdays: BirthdayEntry[];
  [key: string]: unknown;
}

export type SchemaFieldType =
  | "color"
  | "boolean"
  | "enum"
  | "number"
  | "string"
  | "string_list"
  | "table_list";

export interface SchemaFieldDescriptor {
  key: string;
  label: string;
  group?: string;
  type: SchemaFieldType;
  description?: string;
  toggleLabel?: string;
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  placeholder?: string;
  options?: string[];
  optionLabels?: Record<string, string>;
  itemLabel?: string;
  itemFields?: SchemaFieldDescriptor[];
}

export interface SchemaDocument {
  version: number;
  title: string;
  customWords?: string[];
  fields: SchemaFieldDescriptor[];
}

export interface CommittedLedFrame {
  /** Active pixel count (`1 .. 256`). */
  ledCount: number;
  /** Global brightness (`0 .. 100`). */
  globalBrightnessPct: number;
  /** Committed post-gamma hardware PWM RGB bytes (`length = ledCount * 3`). */
  gammaRgb: Uint8Array;
  /** Committed unscaled linear color bytes (`length = ledCount * 3`) before global/gamma scaling. */
  rawRgb: Uint8Array;
  /** Committed effective brightness percentage (`0 .. 100`) per pixel (`length = ledCount`). */
  effectivePct: Uint8Array;
  /** Monotonic frame sequence counter incremented on every `led.show()`. */
  frameSeq: number;
}

export interface IndicatorStateSnapshot {
  internet: IndicatorMode;
  status: IndicatorMode;
}

export interface ClockLogEntry {
  uptimeMs: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface DeviceConsoleLogEntry {
  seq: number;
  ts_ms: number;
  src: "luau" | "engine" | "sim" | "serial";
  level: "info" | "warn" | "error";
  slot: string;
  msg: string;
}

export type WebSerialVerb =
  | "PING"
  | "SET_TIME"
  | "GET_CONFIG"
  | "SET_CONFIG"
  | "BUNDLE_BEGIN"
  | "BUNDLE_CHUNK"
  | "BUNDLE_COMMIT"
  | "BUNDLE_ROLLBACK"
  | "APP_HTTP"
  | "SET_LOG_STREAM"
  | "GET_LOGS";

export interface SetLogStreamResponse {
  ok: boolean;
  usb_logs: boolean;
  engine_logs: boolean;
  active_slot: string;
}

export interface GetLogsResponse {
  ok: boolean;
  latest_seq: number;
  usb_logs: boolean;
  engine_logs: boolean;
  active_slot: string;
  logs: DeviceConsoleLogEntry[];
}

export interface RemoteSystemStatus {
  ok: boolean;
  build?: {
    git_describe: string;
    git_sha: string;
    git_dirty: boolean;
    git_commit_count: number;
    build_date: string;
    build_time: string;
    idf_ver: string;
    flash_mb: number;
  };
  time?: {
    epoch: number;
    year: number;
    month: number;
    day: number;
    hour: number;
    min: number;
    sec: number;
    wday: number;
    valid: boolean;
    battery_low: boolean;
    tz_posix: string;
    ntp_server: string;
    uptime_ms: number;
  };
  wifi?: {
    mode: WifiMode;
    sta_connected: boolean;
    ap_active: boolean;
    portal_active: boolean;
    ip: string;
    ssid: string;
    has_password: boolean;
    hostname: string;
    mdns: string;
  };
  hardware?: {
    jp1_mode: Jp1Mode;
    free_heap: number;
    min_free_heap: number;
  };
  luau?: {
    active_slot: string;
    heap_live: number;
    heap_peak: number;
    heap_limit: number;
    bundle_bytes: number;
    has_last_good: boolean;
    storage_mounted: boolean;
    storage_used: number;
    storage_total: number;
    log_count: number;
    logs: string;
    engine_logs: boolean;
  };
}

export interface PingResponsePayload {
  version: string;
  git_tag: string;
  git_sha?: string;
  git_dirty: boolean;
  build_time: string;
  flash_mb: number;
  active_slot: string;
  jp1_mode: Jp1Mode;
  time?: {
    epoch: number;
    year: number;
    month: number;
    day: number;
    hour: number;
    min: number;
    sec: number;
    wday: number;
    valid: boolean;
    battery_low: boolean;
  };
  wifi?: {
    mode: WifiMode;
    sta_connected: boolean;
    ap_active: boolean;
    portal_active: boolean;
    ip: string;
    ssid: string;
    has_saved_credentials: boolean;
  };
}

export interface ShellHardwareConfig {
  wifi_ssid: string;
  wifi_pass?: string;
  has_password?: boolean;
  hostname: string;
  jp1_mode: Jp1Mode;
  tz_posix: string;
  ntp_server: string;
}

export interface BundledFirmwareFileEntry {
  name: string;
  address: number;
  addressHex: string;
  url: string;
  size: number;
}

export interface BundledFirmwareManifest {
  available: boolean;
  chip?: string;
  flashMode?: "dio" | "qio" | "dout" | "qout";
  flashFreq?: "80m" | "40m";
  flashSize?: "4MB" | "8MB" | "2MB";
  files: BundledFirmwareFileEntry[];
}
