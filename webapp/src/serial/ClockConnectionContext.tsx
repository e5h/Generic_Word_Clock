import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import type {
  DeviceConsoleLogEntry,
  Jp1Mode,
  PingResponsePayload,
  RemoteSystemStatus,
  ShellHardwareConfig,
} from "../types/clockHost";
import type { LuauBundle } from "../types/studio";
import {
  ConsoleSequenceDeduplicator,
  DEFAULT_CLOCK_LAN_HOST,
  WifiConsoleWebSocketClient,
  fetchLanActiveLayout,
  fetchLanSystemStatus,
  normalizeClockHost,
  pullLanActiveBundleFiles,
  pushLanAppSettings,
  rollbackLanBundle,
  saveLanHardwareConfig,
  syncLanClockTime,
  uploadBundleAndSettingsOverLan,
  uploadOtaFirmwareOverLan,
  type RemoteActiveLayoutPayload,
  type WsConsoleClientState,
} from "./remoteConsoleClient";
import { WebSerialClockClient, isWebSerialSupported } from "./serialProtocol";

export const POSIX_TZ_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "UTC (UTC0)", value: "UTC0" },
  { label: "US Pacific (PST8PDT)", value: "PST8PDT,M3.2.0,M11.1.0" },
  { label: "US Mountain (MST7MDT)", value: "MST7MDT,M3.2.0,M11.1.0" },
  { label: "US Arizona / No DST (MST7)", value: "MST7" },
  { label: "US Central (CST6CDT)", value: "CST6CDT,M3.2.0,M11.1.0" },
  { label: "US Eastern (EST5EDT)", value: "EST5EDT,M3.2.0,M11.1.0" },
  { label: "UK / London (GMT0BST)", value: "GMT0BST,M3.5.0/1,M10.5.0" },
  { label: "Central Europe (CET-1CEST)", value: "CET-1CEST,M3.5.0,M10.5.0/3" },
  { label: "Eastern Europe (EET-2EEST)", value: "EET-2EEST,M3.5.0/3,M10.5.0/4" },
  { label: "China / Western Australia (CST-8)", value: "CST-8" },
  { label: "Japan / Korea (JST-9)", value: "JST-9" },
  { label: "Australia Eastern (AEST-10AEDT)", value: "AEST-10AEDT,M10.1.0,M4.1.0/3" },
  { label: "New Zealand (NZST-12NZDT)", value: "NZST-12NZDT,M9.5.0,M4.1.0/3" },
];

const IANA_TO_POSIX_TZ: Readonly<Record<string, string>> = {
  UTC: "UTC0",
  "Etc/UTC": "UTC0",
  "Etc/GMT": "UTC0",
  GMT: "UTC0",
  "Etc/Universal": "UTC0",
  Universal: "UTC0",
  Zulu: "UTC0",

  "America/Los_Angeles": "PST8PDT,M3.2.0,M11.1.0",
  "America/Vancouver": "PST8PDT,M3.2.0,M11.1.0",
  "America/Tijuana": "PST8PDT,M3.2.0,M11.1.0",
  "US/Pacific": "PST8PDT,M3.2.0,M11.1.0",
  "Canada/Pacific": "PST8PDT,M3.2.0,M11.1.0",
  PST8PDT: "PST8PDT,M3.2.0,M11.1.0",

  "America/Denver": "MST7MDT,M3.2.0,M11.1.0",
  "America/Edmonton": "MST7MDT,M3.2.0,M11.1.0",
  "America/Cambridge_Bay": "MST7MDT,M3.2.0,M11.1.0",
  "America/Inuvik": "MST7MDT,M3.2.0,M11.1.0",
  "America/Yellowknife": "MST7MDT,M3.2.0,M11.1.0",
  "America/Boise": "MST7MDT,M3.2.0,M11.1.0",
  "America/Ciudad_Juarez": "MST7MDT,M3.2.0,M11.1.0",
  "America/Chihuahua": "MST7MDT,M3.2.0,M11.1.0",
  "America/Mazatlan": "MST7MDT,M3.2.0,M11.1.0",
  "US/Mountain": "MST7MDT,M3.2.0,M11.1.0",
  "Canada/Mountain": "MST7MDT,M3.2.0,M11.1.0",
  MST7MDT: "MST7MDT,M3.2.0,M11.1.0",

  "America/Phoenix": "MST7",
  "America/Dawson_Creek": "MST7",
  "America/Creston": "MST7",
  "America/Fort_Nelson": "MST7",
  "America/Hermosillo": "MST7",
  "US/Arizona": "MST7",
  MST: "MST7",

  "America/Chicago": "CST6CDT,M3.2.0,M11.1.0",
  "America/Winnipeg": "CST6CDT,M3.2.0,M11.1.0",
  "America/Rainy_River": "CST6CDT,M3.2.0,M11.1.0",
  "America/Resolute": "CST6CDT,M3.2.0,M11.1.0",
  "America/Rankin_Inlet": "CST6CDT,M3.2.0,M11.1.0",
  "America/Indiana/Knox": "CST6CDT,M3.2.0,M11.1.0",
  "America/Indiana/Tell_City": "CST6CDT,M3.2.0,M11.1.0",
  "America/Menominee": "CST6CDT,M3.2.0,M11.1.0",
  "America/North_Dakota/Center": "CST6CDT,M3.2.0,M11.1.0",
  "America/North_Dakota/New_Salem": "CST6CDT,M3.2.0,M11.1.0",
  "America/North_Dakota/Beulah": "CST6CDT,M3.2.0,M11.1.0",
  "America/Matamoros": "CST6CDT,M3.2.0,M11.1.0",
  "America/Ojinaga": "CST6CDT,M3.2.0,M11.1.0",
  "America/Mexico_City": "CST6CDT,M3.2.0,M11.1.0",
  "US/Central": "CST6CDT,M3.2.0,M11.1.0",
  "Canada/Central": "CST6CDT,M3.2.0,M11.1.0",
  CST6CDT: "CST6CDT,M3.2.0,M11.1.0",

  "America/Regina": "CST6",
  "America/Swift_Current": "CST6",
  "Canada/Saskatchewan": "CST6",

  "America/New_York": "EST5EDT,M3.2.0,M11.1.0",
  "America/Toronto": "EST5EDT,M3.2.0,M11.1.0",
  "America/Detroit": "EST5EDT,M3.2.0,M11.1.0",
  "America/Montreal": "EST5EDT,M3.2.0,M11.1.0",
  "America/Nipigon": "EST5EDT,M3.2.0,M11.1.0",
  "America/Thunder_Bay": "EST5EDT,M3.2.0,M11.1.0",
  "America/Iqaluit": "EST5EDT,M3.2.0,M11.1.0",
  "America/Pangnirtung": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Indianapolis": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Marengo": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Petersburg": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Vevay": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Vincennes": "EST5EDT,M3.2.0,M11.1.0",
  "America/Indiana/Winamac": "EST5EDT,M3.2.0,M11.1.0",
  "America/Kentucky/Louisville": "EST5EDT,M3.2.0,M11.1.0",
  "America/Kentucky/Monticello": "EST5EDT,M3.2.0,M11.1.0",
  "America/Nassau": "EST5EDT,M3.2.0,M11.1.0",
  "US/Eastern": "EST5EDT,M3.2.0,M11.1.0",
  "Canada/Eastern": "EST5EDT,M3.2.0,M11.1.0",
  EST5EDT: "EST5EDT,M3.2.0,M11.1.0",

  "America/Halifax": "AST4ADT,M3.2.0,M11.1.0",
  "America/Glace_Bay": "AST4ADT,M3.2.0,M11.1.0",
  "America/Moncton": "AST4ADT,M3.2.0,M11.1.0",
  "America/Goose_Bay": "AST4ADT,M3.2.0,M11.1.0",
  "Atlantic/Bermuda": "AST4ADT,M3.2.0,M11.1.0",
  "Canada/Atlantic": "AST4ADT,M3.2.0,M11.1.0",
  "America/St_Johns": "NST3:30NDT,M3.2.0,M11.1.0",
  "Canada/Newfoundland": "NST3:30NDT,M3.2.0,M11.1.0",
  "America/Anchorage": "AKST9AKDT,M3.2.0,M11.1.0",
  "America/Juneau": "AKST9AKDT,M3.2.0,M11.1.0",
  "America/Metlakatla": "AKST9AKDT,M3.2.0,M11.1.0",
  "America/Nome": "AKST9AKDT,M3.2.0,M11.1.0",
  "America/Sitka": "AKST9AKDT,M3.2.0,M11.1.0",
  "America/Yakutat": "AKST9AKDT,M3.2.0,M11.1.0",
  "US/Alaska": "AKST9AKDT,M3.2.0,M11.1.0",
  "Pacific/Honolulu": "HST10",
  "US/Hawaii": "HST10",
  HST: "HST10",

  "Europe/London": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Belfast": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Guernsey": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Isle_of_Man": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Jersey": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Dublin": "GMT0BST,M3.5.0/1,M10.5.0",
  "Europe/Lisbon": "WET0WEST,M3.5.0/1,M10.5.0",
  GB: "GMT0BST,M3.5.0/1,M10.5.0",

  "Europe/Berlin": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Paris": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Rome": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Madrid": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Amsterdam": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Brussels": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Vienna": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Zurich": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Stockholm": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Oslo": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Copenhagen": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Warsaw": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Prague": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Budapest": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Belgrade": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Bratislava": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Ljubljana": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Zagreb": "CET-1CEST,M3.5.0,M10.5.0/3",
  "Europe/Luxembourg": "CET-1CEST,M3.5.0,M10.5.0/3",
  CET: "CET-1CEST,M3.5.0,M10.5.0/3",

  "Europe/Athens": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Bucharest": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Helsinki": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Kyiv": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Kiev": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Riga": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Sofia": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Tallinn": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  "Europe/Vilnius": "EET-2EEST,M3.5.0/3,M10.5.0/4",
  EET: "EET-2EEST,M3.5.0/3,M10.5.0/4",

  "Asia/Shanghai": "CST-8",
  "Asia/Chongqing": "CST-8",
  "Asia/Harbin": "CST-8",
  "Asia/Hong_Kong": "CST-8",
  "Asia/Taipei": "CST-8",
  "Asia/Macau": "CST-8",
  "Asia/Singapore": "CST-8",
  "Asia/Kuala_Lumpur": "CST-8",
  "Asia/Manila": "CST-8",
  "Australia/Perth": "CST-8",
  PRC: "CST-8",
  ROC: "CST-8",

  "Asia/Tokyo": "JST-9",
  "Asia/Seoul": "JST-9",
  Japan: "JST-9",
  ROK: "JST-9",

  "Australia/Sydney": "AEST-10AEDT,M10.1.0,M4.1.0/3",
  "Australia/Melbourne": "AEST-10AEDT,M10.1.0,M4.1.0/3",
  "Australia/Canberra": "AEST-10AEDT,M10.1.0,M4.1.0/3",
  "Australia/Hobart": "AEST-10AEDT,M10.1.0,M4.1.0/3",
  "Australia/Currie": "AEST-10AEDT,M10.1.0,M4.1.0/3",
  "Australia/Brisbane": "AEST-10",
  "Australia/Lindeman": "AEST-10",
  "Australia/Adelaide": "ACST-9:30ACDT,M10.1.0,M4.1.0/3",
  "Australia/Broken_Hill": "ACST-9:30ACDT,M10.1.0,M4.1.0/3",
  "Australia/Darwin": "ACST-9:30",
  "Pacific/Auckland": "NZST-12NZDT,M9.5.0,M4.1.0/3",
  "Antarctica/McMurdo": "NZST-12NZDT,M9.5.0,M4.1.0/3",
  NZ: "NZST-12NZDT,M9.5.0,M4.1.0/3",
};

export function detectBrowserPosixTimezone(
  ianaTimeZone?: string,
  fallbackOffsetMinutes?: number,
): string {
  let candidateIana = ianaTimeZone;
  if (candidateIana === undefined && fallbackOffsetMinutes === undefined) {
    try {
      candidateIana = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      candidateIana = undefined;
    }
  }

  if (typeof candidateIana === "string") {
    const trimmed = candidateIana.trim();
    if (trimmed.length > 0) {
      const mapped = IANA_TO_POSIX_TZ[trimmed];
      if (mapped) {
        return mapped;
      }
    }
  }

  const offsetMin =
    typeof fallbackOffsetMinutes === "number" && Number.isFinite(fallbackOffsetMinutes)
      ? Math.round(fallbackOffsetMinutes)
      : new Date().getTimezoneOffset();

  if (!Number.isFinite(offsetMin) || offsetMin === 0) {
    return "UTC0";
  }

  const sign = offsetMin < 0 ? "-" : "";
  const absMin = Math.min(14 * 60, Math.abs(offsetMin));
  const hours = Math.floor(absMin / 60);
  const mins = absMin % 60;
  return mins === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`;
}

export function resolveHardwareConfigTzAfterDevicePoll(options: {
  currentTzPosix: string;
  deviceTzPosix?: string;
  userEditedTz: boolean;
  browserTzPosix?: string;
}): string {
  if (options.userEditedTz) {
    return options.currentTzPosix;
  }
  const browserTz = (options.browserTzPosix ?? detectBrowserPosixTimezone()).trim();
  if (browserTz.length > 0) {
    return browserTz;
  }
  const deviceTz = (options.deviceTzPosix ?? "").trim();
  return deviceTz.length > 0 ? deviceTz : options.currentTzPosix;
}

export function recordDirtyHardwareConfigFields(
  dirtyFields: Set<keyof ShellHardwareConfig>,
  patch: Partial<ShellHardwareConfig>,
  onUserEditedTz?: () => void,
): void {
  for (const key of Object.keys(patch) as Array<keyof ShellHardwareConfig>) {
    if (patch[key] === undefined) continue;
    if (key === "tz_posix" && typeof patch.tz_posix === "string") {
      onUserEditedTz?.();
      dirtyFields.add("tz_posix");
    } else if (key === "wifi_pass") {
      if (typeof patch.wifi_pass === "string" && patch.wifi_pass.length > 0) {
        dirtyFields.add("wifi_pass");
      } else {
        dirtyFields.delete("wifi_pass");
      }
    } else if (key !== "has_password") {
      dirtyFields.add(key);
    }
  }
}

export function mergePolledHardwareConfig(options: {
  prev: ShellHardwareConfig;
  polled: Partial<ShellHardwareConfig>;
  dirtyFields: ReadonlySet<keyof ShellHardwareConfig>;
  userEditedTz: boolean;
}): ShellHardwareConfig {
  const { prev, polled, dirtyFields, userEditedTz } = options;
  return {
    ...prev,
    has_password:
      typeof polled.has_password === "boolean"
        ? polled.has_password
        : prev.has_password,
    wifi_ssid: dirtyFields.has("wifi_ssid")
      ? prev.wifi_ssid
      : (polled.wifi_ssid ?? prev.wifi_ssid),
    wifi_pass: dirtyFields.has("wifi_pass") ? (prev.wifi_pass ?? "") : "",
    hostname: dirtyFields.has("hostname")
      ? prev.hostname
      : (polled.hostname ?? prev.hostname),
    jp1_mode: dirtyFields.has("jp1_mode")
      ? prev.jp1_mode
      : (polled.jp1_mode ?? prev.jp1_mode),
    tz_posix: dirtyFields.has("tz_posix")
      ? prev.tz_posix
      : resolveHardwareConfigTzAfterDevicePoll({
          currentTzPosix: prev.tz_posix,
          deviceTzPosix: polled.tz_posix,
          userEditedTz,
        }),
    ntp_server: dirtyFields.has("ntp_server")
      ? prev.ntp_server
      : (polled.ntp_server ?? prev.ntp_server),
  };
}

export interface ClockConnectionOrchestratorDeps {
  usbClient: WebSerialClockClient;
  dirtyHwFields: Set<keyof ShellHardwareConfig>;
  getHwConfig: () => ShellHardwareConfig;
  setHwConfig: (
    updater:
      | ShellHardwareConfig
      | ((prev: ShellHardwareConfig) => ShellHardwareConfig),
  ) => void;
  getUserEditedTz: () => boolean;
  setUserEditedTz: (edited: boolean) => void;
  getLanHost: () => string;
  getLatestSettingsJson: () => string;
  flushLatestSettingsJson?: () => Promise<string>;
  getLatestLogSeq: () => number;
  getRuntimeJp1Mode: () => Jp1Mode;
  setRuntimeJp1Mode: (mode: Jp1Mode) => void;
  setUsbConnected: (connected: boolean) => void;
  setUsbPing: (ping: PingResponsePayload | null) => void;
  setUsbLogStreamState: (usbLogs: boolean, engineLogs: boolean) => void;
  setLanStatus: (status: RemoteSystemStatus) => void;
  setEngineLogsMirrored: (mirrored: boolean) => void;
  setDeviceReportedTz: (tz: string) => void;
  setBusyMessage: (msg: string | null) => void;
  setUploadPct: (pct: number | null) => void;
  scheduleClearUploadPct: () => void;
  clearFeedback: () => void;
  setConnError: (err: string | null) => void;
  setConnSuccess: (msg: string | null) => void;
}

export interface ClockConnectionOrchestrator {
  updateHwConfig: (patch: Partial<ShellHardwareConfig>) => void;
  connectUsb: () => Promise<boolean>;
  refreshUsbStatus: () => Promise<void>;
  syncRtcOverUsb: () => Promise<void>;
  saveHwConfigOverUsb: () => Promise<void>;
  uploadBundleOverUsb: (bundle: LuauBundle, includeSettings?: boolean) => Promise<void>;
  updateClockProgramOverUsb: (bundle: LuauBundle) => Promise<boolean>;
  pushSettingsOverUsb: (overrideJson?: string) => Promise<void>;
  refreshLanStatus: (overrideHost?: string) => Promise<RemoteSystemStatus | null>;
  saveHwConfigOverLan: () => Promise<void>;
  syncTimeOverLan: () => Promise<void>;
  uploadBundleOverLan: (bundle: LuauBundle, includeSettings?: boolean) => Promise<void>;
  updateClockProgramOverLan: (bundle: LuauBundle) => Promise<boolean>;
  pushSettingsOverLan: (overrideJson?: string) => Promise<void>;
}

export function createClockConnectionOrchestrator(
  deps: ClockConnectionOrchestratorDeps,
): ClockConnectionOrchestrator {
  const { usbClient, dirtyHwFields } = deps;

  const resolveEffectiveTzPosix = (): string => {
    const cur = deps.getHwConfig();
    const effectiveTz = deps.getUserEditedTz()
      ? cur.tz_posix
      : detectBrowserPosixTimezone();
    if (!deps.getUserEditedTz() && cur.tz_posix !== effectiveTz) {
      deps.setHwConfig((prev) => ({ ...prev, tz_posix: effectiveTz }));
    }
    return effectiveTz;
  };

  const updateHwConfig = (patch: Partial<ShellHardwareConfig>): void => {
    recordDirtyHardwareConfigFields(dirtyHwFields, patch, () => {
      deps.setUserEditedTz(true);
    });
    deps.setHwConfig((prev) => ({
      ...prev,
      ...patch,
    }));
    if (patch.jp1_mode && patch.jp1_mode !== deps.getRuntimeJp1Mode()) {
      deps.setRuntimeJp1Mode(patch.jp1_mode);
    }
  };

  const resolveLatestSettingsPayload = async (
    overrideJson?: string,
  ): Promise<string> => {
    const flushed = deps.flushLatestSettingsJson
      ? await deps.flushLatestSettingsJson()
      : deps.getLatestSettingsJson();
    if (overrideJson !== undefined && overrideJson.trim().length > 0) {
      return overrideJson;
    }
    return flushed;
  };

  const connectUsb = async (): Promise<boolean> => {
    deps.clearFeedback();
    try {
      deps.setBusyMessage("Opening USB-C serial port (115200 baud)...");
      await usbClient.connectBrowserPort();
      deps.setUsbConnected(true);
      const ping = await usbClient.pingUntilReady();
      deps.setUsbPing(ping);
      const cfg = await usbClient.getHardwareConfig();
      if (typeof cfg.tz_posix === "string" && cfg.tz_posix.length > 0) {
        deps.setDeviceReportedTz(cfg.tz_posix);
      }
      const hadDirtyJp1 = dirtyHwFields.has("jp1_mode");
      deps.setHwConfig((prev) =>
        mergePolledHardwareConfig({
          prev,
          polled: cfg,
          dirtyFields: dirtyHwFields,
          userEditedTz: deps.getUserEditedTz(),
        }),
      );
      if (cfg.jp1_mode && !hadDirtyJp1) {
        deps.setRuntimeJp1Mode(cfg.jp1_mode);
      }
      try {
        const logState = await usbClient.setLogStream({ usb_logs: true });
        deps.setUsbLogStreamState(logState.usb_logs, logState.engine_logs);
        await usbClient.getLogs(deps.getLatestLogSeq());
      } catch {
        // Tolerate older firmware builds without SET_LOG_STREAM
      }
      deps.setConnSuccess(
        `Connected via USB-C (${ping.git_tag}, active slot: ${ping.active_slot}).`,
      );
      return true;
    } catch (err) {
      deps.setUsbConnected(usbClient.isConnected());
      deps.setConnError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const ensureUsbConnected = async (): Promise<boolean> => {
    if (usbClient.isConnected()) {
      return true;
    }
    return connectUsb();
  };

  const pushHwConfigOverUsbStep = async (): Promise<string> => {
    const cur = deps.getHwConfig();
    const effectiveTz = resolveEffectiveTzPosix();
    const payload: Partial<ShellHardwareConfig> = {
      wifi_ssid: cur.wifi_ssid,
      hostname: cur.hostname,
      jp1_mode: cur.jp1_mode,
      tz_posix: effectiveTz,
      ntp_server: cur.ntp_server,
    };
    if (cur.wifi_pass && cur.wifi_pass.length > 0) {
      payload.wifi_pass = cur.wifi_pass;
    }
    const saved = await usbClient.setHardwareConfig(payload);
    dirtyHwFields.clear();
    deps.setDeviceReportedTz(saved.tz_posix || effectiveTz);
    deps.setHwConfig((prev) => ({
      ...prev,
      ...saved,
      tz_posix: effectiveTz,
      wifi_pass: "",
    }));
    return effectiveTz;
  };

  const syncRtcOverUsbStep = async (effectiveTz?: string): Promise<void> => {
    const tz = effectiveTz ?? resolveEffectiveTzPosix();
    await usbClient.syncTimeFromDate(new Date(), tz);
    deps.setDeviceReportedTz(tz);
  };

  const uploadBundleOverUsbStep = async (
    bundle: LuauBundle,
    includeSettings: boolean,
    pctStart: number,
    pctSpan: number,
  ): Promise<PingResponsePayload> => {
    const settingsPayload = includeSettings
      ? await resolveLatestSettingsPayload()
      : undefined;
    await usbClient.uploadBundleAndSettings(
      bundle,
      settingsPayload,
      (fraction, msg) => {
        deps.setUploadPct(pctStart + Math.round(fraction * pctSpan));
        deps.setBusyMessage(msg);
      },
    );
    const ping = await usbClient.ping();
    deps.setUsbPing(ping);
    return ping;
  };

  const refreshUsbStatus = async (): Promise<void> => {
    deps.clearFeedback();
    try {
      deps.setBusyMessage("Querying USB PING & GET_CONFIG...");
      const [ping, cfg] = await Promise.all([
        usbClient.ping(),
        usbClient.getHardwareConfig(),
      ]);
      deps.setUsbPing(ping);
      if (typeof cfg.tz_posix === "string" && cfg.tz_posix.length > 0) {
        deps.setDeviceReportedTz(cfg.tz_posix);
      }
      deps.setHwConfig((prev) =>
        mergePolledHardwareConfig({
          prev,
          polled: cfg,
          dirtyFields: dirtyHwFields,
          userEditedTz: deps.getUserEditedTz(),
        }),
      );
      deps.setConnSuccess("USB-C board status refreshed.");
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const syncRtcOverUsb = async (): Promise<void> => {
    if (!(await ensureUsbConnected())) return;
    deps.clearFeedback();
    try {
      deps.setBusyMessage("Syncing PCF85263A RTC over USB-C...");
      await syncRtcOverUsbStep();
      const ping = await usbClient.ping();
      deps.setUsbPing(ping);
      deps.setConnSuccess("PCF85263A RTC & timezone synced to browser clock!");
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const saveHwConfigOverUsb = async (): Promise<void> => {
    if (!(await ensureUsbConnected())) return;
    deps.clearFeedback();
    try {
      deps.setBusyMessage("Saving ESP32 hardware configuration to NVS over USB-C...");
      await pushHwConfigOverUsbStep();
      deps.setConnSuccess("Saved ESP32 Wi-Fi & hardware settings to NVS over USB-C.");
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const uploadBundleOverUsb = async (
    bundle: LuauBundle,
    includeSettings = true,
  ): Promise<void> => {
    if (!(await ensureUsbConnected())) return;
    deps.clearFeedback();
    try {
      deps.setUploadPct(0);
      deps.setBusyMessage("Uploading Luau bundle over USB-C...");
      const ping = await uploadBundleOverUsbStep(bundle, includeSettings, 0, 100);
      deps.setConnSuccess(
        `Hot-reloaded ${(bundle.totalBytes / 1024).toFixed(1)} KB Luau bundle${
          includeSettings ? " + settings" : ""
        } to ${ping.active_slot} over USB-C!`,
      );
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
      deps.scheduleClearUploadPct();
    }
  };

  const updateClockProgramOverUsb = async (
    bundle: LuauBundle,
  ): Promise<boolean> => {
    if (!(await ensureUsbConnected())) return false;
    deps.clearFeedback();
    try {
      deps.setUploadPct(4);
      deps.setBusyMessage("Saving ESP32 Wi-Fi & hardware config over USB-C...");
      const effectiveTz = await pushHwConfigOverUsbStep();

      deps.setUploadPct(12);
      deps.setBusyMessage("Syncing PCF85263A RTC & timezone over USB-C...");
      await syncRtcOverUsbStep(effectiveTz);

      const ping = await uploadBundleOverUsbStep(bundle, true, 15, 85);
      deps.setConnSuccess(
        `Updated clock program (${(bundle.totalBytes / 1024).toFixed(1)} KB), settings, Wi-Fi config & RTC time on ${ping.active_slot} over USB-C!`,
      );
      return true;
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      deps.setBusyMessage(null);
      deps.scheduleClearUploadPct();
    }
  };

  const pushSettingsOverUsb = async (overrideJson?: string): Promise<void> => {
    const body = await resolveLatestSettingsPayload(overrideJson);
    if (!usbClient.isConnected()) {
      const ok = await connectUsb();
      if (!ok) return;
    }
    deps.clearFeedback();
    try {
      deps.setBusyMessage("Pushing settings_data.json over USB-C...");
      const res = await usbClient.invokeAppHttp("POST", "/settings", body, 15000);
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Device rejected POST /settings (HTTP ${res.status})`);
      }
      let isFallback = false;
      try {
        const parsed = JSON.parse(res.body) as Record<string, unknown>;
        isFallback = parsed.fallback === true;
      } catch {
        // Ignore non-JSON response body
      }
      deps.setConnSuccess(
        isFallback
          ? "Colors & brightness applied (clock is currently on ROM fallback — upload Luau bundle to enable full schema & birthdays)."
          : "Clock colors, brightness & birthdays pushed over USB-C!",
      );
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const refreshLanStatus = async (
    overrideHost?: string,
  ): Promise<RemoteSystemStatus | null> => {
    const target = normalizeClockHost(overrideHost ?? deps.getLanHost());
    try {
      const status = await fetchLanSystemStatus(target);
      deps.setLanStatus(status);
      if (status.luau) {
        deps.setEngineLogsMirrored(status.luau.engine_logs);
      }
      if (status.time?.tz_posix) {
        deps.setDeviceReportedTz(status.time.tz_posix);
      }
      deps.setHwConfig((prev) =>
        mergePolledHardwareConfig({
          prev,
          polled: {
            wifi_ssid: status.wifi?.ssid,
            has_password: status.wifi?.has_password,
            hostname: status.wifi?.hostname,
            jp1_mode: status.hardware?.jp1_mode as Jp1Mode | undefined,
            tz_posix: status.time?.tz_posix,
            ntp_server: status.time?.ntp_server,
          },
          dirtyFields: dirtyHwFields,
          userEditedTz: deps.getUserEditedTz(),
        }),
      );
      return status;
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
      return null;
    }
  };

  const pushHwConfigOverLanStep = async (
    rawHost: string,
  ): Promise<{ effectiveTz: string; ntpServer: string }> => {
    const effectiveTz = resolveEffectiveTzPosix();
    const cur = deps.getHwConfig();
    const sentWifiCredentials = Boolean(
      cur.wifi_ssid && cur.wifi_ssid.trim().length > 0 && cur.wifi_pass,
    );
    await saveLanHardwareConfig(rawHost, {
      ...cur,
      tz_posix: effectiveTz,
    });
    dirtyHwFields.delete("hostname");
    dirtyHwFields.delete("jp1_mode");
    dirtyHwFields.delete("tz_posix");
    dirtyHwFields.delete("ntp_server");
    if (sentWifiCredentials) {
      dirtyHwFields.delete("wifi_ssid");
      dirtyHwFields.delete("wifi_pass");
      deps.setHwConfig((prev) => ({
        ...prev,
        has_password: true,
        wifi_pass: "",
      }));
    }
    deps.setDeviceReportedTz(effectiveTz);
    return { effectiveTz, ntpServer: cur.ntp_server };
  };

  const syncTimeOverLanStep = async (
    rawHost: string,
    effectiveTz?: string,
    ntpServer?: string,
  ): Promise<void> => {
    const tz = effectiveTz ?? resolveEffectiveTzPosix();
    const ntp = ntpServer ?? deps.getHwConfig().ntp_server;
    await syncLanClockTime(rawHost, new Date(), tz, ntp);
    deps.setDeviceReportedTz(tz);
  };

  const uploadBundleOverLanStep = async (
    rawHost: string,
    bundle: LuauBundle,
    includeSettings: boolean,
    pctStart: number,
    pctSpan: number,
  ): Promise<void> => {
    const settingsPayload = includeSettings
      ? await resolveLatestSettingsPayload()
      : undefined;
    await uploadBundleAndSettingsOverLan(
      rawHost,
      bundle,
      settingsPayload,
      (fraction, msg) => {
        deps.setUploadPct(pctStart + Math.round(fraction * pctSpan));
        deps.setBusyMessage(msg);
      },
    );
  };

  const saveHwConfigOverLan = async (): Promise<void> => {
    deps.clearFeedback();
    const host = deps.getLanHost();
    try {
      deps.setBusyMessage(`Saving hardware config to ${normalizeClockHost(host)}...`);
      await pushHwConfigOverLanStep(host);
      await refreshLanStatus(host);
      deps.setConnSuccess("Saved hardware configuration over Wi-Fi LAN.");
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const syncTimeOverLan = async (): Promise<void> => {
    deps.clearFeedback();
    const host = deps.getLanHost();
    try {
      deps.setBusyMessage(`Syncing RTC time to ${normalizeClockHost(host)}...`);
      await syncTimeOverLanStep(host);
      await refreshLanStatus(host);
      deps.setConnSuccess("Synced clock RTC & timezone over Wi-Fi LAN!");
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  const uploadBundleOverLan = async (
    bundle: LuauBundle,
    includeSettings = true,
  ): Promise<void> => {
    deps.clearFeedback();
    const host = deps.getLanHost();
    try {
      deps.setUploadPct(0);
      deps.setBusyMessage(`Uploading Luau bundle to ${normalizeClockHost(host)}...`);
      await uploadBundleOverLanStep(host, bundle, includeSettings, 0, 100);
      await refreshLanStatus(host);
      deps.setConnSuccess(
        `Hot-reloaded ${(bundle.totalBytes / 1024).toFixed(1)} KB Luau bundle${
          includeSettings ? " + settings" : ""
        } over Wi-Fi LAN!`,
      );
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
      deps.scheduleClearUploadPct();
    }
  };

  const updateClockProgramOverLan = async (
    bundle: LuauBundle,
  ): Promise<boolean> => {
    deps.clearFeedback();
    const host = deps.getLanHost();
    const target = normalizeClockHost(host);
    try {
      deps.setUploadPct(5);
      deps.setBusyMessage(`Saving Wi-Fi & hardware config to ${target}...`);
      const { effectiveTz, ntpServer } = await pushHwConfigOverLanStep(host);

      deps.setUploadPct(14);
      deps.setBusyMessage(`Syncing RTC time & timezone to ${target}...`);
      await syncTimeOverLanStep(host, effectiveTz, ntpServer);

      await uploadBundleOverLanStep(host, bundle, true, 18, 82);
      await refreshLanStatus(host);
      deps.setConnSuccess(
        `Updated clock program (${(bundle.totalBytes / 1024).toFixed(1)} KB), settings, Wi-Fi config & RTC time on ${target} over Wi-Fi LAN!`,
      );
      return true;
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      deps.setBusyMessage(null);
      deps.scheduleClearUploadPct();
    }
  };

  const pushSettingsOverLan = async (overrideJson?: string): Promise<void> => {
    const body = await resolveLatestSettingsPayload(overrideJson);
    deps.clearFeedback();
    const host = deps.getLanHost();
    try {
      deps.setBusyMessage(`Pushing settings_data.json to ${normalizeClockHost(host)}...`);
      const saved = await pushLanAppSettings(host, body);
      const isFallback = saved.fallback === true;
      deps.setConnSuccess(
        isFallback
          ? "Colors & brightness applied (clock is currently on ROM fallback — upload Luau bundle to enable full schema & birthdays)."
          : "Clock colors, brightness & birthdays pushed over Wi-Fi LAN!",
      );
    } catch (err) {
      deps.setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      deps.setBusyMessage(null);
    }
  };

  return {
    updateHwConfig,
    connectUsb,
    refreshUsbStatus,
    syncRtcOverUsb,
    saveHwConfigOverUsb,
    uploadBundleOverUsb,
    updateClockProgramOverUsb,
    pushSettingsOverUsb,
    refreshLanStatus,
    saveHwConfigOverLan,
    syncTimeOverLan,
    uploadBundleOverLan,
    updateClockProgramOverLan,
    pushSettingsOverLan,
  };
}

export interface ClockConnectionValue {
  serialSupported: boolean;
  usbClient: WebSerialClockClient;
  usbConnected: boolean;
  usbPing: PingResponsePayload | null;
  usbLogsEnabled: boolean;

  lanHost: string;
  setLanHost: (host: string) => void;
  wsState: WsConsoleClientState;
  lanStatus: RemoteSystemStatus | null;

  hwConfig: ShellHardwareConfig;
  deviceReportedTz: string | null;
  updateHwConfig: (patch: Partial<ShellHardwareConfig>) => void;

  deviceEntries: readonly DeviceConsoleLogEntry[];
  engineLogsMirrored: boolean;

  busyMessage: string | null;
  uploadPct: number | null;
  connError: string | null;
  connSuccess: string | null;
  clearFeedback: () => void;

  connectUsb: () => Promise<boolean>;
  disconnectUsb: () => Promise<void>;
  refreshUsbStatus: () => Promise<void>;
  syncRtcOverUsb: () => Promise<void>;
  saveHwConfigOverUsb: () => Promise<void>;
  uploadBundleOverUsb: (bundle: LuauBundle, includeSettings?: boolean) => Promise<void>;
  updateClockProgramOverUsb: (bundle: LuauBundle) => Promise<boolean>;
  pushSettingsOverUsb: (settingsJson?: string) => Promise<void>;
  pullActiveLayoutOverUsb: () => Promise<RemoteActiveLayoutPayload | null>;
  rollbackSlotOverUsb: () => Promise<void>;

  connectWifiConsole: (overrideHost?: string) => Promise<void>;
  disconnectWifiConsole: () => void;
  refreshLanStatus: (overrideHost?: string) => Promise<RemoteSystemStatus | null>;
  saveHwConfigOverLan: () => Promise<void>;
  syncTimeOverLan: () => Promise<void>;
  uploadBundleOverLan: (bundle: LuauBundle, includeSettings?: boolean) => Promise<void>;
  updateClockProgramOverLan: (bundle: LuauBundle) => Promise<boolean>;
  pushSettingsOverLan: (settingsJson?: string) => Promise<void>;
  pullActiveLayoutOverLan: (overrideHost?: string) => Promise<RemoteActiveLayoutPayload | null>;
  pullActiveBundleOverLan: (overrideHost?: string) => Promise<{
    activeSlot: string;
    fallback: boolean;
    files: Partial<Record<"layout.luau" | "settings_schema.luau" | "clock.luau", string>>;
  } | null>;
  rollbackSlotOverLan: () => Promise<void>;
  uploadOtaOverLan: (binBytes: Uint8Array) => Promise<void>;

  toggleEngineLogsMirror: (enabled: boolean) => Promise<void>;
  toggleUsbLogStream: (enabled: boolean) => Promise<void>;
  clearConsoleLogs: () => Promise<void>;
}

const ClockConnectionContext = createContext<ClockConnectionValue | null>(null);

export function ClockConnectionProvider({ children }: { children: ReactNode }) {
  const runtime = useStudioRuntime();
  const serialSupported = isWebSerialSupported();

  const dedupRef = useRef<ConsoleSequenceDeduplicator | null>(null);
  if (!dedupRef.current) {
    dedupRef.current = new ConsoleSequenceDeduplicator();
  }

  const [usbConnected, setUsbConnected] = useState(false);
  const [usbPing, setUsbPing] = useState<PingResponsePayload | null>(null);
  const [usbLogsEnabled, setUsbLogsEnabled] = useState(true);

  const [lanHost, setLanHostState] = useState<string>(DEFAULT_CLOCK_LAN_HOST);
  const lanHostRef = useRef<string>(lanHost);
  lanHostRef.current = lanHost;
  const [wsState, setWsState] = useState<WsConsoleClientState>({
    status: "disconnected",
    host: DEFAULT_CLOCK_LAN_HOST,
    engineLogs: false,
    activeSlot: "",
    errorMessage: null,
  });
  const [lanStatus, setLanStatus] = useState<RemoteSystemStatus | null>(null);

  const dirtyHwFieldsRef = useRef<Set<keyof ShellHardwareConfig>>(new Set());
  const userEditedTzRef = useRef<boolean>(false);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const [deviceReportedTz, setDeviceReportedTz] = useState<string | null>(null);
  const [hwConfig, setHwConfigState] = useState<ShellHardwareConfig>(() => ({
    wifi_ssid: "",
    wifi_pass: "",
    has_password: false,
    hostname: "word-clock",
    jp1_mode: runtime.jp1Mode,
    tz_posix: detectBrowserPosixTimezone(),
    ntp_server: "pool.ntp.org",
  }));
  const hwConfigRef = useRef<ShellHardwareConfig>(hwConfig);
  hwConfigRef.current = hwConfig;

  const setHwConfig = useCallback(
    (
      updater:
        | ShellHardwareConfig
        | ((prev: ShellHardwareConfig) => ShellHardwareConfig),
    ) => {
      setHwConfigState((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        hwConfigRef.current = next;
        return next;
      });
    },
    [],
  );

  const [deviceEntries, setDeviceEntries] = useState<DeviceConsoleLogEntry[]>([]);
  const [engineLogsMirrored, setEngineLogsMirrored] = useState(false);

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [connSuccess, setConnSuccess] = useState<string | null>(null);

  const appendDeviceEntry = useCallback((entry: DeviceConsoleLogEntry) => {
    if (entry.seq > 0 && dedupRef.current && !dedupRef.current.accept(entry)) {
      return;
    }
    setDeviceEntries((prev) => {
      const next = [...prev, entry];
      return next.length > 350 ? next.slice(next.length - 350) : next;
    });
  }, []);

  const usbClientRef = useRef<WebSerialClockClient | null>(null);
  if (!usbClientRef.current) {
    usbClientRef.current = new WebSerialClockClient({
      onConsoleEntry: (entry) => {
        appendDeviceEntry(entry);
      },
      onLogLine: (line) => {
        // Structured `@WC_LOG` lines are already handled by `onConsoleEntry`; capture raw UART0/protocol lines too.
        if (
          line.startsWith("[luau:") ||
          line.startsWith("[engine:") ||
          line.startsWith("@WC_RES ") ||
          line.startsWith(">> @WC_REQ ")
        ) {
          return;
        }
        appendDeviceEntry({
          seq: 0,
          ts_ms: Math.floor(performance.now()),
          src: "serial",
          level: line.includes("E (") || line.toLowerCase().includes("error") ? "error" : "info",
          slot: "uart",
          msg: line,
        });
      },
      onDisconnect: () => {
        setUsbConnected(false);
        setUsbPing(null);
        setBusyMessage(null);
      },
    });
  }
  const usbClient = usbClientRef.current;

  const wsClientRef = useRef<WifiConsoleWebSocketClient | null>(null);
  if (!wsClientRef.current) {
    wsClientRef.current = new WifiConsoleWebSocketClient({
      onStateChange: (next) => {
        setWsState(next);
        setEngineLogsMirrored(next.engineLogs);
      },
      onLog: (entry) => {
        appendDeviceEntry(entry);
      },
    });
  }
  const wsClient = wsClientRef.current;

  // Keep hwConfig.jp1_mode synchronized when toggled inside Simulator panel
  useEffect(() => {
    setHwConfig((prev) =>
      prev.jp1_mode === runtime.jp1Mode ? prev : { ...prev, jp1_mode: runtime.jp1Mode },
    );
  }, [runtime.jp1Mode]);

  useEffect(() => {
    return () => {
      wsClient.disconnect();
      void usbClient.disconnect();
    };
  }, [usbClient, wsClient]);

  const clearFeedback = useCallback(() => {
    setConnError(null);
    setConnSuccess(null);
  }, []);

  const setLanHost = useCallback((host: string) => {
    lanHostRef.current = host;
    setLanHostState(host);
  }, []);

  const orchestrator = useMemo(
    () =>
      createClockConnectionOrchestrator({
        usbClient,
        dirtyHwFields: dirtyHwFieldsRef.current,
        getHwConfig: () => hwConfigRef.current,
        setHwConfig,
        getUserEditedTz: () => userEditedTzRef.current,
        setUserEditedTz: (edited) => {
          userEditedTzRef.current = edited;
        },
        getLanHost: () => lanHostRef.current,
        getLatestSettingsJson: () => runtimeRef.current.getLatestSettingsJson(),
        flushLatestSettingsJson: () => runtimeRef.current.flushLatestSettingsJson(),
        getLatestLogSeq: () => dedupRef.current?.getLatestSeq() ?? 0,
        getRuntimeJp1Mode: () => runtimeRef.current.jp1Mode,
        setRuntimeJp1Mode: (mode) => runtimeRef.current.setJp1Mode(mode),
        setUsbConnected,
        setUsbPing,
        setUsbLogStreamState: (usbLogs, engineLogs) => {
          setUsbLogsEnabled(usbLogs);
          setEngineLogsMirrored(engineLogs);
        },
        setLanStatus,
        setEngineLogsMirrored,
        setDeviceReportedTz,
        setBusyMessage,
        setUploadPct,
        scheduleClearUploadPct: () => {
          setTimeout(() => setUploadPct(null), 1600);
        },
        clearFeedback,
        setConnError,
        setConnSuccess,
      }),
    [clearFeedback, setHwConfig, usbClient],
  );

  const {
    updateHwConfig,
    connectUsb,
    refreshUsbStatus,
    syncRtcOverUsb,
    saveHwConfigOverUsb,
    uploadBundleOverUsb,
    updateClockProgramOverUsb,
    pushSettingsOverUsb,
    refreshLanStatus,
    saveHwConfigOverLan,
    syncTimeOverLan,
    uploadBundleOverLan,
    updateClockProgramOverLan,
    pushSettingsOverLan,
  } = orchestrator;

  const disconnectUsb = useCallback(async () => {
    clearFeedback();
    await usbClient.disconnect();
    setUsbConnected(false);
    setUsbPing(null);
  }, [clearFeedback, usbClient]);

  const pullActiveLayoutOverUsb =
    useCallback(async (): Promise<RemoteActiveLayoutPayload | null> => {
      clearFeedback();
      try {
        setBusyMessage("Pulling active clock face & wiring over USB-C...");
        const res = await usbClient.invokeAppHttp("GET", "/layout", "");
        const parsed = JSON.parse(res.body) as RemoteActiveLayoutPayload;
        setConnSuccess(
          `Pulled ${parsed.width}×${parsed.height} layout (${parsed.wiring.topology} ${parsed.wiring.axis}) from clock over USB-C.`,
        );
        return parsed;
      } catch (err) {
        setConnError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setBusyMessage(null);
      }
    }, [clearFeedback, usbClient]);

  const rollbackSlotOverUsb = useCallback(async () => {
    clearFeedback();
    try {
      setBusyMessage("Rolling back to app_last_good over USB-C...");
      await usbClient.rollbackBundle();
      const ping = await usbClient.ping();
      setUsbPing(ping);
      setConnSuccess(`Rolled back to ${ping.active_slot} over USB-C.`);
    } catch (err) {
      setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMessage(null);
    }
  }, [clearFeedback, usbClient]);

  // --- Wi-Fi LAN Actions ---
  const connectWifiConsole = useCallback(
    async (overrideHost?: string) => {
      clearFeedback();
      const target = normalizeClockHost(overrideHost ?? lanHostRef.current);
      setLanHost(target);
      wsClient.connect(target);
      const status = await refreshLanStatus(target);
      if (status) {
        setConnSuccess(
          `Connected to ${target} (${status.build?.git_describe ?? "ESP32-C3"}, slot: ${
            status.luau?.active_slot ?? "app_current"
          }).`,
        );
      }
    },
    [clearFeedback, refreshLanStatus, setLanHost, wsClient],
  );

  const disconnectWifiConsole = useCallback(() => {
    wsClient.disconnect();
  }, [wsClient]);

  const pullActiveLayoutOverLan = useCallback(
    async (overrideHost?: string): Promise<RemoteActiveLayoutPayload | null> => {
      clearFeedback();
      const target = normalizeClockHost(overrideHost ?? lanHost);
      try {
        setBusyMessage(`Fetching active clock layout from ${target}...`);
        const layout = await fetchLanActiveLayout(target);
        setConnSuccess(
          `Pulled ${layout.width}×${layout.height} layout (${layout.wiring.topology} ${layout.wiring.axis}) from ${target}.`,
        );
        return layout;
      } catch (err) {
        setConnError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setBusyMessage(null);
      }
    },
    [clearFeedback, lanHost],
  );

  const pullActiveBundleOverLan = useCallback(
    async (overrideHost?: string) => {
      clearFeedback();
      const target = normalizeClockHost(overrideHost ?? lanHost);
      try {
        setBusyMessage(`Pulling active .luau scripts from ${target}...`);
        const res = await pullLanActiveBundleFiles(target);
        setConnSuccess(
          res.fallback
            ? `Clock is running compiled-in ROM fallback (${res.activeSlot}); pulled layout via /api/app/layout.`
            : `Pulled active .luau bundle from ${target} (${res.activeSlot}).`,
        );
        return res;
      } catch (err) {
        setConnError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setBusyMessage(null);
      }
    },
    [clearFeedback, lanHost],
  );

  const rollbackSlotOverLan = useCallback(async () => {
    clearFeedback();
    try {
      setBusyMessage(`Rolling back to app_last_good on ${normalizeClockHost(lanHost)}...`);
      await rollbackLanBundle(lanHost);
      await refreshLanStatus();
      setConnSuccess("Rolled back to app_last_good over Wi-Fi LAN.");
    } catch (err) {
      setConnError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyMessage(null);
    }
  }, [clearFeedback, lanHost, refreshLanStatus]);

  const uploadOtaOverLan = useCallback(
    async (binBytes: Uint8Array) => {
      clearFeedback();
      try {
        setBusyMessage(
          `Streaming ${(binBytes.byteLength / 1024).toFixed(0)} KB OTA firmware to ${normalizeClockHost(
            lanHost,
          )}...`,
        );
        const res = await uploadOtaFirmwareOverLan(lanHost, binBytes);
        setConnSuccess(
          `OTA firmware written to partition "${res.partition}"! Clock is rebooting...`,
        );
      } catch (err) {
        setConnError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyMessage(null);
      }
    },
    [clearFeedback, lanHost],
  );

  const toggleEngineLogsMirror = useCallback(
    async (enabled: boolean) => {
      setEngineLogsMirrored(enabled);
      if (wsState.status === "connected") {
        wsClient.setEngineLogs(enabled);
      }
      if (usbConnected) {
        try {
          const res = await usbClient.setLogStream({ engine_logs: enabled });
          setEngineLogsMirrored(res.engine_logs);
        } catch {
          // Ignore if serial firmware predates SET_LOG_STREAM
        }
      }
    },
    [usbClient, usbConnected, wsClient, wsState.status],
  );

  const toggleUsbLogStream = useCallback(
    async (enabled: boolean) => {
      setUsbLogsEnabled(enabled);
      if (usbConnected) {
        try {
          const res = await usbClient.setLogStream({ usb_logs: enabled });
          setUsbLogsEnabled(res.usb_logs);
        } catch {
          // Ignore
        }
      }
    },
    [usbClient, usbConnected],
  );

  const clearConsoleLogs = useCallback(async () => {
    dedupRef.current?.reset();
    wsClient.resetDeduplicator();
    setDeviceEntries([]);
    runtime.clearSimLogs();
    if (wsState.status === "connected") {
      wsClient.clearDeviceLogs();
    }
    if (usbConnected) {
      try {
        await usbClient.setLogStream({ clear: true });
      } catch {
        // Ignore
      }
    }
  }, [runtime, usbClient, usbConnected, wsClient, wsState.status]);

  const value = useMemo<ClockConnectionValue>(
    () => ({
      serialSupported,
      usbClient,
      usbConnected,
      usbPing,
      usbLogsEnabled,
      lanHost,
      setLanHost,
      wsState,
      lanStatus,
      hwConfig,
      deviceReportedTz,
      updateHwConfig,
      deviceEntries,
      engineLogsMirrored,
      busyMessage,
      uploadPct,
      connError,
      connSuccess,
      clearFeedback,
      connectUsb,
      disconnectUsb,
      refreshUsbStatus,
      syncRtcOverUsb,
      saveHwConfigOverUsb,
      uploadBundleOverUsb,
      updateClockProgramOverUsb,
      pushSettingsOverUsb,
      pullActiveLayoutOverUsb,
      rollbackSlotOverUsb,
      connectWifiConsole,
      disconnectWifiConsole,
      refreshLanStatus,
      saveHwConfigOverLan,
      syncTimeOverLan,
      uploadBundleOverLan,
      updateClockProgramOverLan,
      pushSettingsOverLan,
      pullActiveLayoutOverLan,
      pullActiveBundleOverLan,
      rollbackSlotOverLan,
      uploadOtaOverLan,
      toggleEngineLogsMirror,
      toggleUsbLogStream,
      clearConsoleLogs,
    }),
    [
      serialSupported,
      usbClient,
      usbConnected,
      usbPing,
      usbLogsEnabled,
      lanHost,
      setLanHost,
      wsState,
      lanStatus,
      hwConfig,
      deviceReportedTz,
      updateHwConfig,
      deviceEntries,
      engineLogsMirrored,
      busyMessage,
      uploadPct,
      connError,
      connSuccess,
      clearFeedback,
      connectUsb,
      disconnectUsb,
      refreshUsbStatus,
      syncRtcOverUsb,
      saveHwConfigOverUsb,
      uploadBundleOverUsb,
      updateClockProgramOverUsb,
      pushSettingsOverUsb,
      pullActiveLayoutOverUsb,
      rollbackSlotOverUsb,
      connectWifiConsole,
      disconnectWifiConsole,
      refreshLanStatus,
      saveHwConfigOverLan,
      syncTimeOverLan,
      uploadBundleOverLan,
      updateClockProgramOverLan,
      pushSettingsOverLan,
      pullActiveLayoutOverLan,
      pullActiveBundleOverLan,
      rollbackSlotOverLan,
      uploadOtaOverLan,
      toggleEngineLogsMirror,
      toggleUsbLogStream,
      clearConsoleLogs,
    ],
  );

  return (
    <ClockConnectionContext.Provider value={value}>
      {children}
    </ClockConnectionContext.Provider>
  );
}

export function useOptionalClockConnection(): ClockConnectionValue | null {
  return useContext(ClockConnectionContext);
}

export function useClockConnection(): ClockConnectionValue {
  const ctx = useContext(ClockConnectionContext);
  if (!ctx) {
    throw new Error("useClockConnection must be used inside <ClockConnectionProvider>");
  }
  return ctx;
}
