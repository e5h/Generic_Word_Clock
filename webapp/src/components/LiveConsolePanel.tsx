import { useEffect, useMemo, useRef, useState } from "react";
import { useClockConnection } from "../serial/ClockConnectionContext";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import type { DeviceConsoleLogEntry } from "../types/clockHost";

export interface LiveConsolePanelProps {
  isDrawer?: boolean;
  onCloseDrawer?: () => void;
}

export function LiveConsolePanel({
  isDrawer = false,
  onCloseDrawer,
}: LiveConsolePanelProps) {
  const conn = useClockConnection();
  const runtime = useStudioRuntime();

  const [showPhysicalLogs, setShowPhysicalLogs] = useState(true);
  const [showSimLogs, setShowSimLogs] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  const mergedEntries = useMemo<DeviceConsoleLogEntry[]>(() => {
    const out: DeviceConsoleLogEntry[] = [];
    if (showPhysicalLogs) {
      out.push(...conn.deviceEntries);
    }
    if (showSimLogs) {
      runtime.simLogs.forEach((entry, idx) => {
        out.push({
          seq: idx + 1,
          ts_ms: entry.uptimeMs,
          src: "sim",
          level: entry.level,
          slot: runtime.customSimBundle ? "sim_custom" : "sim_bundle",
          msg: entry.message,
        });
      });
    }
    return out;
  }, [
    showPhysicalLogs,
    showSimLogs,
    conn.deviceEntries,
    runtime.simLogs,
    runtime.customSimBundle,
  ]);

  useEffect(() => {
    if (!autoScroll) return;
    const el = logContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [mergedEntries.length, autoScroll]);

  const activeSlot =
    conn.lanStatus?.luau?.active_slot ||
    conn.wsState.activeSlot ||
    conn.usbPing?.active_slot ||
    "not connected";

  const luauHeapStr = conn.lanStatus?.luau
    ? `${(conn.lanStatus.luau.heap_live / 1024).toFixed(1)} / ${(
        conn.lanStatus.luau.heap_limit / 1024
      ).toFixed(0)} KB (peak ${(conn.lanStatus.luau.heap_peak / 1024).toFixed(1)} KB)`
    : null;

  const freeSramStr = conn.lanStatus?.hardware
    ? `${(conn.lanStatus.hardware.free_heap / 1024).toFixed(1)} KB free (min ${(
        conn.lanStatus.hardware.min_free_heap / 1024
      ).toFixed(1)} KB)`
    : null;

  const lfsStr =
    conn.lanStatus?.luau && conn.lanStatus.luau.storage_total > 0
      ? `${(conn.lanStatus.luau.storage_used / 1024).toFixed(1)} / ${(
          conn.lanStatus.luau.storage_total / 1024
        ).toFixed(0)} KB`
      : null;

  return (
    <section
      className={`studio-card ${isDrawer ? "live-console-drawer-card" : ""}`}
      data-testid="live-console-panel"
    >
      <div className="card-header">
        <div>
          <span className="step-badge">
            Live Physical Clock &amp; Luau VM Debug Console
          </span>
          <h2>
            Wi-Fi WebSocket (<code>/ws/console</code>) • USB-C (<code>@WC_LOG</code>) •
            Simulator Output
          </h2>
        </div>

        <div className="header-actions">
          <span
            className={`metric-chip ${
              conn.wsState.status === "connected"
                ? "chip-ok"
                : conn.wsState.status === "error"
                  ? "chip-danger"
                  : ""
            }`}
          >
            Wi-Fi WS: {conn.wsState.status}
          </span>
          <span className={`metric-chip ${conn.usbConnected ? "chip-ok" : ""}`}>
            USB-C: {conn.usbConnected ? "connected" : "idle"}
          </span>
          {isDrawer && onCloseDrawer && (
            <button type="button" className="btn-ghost" onClick={onCloseDrawer}>
              ✕ Hide Console
            </button>
          )}
        </div>
      </div>

      {/* Transport Connection Controls */}
      <div className="subpanel console-toolbar-panel">
        <div className="lan-host-inline-row">
          <input
            type="text"
            aria-label="Clock Wi-Fi Host"
            value={conn.lanHost}
            placeholder="word-clock.local or 192.168.1.42"
            onChange={(e) => conn.setLanHost(e.target.value)}
            style={{ minWidth: 195 }}
          />
          {conn.wsState.status === "connected" ? (
            <>
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={() => void conn.refreshLanStatus()}
              >
                ↻ Refresh Diagnostics
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={conn.disconnectWifiConsole}
              >
                Disconnect Wi-Fi WS
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-primary btn-compact"
              onClick={() => void conn.connectWifiConsole()}
            >
              🌐 Connect Wi-Fi (/ws/console)
            </button>
          )}

          {conn.usbConnected ? (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => void conn.disconnectUsb()}
            >
              Disconnect USB-C
            </button>
          ) : (
            <button
              type="button"
              className="btn-secondary btn-compact"
              disabled={!conn.serialSupported || Boolean(conn.busyMessage)}
              onClick={() => void conn.connectUsb()}
            >
              ⚡ Connect USB-C (@WC_LOG)
            </button>
          )}
        </div>

        <div className="console-filters-row">
          <label className="inline-checkbox">
            <input
              type="checkbox"
              checked={showPhysicalLogs}
              onChange={(e) => setShowPhysicalLogs(e.target.checked)}
            />
            <span>Physical Clock Logs ({conn.deviceEntries.length})</span>
          </label>

          <label className="inline-checkbox">
            <input
              type="checkbox"
              checked={showSimLogs}
              onChange={(e) => setShowSimLogs(e.target.checked)}
            />
            <span>Web Simulator Logs ({runtime.simLogs.length})</span>
          </label>

          <label
            className="inline-checkbox"
            title="Forwards C firmware ESP_LOGI/W/E lines over /ws/console & @WC_LOG alongside Luau print() and clock.log()"
          >
            <input
              type="checkbox"
              checked={conn.engineLogsMirrored}
              onChange={(e) => void conn.toggleEngineLogsMirror(e.target.checked)}
            />
            <span>Mirror C Engine ESP_LOGs</span>
          </label>

          <label className="inline-checkbox">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(e) => setAutoScroll(e.target.checked)}
            />
            <span>Auto-scroll</span>
          </label>

          <button
            type="button"
            className="btn-ghost"
            onClick={() => void conn.clearConsoleLogs()}
          >
            Clear Console
          </button>
        </div>
      </div>

      {conn.wsState.errorMessage && (
        <div className="alert-banner alert-error">{conn.wsState.errorMessage}</div>
      )}

      {/* Board Diagnostics Strip */}
      {(conn.lanStatus || conn.usbPing) && (
        <div className="subpanel ping-status-grid" style={{ marginBottom: 10 }}>
          <div className="wiring-stat">
            <span className="stat-key">Active Script Slot</span>
            <span className="stat-val">{activeSlot}</span>
          </div>
          {luauHeapStr && (
            <div className="wiring-stat">
              <span className="stat-key">Luau VM Heap</span>
              <span className="stat-val">{luauHeapStr}</span>
            </div>
          )}
          {freeSramStr && (
            <div className="wiring-stat">
              <span className="stat-key">ESP32-C3 Free SRAM</span>
              <span className="stat-val">{freeSramStr}</span>
            </div>
          )}
          {lfsStr && (
            <div className="wiring-stat">
              <span className="stat-key">LittleFS Storage</span>
              <span className="stat-val">{lfsStr}</span>
            </div>
          )}
        </div>
      )}

      {/* Log Stream Output */}
      <div
        ref={logContainerRef}
        className={`live-console-stream ${isDrawer ? "live-console-stream-drawer" : ""}`}
      >
        {mergedEntries.length === 0 ? (
          <div className="console-empty-hint">
            No log lines yet. Connect via <strong>Wi-Fi (/ws/console)</strong> (hold{" "}
            <code>WIFI</code> 0.5s on your clock) or <strong>USB-C (@WC_LOG)</strong>, or
            call <code>print(...)</code> / <code>clock.log(&quot;info&quot;, ...)</code> in
            the Luau editor!
          </div>
        ) : (
          mergedEntries.map((entry, idx) => (
            <div
              key={`${entry.src}-${entry.seq}-${entry.ts_ms}-${idx}`}
              className={`console-line console-level-${entry.level}`}
            >
              <span className="console-ts">
                {(entry.ts_ms / 1000).toFixed(2).padStart(7, " ")}s
              </span>
              <span className={`console-src-tag console-src-${entry.src}`}>
                {entry.src.toUpperCase()}
              </span>
              <span className={`console-lvl-tag console-lvl-${entry.level}`}>
                {entry.level.toUpperCase()}
              </span>
              <span className="console-msg">{entry.msg}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
