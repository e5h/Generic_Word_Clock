import type {
  GridCoord,
  GridWiringMap,
  WiringAxis,
  WiringConfig,
  WiringOrigin,
  WiringStepSegment,
  WiringTopology,
} from "../types/studio";

export const DESK_CLOCK_WIRING: WiringConfig = {
  topology: "serpentine",
  axis: "column",
  origin: "bottom_right",
};

export const WIRING_TOPOLOGIES: ReadonlyArray<{ value: WiringTopology; label: string; hint: string }> = [
  {
    value: "serpentine",
    label: "Serpentine (Zig-Zag)",
    hint: "Alternating strip direction at every row/column turn (short adjacent jumpers)",
  },
  {
    value: "progressive",
    label: "Progressive (Unidirectional)",
    hint: "Every strip runs the same direction with a long flyback data wire to the next line",
  },
];

export const WIRING_AXES: ReadonlyArray<{ value: WiringAxis; label: string; hint: string }> = [
  {
    value: "column",
    label: "Vertical Columns",
    hint: "LED strips adhered vertically up/down columns",
  },
  {
    value: "row",
    label: "Horizontal Rows",
    hint: "LED strips adhered horizontally across rows",
  },
];

export const WIRING_ORIGINS: ReadonlyArray<{ value: WiringOrigin; label: string }> = [
  { value: "bottom_right", label: "Bottom-Right (Default 10×10)" },
  { value: "bottom_left", label: "Bottom-Left" },
  { value: "top_left", label: "Top-Left" },
  { value: "top_right", label: "Top-Right" },
];

export const ALL_WIRING_CONFIGS: ReadonlyArray<WiringConfig> = [
  { topology: "serpentine", axis: "column", origin: "bottom_right" },
  { topology: "serpentine", axis: "column", origin: "bottom_left" },
  { topology: "serpentine", axis: "column", origin: "top_left" },
  { topology: "serpentine", axis: "column", origin: "top_right" },
  { topology: "serpentine", axis: "row", origin: "bottom_right" },
  { topology: "serpentine", axis: "row", origin: "bottom_left" },
  { topology: "serpentine", axis: "row", origin: "top_left" },
  { topology: "serpentine", axis: "row", origin: "top_right" },
  { topology: "progressive", axis: "column", origin: "bottom_right" },
  { topology: "progressive", axis: "column", origin: "bottom_left" },
  { topology: "progressive", axis: "column", origin: "top_left" },
  { topology: "progressive", axis: "column", origin: "top_right" },
  { topology: "progressive", axis: "row", origin: "bottom_right" },
  { topology: "progressive", axis: "row", origin: "bottom_left" },
  { topology: "progressive", axis: "row", origin: "top_left" },
  { topology: "progressive", axis: "row", origin: "top_right" },
];

/**
 * Exact 1:1 TypeScript implementation of `pixelComputeWiredIndex` in `luau/layout.luau`.
 * `row` (`1 .. height`) and `col` (`1 .. width`) are 1-based; returned LED index is 0-based (`0 .. width*height - 1`).
 */
export function computeWiredPixelIndex(
  wiring: WiringConfig,
  width: number,
  height: number,
  row: number,
  col: number,
): number {
  if (
    !Number.isInteger(row) ||
    !Number.isInteger(col) ||
    row < 1 ||
    row > height ||
    col < 1 ||
    col > width
  ) {
    throw new RangeError(`Out-of-bounds 1-based grid coord (${row}, ${col}) for ${width}x${height}`);
  }

  const xIdx =
    wiring.origin === "bottom_right" || wiring.origin === "top_right" ? width - col : col - 1;
  const yIdx =
    wiring.origin === "bottom_right" || wiring.origin === "bottom_left" ? height - row : row - 1;

  const major = wiring.axis === "column" ? xIdx : yIdx;
  let minor = wiring.axis === "column" ? yIdx : xIdx;
  const minorSpan = wiring.axis === "column" ? height : width;

  if (wiring.topology === "serpentine" && major % 2 === 1) {
    minor = minorSpan - 1 - minor;
  }

  return major * minorSpan + minor;
}

export function buildGridWiringMap(
  wiring: WiringConfig,
  width: number,
  height: number,
): GridWiringMap {
  const ledCount = width * height;
  const gridToPixel0: number[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => 0),
  );
  const pixelToGrid: GridCoord[] = Array.from({ length: ledCount }, () => ({ row: 1, col: 1 }));

  for (let r = 1; r <= height; r++) {
    for (let c = 1; c <= width; c++) {
      const px = computeWiredPixelIndex(wiring, width, height, r, c);
      gridToPixel0[r - 1][c - 1] = px;
      pixelToGrid[px] = { row: r, col: c };
    }
  }

  const segments: WiringStepSegment[] = [];
  for (let px = 0; px < ledCount - 1; px++) {
    const from = pixelToGrid[px];
    const to = pixelToGrid[px + 1];
    const manhattan = Math.abs(from.row - to.row) + Math.abs(from.col - to.col);
    let kind: WiringStepSegment["kind"] = "run";
    if (manhattan > 1) {
      kind = "progressive_flyback";
    } else if (
      (wiring.axis === "column" && from.col !== to.col) ||
      (wiring.axis === "row" && from.row !== to.row)
    ) {
      kind = "serpentine_turn";
    }
    segments.push({
      fromPixel: px,
      toPixel: px + 1,
      from,
      to,
      kind,
    });
  }

  return {
    width,
    height,
    ledCount,
    wiring: { ...wiring },
    gridToPixel0,
    pixelToGrid,
    segments,
  };
}

export function mapCellsToPixels(map: GridWiringMap, cells: ReadonlyArray<GridCoord>): number[] {
  return cells.map((cell) => map.gridToPixel0[cell.row - 1][cell.col - 1]);
}
