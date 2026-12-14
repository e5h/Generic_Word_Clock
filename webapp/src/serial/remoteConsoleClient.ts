import { normalizeSettingsDataFromJson } from "../simulator/luauHost";
import type {
  DeviceConsoleLogEntry,
  RemoteSystemStatus,
  SettingsData,
  ShellHardwareConfig,
} from "../types/clockHost";
import type { LuauBundle, WiringConfig } from "../types/studio";
import {
  buildBundleUploadSteps,
  normalizeDeviceConsoleEntry,
} from "./serialProtocol";

export const DEFAULT_CLOCK_LAN_HOST = "word-clock.local";

export function normalizeClockHost(rawInput: string): string {
  let clean = rawInput.trim();
  clean = clean.replace(/^(https?|wss?):\/\//i, "");
  const slashIdx = clean.indexOf("/");
  if (slashIdx >= 0) {
    clean = clean.slice(0, slashIdx);
  }
  return clean.trim() || DEFAULT_CLOCK_LAN_HOST;
}

export function buildClockHttpOrigin(rawHost: string): string {
  return `http://${normalizeClockHost(rawHost)}`;
}

export function buildClockWsConsoleUrl(rawHost: string): string {
  return `ws://${normalizeClockHost(rawHost)}/ws/console`;
}

export type ParsedWsConsoleEvent =
  | {
      type: "hello";
      engineLogs: boolean;
      activeSlot: string;
    }
  | {
      type: "log";
      entry: DeviceConsoleLogEntry;
    }
  | {
      type: "state";
      engineLogs: boolean;
    }
  | {
      type: "pong";
      uptimeMs: number;
    };

export function parseWsConsoleMessage(rawText: string): ParsedWsConsoleEvent | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  switch (obj.type) {
    case "hello":
      return {
        type: "hello",
        engineLogs: Boolean(obj.engine_logs),
        activeSlot: typeof obj.active_slot === "string" ? obj.active_slot : "app_current",
      };
    case "log":
      return {
        type: "log",
        entry: normalizeDeviceConsoleEntry(obj, "luau"),
      };
    case "state":
      return {
        type: "state",
        engineLogs: Boolean(obj.engine_logs),
      };
    case "pong":
      return {
        type: "pong",
        uptimeMs: typeof obj.uptime_ms === "number" ? Math.floor(obj.uptime_ms) : 0,
      };
    default:
      return null;
  }
}

/**
 * Deduplicates structured device `@WC_LOG` and `/ws/console` entries by `seq`
 * (`seq > 0`), automatically resetting when the device ring buffer resets on reboot (`seq === 1` after higher seq).
 */
export class ConsoleSequenceDeduplicator {
  private readonly seenSeqs = new Set<number>();
  private maxSeq = 0;

  public accept(entry: DeviceConsoleLogEntry): boolean {
    if (entry.seq <= 0) {
      return true;
    }
    if (entry.seq === 1 && this.maxSeq > 1) {
      this.reset();
    }
    if (this.seenSeqs.has(entry.seq)) {
      return false;
    }
    this.seenSeqs.add(entry.seq);
    if (entry.seq > this.maxSeq) {
      this.maxSeq = entry.seq;
    }
    if (this.seenSeqs.size > 1024) {
      const first = this.seenSeqs.values().next().value;
      if (typeof first === "number") {
        this.seenSeqs.delete(first);
      }
    }
    return true;
  }

  public getLatestSeq(): number {
    return this.maxSeq;
  }

  public reset(): void {
    this.seenSeqs.clear();
    this.maxSeq = 0;
  }
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export type WsConsoleConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface WsConsoleClientState {
  status: WsConsoleConnectionStatus;
  host: string;
  engineLogs: boolean;
  activeSlot: string;
  errorMessage: string | null;
}

export class WifiConsoleWebSocketClient {
  private ws: WebSocketLike | null = null;
  private readonly createSocket: (url: string) => WebSocketLike;
  private readonly dedup = new ConsoleSequenceDeduplicator();
  private state: WsConsoleClientState = {
    status: "disconnected",
    host: DEFAULT_CLOCK_LAN_HOST,
    engineLogs: false,
    activeSlot: "",
    errorMessage: null,
  };

  private readonly stateListeners = new Set<(s: WsConsoleClientState) => void>();
  private readonly logListeners = new Set<(entry: DeviceConsoleLogEntry) => void>();

  constructor(options?: {
    createWebSocket?: (url: string) => WebSocketLike;
    onStateChange?: (state: WsConsoleClientState) => void;
    onLog?: (entry: DeviceConsoleLogEntry) => void;
  }) {
    this.createSocket =
      options?.createWebSocket ??
      ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    if (options?.onStateChange) {
      this.stateListeners.add(options.onStateChange);
    }
    if (options?.onLog) {
      this.logListeners.add(options.onLog);
    }
  }

  public getState(): WsConsoleClientState {
    return { ...this.state };
  }

  public subscribeState(cb: (s: WsConsoleClientState) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  public subscribeLog(cb: (entry: DeviceConsoleLogEntry) => void): () => void {
    this.logListeners.add(cb);
    return () => {
      this.logListeners.delete(cb);
    };
  }

  public connect(rawHost: string): void {
    this.disconnect();
    const cleanHost = normalizeClockHost(rawHost);
    const wsUrl = buildClockWsConsoleUrl(cleanHost);

    this.updateState({
      status: "connecting",
      host: cleanHost,
      errorMessage: null,
    });

    let sock: WebSocketLike;
    try {
      sock = this.createSocket(wsUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateState({
        status: "error",
        errorMessage: `Unable to open ${wsUrl}: ${msg}`,
      });
      return;
    }

    this.ws = sock;

    sock.onopen = () => {
      if (this.ws !== sock) return;
      this.updateState({
        status: "connected",
        errorMessage: null,
      });
    };

    sock.onmessage = (ev) => {
      if (this.ws !== sock) return;
      const rawData = typeof ev.data === "string" ? ev.data : String(ev.data ?? "");
      const parsed = parseWsConsoleMessage(rawData);
      if (!parsed) return;

      if (parsed.type === "hello") {
        this.updateState({
          status: "connected",
          engineLogs: parsed.engineLogs,
          activeSlot: parsed.activeSlot,
          errorMessage: null,
        });
      } else if (parsed.type === "state") {
        this.updateState({
          engineLogs: parsed.engineLogs,
        });
      } else if (parsed.type === "log") {
        if (this.dedup.accept(parsed.entry)) {
          this.emitLog(parsed.entry);
        }
      }
    };

    sock.onerror = () => {
      if (this.ws !== sock) return;
      const httpsHint =
        typeof window !== "undefined" && window.location?.protocol === "https:"
          ? " (Note: HTTPS pages may block plain ws:// LAN sockets unless allowed in site settings; run locally or use USB-C WebSerial.)"
          : " (Hold WIFI 0.5s on the clock so its web portal is active.)";
      this.updateState({
        status: "error",
        errorMessage: `WebSocket connection to ${wsUrl} failed.${httpsHint}`,
      });
    };

    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      if (this.state.status !== "error") {
        this.updateState({
          status: "disconnected",
        });
      }
    };
  }

  public disconnect(): void {
    const active = this.ws;
    this.ws = null;
    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      try {
        active.close();
      } catch {
        // Ignore socket close error
      }
    }
    this.updateState({
      status: "disconnected",
    });
  }

  public setEngineLogs(enabled: boolean): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({ cmd: "set_engine_logs", enabled }));
  }

  public clearDeviceLogs(): void {
    this.dedup.reset();
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({ cmd: "clear" }));
  }

  public resetDeduplicator(): void {
    this.dedup.reset();
  }

  private updateState(patch: Partial<WsConsoleClientState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    const snap = { ...this.state };
    for (const cb of this.stateListeners) {
      cb(snap);
    }
  }

  private emitLog(entry: DeviceConsoleLogEntry): void {
    for (const cb of this.logListeners) {
      cb(entry);
    }
  }
}

async function fetchClockJson<T>(
  rawHost: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const url = `${buildClockHttpOrigin(rawHost)}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`Invalid JSON from ${url} (HTTP ${res.status})`);
    }
  }
  if (!res.ok || parsed.ok === false) {
    const errCode =
      typeof parsed.error === "string" ? parsed.error : `http_${res.status}`;
    throw new Error(`${path} failed: ${errCode}`);
  }
  return parsed as unknown as T;
}

export function fetchLanSystemStatus(rawHost: string): Promise<RemoteSystemStatus> {
  return fetchClockJson<RemoteSystemStatus>(rawHost, "/api/system/status");
}

export async function saveLanHardwareConfig(
  rawHost: string,
  config: Partial<ShellHardwareConfig>,
): Promise<void> {
  await fetchClockJson(rawHost, "/api/system/config", {
    method: "POST",
    body: JSON.stringify({
      hostname: config.hostname,
      jp1_mode: config.jp1_mode,
      tz_posix: config.tz_posix,
      ntp_server: config.ntp_server,
    }),
  });

  if (config.wifi_ssid && config.wifi_ssid.trim().length > 0 && config.wifi_pass) {
    await fetchClockJson(rawHost, "/api/system/wifi/connect", {
      method: "POST",
      body: JSON.stringify({
        ssid: config.wifi_ssid.trim(),
        password: config.wifi_pass,
      }),
    });
  }
}

export async function syncLanClockTime(
  rawHost: string,
  date: Date = new Date(),
  tzPosix?: string,
  ntpServer?: string,
): Promise<void> {
  const payload: Record<string, unknown> = {
    epoch: Math.floor(date.getTime() / 1000),
  };
  if (tzPosix && tzPosix.trim().length > 0) {
    payload.tz_posix = tzPosix.trim();
  }
  if (ntpServer && ntpServer.trim().length > 0) {
    payload.ntp_server = ntpServer.trim();
  }
  await fetchClockJson(rawHost, "/api/system/time", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface RemoteActiveLayoutPayload {
  width: number;
  height: number;
  ledCount: number;
  wiring: WiringConfig;
  rows: string[];
  hasCustomWords?: boolean;
  customWords?: string[];
}

export function fetchLanActiveLayout(
  rawHost: string,
): Promise<RemoteActiveLayoutPayload> {
  return fetchClockJson<RemoteActiveLayoutPayload>(rawHost, "/api/app/layout");
}

export async function fetchLanAppSettings(rawHost: string): Promise<SettingsData> {
  const raw = await fetchClockJson<SettingsData>(rawHost, "/api/app/settings");
  return normalizeSettingsDataFromJson(raw);
}

export async function pushLanAppSettings(
  rawHost: string,
  settingsJson: string,
): Promise<SettingsData> {
  const raw = await fetchClockJson<SettingsData>(rawHost, "/api/app/settings", {
    method: "POST",
    body: settingsJson,
  });
  return normalizeSettingsDataFromJson(raw);
}

export interface LanBundleSlotSummary {
  ok: boolean;
  active_slot: string;
  has_current: boolean;
  has_last_good: boolean;
  fallback: boolean;
  files: Array<{ name: string; size: number }>;
}

export async function pullLanActiveBundleFiles(rawHost: string): Promise<{
  activeSlot: string;
  fallback: boolean;
  files: Partial<Record<"layout.luau" | "settings_schema.luau" | "clock.luau", string>>;
}> {
  const summary = await fetchClockJson<LanBundleSlotSummary>(
    rawHost,
    "/api/system/bundle",
  );
  const origin = buildClockHttpOrigin(rawHost);
  const files: Partial<
    Record<"layout.luau" | "settings_schema.luau" | "clock.luau", string>
  > = {};

  const wanted: Array<"layout.luau" | "settings_schema.luau" | "clock.luau"> = [
    "layout.luau",
    "settings_schema.luau",
    "clock.luau",
  ];

  for (const name of wanted) {
    if (!summary.files.some((f) => f.name === name)) {
      continue;
    }
    const res = await fetch(
      `${origin}/api/system/bundle/file?name=${encodeURIComponent(name)}`,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch ${name} (HTTP ${res.status})`);
    }
    files[name] = await res.text();
  }

  return {
    activeSlot: summary.active_slot,
    fallback: summary.fallback,
    files,
  };
}

export async function uploadBundleAndSettingsOverLan(
  rawHost: string,
  bundle: LuauBundle,
  settingsJson?: string,
  onProgress?: (fraction: number, message: string) => void,
): Promise<void> {
  const steps = buildBundleUploadSteps(bundle);
  const totalSteps = steps.length + (settingsJson ? 1 : 0);

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    onProgress?.(i / totalSteps, step.description);
    const endpoint =
      step.cmd === "BUNDLE_BEGIN"
        ? "/api/system/bundle/begin"
        : step.cmd === "BUNDLE_CHUNK"
          ? "/api/system/bundle/chunk"
          : "/api/system/bundle/commit";
    await fetchClockJson(rawHost, endpoint, {
      method: "POST",
      body: JSON.stringify(step.payload),
    });
  }

  if (settingsJson && settingsJson.trim().length > 0) {
    onProgress?.(steps.length / totalSteps, "Pushing settings_data.json over Wi-Fi...");
    await pushLanAppSettings(rawHost, settingsJson);
  }

  onProgress?.(1, "Bundle & settings hot-reloaded over Wi-Fi!");
}

export async function rollbackLanBundle(rawHost: string): Promise<void> {
  await fetchClockJson(rawHost, "/api/system/bundle/rollback", {
    method: "POST",
    body: "{}",
  });
}

export async function uploadOtaFirmwareOverLan(
  rawHost: string,
  firmwareBytes: Uint8Array,
): Promise<{ partition: string }> {
  const url = `${buildClockHttpOrigin(rawHost)}/api/ota`;
  const copy = new Uint8Array(firmwareBytes.byteLength);
  copy.set(firmwareBytes);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
    },
    body: copy.buffer,
  });
  const text = await res.text();
  const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok || parsed.ok === false) {
    throw new Error(
      `OTA update failed: ${
        typeof parsed.error === "string" ? parsed.error : `http_${res.status}`
      }`,
    );
  }
  return {
    partition: typeof parsed.partition === "string" ? parsed.partition : "ota",
  };
}
