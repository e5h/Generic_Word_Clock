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
import { MAX_LUAU_BUNDLE_BYTES } from "../codegen/luauCodegen";
import type {
  ButtonAction,
  ButtonId,
  ClockLogEntry,
  CommittedLedFrame,
  DateTimeTable,
  IndicatorStateSnapshot,
  Jp1Mode,
  NetStateTable,
  SchemaDocument,
  SettingsData,
} from "../types/clockHost";
import type { LuauBundle, StudioWorkspaceContext } from "../types/studio";
import {
  LuauClockHost,
  dateToDateTimeTable,
  normalizeSettingsDataFromJson,
} from "./luauHost";

export type SimClockMode = "live" | "paused" | "fast60x";

export interface StudioRuntimeValue {
  host: LuauClockHost;
  vmReady: boolean;
  vmError: string | null;
  ledFrame: CommittedLedFrame;
  indicators: IndicatorStateSnapshot;
  netState: NetStateTable;
  wantsFrames: boolean;
  clockMode: SimClockMode;
  simDateTime: DateTimeTable;
  roomAmbientPct: number;
  jp1Mode: Jp1Mode;
  batteryLow: boolean;
  simulateWifiError: boolean;
  schema: SchemaDocument | null;
  settings: SettingsData | null;
  settingsJson: string;
  getLatestSettingsJson: () => string;
  queueSettingsPatch: (patch: Record<string, unknown>, immediate?: boolean) => void;
  flushLatestSettingsJson: () => Promise<string>;
  simLogs: readonly ClockLogEntry[];
  customSimBundle: LuauBundle | null;
  setClockMode: (mode: SimClockMode) => void;
  setTimeHm: (hour: number, min: number, sec?: number) => void;
  setCalendarDate: (year: number, month: number, day: number) => void;
  setRoomAmbientPct: (pct: number) => void;
  setJp1Mode: (mode: Jp1Mode) => void;
  setBatteryLow: (low: boolean) => void;
  setSimulateWifiError: (enabled: boolean) => void;
  sendButtonAction: (button: ButtonId, action: ButtonAction) => void;
  applySettingsPatch: (patch: Record<string, unknown>) => Promise<SettingsData | null>;
  resetSettingsToDefaults: () => Promise<SettingsData | null>;
  refreshSchemaAndSettings: () => Promise<void>;
  clearSimLogs: () => void;
  runCustomBundleInSimulator: (bundle: LuauBundle) => Promise<boolean>;
  clearCustomBundleOverride: () => void;
}

export const StudioRuntimeContext = createContext<StudioRuntimeValue | null>(null);

function computeWeekday(year: number, month: number, day: number): number {
  return new Date(year, month - 1, day).getDay();
}

function advanceDateTimeBySeconds(dt: DateTimeTable, deltaSec: number): DateTimeTable {
  const d = new Date(dt.year, dt.month - 1, dt.day, dt.hour, dt.min, dt.sec + deltaSec);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    min: d.getMinutes(),
    sec: d.getSeconds(),
    wday: d.getDay(),
    valid: dt.valid,
    batteryLow: dt.batteryLow,
  };
}

export function reconcileCustomSimBundleOnLayoutChange(
  customSimBundle: LuauBundle | null,
  prevGeneratedBundle: LuauBundle,
  nextGeneratedBundle: LuauBundle,
): LuauBundle | null {
  if (!customSimBundle) {
    return null;
  }
  if (prevGeneratedBundle.layoutLuau === nextGeneratedBundle.layoutLuau) {
    return customSimBundle;
  }

  const hasEditedClock =
    customSimBundle.clockLuau !== prevGeneratedBundle.clockLuau &&
    customSimBundle.clockLuau !== nextGeneratedBundle.clockLuau;
  const hasEditedSchema =
    customSimBundle.settingsSchemaLuau !==
      prevGeneratedBundle.settingsSchemaLuau &&
    customSimBundle.settingsSchemaLuau !==
      nextGeneratedBundle.settingsSchemaLuau;

  if (!hasEditedClock && !hasEditedSchema) {
    return null;
  }

  const encoder = new TextEncoder();
  const layoutLuau = nextGeneratedBundle.layoutLuau;
  const settingsSchemaLuau = hasEditedSchema
    ? customSimBundle.settingsSchemaLuau
    : nextGeneratedBundle.settingsSchemaLuau;
  const clockLuau = hasEditedClock
    ? customSimBundle.clockLuau
    : nextGeneratedBundle.clockLuau;

  const layoutBytes = encoder.encode(layoutLuau).byteLength;
  const settingsSchemaBytes = encoder.encode(settingsSchemaLuau).byteLength;
  const clockBytes = encoder.encode(clockLuau).byteLength;
  const totalBytes = layoutBytes + settingsSchemaBytes + clockBytes;

  return {
    layoutLuau,
    settingsSchemaLuau,
    clockLuau,
    layoutBytes,
    settingsSchemaBytes,
    clockBytes,
    totalBytes,
    withinLimit64KiB: totalBytes <= MAX_LUAU_BUNDLE_BYTES,
  };
}

export interface OptimisticSettingsControllerOptions {
  debounceMs?: number;
  invokePostSettings: (patchJson: string) => Promise<{ status: number; body: string }>;
  onChange?: (nextSettings: SettingsData, serializedJson: string) => void;
}

export interface OptimisticSettingsController {
  seedFromVm: (settingsFromVm: SettingsData, forceOverwritePending?: boolean) => string;
  onExternalPersist: (rawJson: string) => void;
  queueSettingsPatch: (patch: Record<string, unknown>, immediate?: boolean) => void;
  applySettingsPatchImmediate: (patch: Record<string, unknown>) => Promise<SettingsData | null>;
  flushLatestSettingsJson: () => Promise<string>;
  getLatestSettings: () => SettingsData | null;
  getLatestSettingsJson: () => string;
  hasPendingOrInFlight: () => boolean;
  dispose: () => void;
}

export function createOptimisticSettingsController(
  options: OptimisticSettingsControllerOptions,
): OptimisticSettingsController {
  const debounceMs = options.debounceMs ?? 75;
  let optimisticSettings: SettingsData | null = null;
  let settingsJson = "{}";
  let pendingPatch: Record<string, unknown> = {};
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCount = 0;
  let inFlightChain: Promise<SettingsData | null> = Promise.resolve(null);

  const publish = (next: SettingsData): string => {
    optimisticSettings = next;
    settingsJson = JSON.stringify(next, null, 2);
    options.onChange?.(next, settingsJson);
    return settingsJson;
  };

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const hasPendingOrInFlight = (): boolean =>
    debounceTimer !== null ||
    inFlightCount > 0 ||
    Object.keys(pendingPatch).length > 0;

  const flushPendingToVmWithStatus = (): Promise<{
    settings: SettingsData | null;
    applied: boolean;
  }> => {
    clearDebounce();
    const patchToSend = { ...pendingPatch };
    pendingPatch = {};
    if (Object.keys(patchToSend).length === 0) {
      return inFlightChain.then((settings) => ({ settings, applied: false }));
    }

    inFlightCount += 1;
    const run = inFlightChain.then(async () => {
      let applied = false;
      try {
        const res = await options.invokePostSettings(JSON.stringify(patchToSend));
        if (res.status === 200) {
          applied = true;
          const updated = normalizeSettingsDataFromJson(
            JSON.parse(res.body) as SettingsData,
          );
          if (Object.keys(pendingPatch).length > 0) {
            publish({
              ...updated,
              ...(pendingPatch as Partial<SettingsData>),
            });
          } else if (inFlightCount === 1) {
            publish(updated);
          }
          return { settings: updated, applied: true };
        }
        // Restore unapplied keys underneath any newer pending edits (e.g. 503 luau_vm_unavailable before loadBundle finishes)
        pendingPatch = { ...patchToSend, ...pendingPatch };
      } catch {
        pendingPatch = { ...patchToSend, ...pendingPatch };
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
      }
      if (!applied && optimisticSettings !== null && Object.keys(pendingPatch).length > 0) {
        publish({
          ...optimisticSettings,
          ...(pendingPatch as Partial<SettingsData>),
        });
      }
      return { settings: optimisticSettings, applied: false };
    });

    inFlightChain = run.then(
      (r) => r.settings,
      () => optimisticSettings,
    );
    return run;
  };

  const flushPendingToVm = (): Promise<SettingsData | null> =>
    flushPendingToVmWithStatus().then((r) => r.settings);

  const seedFromVm = (
    settingsFromVm: SettingsData,
    forceOverwritePending = false,
  ): string => {
    if (forceOverwritePending) {
      clearDebounce();
      pendingPatch = {};
      return publish(settingsFromVm);
    }
    const hasPendingEdits = Object.keys(pendingPatch).length > 0;
    if (hasPendingEdits) {
      const merged: SettingsData = {
        ...settingsFromVm,
        ...(pendingPatch as Partial<SettingsData>),
      };
      const out = publish(merged);
      void flushPendingToVm();
      return out;
    }
    if (inFlightCount > 0 && optimisticSettings !== null) {
      return settingsJson;
    }
    return publish(settingsFromVm);
  };

  const onExternalPersist = (rawJson: string): void => {
    if (hasPendingOrInFlight()) {
      return;
    }
    try {
      const parsed = normalizeSettingsDataFromJson(
        JSON.parse(rawJson) as SettingsData,
      );
      publish(parsed);
    } catch {
      // Ignore malformed persisted JSON
    }
  };

  const applyOptimisticOverlay = (patch: Record<string, unknown>): void => {
    pendingPatch = { ...pendingPatch, ...patch };
    if (optimisticSettings) {
      publish({
        ...optimisticSettings,
        ...(patch as Partial<SettingsData>),
      });
    } else {
      settingsJson = JSON.stringify(pendingPatch, null, 2);
    }
  };

  const queueSettingsPatch = (
    patch: Record<string, unknown>,
    immediate = false,
  ): void => {
    applyOptimisticOverlay(patch);
    clearDebounce();
    if (immediate) {
      void flushPendingToVm();
    } else {
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void flushPendingToVm();
      }, debounceMs);
    }
  };

  const applySettingsPatchImmediate = (
    patch: Record<string, unknown>,
  ): Promise<SettingsData | null> => {
    applyOptimisticOverlay(patch);
    return flushPendingToVm();
  };

  const flushLatestSettingsJson = async (): Promise<string> => {
    while (debounceTimer !== null || Object.keys(pendingPatch).length > 0) {
      const { applied } = await flushPendingToVmWithStatus();
      if (!applied) {
        break;
      }
    }
    if (inFlightCount > 0) {
      await inFlightChain;
    }
    if (settingsJson !== "{}") {
      return settingsJson;
    }
    if (optimisticSettings) {
      return JSON.stringify(optimisticSettings, null, 2);
    }
    return JSON.stringify(pendingPatch, null, 2);
  };

  const dispose = (): void => {
    clearDebounce();
  };

  return {
    seedFromVm,
    onExternalPersist,
    queueSettingsPatch,
    applySettingsPatchImmediate,
    flushLatestSettingsJson,
    getLatestSettings: () => optimisticSettings,
    getLatestSettingsJson: () => settingsJson,
    hasPendingOrInFlight,
    dispose,
  };
}

export interface StudioRuntimeProviderProps {
  workspace: StudioWorkspaceContext;
  children: ReactNode;
}

export function StudioRuntimeProvider({
  workspace,
  children,
}: StudioRuntimeProviderProps) {
  const { confirmedDesign } = workspace;

  const initialDtRef = useRef<DateTimeTable>(dateToDateTimeTable(new Date()));
  const hostRef = useRef<LuauClockHost | null>(null);
  if (!hostRef.current) {
    hostRef.current = new LuauClockHost({
      initialTime: initialDtRef.current,
      initialJp1Mode: "button",
      initialAmbientPct: 75,
    });
  }
  const host = hostRef.current;

  const [vmReady, setVmReady] = useState(false);
  const [vmError, setVmError] = useState<string | null>(null);
  const [ledFrame, setLedFrame] = useState<CommittedLedFrame>(() =>
    host.getCommittedFrame(),
  );
  const [indicators, setIndicators] = useState<IndicatorStateSnapshot>(() =>
    host.getIndicators(),
  );
  const [netState, setNetState] = useState<NetStateTable>(() => host.getNetState());
  const [wantsFrames, setWantsFrames] = useState<boolean>(() => host.getWantsFrames());

  const [clockMode, setClockModeState] = useState<SimClockMode>("live");
  const [simDateTime, setSimDateTime] = useState<DateTimeTable>(initialDtRef.current);
  const simDateTimeRef = useRef<DateTimeTable>(initialDtRef.current);
  simDateTimeRef.current = simDateTime;

  const [roomAmbientPct, setRoomAmbientPctState] = useState<number>(75);
  const [jp1Mode, setJp1ModeState] = useState<Jp1Mode>("button");
  const [batteryLow, setBatteryLowState] = useState<boolean>(false);
  const [simulateWifiError, setSimulateWifiErrorState] = useState<boolean>(false);

  const [schema, setSchema] = useState<SchemaDocument | null>(null);
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [settingsJson, setSettingsJson] = useState<string>("{}");
  const settingsJsonRef = useRef<string>("{}");
  const optimisticSettingsRef = useRef<SettingsData | null>(null);
  const [simLogs, setSimLogs] = useState<readonly ClockLogEntry[]>(() => [
    ...host.getLogs(),
  ]);
  const [customSimBundle, setCustomSimBundle] = useState<LuauBundle | null>(null);
  const prevGeneratedBundleRef = useRef<LuauBundle>(confirmedDesign.bundle);

  const settingsCtrlRef = useRef<OptimisticSettingsController | null>(null);
  if (!settingsCtrlRef.current) {
    settingsCtrlRef.current = createOptimisticSettingsController({
      debounceMs: 75,
      invokePostSettings: (patchJson) =>
        host.invokeHttp("POST", "/settings", patchJson),
      onChange: (nextSettings, serialized) => {
        optimisticSettingsRef.current = nextSettings;
        settingsJsonRef.current = serialized;
        setSettings(nextSettings);
        setSettingsJson(serialized);
      },
    });
  }
  const settingsCtrl = settingsCtrlRef.current;

  const getLatestSettingsJson = useCallback((): string => {
    return settingsCtrl.getLatestSettingsJson();
  }, [settingsCtrl]);

  const queueSettingsPatch = useCallback(
    (patch: Record<string, unknown>, immediate = false): void => {
      settingsCtrl.queueSettingsPatch(patch, immediate);
    },
    [settingsCtrl],
  );

  const flushLatestSettingsJson = useCallback((): Promise<string> => {
    return settingsCtrl.flushLatestSettingsJson();
  }, [settingsCtrl]);

  useEffect(() => {
    const prevGen = prevGeneratedBundleRef.current;
    prevGeneratedBundleRef.current = confirmedDesign.bundle;
    if (prevGen.layoutLuau !== confirmedDesign.bundle.layoutLuau) {
      setCustomSimBundle((prevCustom) =>
        reconcileCustomSimBundleOnLayoutChange(
          prevCustom,
          prevGen,
          confirmedDesign.bundle,
        ),
      );
    }
  }, [confirmedDesign.bundle]);

  const refreshSchemaAndSettings = useCallback(async () => {
    const [schemaRes, settingsRes] = await Promise.all([
      host.invokeHttp("GET", "/schema", ""),
      host.invokeHttp("GET", "/settings", ""),
    ]);

    if (schemaRes.status === 200) {
      try {
        const parsedSchema = JSON.parse(schemaRes.body) as SchemaDocument;
        setSchema(parsedSchema);
      } catch {
        // Ignore malformed schema JSON
      }
    }

    if (settingsRes.status === 200) {
      try {
        const parsedSettings = normalizeSettingsDataFromJson(
          JSON.parse(settingsRes.body) as SettingsData,
        );
        settingsCtrl.seedFromVm(parsedSettings);
      } catch {
        // Ignore malformed settings JSON
      }
    }
  }, [host, settingsCtrl]);

  // Mount/unmount Luau host cleanly across React 19 <StrictMode> and subscribe to frame, state, persistence, and log events.
  useEffect(() => {
    void host.setMounted(true);

    const unsubFrame = host.subscribeFrame((frame) => {
      setLedFrame(frame);
    });
    const unsubState = host.subscribeState((h) => {
      setIndicators(h.getIndicators());
      setNetState(h.getNetState());
      setWantsFrames(h.getWantsFrames());
    });
    const unsubSettings = host.subscribeSettingsPersisted((rawJson) => {
      settingsCtrl.onExternalPersist(rawJson);
    });
    const unsubLogs = host.subscribeLogs(() => {
      setSimLogs([...host.getLogs()]);
    });

    return () => {
      unsubFrame();
      unsubState();
      unsubSettings();
      unsubLogs();
      settingsCtrl.dispose();
      void host.setMounted(false);
    };
  }, [host, settingsCtrl]);

  const activeCustomSimBundle =
    prevGeneratedBundleRef.current.layoutLuau !==
    confirmedDesign.bundle.layoutLuau
      ? reconcileCustomSimBundleOnLayoutChange(
          customSimBundle,
          prevGeneratedBundleRef.current,
          confirmedDesign.bundle,
        )
      : customSimBundle;

  const effectiveSimBundle = activeCustomSimBundle ?? confirmedDesign.bundle;

  // Hot-reload Luau bundle whenever effectiveSimBundle changes (preserving settings in store!).
  useEffect(() => {
    let cancelled = false;
    setVmError(null);

    (async () => {
      try {
        await host.loadBundle(effectiveSimBundle);
        if (cancelled) return;
        setVmReady(true);
        setLedFrame(host.getCommittedFrame());
        setIndicators(host.getIndicators());
        setNetState(host.getNetState());
        setWantsFrames(host.getWantsFrames());
        setSimLogs([...host.getLogs()]);
        await refreshSchemaAndSettings();
      } catch (err) {
        if (cancelled) return;
        setVmReady(false);
        const msg = err instanceof Error ? err.message : String(err);
        setVmError(msg);
        setSimLogs([...host.getLogs()]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveSimBundle, host, refreshSchemaAndSettings]);

  // Power-saving requestAnimationFrame loop: only invokes `host.render(dt)` when `wantsFrames` is true!
  useEffect(() => {
    if (!vmReady || !wantsFrames) {
      return;
    }
    let rafId = 0;
    let cancelled = false;
    let renderInFlight = false;
    let prevMs = performance.now();

    const step = (nowMs: number) => {
      if (cancelled) return;
      const dtSec = Math.min(0.1, Math.max(0.001, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      if (!renderInFlight) {
        renderInFlight = true;
        void host.render(dtSec).finally(() => {
          renderInFlight = false;
        });
      }
      if (!cancelled && host.getWantsFrames()) {
        rafId = requestAnimationFrame(step);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [vmReady, wantsFrames, host]);

  // Wall-clock or Fast 60x time progression.
  useEffect(() => {
    if (!vmReady || clockMode === "paused") {
      return;
    }

    if (clockMode === "live") {
      const syncWallClock = () => {
        const now = new Date();
        const prev = simDateTimeRef.current;
        // Keep user-selected date if they jumped to a birthday, or track live wall clock time of day:
        const nextDt: DateTimeTable = {
          year: prev.year,
          month: prev.month,
          day: prev.day,
          hour: now.getHours(),
          min: now.getMinutes(),
          sec: now.getSeconds(),
          wday: computeWeekday(prev.year, prev.month, prev.day),
          valid: true,
          batteryLow: prev.batteryLow,
        };
        setSimDateTime(nextDt);
        void host.tick(nextDt);
      };
      const id = setInterval(syncWallClock, 1000);
      return () => clearInterval(id);
    }

    // Fast 60x: 1 simulated minute every real second (advance 5 seconds every 83 ms).
    const id = setInterval(() => {
      const nextDt = advanceDateTimeBySeconds(simDateTimeRef.current, 5);
      setSimDateTime(nextDt);
      void host.tick(nextDt);
    }, 83);
    return () => clearInterval(id);
  }, [vmReady, clockMode, host]);

  const setClockMode = useCallback(
    (mode: SimClockMode) => {
      setClockModeState(mode);
      if (mode === "live") {
        const now = dateToDateTimeTable(new Date(), {
          batteryLow: simDateTimeRef.current.batteryLow,
        });
        setSimDateTime(now);
        void host.tick(now);
      }
    },
    [host],
  );

  const setTimeHm = useCallback(
    (hour: number, min: number, sec = 0) => {
      const safeH = Math.max(0, Math.min(23, Math.floor(hour)));
      const safeM = Math.max(0, Math.min(59, Math.floor(min)));
      const safeS = Math.max(0, Math.min(59, Math.floor(sec)));
      setClockModeState((prev) => (prev === "live" ? "paused" : prev));
      const cur = simDateTimeRef.current;
      const nextDt: DateTimeTable = {
        ...cur,
        hour: safeH,
        min: safeM,
        sec: safeS,
      };
      setSimDateTime(nextDt);
      void host.tick(nextDt);
    },
    [host],
  );

  const setCalendarDate = useCallback(
    (year: number, month: number, day: number) => {
      const safeY = Math.max(2024, Math.min(2099, Math.floor(year)));
      const safeM = Math.max(1, Math.min(12, Math.floor(month)));
      const safeD = Math.max(1, Math.min(31, Math.floor(day)));
      const cur = simDateTimeRef.current;
      const nextDt: DateTimeTable = {
        ...cur,
        year: safeY,
        month: safeM,
        day: safeD,
        wday: computeWeekday(safeY, safeM, safeD),
      };
      setSimDateTime(nextDt);
      void host.tick(nextDt);
    },
    [host],
  );

  const setRoomAmbientPct = useCallback(
    (pct: number) => {
      const clamped = Math.max(10, Math.min(100, Math.round(pct)));
      setRoomAmbientPctState(clamped);
      void host.pushAmbient(clamped);
    },
    [host],
  );

  const setJp1Mode = useCallback(
    (mode: Jp1Mode) => {
      setJp1ModeState(mode);
      void host.setJp1Mode(mode);
    },
    [host],
  );

  const setBatteryLow = useCallback(
    (low: boolean) => {
      setBatteryLowState(low);
      setSimDateTime((prev) => ({ ...prev, batteryLow: low }));
      void host.setBatteryLow(low);
    },
    [host],
  );

  const setSimulateWifiError = useCallback(
    (enabled: boolean) => {
      setSimulateWifiErrorState(enabled);
      host.setSimulateWifiError(enabled);
    },
    [host],
  );

  const sendButtonAction = useCallback(
    (button: ButtonId, action: ButtonAction) => {
      void host.pressButton(button, action);
    },
    [host],
  );

  const applySettingsPatch = useCallback(
    async (patch: Record<string, unknown>): Promise<SettingsData | null> => {
      return settingsCtrl.applySettingsPatchImmediate(patch);
    },
    [settingsCtrl],
  );

  const resetSettingsToDefaults = useCallback(async (): Promise<SettingsData | null> => {
    if (!schema) return null;
    const defaultsPatch: Record<string, unknown> = {};
    for (const field of schema.fields) {
      if (field.type === "table_list") {
        defaultsPatch[field.key] = [];
      } else if (field.default !== undefined) {
        defaultsPatch[field.key] = field.default;
      }
    }
    return applySettingsPatch(defaultsPatch);
  }, [schema, applySettingsPatch]);

  const clearSimLogs = useCallback(() => {
    host.clearLogs();
    setSimLogs([]);
  }, [host]);

  const runCustomBundleInSimulator = useCallback(
    async (bundle: LuauBundle): Promise<boolean> => {
      setCustomSimBundle({ ...bundle });
      return true;
    },
    [],
  );

  const clearCustomBundleOverride = useCallback(() => {
    setCustomSimBundle(null);
  }, []);

  const value = useMemo<StudioRuntimeValue>(
    () => ({
      host,
      vmReady,
      vmError,
      ledFrame,
      indicators,
      netState,
      wantsFrames,
      clockMode,
      simDateTime,
      roomAmbientPct,
      jp1Mode,
      batteryLow,
      simulateWifiError,
      schema,
      settings,
      settingsJson,
      getLatestSettingsJson,
      queueSettingsPatch,
      flushLatestSettingsJson,
      simLogs,
      customSimBundle: activeCustomSimBundle,
      setClockMode,
      setTimeHm,
      setCalendarDate,
      setRoomAmbientPct,
      setJp1Mode,
      setBatteryLow,
      setSimulateWifiError,
      sendButtonAction,
      applySettingsPatch,
      resetSettingsToDefaults,
      refreshSchemaAndSettings,
      clearSimLogs,
      runCustomBundleInSimulator,
      clearCustomBundleOverride,
    }),
    [
      host,
      vmReady,
      vmError,
      ledFrame,
      indicators,
      netState,
      wantsFrames,
      clockMode,
      simDateTime,
      roomAmbientPct,
      jp1Mode,
      batteryLow,
      simulateWifiError,
      schema,
      settings,
      settingsJson,
      getLatestSettingsJson,
      queueSettingsPatch,
      flushLatestSettingsJson,
      simLogs,
      activeCustomSimBundle,
      setClockMode,
      setTimeHm,
      setCalendarDate,
      setRoomAmbientPct,
      setJp1Mode,
      setBatteryLow,
      setSimulateWifiError,
      sendButtonAction,
      applySettingsPatch,
      resetSettingsToDefaults,
      refreshSchemaAndSettings,
      clearSimLogs,
      runCustomBundleInSimulator,
      clearCustomBundleOverride,
    ],
  );

  return (
    <StudioRuntimeContext.Provider value={value}>
      {children}
    </StudioRuntimeContext.Provider>
  );
}

export function useStudioRuntime(): StudioRuntimeValue {
  const ctx = useContext(StudioRuntimeContext);
  if (!ctx) {
    throw new Error("useStudioRuntime must be used inside <StudioRuntimeProvider>");
  }
  return ctx;
}
