import type {
  GridWiringMap,
  WiringAxis,
  WiringConfig,
  WiringOrigin,
  WiringTopology,
} from "../types/studio";
import {
  DESK_CLOCK_WIRING,
  WIRING_AXES,
  WIRING_ORIGINS,
  WIRING_TOPOLOGIES,
} from "../wiring/wiring";

export interface WiringSelectorPanelProps {
  wiring: WiringConfig;
  wiringMap: GridWiringMap;
  showWiringOverlay: boolean;
  onChangeWiring: (next: WiringConfig) => void;
  onToggleWiringOverlay: (show: boolean) => void;
}

export function WiringSelectorPanel({
  wiring,
  wiringMap,
  showWiringOverlay,
  onChangeWiring,
  onToggleWiringOverlay,
}: WiringSelectorPanelProps) {
  const din = wiringMap.pixelToGrid[0];
  const dout = wiringMap.pixelToGrid[wiringMap.ledCount - 1];
  const turnCount = wiringMap.segments.filter((s) => s.kind === "serpentine_turn").length;
  const flybackCount = wiringMap.segments.filter((s) => s.kind === "progressive_flyback").length;

  const isDeskDefault =
    wiring.topology === DESK_CLOCK_WIRING.topology &&
    wiring.axis === DESK_CLOCK_WIRING.axis &&
    wiring.origin === DESK_CLOCK_WIRING.origin;

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">Step 2</span>
          <h2>Physical LED Strip Wiring</h2>
        </div>
        <button
          type="button"
          className="btn-secondary btn-compact"
          disabled={isDeskDefault}
          onClick={() => onChangeWiring({ ...DESK_CLOCK_WIRING })}
        >
          Desk Clock Default
        </button>
      </div>

      <div className="form-grid-3">
        <label className="field-block">
          <span className="field-label">Strip Topology</span>
          <select
            value={wiring.topology}
            onChange={(e) =>
              onChangeWiring({ ...wiring, topology: e.target.value as WiringTopology })
            }
          >
            {WIRING_TOPOLOGIES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <span className="field-hint">
            {WIRING_TOPOLOGIES.find((t) => t.value === wiring.topology)?.hint}
          </span>
        </label>

        <label className="field-block">
          <span className="field-label">Primary Strip Axis</span>
          <select
            value={wiring.axis}
            onChange={(e) => onChangeWiring({ ...wiring, axis: e.target.value as WiringAxis })}
          >
            {WIRING_AXES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <span className="field-hint">
            {WIRING_AXES.find((a) => a.value === wiring.axis)?.hint}
          </span>
        </label>

        <label className="field-block">
          <span className="field-label">LED 0 Origin (Front View)</span>
          <select
            value={wiring.origin}
            onChange={(e) =>
              onChangeWiring({ ...wiring, origin: e.target.value as WiringOrigin })
            }
          >
            {WIRING_ORIGINS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <span className="field-hint">
            Corner where GPIO7 data enters pixel 0 (DIN)
          </span>
        </label>
      </div>

      <div className="wiring-summary-bar">
        <div className="wiring-stat">
          <span className="stat-key">DIN (LED 0)</span>
          <span className="stat-val">
            R{din.row} C{din.col}
          </span>
        </div>
        <div className="wiring-stat">
          <span className="stat-key">DOUT (LED {wiringMap.ledCount - 1})</span>
          <span className="stat-val">
            R{dout.row} C{dout.col}
          </span>
        </div>
        <div className="wiring-stat">
          <span className="stat-key">End Jumps</span>
          <span className="stat-val">
            {wiring.topology === "serpentine"
              ? `${turnCount} short U-turns`
              : `${flybackCount} dashed flyback wires`}
          </span>
        </div>
        <label className="inline-checkbox">
          <input
            type="checkbox"
            checked={showWiringOverlay}
            onChange={(e) => onToggleWiringOverlay(e.target.checked)}
          />
          <span>Show Data-Line Path Arrows</span>
        </label>
      </div>
    </section>
  );
}
