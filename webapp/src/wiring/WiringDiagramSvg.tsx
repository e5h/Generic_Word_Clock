import { useMemo, useState } from "react";
import type { GridWiringMap, LayoutSolution, PlacedWord, WordCategory } from "../types/studio";

export interface WiringDiagramSvgProps {
  layout: LayoutSolution;
  wiringMap: GridWiringMap;
  highlightedWordId?: string | null;
  activePhraseWordIds?: ReadonlySet<string>;
  showWiringOverlay?: boolean;
  onHoverWordId?: (wordId: string | null) => void;
}

interface CellAnnotation {
  categories: Set<WordCategory>;
  wordIds: string[];
  isSharedOverlap: boolean;
}

const CELL_PX = 52;
const PAD_TOP = 38;
const PAD_BOTTOM = 38;
const PAD_SIDE = 38;

function categoryFill(categories: Set<WordCategory>, isHighlighted: boolean, isPhraseLit: boolean): string {
  if (isHighlighted) {
    return "rgba(250, 204, 21, 0.34)";
  }
  if (isPhraseLit) {
    if (categories.has("custom")) return "rgba(244, 114, 182, 0.34)";
    if (categories.has("hour") || categories.has("suffix")) return "rgba(251, 191, 36, 0.30)";
    return "rgba(34, 211, 238, 0.30)";
  }
  if (categories.has("custom")) return "rgba(236, 72, 153, 0.16)";
  if (categories.has("hour")) return "rgba(245, 158, 11, 0.15)";
  if (categories.has("suffix")) return "rgba(16, 185, 129, 0.16)";
  if (categories.has("prefix")) return "rgba(6, 182, 212, 0.15)";
  return "rgba(15, 23, 42, 0.72)";
}

function categoryStroke(
  categories: Set<WordCategory>,
  isSharedOverlap: boolean,
  isHighlighted: boolean,
): string {
  if (isHighlighted) return "#fde047";
  if (isSharedOverlap) return "#fbbf24";
  if (categories.has("custom")) return "rgba(244, 114, 182, 0.65)";
  if (categories.has("hour")) return "rgba(251, 191, 36, 0.50)";
  if (categories.has("suffix")) return "rgba(52, 211, 153, 0.55)";
  if (categories.has("prefix")) return "rgba(34, 211, 238, 0.50)";
  return "rgba(71, 85, 105, 0.55)";
}

export function WiringDiagramSvg({
  layout,
  wiringMap,
  highlightedWordId = null,
  activePhraseWordIds,
  showWiringOverlay = true,
  onHoverWordId,
}: WiringDiagramSvgProps) {
  const [rearSolderView, setRearSolderView] = useState(false);

  const cellMap = useMemo(() => {
    const map = new Map<string, CellAnnotation>();
    const ensure = (r: number, c: number): CellAnnotation => {
      const key = `${r}:${c}`;
      let entry = map.get(key);
      if (!entry) {
        entry = { categories: new Set(), wordIds: [], isSharedOverlap: false };
        map.set(key, entry);
      }
      return entry;
    };

    for (const w of layout.words) {
      for (const cell of w.cells) {
        const entry = ensure(cell.row, cell.col);
        entry.categories.add(w.category);
        entry.wordIds.push(w.id);
        if (entry.wordIds.length > 1) {
          entry.isSharedOverlap = true;
        }
      }
    }
    return map;
  }, [layout.words]);

  const wordById = useMemo(() => {
    const m = new Map<string, PlacedWord>();
    for (const w of layout.words) {
      m.set(w.id, w);
    }
    return m;
  }, [layout.words]);

  const svgWidth = PAD_SIDE * 2 + layout.width * CELL_PX;
  const svgHeight = PAD_TOP + PAD_BOTTOM + layout.height * CELL_PX;

  const displayColIndex0 = (col1: number): number =>
    rearSolderView ? layout.width - col1 : col1 - 1;

  const cellCenter = (row1: number, col1: number): { x: number; y: number } => ({
    x: PAD_SIDE + displayColIndex0(col1) * CELL_PX + CELL_PX / 2,
    y: PAD_TOP + (row1 - 1) * CELL_PX + CELL_PX / 2,
  });

  const dinCoord = wiringMap.pixelToGrid[0];
  const doutCoord = wiringMap.pixelToGrid[wiringMap.ledCount - 1];
  const dinPos = dinCoord ? cellCenter(dinCoord.row, dinCoord.col) : null;
  const doutPos = doutCoord ? cellCenter(doutCoord.row, doutCoord.col) : null;

  return (
    <div className="wiring-svg-wrap">
      <div className="wiring-svg-toolbar">
        <div className="wiring-legend-pills">
          <span className="legend-pill legend-prefix">Prefix</span>
          <span className="legend-pill legend-hour">Hour</span>
          {layout.includeOclock && <span className="legend-pill legend-suffix">Suffix</span>}
          {layout.customWords.length > 0 && (
            <span className="legend-pill legend-custom">Custom / B-Day</span>
          )}
          <span className="legend-pill legend-overlap">Shared Portmanteau</span>
          {showWiringOverlay && (
            <>
              <span className="legend-pill legend-din">DIN (LED 0)</span>
              <span className="legend-pill legend-dout">DOUT (LED {wiringMap.ledCount - 1})</span>
            </>
          )}
        </div>
        <button
          type="button"
          className={`btn-secondary btn-compact ${rearSolderView ? "btn-active" : ""}`}
          onClick={() => setRearSolderView((v) => !v)}
          title="Mirrors columns L↔R to match looking at the rear LED baffle while soldering strips"
        >
          {rearSolderView ? "Viewing: Rear Baffle (Mirrored)" : "Viewing: Front Clock Face"}
        </button>
      </div>

      <svg
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        className="wiring-grid-svg"
        role="img"
        aria-label={`Word clock ${layout.width}x${layout.height} layout and LED wiring legend`}
      >
        <defs>
          <marker
            id="wire-arrow-run"
            viewBox="0 0 10 10"
            refX="7"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#38bdf8" />
          </marker>
          <marker
            id="wire-arrow-turn"
            viewBox="0 0 10 10"
            refX="7"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#a78bfa" />
          </marker>
          <marker
            id="wire-arrow-flyback"
            viewBox="0 0 10 10"
            refX="7"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#fb923c" />
          </marker>
        </defs>

        {/* Column headers */}
        {Array.from({ length: layout.width }, (_, idx0) => {
          const col1 = rearSolderView ? layout.width - idx0 : idx0 + 1;
          const x = PAD_SIDE + idx0 * CELL_PX + CELL_PX / 2;
          return (
            <text
              key={`col-hdr-${col1}`}
              x={x}
              y={22}
              textAnchor="middle"
              className="svg-axis-label"
            >
              C{col1}
            </text>
          );
        })}

        {/* Row headers & cells */}
        {Array.from({ length: layout.height }, (_, r0) => {
          const row1 = r0 + 1;
          const rowStr = layout.rows[r0] ?? "";
          const yTop = PAD_TOP + r0 * CELL_PX;

          return (
            <g key={`row-${row1}`}>
              <text
                x={18}
                y={yTop + CELL_PX / 2 + 4}
                textAnchor="middle"
                className="svg-axis-label"
              >
                R{row1}
              </text>

              {Array.from({ length: layout.width }, (__, c0) => {
                const col1 = c0 + 1;
                const dispC0 = displayColIndex0(col1);
                const xLeft = PAD_SIDE + dispC0 * CELL_PX;
                const ch = rowStr[c0] ?? "?";
                const px = wiringMap.gridToPixel0[r0][c0];
                const ann = cellMap.get(`${row1}:${col1}`);
                const cats = ann?.categories ?? new Set<WordCategory>();
                const wordIds = ann?.wordIds ?? [];
                const isHighlighted =
                  highlightedWordId !== null && wordIds.includes(highlightedWordId);
                const isPhraseLit =
                  activePhraseWordIds !== undefined &&
                  wordIds.some((id) => activePhraseWordIds.has(id));
                const isDin = px === 0;
                const isDout = px === wiringMap.ledCount - 1;

                const tooltipWords = wordIds
                  .map((id) => {
                    const w = wordById.get(id);
                    return w ? `${w.text} (${w.category})` : id;
                  })
                  .join(" + ");

                return (
                  <g
                    key={`cell-${row1}-${col1}`}
                    onMouseEnter={() => {
                      if (onHoverWordId) {
                        onHoverWordId(wordIds[0] ?? null);
                      }
                    }}
                    onMouseLeave={() => {
                      if (onHoverWordId) {
                        onHoverWordId(null);
                      }
                    }}
                  >
                    <title>
                      {`R${row1} C${col1} = '${ch}' • LED #${px}${
                        tooltipWords ? ` • ${tooltipWords}` : " • Filler"
                      }`}
                    </title>
                    <rect
                      x={xLeft + 2}
                      y={yTop + 2}
                      width={CELL_PX - 4}
                      height={CELL_PX - 4}
                      rx={7}
                      fill={categoryFill(cats, isHighlighted, isPhraseLit)}
                      stroke={
                        isDin
                          ? "#22c55e"
                          : isDout
                            ? "#f97316"
                            : categoryStroke(cats, Boolean(ann?.isSharedOverlap), isHighlighted)
                      }
                      strokeWidth={isDin || isDout || isHighlighted ? 2.2 : ann?.isSharedOverlap ? 1.8 : 1.1}
                    />

                    {/* 0-based LED index badge inside every cell */}
                    <text
                      x={xLeft + 7}
                      y={yTop + 14}
                      className={`svg-led-index ${isDin ? "svg-led-din" : isDout ? "svg-led-dout" : ""}`}
                    >
                      {px}
                    </text>

                    {/* Shared portmanteau dot indicator */}
                    {ann?.isSharedOverlap && (
                      <circle
                        cx={xLeft + CELL_PX - 9}
                        cy={yTop + 10}
                        r={3}
                        fill="#fbbf24"
                      />
                    )}

                    {/* Stencil character */}
                    <text
                      x={xLeft + CELL_PX / 2}
                      y={yTop + CELL_PX / 2 + 8}
                      textAnchor="middle"
                      className={`svg-cell-char ${cats.size === 0 ? "svg-cell-filler" : ""}`}
                    >
                      {ch}
                    </text>
                  </g>
                );
              })}
            </g>
          );
        })}

        {/* Continuous LED strip data path overlay */}
        {showWiringOverlay && (
          <g className="svg-wiring-paths" pointerEvents="none">
            {wiringMap.segments.map((seg) => {
              const p1 = cellCenter(seg.from.row, seg.from.col);
              const p2 = cellCenter(seg.to.row, seg.to.col);
              const dx = p2.x - p1.x;
              const dy = p2.y - p1.y;
              const len = Math.hypot(dx, dy) || 1;

              if (seg.kind === "progressive_flyback") {
                const trim = 12;
                const sx = p1.x + (dx / len) * trim;
                const sy = p1.y + (dy / len) * trim;
                const ex = p2.x - (dx / len) * trim;
                const ey = p2.y - (dy / len) * trim;
                const curveOffset = 14;
                const cx = (sx + ex) / 2 + (-dy / len) * curveOffset;
                const cy = (sy + ey) / 2 + (dx / len) * curveOffset;
                return (
                  <path
                    key={`seg-${seg.fromPixel}`}
                    d={`M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`}
                    fill="none"
                    stroke="rgba(251, 146, 60, 0.72)"
                    strokeWidth={1.6}
                    strokeDasharray="5 4"
                    markerEnd="url(#wire-arrow-flyback)"
                  />
                );
              }

              const trim = 13;
              const sx = p1.x + (dx / len) * trim;
              const sy = p1.y + (dy / len) * trim;
              const ex = p2.x - (dx / len) * trim;
              const ey = p2.y - (dy / len) * trim;

              if (seg.kind === "serpentine_turn") {
                const bow = 9;
                const cx = (sx + ex) / 2 + (-dy / len) * bow;
                const cy = (sy + ey) / 2 + (dx / len) * bow;
                return (
                  <path
                    key={`seg-${seg.fromPixel}`}
                    d={`M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`}
                    fill="none"
                    stroke="rgba(167, 139, 250, 0.88)"
                    strokeWidth={2}
                    markerEnd="url(#wire-arrow-turn)"
                  />
                );
              }

              return (
                <line
                  key={`seg-${seg.fromPixel}`}
                  x1={sx}
                  y1={sy}
                  x2={ex}
                  y2={ey}
                  stroke="rgba(56, 189, 248, 0.65)"
                  strokeWidth={1.7}
                  markerEnd="url(#wire-arrow-run)"
                />
              );
            })}

            {dinPos && (
              <g transform={`translate(${dinPos.x}, ${dinPos.y + CELL_PX / 2 - 7})`}>
                <rect x={-18} y={-7} width={36} height={13} rx={4} fill="#15803d" />
                <text x={0} y={3} textAnchor="middle" className="svg-pin-tag">
                  DIN 0
                </text>
              </g>
            )}
            {doutPos && (
              <g transform={`translate(${doutPos.x}, ${doutPos.y + CELL_PX / 2 - 7})`}>
                <rect x={-21} y={-7} width={42} height={13} rx={4} fill="#c2410c" />
                <text x={0} y={3} textAnchor="middle" className="svg-pin-tag">
                  DOUT {wiringMap.ledCount - 1}
                </text>
              </g>
            )}
          </g>
        )}
      </svg>
    </div>
  );
}
