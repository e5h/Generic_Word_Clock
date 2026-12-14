import type { ChangeEvent } from "react";
import { extractOpenTypeFamilyName } from "../openscad/fontUtils";
import {
  BUILTIN_STENCIL_FONTS,
  computeFaceGeometryMetrics,
} from "../openscad/scadGenerator";
import type {
  LayoutSolution,
  OpenScadBuildState,
  StencilFontChoice,
} from "../types/studio";
import { downloadBytesAsFile, downloadTextAsFile } from "../utils/download";

export interface OpenScadBuilderPanelProps {
  layout: LayoutSolution;
  font: StencilFontChoice;
  buildState: OpenScadBuildState;
  onChangeFont: (next: StencilFontChoice) => void;
  onConfirmAndBuildStl: () => void;
}

export function OpenScadBuilderPanel({
  layout,
  font,
  buildState,
  onChangeFont,
  onConfirmAndBuildStl,
}: OpenScadBuilderPanelProps) {
  const metrics = computeFaceGeometryMetrics(layout.width, layout.height);
  const isBuilding = buildState.status === "building";

  const handleBuiltinSelect = (id: string) => {
    const found = BUILTIN_STENCIL_FONTS.find((f) => f.id === id);
    if (found) {
      onChangeFont({ ...found, fontSizeMm: font.fontSizeMm });
    }
  };

  const handleCustomFontUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const baseName = file.name.replace(/\.[^.]+$/, "");
    const detectedFamily = extractOpenTypeFamilyName(bytes, baseName);
    onChangeFont({
      id: "custom",
      familyName: detectedFamily,
      fileName: file.name.replace(/[^a-zA-Z0-9._-]/g, "_"),
      customFontBytes: bytes,
      fontSizeMm: font.fontSizeMm,
    });
  };

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">3D Stencil Face Builder</span>
          <h2>Font, Glyph Size &amp; OpenSCAD Extrusion</h2>
        </div>
        <span className="metric-chip">
          {metrics.bodyWidthXMm} × {metrics.bodyHeightZMm} × {metrics.bodyThicknessYMm} mm
        </span>
      </div>

      {!metrics.usesImported10x10Body && (
        <div className="alert-banner alert-info">
          <strong>Custom {layout.width}×{layout.height} Parametric Enclosure Active:</strong>{" "}
          <code>Generic_Body_NoText.STL</code> is sized for 10×10 (<code>194.6 × 194.6 mm</code>).
          OpenSCAD will generate a parametric baffled stencil body scaled to{" "}
          <code>
            {metrics.bodyWidthXMm} × {metrics.bodyHeightZMm} × {metrics.bodyThicknessYMm} mm
          </code>{" "}
          at <code>16.6 mm</code> cell pitch.
        </div>
      )}

      <div className="form-grid-3">
        <label className="field-block">
          <span className="field-label">Stencil Font</span>
          <select
            value={font.id === "custom" ? "custom" : font.id}
            onChange={(e) => {
              if (e.target.value !== "custom") {
                handleBuiltinSelect(e.target.value);
              }
            }}
          >
            {BUILTIN_STENCIL_FONTS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.familyName} ({f.fileName})
              </option>
            ))}
            {font.id === "custom" && (
              <option value="custom">
                Custom: {font.familyName} ({font.fileName})
              </option>
            )}
          </select>
          <span className="field-hint">
            Stencil fonts keep letter islands (A, B, D, O, P, Q, R) supported
          </span>
        </label>

        <label className="field-block">
          <span className="field-label">Glyph Height ({font.fontSizeMm} mm)</span>
          <input
            type="range"
            min={8}
            max={13}
            step={0.5}
            value={font.fontSizeMm}
            onChange={(e) =>
              onChangeFont({ ...font, fontSizeMm: Number(e.target.value) })
            }
          />
          <span className="field-hint">14.6 mm cell cavity (max 12.6 mm cut height)</span>
        </label>

        <label className="field-block">
          <span className="field-label">Custom .TTF / .OTF Font</span>
          <input
            type="file"
            accept=".ttf,.otf,font/ttf,font/otf"
            onChange={handleCustomFontUpload}
          />
          <span className="field-hint">Mounted locally in browser WASM worker</span>
        </label>
      </div>

      <div className="builder-actions-row">
        <button
          type="button"
          className="btn-primary"
          disabled={isBuilding}
          onClick={onConfirmAndBuildStl}
        >
          {isBuilding
            ? "Building Custom_Body.stl in OpenSCAD WASM..."
            : "Confirm Layout & Build 3D Face (OpenSCAD WASM)"}
        </button>
      </div>

      {buildState.status === "error" && buildState.errorMessage && (
        <div className="alert-banner alert-error">{buildState.errorMessage}</div>
      )}

      {buildState.status === "ready" && buildState.stlBytes && (
        <div className="stl-ready-bar">
          <div className="stl-stats">
            <strong>Custom_Body.stl Ready</strong>
            <span>
              {buildState.triangleCount.toLocaleString()} triangles •{" "}
              {(buildState.byteLength / 1024).toFixed(1)} KB • Built in{" "}
              {(buildState.elapsedMs / 1000).toFixed(2)}s
            </span>
          </div>
          <div className="inline-btn-group">
            <button
              type="button"
              className="btn-primary btn-compact"
              onClick={() =>
                downloadBytesAsFile(
                  buildState.stlBytes!,
                  "Custom_Body.stl",
                  "model/stl",
                )
              }
            >
              Download Custom_Body.stl
            </button>
            <button
              type="button"
              className="btn-secondary btn-compact"
              onClick={() =>
                downloadTextAsFile(
                  buildState.scadSource,
                  "make_clock_body.scad",
                  "text/plain;charset=utf-8",
                )
              }
            >
              Download make_clock_body.scad
            </button>
          </div>
        </div>
      )}

      {buildState.status !== "ready" && (
        <div className="scad-only-row">
          <button
            type="button"
            className="btn-ghost"
            onClick={() =>
              downloadTextAsFile(
                buildState.scadSource,
                "make_clock_body.scad",
                "text/plain;charset=utf-8",
              )
            }
          >
            Download make_clock_body.scad ({layout.width}×{layout.height})
          </button>
        </div>
      )}

      {buildState.logs.length > 0 && (
        <details className="console-details" open={isBuilding || buildState.status === "error"}>
          <summary>OpenSCAD WASM Console ({buildState.logs.length} lines)</summary>
          <pre className="console-pre">{buildState.logs.join("\n")}</pre>
        </details>
      )}
    </section>
  );
}
