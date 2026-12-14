import { useEffect, useRef, useState } from "react";
import {
  computeCellCenterMm,
  computeFaceGeometryMetrics,
} from "../openscad/scadGenerator";
import { Clock3DCanvas } from "../simulator/Clock3DCanvas";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import { ensureStencilFontLoaded } from "../simulator/fontLoader";
import type {
  ConfirmedClockDesign,
  LayoutSolution,
  OpenScadBuildState,
  StencilFontChoice,
} from "../types/studio";

export type UnifiedPreviewMode = "2d_font" | "3d_stl";

export interface UnifiedBuild3DPreviewProps {
  draftLayout: LayoutSolution;
  draftFont: StencilFontChoice;
  confirmedDesign: ConfirmedClockDesign;
  buildState: OpenScadBuildState;
}

const PREVIEW_MAX_PX = 960;

export function UnifiedBuild3DPreview({
  draftLayout,
  draftFont,
  confirmedDesign,
  buildState,
}: UnifiedBuild3DPreviewProps) {
  const runtime = useStudioRuntime();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const hasBuiltStl =
    confirmedDesign.customBodyStlBytes !== null &&
    confirmedDesign.customBodyStlBytes.byteLength > 84;

  const isStlMatchingDraft =
    hasBuiltStl &&
    confirmedDesign.layout.rows.join("|") === draftLayout.rows.join("|") &&
    confirmedDesign.font.id === draftFont.id &&
    confirmedDesign.font.familyName === draftFont.familyName &&
    confirmedDesign.font.fontSizeMm === draftFont.fontSizeMm &&
    confirmedDesign.font.customFontBytes === draftFont.customFontBytes;

  const [viewMode, setViewMode] = useState<UnifiedPreviewMode>(() =>
    hasBuiltStl ? "3d_stl" : "2d_font",
  );
  const [resetCameraNonce, setResetCameraNonce] = useState(0);

  // Auto-switch to 3D extruded STL mesh the instant OpenSCAD finishes building Custom_Body.stl!
  const prevStlBytesRef = useRef<Uint8Array | null>(confirmedDesign.customBodyStlBytes);
  useEffect(() => {
    if (
      confirmedDesign.customBodyStlBytes !== null &&
      confirmedDesign.customBodyStlBytes.byteLength > 84 &&
      confirmedDesign.customBodyStlBytes !== prevStlBytesRef.current
    ) {
      setViewMode("3d_stl");
    }
    prevStlBytesRef.current = confirmedDesign.customBodyStlBytes;
  }, [confirmedDesign.customBodyStlBytes]);

  // Auto-preview in 2D font mode immediately whenever user tweaks font family or glyph size before rebuilding!
  const prevFontKeyRef = useRef(
    `${draftFont.id}:${draftFont.familyName}:${draftFont.fontSizeMm}:${draftLayout.rows.join("|")}`,
  );
  useEffect(() => {
    const nextKey = `${draftFont.id}:${draftFont.familyName}:${draftFont.fontSizeMm}:${draftLayout.rows.join("|")}`;
    if (nextKey !== prevFontKeyRef.current) {
      prevFontKeyRef.current = nextKey;
      if (!isStlMatchingDraft) {
        setViewMode("2d_font");
      }
    }
  }, [draftFont, draftLayout.rows, isStlMatchingDraft]);

  const metrics = computeFaceGeometryMetrics(draftLayout.width, draftLayout.height);

  // Render crisp 2D Stencil Typography Preview aligned 1:1 with physical OpenSCAD millimeter geometry
  useEffect(() => {
    if (viewMode !== "2d_font") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;

    const draw2DStencil = async () => {
      const resolvedFamily = await ensureStencilFontLoaded(draftFont);
      if (cancelled || !canvasRef.current) return;

      const maxMm = Math.max(metrics.bodyWidthXMm, metrics.bodyHeightZMm);
      const widthPx = Math.max(
        360,
        Math.round(PREVIEW_MAX_PX * (metrics.bodyWidthXMm / maxMm)),
      );
      const heightPx = Math.max(
        360,
        Math.round(PREVIEW_MAX_PX * (metrics.bodyHeightZMm / maxMm)),
      );
      const pxPerMmX = widthPx / metrics.bodyWidthXMm;
      const pxPerMmY = heightPx / metrics.bodyHeightZMm;

      canvas.width = widthPx;
      canvas.height = heightPx;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // 1. Matte dark charcoal PLA front plate
      ctx.fillStyle = "#141922";
      ctx.fillRect(0, 0, widthPx, heightPx);

      // Subtle diagonal top-layer 3D print finish lines
      ctx.strokeStyle = "rgba(255, 255, 255, 0.025)";
      ctx.lineWidth = 1.2;
      const span = Math.max(widthPx, heightPx);
      for (let d = -span; d < span * 2; d += 12) {
        ctx.beginPath();
        ctx.moveTo(d, 0);
        ctx.lineTo(d + heightPx, heightPx);
        ctx.stroke();
      }

      // Outer rounded bezel edge highlight
      ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
      ctx.lineWidth = 3;
      ctx.strokeRect(1.5, 1.5, widthPx - 3, heightPx - 3);

      // 2. Faint internal 2.0 mm light-baffle cavity guide boxes (`14.6 x 14.6 mm`)
      const cavityW = metrics.charBoundBoxMm * pxPerMmX;
      const cavityH = metrics.charBoundBoxMm * pxPerMmY;
      ctx.strokeStyle = "rgba(56, 189, 248, 0.14)";
      ctx.lineWidth = 1;

      const effectiveGlyphMm = Math.min(
        draftFont.fontSizeMm,
        metrics.charBoundBoxMm - 2.0,
      );
      const glyphPx = Math.round(effectiveGlyphMm * 1.28 * pxPerMmX);

      for (let r0 = 0; r0 < draftLayout.height; r0++) {
        const rowStr = draftLayout.rows[r0] ?? "";
        for (let c0 = 0; c0 < draftLayout.width; c0++) {
          const center = computeCellCenterMm(metrics, r0 + 1, c0 + 1, 0);
          const cx = (center.xMm + metrics.bodyWidthXMm / 2) * pxPerMmX;
          const cy = (metrics.bodyHeightZMm / 2 - center.zMm) * pxPerMmY;

          ctx.strokeRect(
            cx - cavityW / 2,
            cy - cavityH / 2,
            cavityW,
            cavityH,
          );

          const ch = rowStr[c0] ?? " ";
          if (!ch || ch === " ") continue;

          // Backlit stencil cutout render so stencil island bridges (A, B, D, O, P, Q, R) pop crisply!
          ctx.save();
          ctx.beginPath();
          ctx.rect(
            cx - cavityW * 0.48,
            cy - cavityH * 0.48,
            cavityW * 0.96,
            cavityH * 0.96,
          );
          ctx.clip();
          ctx.font = `700 ${glyphPx}px "${resolvedFamily}", "Secrets Stencil", monospace`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.shadowColor = "rgba(56, 189, 248, 0.35)";
          ctx.shadowBlur = 8;
          ctx.fillStyle = "#f8fafc";
          ctx.fillText(ch, cx, cy + glyphPx * 0.03);
          ctx.restore();
        }
      }
    };

    void draw2DStencil();
    return () => {
      cancelled = true;
    };
  }, [viewMode, draftFont, draftLayout, metrics]);

  const effectiveCutHeightMm = Math.min(
    draftFont.fontSizeMm,
    metrics.charBoundBoxMm - 2.0,
  );

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">Unified Stencil &amp; 3D Mesh Viewport</span>
          <h2>
            {viewMode === "3d_stl" && hasBuiltStl
              ? `3D Printable Mesh — Custom_Body.stl (${confirmedDesign.layout.width}×${confirmedDesign.layout.height})`
              : `2D Stencil Font Preview — ${draftFont.familyName} (${effectiveCutHeightMm.toFixed(1)} mm)`}
          </h2>
        </div>

        <div className="header-actions">
          <div className="segmented-pill-toggle" role="tablist" aria-label="Preview Mode">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "2d_font"}
              className={`seg-pill-btn ${viewMode === "2d_font" ? "seg-pill-active" : ""}`}
              onClick={() => setViewMode("2d_font")}
            >
              2D Font Stencil
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "3d_stl"}
              disabled={!hasBuiltStl}
              className={`seg-pill-btn ${viewMode === "3d_stl" ? "seg-pill-active" : ""}`}
              onClick={() => setViewMode("3d_stl")}
              title={
                hasBuiltStl
                  ? "Inspect boolean-subtracted 3D Custom_Body.stl mesh"
                  : "Click 'Build 3D Printable Face' on the left to generate the 3D STL mesh"
              }
            >
              3D Printable Mesh {hasBuiltStl ? "✓" : "(Build first)"}
            </button>
          </div>

          {viewMode === "3d_stl" && hasBuiltStl && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setResetCameraNonce((n) => n + 1)}
            >
              Reset 3D Camera
            </button>
          )}
        </div>
      </div>

      {buildState.status === "building" && (
        <div className="alert-banner alert-info">
          <strong>Extruding 3D Stencil Cutouts in OpenSCAD WASM...</strong> This window
          will automatically turn into the rotatable 3D <code>Custom_Body.stl</code> mesh
          the moment boolean subtraction completes.
        </div>
      )}

      {viewMode === "3d_stl" && hasBuiltStl && !isStlMatchingDraft && (
        <div className="alert-banner alert-info">
          <strong>Draft Font / Layout Updated:</strong> Showing last built{" "}
          <code>Custom_Body.stl</code>. Switch to <strong>2D Font Stencil</strong> to
          preview your new font settings, or click{" "}
          <strong>Build 3D Printable Face</strong> to regenerate the 3D mesh.
        </div>
      )}

      <div className="clock-3d-frame-wrap">
        {viewMode === "3d_stl" && hasBuiltStl ? (
          <>
            <Clock3DCanvas
              design={confirmedDesign}
              ledFrame={runtime.ledFrame}
              roomAmbientPct={runtime.roomAmbientPct}
              meshMode="openscad_stl"
              resetCameraNonce={resetCameraNonce}
            />
            <div className="viewport-hud-bar">
              <span>
                Mesh: <strong>Custom_Body.stl</strong> (
                {buildState.triangleCount > 0
                  ? `${buildState.triangleCount.toLocaleString()} tris`
                  : `${(confirmedDesign.customBodyStlBytes!.byteLength / 1024).toFixed(0)} KB`}
                )
              </span>
              <span>
                Outer Size:{" "}
                <strong>
                  {confirmedDesign.geometry.bodyWidthXMm} ×{" "}
                  {confirmedDesign.geometry.bodyHeightZMm} ×{" "}
                  {confirmedDesign.geometry.bodyThicknessYMm} mm
                </strong>
              </span>
              <span className="muted-note">Drag to orbit 3D print • Scroll to zoom</span>
            </div>
          </>
        ) : (
          <>
            <div className="stencil-2d-canvas-stage">
              <canvas
                ref={canvasRef}
                className="stencil-2d-canvas"
                data-testid="stencil-2d-preview-canvas"
                aria-label={`2D Stencil Font Preview (${draftFont.familyName})`}
              />
            </div>
            <div className="viewport-hud-bar">
              <span>
                Enclosure:{" "}
                <strong>
                  {metrics.bodyWidthXMm} × {metrics.bodyHeightZMm} ×{" "}
                  {metrics.bodyThicknessYMm} mm
                </strong>
              </span>
              <span>
                Cell Pitch: <strong>16.6 mm</strong> (14.6 mm cavity • 2.0 mm walls)
              </span>
              <span>
                Cut Height: <strong>{effectiveCutHeightMm.toFixed(1)} mm</strong> (
                {draftFont.familyName})
              </span>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
