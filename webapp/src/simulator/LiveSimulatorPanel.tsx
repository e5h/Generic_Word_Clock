import { useEffect, useMemo, useRef, useState } from "react";
import type { ButtonId } from "../types/clockHost";
import type { StudioWorkspaceContext } from "../types/studio";
import { VirtualButtonController, computeIndicatorIntensity } from "./buttonFsm";
import { Clock3DCanvas, type ClockMeshViewMode } from "./Clock3DCanvas";
import { useStudioRuntime } from "./StudioRuntimeContext";

const MONTH_SHORT_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

export interface LiveSimulatorPanelProps {
  ctx: StudioWorkspaceContext;
  compactDock?: boolean;
  onUndock?: () => void;
}

export function LiveSimulatorPanel({
  ctx,
  compactDock = false,
  onUndock,
}: LiveSimulatorPanelProps) {
  const runtime = useStudioRuntime();
  const { confirmedDesign } = ctx;
  const hasBuiltStl =
    confirmedDesign.customBodyStlBytes !== null &&
    confirmedDesign.customBodyStlBytes.byteLength > 84;

  const [meshMode, setMeshMode] = useState<ClockMeshViewMode>("fast_stencil");
  const [resetCameraNonce, setResetCameraNonce] = useState(0);
  const [pressedButtons, setPressedButtons] = useState<Record<ButtonId, boolean>>({
    wifi: false,
    color: false,
    light: false,
  });

  // Automatically switch to real OpenSCAD STL mesh view whenever a new Custom_Body.stl finishes building!
  useEffect(() => {
    if (hasBuiltStl) {
      setMeshMode("openscad_stl");
    } else {
      setMeshMode("fast_stencil");
    }
  }, [hasBuiltStl, confirmedDesign.customBodyStlBytes]);

  // Tactile hardware button hold/repeat FSM controller (`500 ms` hold + `100 ms` repeat)
  const buttonCtrlRef = useRef<VirtualButtonController | null>(null);
  if (!buttonCtrlRef.current) {
    buttonCtrlRef.current = new VirtualButtonController((btn, action) => {
      runtime.sendButtonAction(btn, action);
    });
  }

  useEffect(() => {
    const ctrl = buttonCtrlRef.current;
    return () => {
      ctrl?.dispose();
    };
  }, []);

  // 60 FPS indicator LED animation when either indicator is blinking or breathing
  const [indicatorTickMs, setIndicatorTickMs] = useState<number>(() =>
    runtime.host.getUptimeMs(),
  );

  useEffect(() => {
    const { internet, status } = runtime.indicators;
    const isDynamic =
      internet === "blink_fast" ||
      internet === "blink_slow" ||
      internet === "breathe" ||
      status === "blink_fast" ||
      status === "blink_slow" ||
      status === "breathe";

    setIndicatorTickMs(runtime.host.getUptimeMs());
    if (!isDynamic) return;

    let raf = 0;
    const tick = () => {
      setIndicatorTickMs(runtime.host.getUptimeMs());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [runtime.indicators, runtime.host]);

  const internetGlow = computeIndicatorIntensity(
    runtime.indicators.internet,
    indicatorTickMs,
  );
  const statusGlow = computeIndicatorIntensity(
    runtime.indicators.status,
    indicatorTickMs,
  );

  const litPixelCount = useMemo(() => {
    let lit = 0;
    const { gammaRgb, ledCount } = runtime.ledFrame;
    for (let i = 0; i < ledCount; i++) {
      const base = i * 3;
      if (gammaRgb[base] > 0 || gammaRgb[base + 1] > 0 || gammaRgb[base + 2] > 0) {
        lit += 1;
      }
    }
    return lit;
  }, [runtime.ledFrame]);

  const totalMinutes = runtime.simDateTime.hour * 60 + runtime.simDateTime.min;
  const formattedTime = `${pad2(runtime.simDateTime.hour)}:${pad2(runtime.simDateTime.min)}`;
  const formattedDate = `${runtime.simDateTime.year}-${pad2(runtime.simDateTime.month)}-${pad2(
    runtime.simDateTime.day,
  )}`;

  const configuredBirthdays = runtime.settings?.birthdays ?? [];

  const handlePointerDown = (btn: ButtonId) => {
    buttonCtrlRef.current?.pointerDown(btn);
    setPressedButtons((prev) => ({ ...prev, [btn]: true }));
  };

  const handlePointerUp = (btn: ButtonId) => {
    if (!buttonCtrlRef.current?.isPressed(btn)) return;
    buttonCtrlRef.current.pointerUp(btn);
    setPressedButtons((prev) => ({ ...prev, [btn]: false }));
  };

  return (
    <section
      className={`studio-card ${compactDock ? "simulator-docked-card" : ""}`}
      data-slot="live-simulator"
    >
      <div className="card-header">
        <div>
          <span className="step-badge">
            {compactDock ? "Pinned 3D Simulator Dock" : "Live 3D Luau Simulator"}
          </span>
          <h2>
            {compactDock
              ? `Live 3D Clock (${confirmedDesign.layout.width}×${confirmedDesign.layout.height})`
              : "Three.js + Luau WASM Lit Stencil Clock"}
          </h2>
        </div>
        <div className="header-actions">
          <span
            className={`metric-chip ${runtime.wantsFrames ? "chip-animating" : "chip-ok"}`}
            title="Reflects onRender(dt) return value: 60 Hz during animations, 0 Hz sleep when static"
          >
            {runtime.wantsFrames
              ? "60 Hz Animating"
              : "0 Hz Idle Sleep"}
          </span>
          <button
            type="button"
            className={`btn-secondary btn-compact ${meshMode === "openscad_stl" ? "btn-active" : ""}`}
            disabled={!hasBuiltStl}
            onClick={() =>
              setMeshMode((m) => (m === "openscad_stl" ? "fast_stencil" : "openscad_stl"))
            }
            title={
              hasBuiltStl
                ? "Toggle between boolean-subtracted OpenSCAD Custom_Body.stl mesh and Fast Stencil 3D preview"
                : "Build 3D Face in Build 3D tab to inspect actual OpenSCAD Custom_Body.stl mesh"
            }
          >
            {meshMode === "openscad_stl" && hasBuiltStl
              ? "Mesh: OpenSCAD STL"
              : "Mesh: Fast Stencil"}
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => setResetCameraNonce((n) => n + 1)}
          >
            Reset View
          </button>
          {compactDock && onUndock && (
            <button type="button" className="btn-ghost" onClick={onUndock}>
              ✕ Close Dock
            </button>
          )}
        </div>
      </div>

      {runtime.customSimBundle && (
        <div className="sim-sync-banner">
          <div>
            <strong>Custom Edited Luau Bundle Running in Simulator:</strong>{" "}
            <span>
              Running your in-browser edited <code>.luau</code> scripts (
              {(runtime.customSimBundle.totalBytes / 1024).toFixed(1)} KB).
            </span>
          </div>
          <button
            type="button"
            className="btn-secondary btn-compact"
            onClick={runtime.clearCustomBundleOverride}
          >
            ↩ Reset to Generated Layout Bundle
          </button>
        </div>
      )}

      {runtime.vmError && (
        <div className="alert-banner alert-error">
          <strong>Luau VM Error:</strong> {runtime.vmError}
        </div>
      )}

      <div
        className={`clock-3d-frame-wrap ${compactDock ? "clock-3d-frame-docked" : ""}`}
      >
        <Clock3DCanvas
          design={confirmedDesign}
          ledFrame={runtime.ledFrame}
          roomAmbientPct={runtime.roomAmbientPct}
          meshMode={meshMode}
          resetCameraNonce={resetCameraNonce}
        />

        <div className="viewport-hud-bar">
          <span>
            Face: <strong>{confirmedDesign.layout.width}×{confirmedDesign.layout.height}</strong> (
            {litPixelCount}/{runtime.ledFrame.ledCount} LEDs lit)
          </span>
          <span>
            PWM Brightness: <strong>{runtime.ledFrame.globalBrightnessPct}%</strong> (γ=2.0)
          </span>
          <span>
            Wi-Fi: <strong>{runtime.netState.mode}</strong>
            {runtime.netState.ip ? ` (${runtime.netState.ip})` : ""}
          </span>
          <span className="muted-note">Drag to orbit • Scroll to zoom</span>
        </div>
      </div>

      {/* Time & Date Controls */}
      <div className="subpanel sim-controls-panel">
        <div className="subpanel-header">
          <span className="field-label">
            Wall-Clock Time ({formattedTime}:{pad2(runtime.simDateTime.sec)})
          </span>
          <div className="inline-btn-group">
            <button
              type="button"
              className={`btn-secondary btn-compact ${runtime.clockMode === "live" ? "btn-active" : ""}`}
              onClick={() => runtime.setClockMode("live")}
            >
              Live Wall Clock
            </button>
            <button
              type="button"
              className={`btn-secondary btn-compact ${runtime.clockMode === "paused" ? "btn-active" : ""}`}
              onClick={() => runtime.setClockMode("paused")}
            >
              Paused
            </button>
            <button
              type="button"
              className={`btn-secondary btn-compact ${runtime.clockMode === "fast60x" ? "btn-active" : ""}`}
              onClick={() => runtime.setClockMode("fast60x")}
            >
              Fast 60×
            </button>
          </div>
        </div>

        <div className="sim-time-row">
          <input
            type="time"
            className="sim-time-input"
            aria-label="Simulated Time HH:MM"
            value={formattedTime}
            onChange={(e) => {
              const parts = e.target.value.split(":");
              if (parts.length >= 2) {
                runtime.setTimeHm(Number(parts[0]), Number(parts[1]), 0);
              }
            }}
          />
          <input
            type="range"
            min={0}
            max={1439}
            step={1}
            aria-label="Time of Day Slider"
            value={totalMinutes}
            onChange={(e) => {
              const mins = Number(e.target.value);
              runtime.setTimeHm(Math.floor(mins / 60), mins % 60, 0);
            }}
          />
        </div>

        <div className="sim-date-jump-row">
          <label className="sim-date-field">
            <span className="field-label">Calendar Date</span>
            <input
              type="date"
              className="sim-date-input"
              aria-label="Simulated Calendar Date"
              value={formattedDate}
              onChange={(e) => {
                const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.target.value);
                if (match) {
                  runtime.setCalendarDate(
                    Number(match[1]),
                    Number(match[2]),
                    Number(match[3]),
                  );
                }
              }}
            />
          </label>

          <div className="bday-jump-pills">
            {configuredBirthdays.length === 0 ? (
              <span className="muted-note">
                Add Special Dates &amp; Birthdays in Configure for 1-click date jump pills.
              </span>
            ) : (
              configuredBirthdays.map((entry, idx) => {
                const isToday =
                  runtime.simDateTime.month === entry.month &&
                  runtime.simDateTime.day === entry.day;
                const monthName = MONTH_SHORT_NAMES[(entry.month - 1) % 12] ?? String(entry.month);
                return (
                  <button
                    key={`${entry.label}-${entry.month}-${entry.day}-${idx}`}
                    type="button"
                    className={`bday-jump-pill ${isToday ? "bday-jump-pill-active" : ""}`}
                    onClick={() =>
                      runtime.setCalendarDate(
                        runtime.simDateTime.year,
                        entry.month,
                        entry.day,
                      )
                    }
                  >
                    🎂 Jump: {entry.label || "Birthday"} ({monthName} {entry.day})
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Room Ambient Light, JP1 Jumper & Hardware Fault Simulation */}
      <div className="subpanel sim-controls-panel">
        <div className="form-grid-3">
          <div className="field-block">
            <span className="field-label">JP1 GPIO5 Jumper Mode</span>
            <div className="inline-btn-group">
              <button
                type="button"
                className={`btn-secondary btn-compact ${runtime.jp1Mode === "button" ? "btn-active" : ""}`}
                onClick={() => runtime.setJp1Mode("button")}
              >
                LIGHT Button
              </button>
              <button
                type="button"
                className={`btn-secondary btn-compact ${runtime.jp1Mode === "sensor" ? "btn-active" : ""}`}
                onClick={() => runtime.setJp1Mode("sensor")}
              >
                Photoresistor Sensor
              </button>
            </div>
            <span className="field-hint">
              {runtime.jp1Mode === "sensor"
                ? "ADC2_CH0 tracks room light (10%..100%)"
                : "SW3 LIGHT button steps manual brightness"}
            </span>
          </div>

          <label className="field-block">
            <span className="field-label">
              Room Ambient Light ({runtime.roomAmbientPct}%{" "}
              {runtime.roomAmbientPct <= 25
                ? "Dark Room"
                : runtime.roomAmbientPct >= 80
                  ? "Daylight"
                  : "Indoor"}
              )
            </span>
            <input
              type="range"
              min={10}
              max={100}
              step={1}
              value={runtime.roomAmbientPct}
              onChange={(e) => runtime.setRoomAmbientPct(Number(e.target.value))}
            />
            <span className="field-hint">
              Illuminates 3D PLA body {runtime.jp1Mode === "sensor" ? "& drives ADC2 sensor" : ""}
            </span>
          </label>

          <div className="field-block checkbox-center">
            <label className="inline-checkbox">
              <input
                type="checkbox"
                checked={runtime.batteryLow}
                onChange={(e) => runtime.setBatteryLow(e.target.checked)}
              />
              <span>RTC Battery Low (PCF85263A OS)</span>
            </label>
            <label className="inline-checkbox">
              <input
                type="checkbox"
                checked={runtime.simulateWifiError}
                onChange={(e) => runtime.setSimulateWifiError(e.target.checked)}
              />
              <span>Simulate Wi-Fi Error</span>
            </label>
          </div>
        </div>
      </div>

      {/* Tactile Hardware Buttons (WIFI / COLOR / LIGHT) + Discrete LEDs (INTERNET / STATUS) */}
      <div className="hardware-deck">
        <div className="hw-buttons-cluster">
          {(
            [
              {
                id: "wifi",
                title: "WIFI (GPIO4)",
                hint: "Hold 0.5s: Toggle Portal",
              },
              {
                id: "color",
                title: "COLOR (GPIO6)",
                hint: "Hold: Edit Prefix/Hour • Tap: Next Preset",
              },
              {
                id: "light",
                title: "LIGHT (GPIO5)",
                hint:
                  runtime.jp1Mode === "sensor"
                    ? "Disabled (JP1 = Sensor)"
                    : "Tap: Step Brightness • Hold: Sleep",
              },
            ] as const
          ).map((btn) => {
            const disabled = btn.id === "light" && runtime.jp1Mode === "sensor";
            return (
              <div key={btn.id} className="hw-btn-unit">
                <button
                  type="button"
                  disabled={disabled}
                  className={`hw-tactile-cap ${pressedButtons[btn.id] ? "hw-tactile-down" : ""}`}
                  onPointerDown={() => handlePointerDown(btn.id)}
                  onPointerUp={() => handlePointerUp(btn.id)}
                  onPointerLeave={() => handlePointerUp(btn.id)}
                  onPointerCancel={() => handlePointerUp(btn.id)}
                >
                  <strong>{btn.title}</strong>
                  <span>Press &amp; Hold / Tap</span>
                </button>
                <div className="hw-quick-triggers">
                  <button
                    type="button"
                    disabled={disabled}
                    className="btn-ghost"
                    onClick={() => buttonCtrlRef.current?.triggerTap(btn.id)}
                    aria-label={`${btn.id.toUpperCase()} Tap`}
                  >
                    Tap
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    className="btn-ghost"
                    onClick={() => buttonCtrlRef.current?.triggerHold(btn.id)}
                    aria-label={`${btn.id.toUpperCase()} Hold`}
                  >
                    Hold (0.5s)
                  </button>
                </div>
                <span className="field-hint">{btn.hint}</span>
              </div>
            );
          })}
        </div>

        <div className="hw-indicators-cluster">
          <div className="hw-led-box">
            <span
              className="hw-led-lens hw-led-cyan"
              style={{
                opacity: 0.2 + 0.8 * internetGlow,
                boxShadow:
                  internetGlow > 0.05
                    ? `0 0 ${Math.round(6 + 14 * internetGlow)}px rgba(34, 211, 238, ${(
                        0.35 +
                        0.65 * internetGlow
                      ).toFixed(2)})`
                    : "none",
              }}
            />
            <div className="hw-led-meta">
              <strong>INTERNET (GPIO8)</strong>
              <code>{runtime.indicators.internet}</code>
            </div>
          </div>

          <div className="hw-led-box">
            <span
              className="hw-led-lens hw-led-amber"
              style={{
                opacity: 0.2 + 0.8 * statusGlow,
                boxShadow:
                  statusGlow > 0.05
                    ? `0 0 ${Math.round(6 + 14 * statusGlow)}px rgba(245, 158, 11, ${(
                        0.35 +
                        0.65 * statusGlow
                      ).toFixed(2)})`
                    : "none",
              }}
            />
            <div className="hw-led-meta">
              <strong>STATUS (GPIO10)</strong>
              <code>{runtime.indicators.status}</code>
            </div>
          </div>
        </div>
      </div>

      {/* Simulator Luau Log Tail */}
      {!compactDock && (
        <details className="console-details" open={runtime.simLogs.length > 0}>
          <summary>
            Simulator Luau VM Log Output ({runtime.simLogs.length} lines)
          </summary>
          <pre className="console-pre">
            {runtime.simLogs.length > 0
              ? runtime.simLogs
                  .slice(-40)
                  .map(
                    (l) =>
                      `[${(l.uptimeMs / 1000).toFixed(2)}s ${l.level.toUpperCase()}] ${l.message}`,
                  )
                  .join("\n")
              : "Luau print() and clock.log() output appears here."}
          </pre>
        </details>
      )}
    </section>
  );
}
