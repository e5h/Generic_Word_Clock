import { LuauState, type LuauFunction, type LuauTable } from "luau-web";
import type {
  BirthdayEntry,
  ButtonAction,
  ButtonId,
  ClockLogEntry,
  CommittedLedFrame,
  DateTimeTable,
  HttpResponseTable,
  IndicatorId,
  IndicatorMode,
  IndicatorStateSnapshot,
  Jp1Mode,
  NetStateTable,
  SettingsData,
} from "../types/clockHost";
import type { LuauBundle } from "../types/studio";

export const MAX_LED_COUNT = 256;
export const DEFAULT_LED_COUNT = 100;
export const SETTINGS_LOCAL_STORAGE_KEY = "gwc_settings_data_v1";

export interface SettingsStoreAdapter {
  load(): string | null;
  save(jsonStr: string): boolean;
  getWriteCount(): number;
}

export function createMemorySettingsStore(initialJson: string | null = null): SettingsStoreAdapter {
  let stored = initialJson;
  let writes = 0;
  return {
    load: () => stored,
    save: (jsonStr: string) => {
      if (stored === jsonStr) {
        return true;
      }
      stored = jsonStr;
      writes += 1;
      return true;
    },
    getWriteCount: () => writes,
  };
}

export function createBrowserSettingsStore(
  storageKey = SETTINGS_LOCAL_STORAGE_KEY,
): SettingsStoreAdapter {
  let fallbackValue: string | null = null;
  let writes = 0;

  const readRaw = (): string | null => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return window.localStorage.getItem(storageKey);
      }
    } catch {
      // Fallback to in-memory storage when localStorage is blocked/unavailable.
    }
    return fallbackValue;
  };

  return {
    load: readRaw,
    save: (jsonStr: string) => {
      const existing = readRaw();
      if (existing === jsonStr) {
        return true;
      }
      fallbackValue = jsonStr;
      writes += 1;
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          window.localStorage.setItem(storageKey, jsonStr);
        }
      } catch {
        // Keep in-memory value when quota/privacy mode blocks localStorage.
      }
      return true;
    },
    getWriteCount: () => writes,
  };
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Exact 1:1 port of `apply_gamma_and_dim_floor` in `esp32-c3-web/main/rgb_rmt.c`.
 * Gamma 2.0: `round(255 * ((channel / 255) * (effectivePct / 100))^2)` with non-zero
 * dim floor (`>= 1` when `channel > 0`, `effectivePct >= 5`, and `channel * effectivePct >= 128`).
 */
export function applyHardwareGammaAndDimFloor(channel: number, effectivePct: number): number {
  const ch = clampInt(channel, 0, 255);
  const eff = clampInt(effectivePct, 0, 100);
  if (ch === 0 || eff === 0) {
    return 0;
  }
  const scaled = ch * eff;
  let pwm = Math.min(255, Math.floor((scaled * scaled + 1_275_000) / 2_550_000));
  if (pwm === 0 && eff >= 5 && scaled >= 128) {
    pwm = 1;
  }
  return pwm;
}

export function dateToDateTimeTable(
  date: Date,
  options?: { valid?: boolean; batteryLow?: boolean },
): DateTimeTable {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    min: date.getMinutes(),
    sec: date.getSeconds(),
    wday: date.getDay(),
    valid: options?.valid ?? true,
    batteryLow: options?.batteryLow ?? false,
  };
}

/**
 * Normalizes decoded `SettingsData` JSON where empty Luau tables (`{}`) serialize as `{}`
 * (matching ESP32 `cJSON`), ensuring `birthdays` and each entry's `words` are always JS arrays.
 */
export function normalizeSettingsDataFromJson(raw: SettingsData): SettingsData {
  const rawBirthdays = Array.isArray(raw.birthdays) ? raw.birthdays : [];
  const birthdays: BirthdayEntry[] = rawBirthdays.map((entry) => ({
    ...entry,
    words: Array.isArray(entry.words) ? entry.words : [],
  }));
  const cleaned: SettingsData = {
    ...raw,
    birthdays,
  };
  delete cleaned.transitionStyle;
  delete cleaned.transitionMs;
  return cleaned;
}

/**
 * Pure-Luau RFC-8259 JSON decoder backed by JS `JSON.parse` syntax validation & canonicalization.
 * Avoids any Lua -> JS -> Lua re-entrancy on Asyncify WASM runtimes while returning 100% genuine
 * native Luau tables (`type(t) == "table"`, `pairs`, `ipairs`, `next`, `#t`, `table.clone`).
 */
const LUAU_NATIVE_JSON_BOOTSTRAP = `
local rawStore = __rawStore
local jsCanonicalizeJson = __jsCanonicalizeJson

local function decodeCanonicalJson(rawInput: string): any
	local src = jsCanonicalizeJson(rawInput)
	local len = #src
	local pos = 1

	local parseValue: () -> any

	local function skipWs()
		while pos <= len do
			local b = string.byte(src, pos)
			if b == 32 or b == 9 or b == 10 or b == 13 then
				pos += 1
			else
				break
			end
		end
	end

	local function parseString(): string
		pos += 1 -- skip opening '"'
		local chunks = {}
		local chunkStart = pos
		while pos <= len do
			local b = string.byte(src, pos)
			if b == 34 then -- '"'
				if pos > chunkStart then
					table.insert(chunks, string.sub(src, chunkStart, pos - 1))
				end
				pos += 1
				return table.concat(chunks)
			elseif b == 92 then -- '\\'
				if pos > chunkStart then
					table.insert(chunks, string.sub(src, chunkStart, pos - 1))
				end
				pos += 1
				local esc = string.byte(src, pos)
				pos += 1
				if esc == 34 then
					table.insert(chunks, '"')
				elseif esc == 92 then
					table.insert(chunks, "\\\\")
				elseif esc == 47 then
					table.insert(chunks, "/")
				elseif esc == 98 then
					table.insert(chunks, "\\b")
				elseif esc == 102 then
					table.insert(chunks, "\\f")
				elseif esc == 110 then
					table.insert(chunks, "\\n")
				elseif esc == 114 then
					table.insert(chunks, "\\r")
				elseif esc == 116 then
					table.insert(chunks, "\\t")
				elseif esc == 117 then -- uXXXX
					local hex1 = string.sub(src, pos, pos + 3)
					pos += 4
					local cp = tonumber(hex1, 16) or 0
					if cp >= 0xD800 and cp <= 0xDBFF and string.sub(src, pos, pos + 1) == "\\\\u" then
						local hex2 = string.sub(src, pos + 2, pos + 5)
						local low = tonumber(hex2, 16) or 0
						if low >= 0xDC00 and low <= 0xDFFF then
							pos += 6
							cp = 0x10000 + ((cp - 0xD800) * 0x400) + (low - 0xDC00)
						end
					end
					if cp >= 0xD800 and cp <= 0xDFFF then
						cp = 0xFFFD
					end
					table.insert(chunks, utf8.char(cp))
				end
				chunkStart = pos
			else
				pos += 1
			end
		end
		error("Unterminated JSON string")
	end

	local function parseArray(): { any }
		pos += 1 -- skip '['
		local arr = {}
		local idx = 1
		skipWs()
		if string.byte(src, pos) == 93 then
			pos += 1
			return arr
		end
		while pos <= len do
			skipWs()
			local val = parseValue()
			arr[idx] = val
			idx += 1
			skipWs()
			local sep = string.byte(src, pos)
			if sep == 44 then -- ','
				pos += 1
			elseif sep == 93 then -- ']'
				pos += 1
				return arr
			else
				error("Expected ',' or ']' in JSON array")
			end
		end
		error("Unterminated JSON array")
	end

	local function parseObject(): { [string]: any }
		pos += 1 -- skip '{'
		local obj: { [string]: any } = {}
		skipWs()
		if string.byte(src, pos) == 125 then
			pos += 1
			return obj
		end
		while pos <= len do
			skipWs()
			if string.byte(src, pos) ~= 34 then
				error("Expected string key in JSON object")
			end
			local key = parseString()
			skipWs()
			if string.byte(src, pos) ~= 58 then -- ':'
				error("Expected ':' in JSON object")
			end
			pos += 1
			skipWs()
			obj[key] = parseValue()
			skipWs()
			local sep = string.byte(src, pos)
			if sep == 44 then -- ','
				pos += 1
			elseif sep == 125 then -- '}'
				pos += 1
				return obj
			else
				error("Expected ',' or '}' in JSON object")
			end
		end
		error("Unterminated JSON object")
	end

	parseValue = function(): any
		skipWs()
		local b = string.byte(src, pos)
		if b == 34 then -- '"'
			return parseString()
		elseif b == 123 then -- '{'
			return parseObject()
		elseif b == 91 then -- '['
			return parseArray()
		elseif b == 116 then -- 'true'
			pos += 4
			return true
		elseif b == 102 then -- 'false'
			pos += 5
			return false
		elseif b == 110 then -- 'null'
			pos += 4
			return nil
		else
			local numEnd = pos
			while numEnd <= len do
				local c = string.byte(src, numEnd)
				if
					(c >= 48 and c <= 57)
					or c == 45
					or c == 43
					or c == 46
					or c == 101
					or c == 69
				then
					numEnd += 1
				else
					break
				end
			end
			local token = string.sub(src, pos, numEnd - 1)
			local num = tonumber(token)
			if num == nil then
				error("Invalid JSON number: " .. token)
			end
			pos = numEnd
			return num
		end
	end

	local result = parseValue()
	return result
end

return {
	loadJson = function(): string?
		return rawStore.loadJson()
	end,
	saveJson = function(jsonStr: string): boolean
		return rawStore.saveJson(jsonStr)
	end,
	jsonEncode = function(value: any): string
		return rawStore.jsonEncode(value)
	end,
	jsonDecode = decodeCanonicalJson,
}
`;

function isLuauTableLike(
  val: unknown,
  luau: LuauState | null,
): val is LuauTable {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  if (luau && !luau.destroyed) {
    try {
      if (luau.env.istable(val)) {
        return true;
      }
    } catch {
      // Fall through to duck-type check
    }
  }
  const candidate = val as Partial<LuauTable>;
  return (
    typeof candidate.get === "function" &&
    typeof candidate.keys === "function" &&
    Symbol.iterator in (val as object)
  );
}

export function convertLuauValueToJs(
  val: unknown,
  luau: LuauState | null = null,
  depth = 0,
): unknown {
  if (depth > 32) {
    throw new Error("Maximum JSON nesting depth exceeded");
  }
  if (
    val === null ||
    val === undefined ||
    typeof val === "boolean" ||
    typeof val === "string"
  ) {
    return val ?? null;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      throw new Error("Cannot JSON-encode non-finite number");
    }
    return val;
  }
  if (Array.isArray(val)) {
    const out = new Array<unknown>(val.length);
    for (let i = 0; i < val.length; i++) {
      if (!(i in val) || val[i] === undefined) {
        throw new Error(
          "jsonEncode table must be a contiguous 1..N array or string-keyed object",
        );
      }
      out[i] = convertLuauValueToJs(val[i], luau, depth + 1);
    }
    return out;
  }
  if (isLuauTableLike(val, luau)) {
    const entries: Array<[unknown, unknown]> = [];
    for (const pair of val) {
      entries.push(pair);
    }
    if (entries.length === 0) {
      // Matches ESP32 `encode_luau_value_to_cjson` 1:1 (`{}` for empty Luau table).
      return {};
    }
    let isContiguousArray = true;
    const arraySlots = new Array<unknown>(entries.length);
    const seenIndices = new Set<number>();
    for (const [k, v] of entries) {
      if (
        typeof k === "number" &&
        Number.isInteger(k) &&
        k >= 1 &&
        k <= entries.length &&
        !seenIndices.has(k)
      ) {
        seenIndices.add(k);
        arraySlots[k - 1] = convertLuauValueToJs(v, luau, depth + 1);
      } else {
        isContiguousArray = false;
        break;
      }
    }
    if (isContiguousArray && seenIndices.size === entries.length) {
      return arraySlots;
    }

    const obj: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (typeof k !== "string") {
        throw new Error(
          "jsonEncode table must be a contiguous 1..N array or string-keyed object",
        );
      }
      if (v !== undefined) {
        obj[k] = convertLuauValueToJs(v, luau, depth + 1);
      }
    }
    return obj;
  }

  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined && typeof v !== "function") {
        out[k] = convertLuauValueToJs(v, luau, depth + 1);
      }
    }
    return out;
  }

  return null;
}

interface RegisteredClockCallbacks {
  onInit?: LuauFunction;
  onTick?: LuauFunction;
  onRender?: LuauFunction;
  onButton?: LuauFunction;
  onAmbient?: LuauFunction;
  onNetState?: LuauFunction;
  onHttp?: LuauFunction;
}

export interface LuauClockHostOptions {
  store?: SettingsStoreAdapter;
  initialTime?: DateTimeTable;
  initialJp1Mode?: Jp1Mode;
  initialAmbientPct?: number;
  initialHasSavedCredentials?: boolean;
  simulateWifiError?: boolean;
  wifiConnectDelayMs?: number;
  onFrame?: (frame: CommittedLedFrame) => void;
  onStateChange?: (host: LuauClockHost) => void;
  onSettingsPersisted?: (jsonStr: string) => void;
  onLog?: (entry: ClockLogEntry) => void;
}

export class LuauClockHost {
  private readonly storeAdapter: SettingsStoreAdapter;
  private luau: LuauState | null = null;
  private handlers: RegisteredClockCallbacks = {};
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private lifecycleGen = 0;
  private latestLoadSeq = 0;

  private bootOriginMs = performance.now();
  private simulatedUptimeOffsetMs = 0;

  private currentTime: DateTimeTable;
  private ambientPct: number;
  private netState: NetStateTable;
  private simulateWifiError: boolean;
  private readonly wifiConnectDelayMs: number;
  private wifiTransitionTimer: ReturnType<typeof setTimeout> | null = null;

  private activeLedCount = DEFAULT_LED_COUNT;
  private globalBrightnessPct = 100;

  private readonly stagingRawR = new Uint8Array(MAX_LED_COUNT);
  private readonly stagingRawG = new Uint8Array(MAX_LED_COUNT);
  private readonly stagingRawB = new Uint8Array(MAX_LED_COUNT);
  private readonly stagingPixelBrt = new Uint8Array(MAX_LED_COUNT);
  private readonly stagingEffectivePct = new Uint8Array(MAX_LED_COUNT);
  private readonly stagingGammaRgb = new Uint8Array(MAX_LED_COUNT * 3);

  private committedFrame: CommittedLedFrame = {
    ledCount: DEFAULT_LED_COUNT,
    globalBrightnessPct: 100,
    gammaRgb: new Uint8Array(DEFAULT_LED_COUNT * 3),
    rawRgb: new Uint8Array(DEFAULT_LED_COUNT * 3),
    effectivePct: new Uint8Array(DEFAULT_LED_COUNT),
    frameSeq: 0,
  };

  private indicators: IndicatorStateSnapshot = {
    internet: "off",
    status: "off",
  };

  private wantsFrames = false;
  private syncRequestCount = 0;
  private readonly logs: ClockLogEntry[] = [];

  private readonly frameListeners = new Set<(frame: CommittedLedFrame) => void>();
  private readonly stateListeners = new Set<(host: LuauClockHost) => void>();
  private readonly settingsListeners = new Set<(jsonStr: string) => void>();
  private readonly logListeners = new Set<(entry: ClockLogEntry) => void>();

  constructor(options: LuauClockHostOptions = {}) {
    this.storeAdapter = options.store ?? createBrowserSettingsStore();
    this.currentTime = options.initialTime
      ? { ...options.initialTime }
      : dateToDateTimeTable(new Date());
    this.ambientPct = clampInt(options.initialAmbientPct ?? 75, 10, 100);
    this.simulateWifiError = options.simulateWifiError ?? false;
    this.wifiConnectDelayMs = options.wifiConnectDelayMs ?? 1200;

    this.netState = {
      mode: "off",
      staConnected: false,
      apActive: false,
      portalActive: false,
      ip: "",
      ssid: "HomeNetwork",
      hasSavedCredentials: options.initialHasSavedCredentials ?? true,
      jp1Mode: options.initialJp1Mode ?? "button",
    };

    if (options.onFrame) {
      this.frameListeners.add(options.onFrame);
    }
    if (options.onStateChange) {
      this.stateListeners.add(options.onStateChange);
    }
    if (options.onSettingsPersisted) {
      this.settingsListeners.add(options.onSettingsPersisted);
    }
    if (options.onLog) {
      this.logListeners.add(options.onLog);
    }
  }

  public subscribeFrame(cb: (frame: CommittedLedFrame) => void): () => void {
    this.frameListeners.add(cb);
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  public subscribeState(cb: (host: LuauClockHost) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  public subscribeSettingsPersisted(cb: (jsonStr: string) => void): () => void {
    this.settingsListeners.add(cb);
    return () => {
      this.settingsListeners.delete(cb);
    };
  }

  public subscribeLogs(cb: (entry: ClockLogEntry) => void): () => void {
    this.logListeners.add(cb);
    return () => {
      this.logListeners.delete(cb);
    };
  }

  public clearLogs(): void {
    this.logs.length = 0;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Controls React mount lifecycle cleanly across `<StrictMode>` (`mount -> unmount -> remount`)
   * without permanently bricking the host or asynchronously wiping newly re-subscribed listeners.
   */
  public setMounted(mounted: boolean): Promise<void> {
    const gen = ++this.lifecycleGen;
    if (mounted) {
      this.disposed = false;
      return Promise.resolve();
    }
    this.disposed = true;
    this.clearWifiTimer();
    return this.enqueue(async () => {
      if (this.lifecycleGen !== gen || !this.disposed) {
        return;
      }
      if (this.luau && !this.luau.destroyed) {
        this.luau.destroy();
      }
      this.luau = null;
      this.handlers = {};
    });
  }

  public getCommittedFrame(): CommittedLedFrame {
    return this.committedFrame;
  }

  public getIndicators(): IndicatorStateSnapshot {
    return { ...this.indicators };
  }

  public getNetState(): NetStateTable {
    return { ...this.netState };
  }

  public getDateTime(): DateTimeTable {
    return { ...this.currentTime };
  }

  public getAmbientPct(): number {
    return this.ambientPct;
  }

  public getWantsFrames(): boolean {
    return this.wantsFrames;
  }

  public getSimulateWifiError(): boolean {
    return this.simulateWifiError;
  }

  public getSyncRequestCount(): number {
    return this.syncRequestCount;
  }

  public getLogs(): readonly ClockLogEntry[] {
    return this.logs;
  }

  public getPersistedSettingsJson(): string | null {
    return this.storeAdapter.load();
  }

  public getUptimeMs(): number {
    return Math.max(
      0,
      Math.floor(performance.now() - this.bootOriginMs + this.simulatedUptimeOffsetMs),
    );
  }

  public advanceUptimeMsForTest(deltaMs: number): void {
    if (Number.isFinite(deltaMs) && deltaMs > 0) {
      this.simulatedUptimeOffsetMs += deltaMs;
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private emitFrame(): void {
    for (const listener of this.frameListeners) {
      listener(this.committedFrame);
    }
  }

  private emitState(): void {
    for (const listener of this.stateListeners) {
      listener(this);
    }
  }

  private emitSettingsPersisted(jsonStr: string): void {
    for (const listener of this.settingsListeners) {
      listener(jsonStr);
    }
  }

  private clearWifiTimer(): void {
    if (this.wifiTransitionTimer !== null) {
      clearTimeout(this.wifiTransitionTimer);
      this.wifiTransitionTimer = null;
    }
  }

  private refreshStagingPixel(index: number): void {
    const r = this.stagingRawR[index];
    const g = this.stagingRawG[index];
    const b = this.stagingRawB[index];
    const pBrt = this.stagingPixelBrt[index];
    const effPct = Math.floor((this.globalBrightnessPct * pBrt) / 100);
    this.stagingEffectivePct[index] = effPct;
    const base = index * 3;
    this.stagingGammaRgb[base] = applyHardwareGammaAndDimFloor(r, effPct);
    this.stagingGammaRgb[base + 1] = applyHardwareGammaAndDimFloor(g, effPct);
    this.stagingGammaRgb[base + 2] = applyHardwareGammaAndDimFloor(b, effPct);
  }

  private clearStagingLeds(): void {
    this.stagingRawR.fill(0);
    this.stagingRawG.fill(0);
    this.stagingRawB.fill(0);
    this.stagingPixelBrt.fill(0);
    this.stagingEffectivePct.fill(0);
    this.stagingGammaRgb.fill(0);
  }

  private commitStagingLeds(): void {
    const count = this.activeLedCount;
    const gammaCopy = new Uint8Array(count * 3);
    const rawCopy = new Uint8Array(count * 3);
    const effCopy = new Uint8Array(count);

    gammaCopy.set(this.stagingGammaRgb.subarray(0, count * 3));
    effCopy.set(this.stagingEffectivePct.subarray(0, count));
    for (let i = 0; i < count; i++) {
      const base = i * 3;
      rawCopy[base] = this.stagingRawR[i];
      rawCopy[base + 1] = this.stagingRawG[i];
      rawCopy[base + 2] = this.stagingRawB[i];
    }

    this.committedFrame = {
      ledCount: count,
      globalBrightnessPct: this.globalBrightnessPct,
      gammaRgb: gammaCopy,
      rawRgb: rawCopy,
      effectivePct: effCopy,
      frameSeq: this.committedFrame.frameSeq + 1,
    };
    this.emitFrame();
  }

  private schedulePortalStateTransition(enabled: boolean, forceApSetup?: boolean): void {
    this.clearWifiTimer();

    if (!enabled) {
      this.netState = {
        ...this.netState,
        mode: "off",
        staConnected: false,
        apActive: false,
        portalActive: false,
        ip: "",
      };
      this.emitState();
      void this.pushNetStateInternal({ ...this.netState });
      return;
    }

    this.netState = {
      ...this.netState,
      mode: "connecting",
      staConnected: false,
      apActive: !this.simulateWifiError,
      portalActive: true,
      ip: "",
    };
    this.emitState();
    void this.pushNetStateInternal({ ...this.netState });

    this.wifiTransitionTimer = setTimeout(() => {
      this.wifiTransitionTimer = null;
      if (this.disposed) return;

      if (this.simulateWifiError) {
        this.netState = {
          ...this.netState,
          mode: "error",
          staConnected: false,
          apActive: false,
          portalActive: false,
          ip: "",
        };
      } else if (forceApSetup || !this.netState.hasSavedCredentials) {
        this.netState = {
          ...this.netState,
          mode: "ap_portal",
          staConnected: false,
          apActive: true,
          portalActive: true,
          ip: "192.168.4.1",
        };
      } else {
        this.netState = {
          ...this.netState,
          mode: "connected",
          staConnected: true,
          apActive: false,
          portalActive: true,
          ip: "192.168.1.42",
        };
      }
      this.emitState();
      void this.pushNetStateInternal({ ...this.netState });
    }, this.wifiConnectDelayMs);
  }

  private handleTransientSyncRequest(): void {
    this.syncRequestCount += 1;
    this.pushLog("info", "Transient NTP Wi-Fi sync requested by Luau.");
    if (this.netState.portalActive) {
      return;
    }
    this.clearWifiTimer();
    this.netState = {
      ...this.netState,
      mode: "connecting",
      staConnected: false,
      apActive: false,
      portalActive: false,
    };
    this.emitState();
    void this.pushNetStateInternal({ ...this.netState });

    this.wifiTransitionTimer = setTimeout(() => {
      this.wifiTransitionTimer = null;
      if (this.disposed) return;
      if (this.simulateWifiError) {
        this.netState = {
          ...this.netState,
          mode: "error",
          staConnected: false,
        };
      } else {
        this.currentTime = {
          ...this.currentTime,
          valid: true,
          batteryLow: false,
        };
        this.netState = {
          ...this.netState,
          mode: "off",
          staConnected: false,
          ip: "",
        };
      }
      this.emitState();
      void this.pushNetStateInternal({ ...this.netState });
    }, this.wifiConnectDelayMs);
  }

  private pushLog(level: "info" | "warn" | "error", message: string): void {
    const entry: ClockLogEntry = {
      uptimeMs: this.getUptimeMs(),
      level,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 200) {
      this.logs.splice(0, this.logs.length - 200);
    }
    for (const listener of this.logListeners) {
      listener(entry);
    }
  }

  private async invokeRenderUnlocked(dtSec: number): Promise<boolean> {
    if (!this.luau || this.luau.destroyed || !this.handlers.onRender) {
      return false;
    }
    const ret = await this.handlers.onRender(dtSec);
    const flag = Array.isArray(ret) ? Boolean(ret[0]) : Boolean(ret);
    if (flag !== this.wantsFrames) {
      this.wantsFrames = flag;
      this.emitState();
    }
    return flag;
  }

  private pushNetStateInternal(snapshot: NetStateTable): Promise<void> {
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return;
      if (this.handlers.onNetState) {
        await this.handlers.onNetState({ ...snapshot });
      }
      await this.invokeRenderUnlocked(0);
    });
  }

  /**
   * Boots or hot-reloads a 3-file `--!strict` Luau bundle (`layout.luau`, `settings_schema.luau`, `clock.luau`)
   * without wiping persisted user settings, then executes the exact `CLOCK_ENGINE_seed_luau_state()` sequence.
   */
  public loadBundle(bundle: LuauBundle): Promise<void> {
    const myLoadSeq = ++this.latestLoadSeq;
    return this.enqueue(async () => {
      if (this.disposed || myLoadSeq !== this.latestLoadSeq) return;

      this.clearWifiTimer();
      if (this.luau && !this.luau.destroyed) {
        this.luau.destroy();
      }
      this.luau = null;
      this.handlers = {};

      this.activeLedCount = DEFAULT_LED_COUNT;
      this.globalBrightnessPct = 100;
      this.clearStagingLeds();

      let stateRef: LuauState | null = null;

      const luau = await LuauState.createAsync({
        __jsCanonicalizeJson: (rawJson: string) => {
          if (typeof rawJson !== "string") {
            throw new Error("jsonDecode expects a string");
          }
          const parsed = JSON.parse(rawJson);
          return JSON.stringify(parsed);
        },
        print: (...args: unknown[]) => {
          this.pushLog("info", args.map((a) => String(a)).join("\t"));
        },
        led: {
          clear: () => {
            this.clearStagingLeds();
          },
          setCount: (count: number) => {
            const c = Math.floor(count);
            if (c >= 1 && c <= MAX_LED_COUNT) {
              this.activeLedCount = c;
            }
          },
          getCount: () => this.activeLedCount,
          setPixel: (
            index: number,
            r: number,
            g: number,
            b: number,
            brightnessPct?: number,
          ) => {
            const idx = Math.floor(index);
            if (idx < 0 || idx >= this.activeLedCount) {
              return;
            }
            this.stagingRawR[idx] = clampInt(Math.round(r), 0, 255);
            this.stagingRawG[idx] = clampInt(Math.round(g), 0, 255);
            this.stagingRawB[idx] = clampInt(Math.round(b), 0, 255);
            this.stagingPixelBrt[idx] =
              brightnessPct === undefined || brightnessPct === null
                ? 100
                : clampInt(Math.round(brightnessPct), 0, 100);
            this.refreshStagingPixel(idx);
          },
          setGlobalBrightness: (brightnessPct: number) => {
            const clamped = clampInt(Math.round(brightnessPct), 0, 100);
            if (clamped === this.globalBrightnessPct) {
              return;
            }
            this.globalBrightnessPct = clamped;
            for (let i = 0; i < MAX_LED_COUNT; i++) {
              this.refreshStagingPixel(i);
            }
          },
          getGlobalBrightness: () => this.globalBrightnessPct,
          show: () => {
            this.commitStagingLeds();
          },
          setIndicator: (which: IndicatorId, mode: IndicatorMode) => {
            if (which !== "internet" && which !== "status") return;
            if (
              mode !== "off" &&
              mode !== "on" &&
              mode !== "blink_fast" &&
              mode !== "blink_slow" &&
              mode !== "breathe"
            ) {
              return;
            }
            if (this.indicators[which] !== mode) {
              this.indicators = {
                ...this.indicators,
                [which]: mode,
              };
              this.emitState();
            }
          },
        },
        time: {
          now: () => ({ ...this.currentTime }),
          uptimeMs: () => this.getUptimeMs(),
        },
        __rawStore: {
          loadJson: () => this.storeAdapter.load(),
          saveJson: (jsonStr: string) => {
            if (typeof jsonStr !== "string") return false;
            const ok = this.storeAdapter.save(jsonStr);
            if (ok) {
              this.emitSettingsPersisted(jsonStr);
            }
            return ok;
          },
          jsonEncode: (value: unknown) => {
            const plain = convertLuauValueToJs(value, stateRef);
            return JSON.stringify(plain);
          },
        },
        net: {
          getState: () => ({ ...this.netState }),
          setPortal: (enabled: boolean, forceApSetup?: boolean) => {
            this.schedulePortalStateTransition(Boolean(enabled), forceApSetup);
          },
          requestSync: () => {
            this.handleTransientSyncRequest();
          },
          fetch: (_url: string) => [false, "offline_in_browser_simulator"],
        },
        clock: {
          register: (rawHandlers: unknown) => {
            if (!rawHandlers || typeof rawHandlers !== "object") return;
            const h = rawHandlers as Record<string, unknown>;
            const getFn = (key: string): LuauFunction | undefined => {
              let candidate: unknown;
              if (isLuauTableLike(rawHandlers, stateRef)) {
                candidate = rawHandlers.get(key);
              } else {
                candidate = h[key];
              }
              return typeof candidate === "function"
                ? (candidate as LuauFunction)
                : undefined;
            };
            this.handlers = {
              onInit: getFn("onInit"),
              onTick: getFn("onTick"),
              onRender: getFn("onRender"),
              onButton: getFn("onButton"),
              onAmbient: getFn("onAmbient"),
              onNetState: getFn("onNetState"),
              onHttp: getFn("onHttp"),
            };
          },
          log: (level: "info" | "warn" | "error", message: string) => {
            const safeLevel =
              level === "warn" || level === "error" ? level : "info";
            this.pushLog(safeLevel, String(message));
          },
        },
      });

      stateRef = luau;
      this.luau = luau;

      try {
        // Install pure-Luau native-table `store` table via `bypassReadonly = true`.
        const initJsonFn = luau.loadstring(
          LUAU_NATIVE_JSON_BOOTSTRAP,
          "@host_json_bootstrap.luau",
          true,
        );
        const [luauStoreTable] = await initJsonFn();
        luau.env.set("store", luauStoreTable, true);
        luau.env.set("__rawStore", null, true);
        luau.env.set("__jsCanonicalizeJson", null, true);

        // Install synchronous `require` first, then pre-evaluate sibling modules in dependency order
        // so `require()` never triggers Lua -> JS -> Lua Asyncify stack re-entrancy!
        const modCache = new Map<string, unknown>();
        luau.env.set(
          "require",
          (modName: string) => {
            if (!modCache.has(modName)) {
              throw new Error(`Unknown bundle module '${String(modName)}'`);
            }
            return modCache.get(modName);
          },
          true,
        );

        const [layoutMod] = await luau.loadstring(
          bundle.layoutLuau,
          "@layout.luau",
          true,
        )();
        modCache.set("layout", layoutMod);

        const [schemaMod] = await luau.loadstring(
          bundle.settingsSchemaLuau,
          "@settings_schema.luau",
          true,
        )();
        modCache.set("settings_schema", schemaMod);

        const clockEntryFn = luau.loadstring(bundle.clockLuau, "@clock.luau", true);
        await clockEntryFn();

        // Exact CLOCK_ENGINE_seed_luau_state() boot sequence:
        // onInit() -> onNetState(netState) -> (if sensor) onAmbient(ambientPct) -> onTick(now) -> onRender(0)
        if (this.handlers.onInit) {
          await this.handlers.onInit();
        }
        if (this.handlers.onNetState) {
          await this.handlers.onNetState({ ...this.netState });
        }
        if (this.netState.jp1Mode === "sensor" && this.handlers.onAmbient) {
          await this.handlers.onAmbient(this.ambientPct);
        }
        if (this.handlers.onTick) {
          await this.handlers.onTick({ ...this.currentTime });
        }
        await this.invokeRenderUnlocked(0);
        this.emitState();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.pushLog("error", `Luau bundle load failed: ${errMsg}`);
        if (!luau.destroyed) {
          luau.destroy();
        }
        if (this.luau === luau) {
          this.luau = null;
        }
        this.handlers = {};
        throw err;
      }
    });
  }

  public tick(now: DateTimeTable): Promise<boolean> {
    this.currentTime = { ...now };
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return false;
      if (this.handlers.onTick) {
        await this.handlers.onTick({ ...this.currentTime });
      }
      const wants = await this.invokeRenderUnlocked(0);
      this.emitState();
      return wants;
    });
  }

  public render(dtSec: number): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return false;
      return this.invokeRenderUnlocked(dtSec);
    });
  }

  public pressButton(button: ButtonId, action: ButtonAction): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return false;
      if (button === "light" && this.netState.jp1Mode === "sensor") {
        // Matches `button.c`: GPIO5 button input is disabled when JP1 selects photoresistor sensor.
        return this.wantsFrames;
      }
      if (this.handlers.onButton) {
        await this.handlers.onButton(button, action);
      }
      const wants = await this.invokeRenderUnlocked(0);
      this.emitState();
      return wants;
    });
  }

  public pushAmbient(brightnessPct: number): Promise<boolean> {
    this.ambientPct = clampInt(Math.round(brightnessPct), 10, 100);
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return false;
      if (this.handlers.onAmbient) {
        await this.handlers.onAmbient(this.ambientPct);
      }
      const wants = await this.invokeRenderUnlocked(0);
      this.emitState();
      return wants;
    });
  }

  public setJp1Mode(mode: Jp1Mode): Promise<boolean> {
    this.netState = {
      ...this.netState,
      jp1Mode: mode,
    };
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed) return false;
      if (this.handlers.onNetState) {
        await this.handlers.onNetState({ ...this.netState });
      }
      if (mode === "sensor" && this.handlers.onAmbient) {
        await this.handlers.onAmbient(this.ambientPct);
      }
      const wants = await this.invokeRenderUnlocked(0);
      this.emitState();
      return wants;
    });
  }

  public setSimulateWifiError(enabled: boolean): void {
    this.simulateWifiError = enabled;
    if (enabled && (this.netState.mode === "connected" || this.netState.mode === "ap_portal")) {
      this.netState = {
        ...this.netState,
        mode: "error",
        staConnected: false,
        apActive: false,
        portalActive: false,
        ip: "",
      };
      this.emitState();
      void this.pushNetStateInternal({ ...this.netState });
    } else if (!enabled && this.netState.mode === "error") {
      this.netState = {
        ...this.netState,
        mode: "off",
        staConnected: false,
        apActive: false,
        portalActive: false,
        ip: "",
      };
      this.emitState();
      void this.pushNetStateInternal({ ...this.netState });
    } else {
      this.emitState();
    }
  }

  public setBatteryLow(batteryLow: boolean): Promise<boolean> {
    return this.tick({
      ...this.currentTime,
      batteryLow,
    });
  }

  public invokeHttp(
    method: string,
    path: string,
    body = "",
  ): Promise<HttpResponseTable> {
    return this.enqueue(async () => {
      if (!this.luau || this.luau.destroyed || !this.handlers.onHttp) {
        return {
          status: 503,
          contentType: "application/json",
          body: '{"error":"luau_vm_unavailable"}',
        };
      }
      const rawRet = await this.handlers.onHttp(method, path, body);
      const unwrapped = Array.isArray(rawRet) ? rawRet[0] : rawRet;
      const converted = convertLuauValueToJs(unwrapped, this.luau) as Record<
        string,
        unknown
      > | null;

      await this.invokeRenderUnlocked(0);
      this.emitState();

      if (!converted || typeof converted !== "object") {
        return {
          status: 500,
          contentType: "application/json",
          body: '{"error":"invalid_luau_http_response"}',
        };
      }

      return {
        status:
          typeof converted.status === "number" ? converted.status : 500,
        contentType:
          typeof converted.contentType === "string"
            ? converted.contentType
            : "application/json",
        body: typeof converted.body === "string" ? converted.body : "",
      };
    });
  }

  public destroy(): Promise<void> {
    return this.setMounted(false);
  }
}
