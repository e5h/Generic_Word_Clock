import { describe, expect, it } from "vitest";
import { buildDeskClockPresetSolution } from "../solver/vocabulary";
import {
  ALL_WIRING_CONFIGS,
  DESK_CLOCK_WIRING,
  buildGridWiringMap,
  computeWiredPixelIndex,
  mapCellsToPixels,
} from "../wiring/wiring";

describe("Physical LED Wiring & Numbered 0..N-1 Legend", () => {
  it("matches Default 10×10 Clock 100-pixel serpentine column bottom-right map 1:1", () => {
    const preset = buildDeskClockPresetSolution();
    const map = buildGridWiringMap(DESK_CLOCK_WIRING, 10, 10);

    // Corner invariants from luau/layout.luau
    expect(computeWiredPixelIndex(DESK_CLOCK_WIRING, 10, 10, 10, 10)).toBe(0); // bottom-right
    expect(computeWiredPixelIndex(DESK_CLOCK_WIRING, 10, 10, 1, 10)).toBe(9); // top-right
    expect(computeWiredPixelIndex(DESK_CLOCK_WIRING, 10, 10, 1, 9)).toBe(10); // col 9 top
    expect(computeWiredPixelIndex(DESK_CLOCK_WIRING, 10, 10, 1, 1)).toBe(90); // top-left
    expect(computeWiredPixelIndex(DESK_CLOCK_WIRING, 10, 10, 10, 1)).toBe(99); // bottom-left

    const pixelsFor = (id: string): number[] => {
      const word = preset.words.find((w) => w.id === id);
      expect(word).toBeDefined();
      return mapCellsToPixels(map, word!.cells);
    };

    expect(pixelsFor("it")).toEqual([90, 89]);
    expect(pixelsFor("my")).toEqual([10, 9]);
    expect(pixelsFor("happy")).toEqual([92, 87, 72, 67, 52]);
    expect(pixelsFor("bday")).toEqual([34, 25, 14, 5]);
    expect(pixelsFor("eleven")).toEqual([60, 59, 40, 39, 20, 19]);
  });

  it("produces a bijection 0..N-1 across all 16 (topology x axis x origin) wiring configs", () => {
    expect(ALL_WIRING_CONFIGS.length).toBe(16);

    for (const cfg of ALL_WIRING_CONFIGS) {
      for (const [w, h] of [
        [10, 10],
        [12, 11],
        [16, 16],
      ] as const) {
        const map = buildGridWiringMap(cfg, w, h);
        const total = w * h;
        expect(map.ledCount).toBe(total);
        expect(map.segments.length).toBe(total - 1);

        const seen = new Set<number>();
        for (let r = 1; r <= h; r++) {
          for (let c = 1; c <= w; c++) {
            const px = map.gridToPixel0[r - 1][c - 1];
            expect(px).toBeGreaterThanOrEqual(0);
            expect(px).toBeLessThan(total);
            seen.add(px);
            expect(map.pixelToGrid[px]).toEqual({ row: r, col: c });
          }
        }
        expect(seen.size).toBe(total);

        // Verify origin corner always maps to pixel 0
        const originRow = cfg.origin.startsWith("bottom") ? h : 1;
        const originCol = cfg.origin.endsWith("right") ? w : 1;
        expect(computeWiredPixelIndex(cfg, w, h, originRow, originCol)).toBe(0);

        // Verify serpentine has zero progressive flybacks, while progressive has flybacks
        const flybacks = map.segments.filter((s) => s.kind === "progressive_flyback").length;
        const turns = map.segments.filter((s) => s.kind === "serpentine_turn").length;
        if (cfg.topology === "serpentine") {
          expect(flybacks).toBe(0);
          expect(turns).toBe((cfg.axis === "column" ? w : h) - 1);
        } else {
          expect(turns).toBe(0);
          expect(flybacks).toBe((cfg.axis === "column" ? w : h) - 1);
        }
      }
    }
  });
});
