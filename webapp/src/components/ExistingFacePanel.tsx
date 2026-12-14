import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useClockConnection } from "../serial/ClockConnectionContext";
import {
  formatMakeClockBodyCharactersTxt,
  parseExistingGridLayout,
} from "../solver/existingGridParser";
import {
  DESK_CLOCK_ROWS,
  HOUR_VOCAB_SPECS,
  PREFIX_VOCAB_SPECS,
  buildDeskClockPresetSolution,
  sanitizeCustomWords,
} from "../solver/vocabulary";
import type { LayoutSolution, WiringConfig } from "../types/studio";
import { DESK_CLOCK_WIRING } from "../wiring/wiring";

export type ExistingFaceSourceMode = "desk_default" | "manual_paste" | "pull_clock";

export interface ExistingFaceDraftState {
  sourceMode: ExistingFaceSourceMode;
  rawGridText: string;
  customWordsInput: string;
}

export interface ExistingFacePanelProps {
  activeExistingLayout: LayoutSolution;
  draftState: ExistingFaceDraftState;
  onChangeDraftState: (patch: Partial<ExistingFaceDraftState>) => void;
  onApplyExistingLayout: (layout: LayoutSolution, maybeWiring?: WiringConfig) => void;
  onHighlightWordId?: (wordId: string | null) => void;
}

const MAKE_CLOCK_BODY_SAMPLE_TXT = formatMakeClockBodyCharactersTxt(
  [
    "ITUISKAXMY",
    ...DESK_CLOCK_ROWS.slice(1),
  ],
  "Default clock layout",
);

export function ExistingFacePanel({
  activeExistingLayout,
  draftState,
  onChangeDraftState,
  onApplyExistingLayout,
  onHighlightWordId,
}: ExistingFacePanelProps) {
  const conn = useClockConnection();
  const { sourceMode, rawGridText, customWordsInput } = draftState;
  const setSourceMode = (next: ExistingFaceSourceMode) =>
    onChangeDraftState({ sourceMode: next });
  const setRawGridText = (next: string) => onChangeDraftState({ rawGridText: next });
  const setCustomWordsInput = (next: string) =>
    onChangeDraftState({ customWordsInput: next });
  const [pullNote, setPullNote] = useState<string | null>(null);

  const requestedCustomWords = useMemo(
    () => sanitizeCustomWords(customWordsInput.split(/[,\s]+/), 16),
    [customWordsInput],
  );

  const parseResult = useMemo(
    () =>
      parseExistingGridLayout(rawGridText, {
        customWords: requestedCustomWords,
        includeOclock: "auto",
      }),
    [rawGridText, requestedCustomWords],
  );

  // Automatically push valid parsed layout into Studio whenever user edits in `manual_paste` mode!
  const lastAppliedSigRef = useRef<string>(
    `${activeExistingLayout.rows.join("|")}::${activeExistingLayout.customWords.join(",")}`,
  );
  useEffect(() => {
    if (sourceMode !== "manual_paste") return;
    if (!parseResult.valid || !parseResult.layout) return;
    const sig = `${parseResult.layout.rows.join("|")}::${parseResult.layout.customWords.join(",")}`;
    if (sig !== lastAppliedSigRef.current) {
      lastAppliedSigRef.current = sig;
      onApplyExistingLayout(parseResult.layout);
    }
  }, [sourceMode, parseResult, onApplyExistingLayout]);

  const handleSelectDeskDefault = () => {
    setSourceMode("desk_default");
    const preset = buildDeskClockPresetSolution();
    setRawGridText(preset.rows.join("\n"));
    setCustomWordsInput(preset.customWords.join(", "));
    lastAppliedSigRef.current = `${preset.rows.join("|")}::${preset.customWords.join(",")}`;
    onApplyExistingLayout(preset, { ...DESK_CLOCK_WIRING });
  };

  const handleUploadTxtFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setSourceMode("manual_paste");
    setRawGridText(text);
  };

  const handlePullOverWifi = async () => {
    setPullNote(null);
    const payload = await conn.pullActiveLayoutOverLan();
    if (!payload) return;
    const nextText = payload.rows.join("\n");
    const nextCustoms = payload.customWords ?? [];
    setRawGridText(nextText);
    setCustomWordsInput(nextCustoms.join(", "));
    const parsed = parseExistingGridLayout(nextText, {
      customWords: nextCustoms,
      includeOclock: "auto",
      label: `Pulled Clock Face (${payload.width}×${payload.height})`,
    });
    if (parsed.valid && parsed.layout) {
      lastAppliedSigRef.current = `${parsed.layout.rows.join("|")}::${parsed.layout.customWords.join(",")}`;
      onApplyExistingLayout(parsed.layout, payload.wiring);
      setPullNote(
        `Applied ${payload.width}×${payload.height} face & ${payload.wiring.topology}/${payload.wiring.axis}/${payload.wiring.origin} wiring from ${conn.lanHost}!`,
      );
    }
  };

  const handlePullOverUsb = async () => {
    setPullNote(null);
    if (!conn.usbConnected) {
      const ok = await conn.connectUsb();
      if (!ok) return;
    }
    const payload = await conn.pullActiveLayoutOverUsb();
    if (!payload) return;
    const nextText = payload.rows.join("\n");
    const nextCustoms = payload.customWords ?? [];
    setRawGridText(nextText);
    setCustomWordsInput(nextCustoms.join(", "));
    const parsed = parseExistingGridLayout(nextText, {
      customWords: nextCustoms,
      includeOclock: "auto",
      label: `Pulled USB Clock Face (${payload.width}×${payload.height})`,
    });
    if (parsed.valid && parsed.layout) {
      lastAppliedSigRef.current = `${parsed.layout.rows.join("|")}::${parsed.layout.customWords.join(",")}`;
      onApplyExistingLayout(parsed.layout, payload.wiring);
      setPullNote(
        `Applied ${payload.width}×${payload.height} face & ${payload.wiring.topology}/${payload.wiring.axis}/${payload.wiring.origin} wiring over USB-C!`,
      );
    }
  };

  const foundById = useMemo(() => {
    const map = new Map<string, { row: number; col: number; direction: string }>();
    for (const w of parseResult.foundTimeWords) {
      map.set(w.id, { row: w.row, col: w.col, direction: w.direction });
    }
    return map;
  }, [parseResult.foundTimeWords]);

  const allRequiredSpecs = useMemo(
    () => [...PREFIX_VOCAB_SPECS, ...HOUR_VOCAB_SPECS],
    [],
  );

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">Existing Clock Face</span>
          <h2>Specify Your Physical Stencil Character Grid</h2>
        </div>
        <span className={`metric-chip ${parseResult.valid ? "chip-ok" : "chip-danger"}`}>
          {parseResult.valid
            ? `✓ Valid ${parseResult.width}×${parseResult.height} Face`
            : "Grid Needs Attention"}
        </span>
      </div>

      {/* Sub-mode switcher */}
      <div className="segmented-pill-toggle full-width-pills" style={{ marginBottom: 12 }}>
        <button
          type="button"
          className={`seg-pill-btn ${sourceMode === "desk_default" ? "seg-pill-active" : ""}`}
          onClick={handleSelectDeskDefault}
        >
          Default 10×10 Desk Clock
        </button>
        <button
          type="button"
          className={`seg-pill-btn ${sourceMode === "manual_paste" ? "seg-pill-active" : ""}`}
          onClick={() => setSourceMode("manual_paste")}
        >
          Enter / Paste My Own Grid
        </button>
        <button
          type="button"
          className={`seg-pill-btn ${sourceMode === "pull_clock" ? "seg-pill-active" : ""}`}
          onClick={() => setSourceMode("pull_clock")}
        >
          Pull Layout from Clock
        </button>
      </div>

      {sourceMode === "desk_default" && (
        <div className="subpanel">
          <div className="subpanel-header">
            <strong>Default 10×10 Reference Clock (ITUISJAXMY…NINELEVENJ)</strong>
            <span className="preset-tag">100 LEDs • Serpentine Column Bottom-Right</span>
          </div>
          <p className="muted-note" style={{ margin: "0 0 8px" }}>
            Standard 3D-printed 10×10 stencil face with 22 horizontal English time words plus{" "}
            <code>MY</code>, <code>HAPPY</code>, and <code>BDAY</code>. Want to type or paste a
            different stencil face? Click <strong>Enter / Paste My Own Grid</strong> above!
          </p>
          <pre className="grid-preview-mono">{DESK_CLOCK_ROWS.join("\n")}</pre>
        </div>
      )}

      {sourceMode === "pull_clock" && (
        <div className="subpanel">
          <div className="subpanel-header">
            <strong>Read Active Face &amp; LED Wiring Directly from Your Clock</strong>
          </div>
          <p className="muted-note" style={{ margin: "0 0 10px" }}>
            Queries <code>GET /api/app/layout</code> over Wi-Fi LAN (hold <code>WIFI</code> 0.5s
            on the clock to open its portal) or <code>APP_HTTP GET /layout</code> over USB-C.
          </p>

          <div className="lan-host-inline-row" style={{ marginBottom: 10 }}>
            <label className="field-block" style={{ flex: 1 }}>
              <span className="field-label">Clock Wi-Fi Host / IP</span>
              <input
                type="text"
                value={conn.lanHost}
                placeholder="word-clock.local or 192.168.1.42"
                onChange={(e) => conn.setLanHost(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn-primary"
              disabled={Boolean(conn.busyMessage)}
              onClick={() => void handlePullOverWifi()}
            >
              🌐 Pull Face over Wi-Fi LAN
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={!conn.serialSupported || Boolean(conn.busyMessage)}
              onClick={() => void handlePullOverUsb()}
            >
              ⚡ Pull Face over USB-C
            </button>
          </div>

          {conn.connError && <div className="alert-banner alert-error">{conn.connError}</div>}
          {pullNote && <div className="alert-banner alert-ok">{pullNote}</div>}
        </div>
      )}

      {sourceMode === "manual_paste" && (
        <div className="subpanel">
          <div className="subpanel-header">
            <div>
              <strong>Character Grid / make_clock_body_characters.txt</strong>
              <div className="field-hint">
                Paste 10..16 rows of A–Z letters OR <code>&lt;BEGIN&gt; … &lt;END&gt;</code>{" "}
                space-separated characters
              </div>
            </div>
            <div className="inline-btn-group">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setRawGridText(MAKE_CLOCK_BODY_SAMPLE_TXT);
                  setCustomWordsInput("MY, HAPPY, BDAY");
                }}
              >
                Load &lt;BEGIN&gt;…&lt;END&gt; Sample
              </button>
              {parseResult.rows.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() =>
                    setRawGridText(formatMakeClockBodyCharactersTxt(parseResult.rows))
                  }
                >
                  Format as &lt;BEGIN&gt;…&lt;END&gt;
                </button>
              )}
              <label className="btn-ghost" style={{ cursor: "pointer" }}>
                Import .txt
                <input
                  type="file"
                  accept=".txt,.scad,.luau,text/plain"
                  style={{ display: "none" }}
                  onChange={(e) => void handleUploadTxtFile(e)}
                />
              </label>
            </div>
          </div>

          <textarea
            className="mono-grid-textarea"
            rows={12}
            spellCheck={false}
            aria-label="Existing Clock Character Grid"
            value={rawGridText}
            onChange={(e) => setRawGridText(e.target.value)}
            placeholder={"ITUISJAXMY\nTWENTYHALF\nHAPPYHFIVE\n..."}
          />

          <label className="field-block" style={{ marginTop: 10 }}>
            <span className="field-label">
              Custom / Birthday Words on Your Face (comma or space separated)
            </span>
            <input
              type="text"
              value={customWordsInput}
              placeholder="e.g. MY, HAPPY, BDAY"
              onChange={(e) => setCustomWordsInput(e.target.value.toUpperCase())}
            />
            <span className="field-hint">
              Automatically located across horizontal, vertical, and diagonal directions on cells
              not used by time words
            </span>
          </label>

          {/* Validation & Auto-Detected Word Checklist */}
          <div style={{ marginTop: 12 }}>
            {parseResult.errors.length > 0 && (
              <div className="alert-banner alert-error">
                <strong>Layout Validation Issues:</strong>
                <ul className="compact-error-list">
                  {parseResult.errors.slice(0, 5).map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {parseResult.valid && (
              <div className="alert-banner alert-ok">
                <strong>
                  ✓ All 22 Required Time Words Verified ({parseResult.width}×{parseResult.height}
                  {parseResult.includeOclock ? " + OCLOCK" : ""})
                </strong>{" "}
                — Valid across all 144 5-minute time phrases! Hover any detected word chip below to
                highlight its LEDs on the 2D blueprint.
              </div>
            )}

            <div className="field-label" style={{ marginBottom: 6 }}>
              Detected Required Time Words ({parseResult.valid ? allRequiredSpecs.length : parseResult.foundTimeWords.length}/
              {allRequiredSpecs.length})
            </div>
            <div className="detected-words-grid">
              {allRequiredSpecs.map((spec) => {
                const hit = foundById.get(spec.id);
                const isMissing =
                  !hit || parseResult.missingTimeWords.some((m) => m.id === spec.id);
                const label =
                  spec.id === "five_hr"
                    ? "FIVE (hr)"
                    : spec.id === "ten_hr"
                      ? "TEN (hr)"
                      : spec.id === "five"
                        ? "FIVE (min)"
                        : spec.id === "ten"
                          ? "TEN (min)"
                          : spec.text;
                return (
                  <span
                    key={spec.id}
                    className={`detected-word-pill ${
                      isMissing ? "detected-pill-missing" : "detected-pill-ok"
                    }`}
                    onMouseEnter={() => {
                      if (!isMissing) onHighlightWordId?.(spec.id);
                    }}
                    onMouseLeave={() => onHighlightWordId?.(null)}
                    title={
                      hit && !isMissing
                        ? `Found at R${hit.row} C${hit.col} (${hit.direction})`
                        : `Missing required word ${label}`
                    }
                  >
                    {isMissing ? "✗ " : "✓ "}
                    {label}
                  </span>
                );
              })}
              {parseResult.includeOclock && (
                <span
                  className="detected-word-pill detected-pill-ok"
                  onMouseEnter={() => onHighlightWordId?.("oclock")}
                  onMouseLeave={() => onHighlightWordId?.(null)}
                >
                  ✓ OCLOCK
                </span>
              )}
            </div>

            {requestedCustomWords.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  Custom Words ({parseResult.foundCustomWords.length}/
                  {requestedCustomWords.length} located on disjoint cells)
                </div>
                <div className="detected-words-grid">
                  {parseResult.foundCustomWords.map((cw) => (
                    <span
                      key={cw.id}
                      className="detected-word-pill detected-pill-custom"
                      onMouseEnter={() => onHighlightWordId?.(cw.id)}
                      onMouseLeave={() => onHighlightWordId?.(null)}
                      title={`Found at R${cw.row} C${cw.col} (${cw.direction})`}
                    >
                      ✓ {cw.text} (R{cw.row}C{cw.col})
                    </span>
                  ))}
                  {parseResult.missingCustomWords.map((mw) => (
                    <span
                      key={mw.id}
                      className="detected-word-pill detected-pill-warn"
                      title={mw.reason}
                    >
                      ⚠ {mw.text}: {mw.reason}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
