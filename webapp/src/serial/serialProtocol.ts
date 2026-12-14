import { MAX_LUAU_BUNDLE_BYTES } from "../codegen/luauCodegen";
import type {
  DeviceConsoleLogEntry,
  GetLogsResponse,
  PingResponsePayload,
  SetLogStreamResponse,
  ShellHardwareConfig,
  WebSerialVerb,
} from "../types/clockHost";
import type { LuauBundle } from "../types/studio";

/** Matches `SERIAL_MAX_LINE_BYTES (4096u)` in `esp32-c3-web/main/serial_cmd.c`. */
export const WC_SERIAL_MAX_LINE_BYTES = 4096;
/** Raw slice size per `BUNDLE_CHUNK` (`2048 B` raw -> `2732 B` base64, well below `4096 B` line cap). */
export const WC_BUNDLE_CHUNK_RAW_BYTES = 2048;
export const WC_SERIAL_BAUD_RATE = 115200;

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    out += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : "=";
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f] : "=";
  }
  return out;
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("Invalid base64 length");
  }

  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;

  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i]);
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error("Invalid base64 character");
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triplet >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triplet >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triplet & 0xff;
  }
  return out;
}

/**
 * Formats a host-to-device `@WC_REQ <id> <cmd> <json>\n` frame and asserts that it
 * fits strictly inside `SERIAL_MAX_LINE_BYTES` (`4096` bytes) of `serial_cmd.c`.
 */
export function encodeWcRequestLine(
  id: string | number,
  cmd: WebSerialVerb,
  payload: Record<string, unknown> = {},
): string {
  const safeId = String(id).trim();
  if (!safeId || /\s/.test(safeId)) {
    throw new Error(`Invalid @WC_REQ id '${String(id)}'`);
  }
  const json = JSON.stringify(payload);
  const line = `@WC_REQ ${safeId} ${cmd} ${json}\n`;
  const byteLen = new TextEncoder().encode(line).byteLength;
  if (byteLen >= WC_SERIAL_MAX_LINE_BYTES) {
    throw new Error(
      `@WC_REQ line (${byteLen} B) exceeds ESP32 SERIAL_MAX_LINE_BYTES (${WC_SERIAL_MAX_LINE_BYTES} B)`,
    );
  }
  return line;
}

export interface ParsedWcResponseFrame {
  id: string;
  ok: boolean;
  payload: Record<string, unknown>;
  rawLine: string;
}

export function parseWcResponseLine(rawLine: string): ParsedWcResponseFrame | null {
  const markerIdx = rawLine.indexOf("@WC_RES ");
  if (markerIdx < 0) {
    return null;
  }
  const framePart = rawLine.slice(markerIdx).trim();
  const match = /^@WC_RES\s+(\S+)\s+([01])\s+([\s\S]+)$/.exec(framePart);
  if (!match) {
    return null;
  }
  const [, id, okBit, jsonStr] = match;
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(jsonStr) as unknown;
    parsed =
      val && typeof val === "object" && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : { value: val };
  } catch {
    parsed = { error: "malformed_device_json", raw: jsonStr };
  }

  return {
    id,
    ok: okBit === "1",
    payload: parsed,
    rawLine: framePart,
  };
}

export function normalizeDeviceConsoleEntry(
  raw: Record<string, unknown>,
  fallbackSrc: DeviceConsoleLogEntry["src"] = "luau",
): DeviceConsoleLogEntry {
  const seq =
    typeof raw.seq === "number" && Number.isFinite(raw.seq)
      ? Math.max(0, Math.floor(raw.seq))
      : 0;
  const tsMs =
    typeof raw.ts_ms === "number" && Number.isFinite(raw.ts_ms)
      ? Math.max(0, Math.floor(raw.ts_ms))
      : 0;
  const src: DeviceConsoleLogEntry["src"] =
    raw.src === "engine"
      ? "engine"
      : raw.src === "luau"
        ? "luau"
        : raw.src === "sim"
          ? "sim"
          : raw.src === "serial"
            ? "serial"
            : fallbackSrc;
  const level: DeviceConsoleLogEntry["level"] =
    raw.level === "error" || raw.level === "warn" ? raw.level : "info";
  const slot = typeof raw.slot === "string" && raw.slot.length > 0 ? raw.slot : "app_current";
  const msg = typeof raw.msg === "string" ? raw.msg : String(raw.msg ?? "");

  return {
    seq,
    ts_ms: tsMs,
    src,
    level,
    slot,
    msg,
  };
}

export function parseWcLogLine(rawLine: string): DeviceConsoleLogEntry | null {
  const markerIdx = rawLine.indexOf("@WC_LOG ");
  if (markerIdx < 0) {
    return null;
  }
  const jsonPart = rawLine.slice(markerIdx + "@WC_LOG ".length).trim();
  if (!jsonPart.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(jsonPart) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return normalizeDeviceConsoleEntry(parsed as Record<string, unknown>, "luau");
  } catch {
    return null;
  }
}

/**
 * Streaming line accumulator for USB-Serial-JTAG / UART0 traffic that cleanly separates
 * `@WC_RES` and `@WC_LOG` frames from interleaved `ESP_LOG` lines and tolerates arbitrary packet splits.
 */
export class WcSerialFrameParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private buffer = "";
  private readonly onResponse: (frame: ParsedWcResponseFrame) => void;
  private readonly onLogLine?: (line: string) => void;
  private readonly onStructuredLog?: (entry: DeviceConsoleLogEntry) => void;

  constructor(
    onResponse: (frame: ParsedWcResponseFrame) => void,
    onLogLine?: (line: string) => void,
    onStructuredLog?: (entry: DeviceConsoleLogEntry) => void,
  ) {
    this.onResponse = onResponse;
    this.onLogLine = onLogLine;
    this.onStructuredLog = onStructuredLog;
  }

  public feedBytes(chunk: Uint8Array): void {
    const decoded = this.decoder.decode(chunk, { stream: true });
    this.feedText(decoded);
  }

  public feedText(text: string): void {
    this.buffer += text;
    let nlIdx = this.buffer.indexOf("\n");
    while (nlIdx >= 0) {
      const rawLine = this.buffer.slice(0, nlIdx).replace(/\r$/g, "");
      this.buffer = this.buffer.slice(nlIdx + 1);
      this.processCompleteLine(rawLine);
      nlIdx = this.buffer.indexOf("\n");
    }
  }

  public reset(): void {
    this.buffer = "";
  }

  private processCompleteLine(line: string): void {
    if (line.length === 0) return;

    const resIdx = line.indexOf("@WC_RES ");
    const logIdx = line.indexOf("@WC_LOG ");

    // Both @WC_LOG and @WC_RES on the same line (e.g. truncated @WC_LOG followed by @WC_RES):
    // process the log segment first and NEVER swallow the @WC_RES response frame!
    if (logIdx >= 0 && resIdx > logIdx) {
      if (logIdx > 0) {
        const prefixNoise = line.slice(0, logIdx).trim();
        if (prefixNoise.length > 0) {
          this.onLogLine?.(prefixNoise);
        }
      }
      const logPart = line.slice(logIdx, resIdx).trim();
      const entry = parseWcLogLine(logPart);
      if (entry) {
        this.onStructuredLog?.(entry);
        this.onLogLine?.(
          `[${entry.src}:${entry.level}] (${entry.ts_ms}ms #${entry.seq}) ${entry.msg}`,
        );
      } else if (logPart.length > 0) {
        this.onLogLine?.(logPart);
      }

      const resPart = line.slice(resIdx);
      const parsedRes = parseWcResponseLine(resPart);
      if (parsedRes) {
        this.onLogLine?.(parsedRes.rawLine);
        this.onResponse(parsedRes);
      } else if (resPart.trim().length > 0) {
        this.onLogLine?.(resPart.trim());
      }
      return;
    }

    if (resIdx >= 0 && logIdx > resIdx) {
      if (resIdx > 0) {
        const prefixNoise = line.slice(0, resIdx).trim();
        if (prefixNoise.length > 0) {
          this.onLogLine?.(prefixNoise);
        }
      }
      const resPart = line.slice(resIdx, logIdx).trim();
      const parsedRes = parseWcResponseLine(resPart);
      if (parsedRes) {
        this.onLogLine?.(parsedRes.rawLine);
        this.onResponse(parsedRes);
      } else if (resPart.length > 0) {
        this.onLogLine?.(resPart);
      }

      const logPart = line.slice(logIdx);
      const entry = parseWcLogLine(logPart);
      if (entry) {
        this.onStructuredLog?.(entry);
        this.onLogLine?.(
          `[${entry.src}:${entry.level}] (${entry.ts_ms}ms #${entry.seq}) ${entry.msg}`,
        );
      } else if (logPart.trim().length > 0) {
        this.onLogLine?.(logPart.trim());
      }
      return;
    }

    let firstMarkerIdx = -1;
    let markerKind: "res" | "log" | null = null;

    if (resIdx >= 0) {
      firstMarkerIdx = resIdx;
      markerKind = "res";
    } else if (logIdx >= 0) {
      firstMarkerIdx = logIdx;
      markerKind = "log";
    }

    if (firstMarkerIdx > 0) {
      const prefixNoise = line.slice(0, firstMarkerIdx).trim();
      if (prefixNoise.length > 0) {
        this.onLogLine?.(prefixNoise);
      }
    }

    if (markerKind === "res") {
      const tail = line.slice(firstMarkerIdx);
      const parsed = parseWcResponseLine(tail);
      if (parsed) {
        this.onLogLine?.(parsed.rawLine);
        this.onResponse(parsed);
        return;
      }
    } else if (markerKind === "log") {
      const tail = line.slice(firstMarkerIdx);
      const entry = parseWcLogLine(tail);
      if (entry) {
        this.onStructuredLog?.(entry);
        this.onLogLine?.(
          `[${entry.src}:${entry.level}] (${entry.ts_ms}ms #${entry.seq}) ${entry.msg}`,
        );
        return;
      }
    }

    this.onLogLine?.(line);
  }
}

export interface BundleCommandStep {
  cmd: "BUNDLE_BEGIN" | "BUNDLE_CHUNK" | "BUNDLE_COMMIT";
  payload: Record<string, unknown>;
  description: string;
  cumulativeBytes: number;
  totalBytes: number;
}

/**
 * Builds the exact `BUNDLE_BEGIN` -> `BUNDLE_CHUNK` (`<= 2048 B` slices) -> `BUNDLE_COMMIT`
 * command sequence for uploading a 3-file Luau bundle to `/fs/app_current/`.
 */
export function buildBundleUploadSteps(
  bundle: LuauBundle,
  chunkSizeBytes = WC_BUNDLE_CHUNK_RAW_BYTES,
): BundleCommandStep[] {
  const safeChunkSize = Math.max(128, Math.min(WC_BUNDLE_CHUNK_RAW_BYTES, Math.floor(chunkSizeBytes)));
  const encoder = new TextEncoder();

  const files: Array<{ name: "layout.luau" | "settings_schema.luau" | "clock.luau"; bytes: Uint8Array }> = [
    { name: "layout.luau", bytes: encoder.encode(bundle.layoutLuau) },
    { name: "settings_schema.luau", bytes: encoder.encode(bundle.settingsSchemaLuau) },
    { name: "clock.luau", bytes: encoder.encode(bundle.clockLuau) },
  ];

  const totalBytes = files.reduce((acc, f) => acc + f.bytes.byteLength, 0);
  if (totalBytes <= 0 || totalBytes > MAX_LUAU_BUNDLE_BYTES) {
    throw new Error(
      `Bundle size (${totalBytes} B) is outside valid 1..${MAX_LUAU_BUNDLE_BYTES} B range`,
    );
  }

  const steps: BundleCommandStep[] = [
    {
      cmd: "BUNDLE_BEGIN",
      payload: { total_bytes: totalBytes },
      description: `Open staging slot (${totalBytes} bytes)`,
      cumulativeBytes: 0,
      totalBytes,
    },
  ];

  let sentSoFar = 0;
  for (const file of files) {
    if (file.bytes.byteLength === 0) {
      steps.push({
        cmd: "BUNDLE_CHUNK",
        payload: { file: file.name, offset: 0, data_b64: "" },
        description: `Write ${file.name} (0 B)`,
        cumulativeBytes: sentSoFar,
        totalBytes,
      });
      continue;
    }

    for (let offset = 0; offset < file.bytes.byteLength; offset += safeChunkSize) {
      const slice = file.bytes.subarray(
        offset,
        Math.min(file.bytes.byteLength, offset + safeChunkSize),
      );
      sentSoFar += slice.byteLength;
      steps.push({
        cmd: "BUNDLE_CHUNK",
        payload: {
          file: file.name,
          offset,
          data_b64: encodeBytesToBase64(slice),
        },
        description: `Uploading ${file.name} (${Math.min(
          file.bytes.byteLength,
          offset + slice.byteLength,
        )}/${file.bytes.byteLength} B)`,
        cumulativeBytes: sentSoFar,
        totalBytes,
      });
    }
  }

  steps.push({
    cmd: "BUNDLE_COMMIT",
    payload: {},
    description: "Atomically commit bundle & hot-reload Luau VM",
    cumulativeBytes: totalBytes,
    totalBytes,
  });

  return steps;
}

export function isWebSerialSupported(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

/**
 * Builds the `APP_HTTP` request payload. When `body` is a JSON object or array string,
 * passes the parsed JSON structure directly (`cJSON_IsObject` / `cJSON_IsArray` in
 * `esp32-c3-web/main/serial_cmd.c`) to eliminate pretty-print whitespace and double-escaped quotes,
 * keeping full 16-birthday `POST /settings` frames comfortably under `4096` bytes.
 */
export function buildAppHttpCommandPayload(
  method: string,
  path: string,
  body: string | Record<string, unknown> | unknown[] = "",
): Record<string, unknown> {
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed !== null && typeof parsed === "object") {
          return { method, path, body: parsed };
        }
      } catch {
        // Non-JSON body; fall through to raw string
      }
    }
    return { method, path, body };
  }
  return { method, path, body };
}

export interface SerialPortDuplexAdapter {
  writeLine(line: string): Promise<void>;
  close(): Promise<void>;
}

interface PendingCommand {
  cmd: WebSerialVerb;
  resolve: (frame: ParsedWcResponseFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class WebSerialClockClient {
  private port: SerialPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private customAdapter: SerialPortDuplexAdapter | null = null;

  private readonly parser: WcSerialFrameParser;
  private readonly pending = new Map<string, PendingCommand>();
  private nextReqSeq = 1;
  private connected = false;
  private readonly logListeners = new Set<(line: string) => void>();
  private readonly consoleEntryListeners = new Set<
    (entry: DeviceConsoleLogEntry) => void
  >();
  private readonly disconnectListeners = new Set<() => void>();

  constructor(options?: {
    onLogLine?: (line: string) => void;
    onConsoleEntry?: (entry: DeviceConsoleLogEntry) => void;
    onDisconnect?: () => void;
  }) {
    if (options?.onLogLine) {
      this.logListeners.add(options.onLogLine);
    }
    if (options?.onConsoleEntry) {
      this.consoleEntryListeners.add(options.onConsoleEntry);
    }
    if (options?.onDisconnect) {
      this.disconnectListeners.add(options.onDisconnect);
    }
    this.parser = new WcSerialFrameParser(
      (frame) => this.handleResponseFrame(frame),
      (line) => this.emitLog(line),
      (entry) => this.emitConsoleEntry(entry),
    );
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getSerialPort(): SerialPort | null {
    return this.port;
  }

  public onLog(cb: (line: string) => void): () => void {
    this.logListeners.add(cb);
    return () => {
      this.logListeners.delete(cb);
    };
  }

  public onConsoleEntry(cb: (entry: DeviceConsoleLogEntry) => void): () => void {
    this.consoleEntryListeners.add(cb);
    return () => {
      this.consoleEntryListeners.delete(cb);
    };
  }

  public onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => {
      this.disconnectListeners.delete(cb);
    };
  }

  /** Connects via browser WebSerial `SerialPort` at `115200` baud. */
  public async connectBrowserPort(existingPort?: SerialPort): Promise<void> {
    if (this.connected) {
      await this.disconnect();
    }
    if (!isWebSerialSupported() && !existingPort) {
      throw new Error("WebSerial API is not available in this browser");
    }

    const chosenPort = existingPort ?? (await navigator.serial.requestPort());
    await chosenPort.open({ baudRate: WC_SERIAL_BAUD_RATE });

    if (typeof chosenPort.setSignals === "function") {
      try {
        await chosenPort.setSignals({ requestToSend: false });
        await chosenPort.setSignals({ dataTerminalReady: false });
      } catch {
        // Ignore on virtual/mocked ports without setSignals support
      }
    }

    if (!chosenPort.readable || !chosenPort.writable) {
      await chosenPort.close();
      throw new Error("Selected serial port does not expose readable/writable streams");
    }

    this.port = chosenPort;
    this.writer = chosenPort.writable.getWriter();
    this.reader = chosenPort.readable.getReader();
    this.connected = true;
    this.parser.reset();

    // Flush any partial boot noise in the ESP32-C3 UART0 / USB-Serial-JTAG RX line accumulator
    // so the very first `@WC_REQ` frame begins cleanly at column 0.
    try {
      await this.writer.write(new Uint8Array([0x0a]));
    } catch {
      // Ignore initial newline flush failure if port disconnects immediately
    }

    void this.runReadLoop();
  }

  /** Connects to an injected duplex transport for deterministic headless testing. */
  public attachTestAdapter(
    adapter: SerialPortDuplexAdapter,
  ): (incomingChunk: string | Uint8Array) => void {
    this.customAdapter = adapter;
    this.connected = true;
    this.parser.reset();
    return (chunk: string | Uint8Array) => {
      if (typeof chunk === "string") {
        this.parser.feedText(chunk);
      } else {
        this.parser.feedBytes(chunk);
      }
    };
  }

  public async disconnect(): Promise<void> {
    this.connected = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Serial connection closed"));
    }
    this.pending.clear();

    if (this.customAdapter) {
      const ad = this.customAdapter;
      this.customAdapter = null;
      await ad.close();
      return;
    }

    try {
      if (this.reader) {
        await this.reader.cancel();
        this.reader.releaseLock();
      }
    } catch {
      // Ignore stream cancel error during teardown
    }
    this.reader = null;

    try {
      if (this.writer) {
        this.writer.releaseLock();
      }
    } catch {
      // Ignore writer release error
    }
    this.writer = null;

    try {
      if (this.port) {
        await this.port.close();
      }
    } catch {
      // Ignore port close error
    }
    this.port = null;
  }

  public async sendCommand<T = Record<string, unknown>>(
    cmd: WebSerialVerb,
    payload: Record<string, unknown> = {},
    timeoutMs = 5000,
  ): Promise<T> {
    if (!this.connected) {
      throw new Error("Not connected to Word Clock serial port");
    }

    const id = String(this.nextReqSeq++);
    const line = encodeWcRequestLine(id, cmd, payload);
    this.emitLog(`>> ${line.trimEnd()}`);

    const responsePromise = new Promise<ParsedWcResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for @WC_RES ${id} (${cmd})`));
      }, timeoutMs);
      this.pending.set(id, { cmd, resolve, reject, timer });
    });

    try {
      if (this.customAdapter) {
        await this.customAdapter.writeLine(line);
      } else if (this.writer) {
        // Prefix `\n` on raw hardware stream writes so partial UART0 boot bytes after an in-session reset
        // never corrupt the leading `@WC_REQ` marker.
        await this.writer.write(new TextEncoder().encode(`\n${line}`));
      } else {
        throw new Error("Serial writer unavailable");
      }
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
      }
      throw err;
    }

    const frame = await responsePromise;
    if (!frame.ok) {
      const errCode =
        typeof frame.payload.error === "string"
          ? frame.payload.error
          : `command_${cmd.toLowerCase()}_failed`;
      throw new Error(`Device rejected ${cmd}: ${errCode}`);
    }
    return frame.payload as unknown as T;
  }

  public ping(): Promise<PingResponsePayload> {
    return this.sendCommand<PingResponsePayload>("PING", {});
  }

  /**
   * Probes `PING` across a `CH9102` / `usbser.sys` port-open auto-reset window (`~850 ms` to
   * `SERIAL_CMD_init`, `~1500 ms` to `LUAU_RUNTIME_init`) and waits past `"uninitialized"` so
   * subsequent `APP_HTTP POST /settings` commands always hit a live Luau VM slot.
   */
  public async pingUntilReady(
    maxAttempts = 6,
    attemptTimeoutMs = 750,
    settleDelayMs = 250,
    maxSettlePolls = 14,
  ): Promise<PingResponsePayload> {
    let lastError: Error | null = null;
    const totalAttempts = Math.max(1, Math.floor(maxAttempts));
    const totalSettlePolls = Math.max(0, Math.floor(maxSettlePolls));

    let ping: PingResponsePayload | null = null;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      if (!this.connected) {
        throw new Error("Not connected to Word Clock serial port");
      }
      try {
        ping = await this.sendCommand<PingResponsePayload>(
          "PING",
          {},
          attemptTimeoutMs,
        );
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (!this.connected || attempt >= totalAttempts) {
          throw lastError;
        }
      }
    }

    if (!ping) {
      throw lastError ?? new Error("Timed out waiting for Word Clock PING");
    }

    let settlePolls = 0;
    while (ping.active_slot === "uninitialized" && settlePolls < totalSettlePolls) {
      if (settleDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
      }
      if (!this.connected) {
        throw new Error("Not connected to Word Clock serial port");
      }
      ping = await this.sendCommand<PingResponsePayload>(
        "PING",
        {},
        attemptTimeoutMs,
      );
      settlePolls += 1;
    }

    if (ping.active_slot === "uninitialized") {
      throw new Error(
        "Device Luau runtime remained uninitialized after boot settle window",
      );
    }

    return ping;
  }

  public async syncTimeFromDate(date: Date = new Date(), tzPosix?: string): Promise<void> {
    const payload: Record<string, unknown> = {
      epoch: Math.floor(date.getTime() / 1000),
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      min: date.getMinutes(),
      sec: date.getSeconds(),
    };
    if (tzPosix && tzPosix.trim().length > 0) {
      payload.tz_posix = tzPosix.trim();
    }
    await this.sendCommand("SET_TIME", payload);
  }

  public getHardwareConfig(): Promise<ShellHardwareConfig> {
    return this.sendCommand<ShellHardwareConfig>("GET_CONFIG", {});
  }

  public setHardwareConfig(
    patch: Partial<ShellHardwareConfig>,
  ): Promise<ShellHardwareConfig> {
    return this.sendCommand<ShellHardwareConfig>(
      "SET_CONFIG",
      patch as Record<string, unknown>,
    );
  }

  public async rollbackBundle(): Promise<void> {
    await this.sendCommand("BUNDLE_ROLLBACK", {});
  }

  public invokeAppHttp(
    method: string,
    path: string,
    body: string | Record<string, unknown> | unknown[] = "",
    timeoutMs = 15000,
  ): Promise<{ status: number; content_type?: string; body: string }> {
    return this.sendCommand<{ status: number; content_type?: string; body: string }>(
      "APP_HTTP",
      buildAppHttpCommandPayload(method, path, body),
      timeoutMs,
    );
  }

  public setLogStream(options: {
    usb_logs?: boolean;
    engine_logs?: boolean;
    clear?: boolean;
    since_seq?: number;
  }): Promise<SetLogStreamResponse> {
    return this.sendCommand<SetLogStreamResponse>(
      "SET_LOG_STREAM",
      options as Record<string, unknown>,
    );
  }

  public async getLogs(sinceSeq = 0): Promise<GetLogsResponse> {
    const raw = await this.sendCommand<Record<string, unknown>>("GET_LOGS", {
      since_seq: Math.max(0, Math.floor(sinceSeq)),
    });
    const rawArr = Array.isArray(raw.logs) ? raw.logs : [];
    const logs: DeviceConsoleLogEntry[] = [];
    for (const item of rawArr) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const entry = normalizeDeviceConsoleEntry(
          item as Record<string, unknown>,
          "luau",
        );
        logs.push(entry);
        this.emitConsoleEntry(entry);
      }
    }
    return {
      ok: Boolean(raw.ok ?? true),
      latest_seq:
        typeof raw.latest_seq === "number" ? Math.floor(raw.latest_seq) : 0,
      usb_logs: Boolean(raw.usb_logs ?? true),
      engine_logs: Boolean(raw.engine_logs ?? false),
      active_slot:
        typeof raw.active_slot === "string" ? raw.active_slot : "app_current",
      logs,
    };
  }

  public async uploadBundleAndSettings(
    bundle: LuauBundle,
    settingsJson?: string,
    onProgress?: (fraction: number, message: string) => void,
  ): Promise<void> {
    const steps = buildBundleUploadSteps(bundle);
    const totalSteps = steps.length + (settingsJson ? 1 : 0);

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      onProgress?.(i / totalSteps, step.description);
      const stepTimeoutMs = step.cmd === "BUNDLE_COMMIT" ? 15000 : 8000;
      await this.sendCommand(step.cmd, step.payload, stepTimeoutMs);
    }

    if (settingsJson && settingsJson.trim().length > 0) {
      onProgress?.(steps.length / totalSteps, "Pushing user settings via APP_HTTP...");
      const res = await this.invokeAppHttp("POST", "/settings", settingsJson, 15000);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Device rejected POST /settings (HTTP ${res.status})`);
      }
    }

    onProgress?.(1, "Bundle & settings live on ESP32-C3!");
  }

  private handleResponseFrame(frame: ParsedWcResponseFrame): void {
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(frame.id);
    entry.resolve(frame);
  }

  private emitLog(line: string): void {
    for (const cb of this.logListeners) {
      cb(line);
    }
  }

  private emitConsoleEntry(entry: DeviceConsoleLogEntry): void {
    for (const cb of this.consoleEntryListeners) {
      cb(entry);
    }
  }

  private emitDisconnect(): void {
    for (const cb of this.disconnectListeners) {
      cb();
    }
  }

  private async handleUnexpectedDisconnect(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;

    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Serial device disconnected"));
    }
    this.pending.clear();

    try {
      this.reader?.releaseLock();
    } catch {
      // Ignore reader lock release error
    }
    this.reader = null;

    try {
      this.writer?.releaseLock();
    } catch {
      // Ignore writer lock release error
    }
    this.writer = null;

    try {
      await this.port?.close();
    } catch {
      // Ignore port close error after USB unplug/reset
    }
    this.port = null;

    this.emitDisconnect();
  }

  private async runReadLoop(): Promise<void> {
    const activeReader = this.reader;
    if (!activeReader) return;
    try {
      while (this.connected) {
        const { value, done } = await activeReader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          this.parser.feedBytes(value);
        }
      }
    } catch (err) {
      if (this.connected) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog(`[serial error] ${msg}`);
      }
    } finally {
      if (this.connected && this.reader === activeReader) {
        await this.handleUnexpectedDisconnect();
      }
    }
  }
}
