import { describe, expect, it } from "vitest";
import { solveLayoutCandidates } from "../solver/solver";
import { validateLayoutSolution } from "../solver/validator";
import {
  DEFAULT_CUSTOM_WORDS,
  DEFAULT_SCORE_WEIGHTS,
  DESK_CLOCK_ROWS,
  buildDeskClockPresetSolution,
} from "../solver/vocabulary";

describe("2D Constraint Layout Solver", () => {
  it("validates Default 10×10 Clock Preset across all 144 (bucket, hour) phrases", () => {
    const preset = buildDeskClockPresetSolution();
    expect(preset.rows).toEqual(DESK_CLOCK_ROWS);
    expect(preset.score.horizontalCount).toBe(25);
    expect(preset.score.sharedOverlapCells).toBe(2);
    const result = validateLayoutSolution(preset);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("generates >= 9 distinct valid candidates (Preset + >= 8 generated) on 10x10 with MY, HAPPY, BDAY", () => {
    const batch = solveLayoutCandidates({
      width: 10,
      height: 10,
      customWords: [...DEFAULT_CUSTOM_WORDS],
      includeOclock: false,
      weights: DEFAULT_SCORE_WEIGHTS,
    });

    expect(batch.errorMessage).toBeNull();
    expect(batch.candidates.length).toBeGreaterThanOrEqual(9);
    expect(batch.candidates.some((c) => c.isPreset)).toBe(true);

    const uniqueRowGrids = new Set(batch.candidates.map((c) => c.rows.join("\n")));
    expect(uniqueRowGrids.size).toBe(batch.candidates.length);

    for (const candidate of batch.candidates) {
      const check = validateLayoutSolution(candidate);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);
    }
  });

  it("generates >= 8 distinct valid candidates on 12x12 with ALICE, BOB + OCLOCK", () => {
    const batch = solveLayoutCandidates({
      width: 12,
      height: 12,
      customWords: ["ALICE", "BOB"],
      includeOclock: true,
      weights: DEFAULT_SCORE_WEIGHTS,
    });

    expect(batch.errorMessage).toBeNull();
    expect(batch.candidates.length).toBeGreaterThanOrEqual(8);

    for (const candidate of batch.candidates) {
      const check = validateLayoutSolution(candidate);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);
      expect(candidate.words.some((w) => w.id === "oclock")).toBe(true);
      expect(candidate.words.some((w) => w.id === "alice")).toBe(true);
      expect(candidate.words.some((w) => w.id === "bob")).toBe(true);
    }
  });

  it("responds to direction weights favoring Vertical & Diagonal on 10x10", () => {
    const vertDiagBatch = solveLayoutCandidates({
      width: 10,
      height: 10,
      customWords: ["MY", "HAPPY", "BDAY"],
      includeOclock: false,
      weights: {
        horizontal: 10,
        vertical: 120,
        diagDown: 95,
        diagUp: 75,
        overlapBonus: 30,
      },
    });

    expect(vertDiagBatch.errorMessage).toBeNull();
    expect(vertDiagBatch.candidates.length).toBeGreaterThanOrEqual(9);

    const topGenerated = vertDiagBatch.candidates[0];
    const nonHorizontalWords =
      topGenerated.score.verticalCount +
      topGenerated.score.diagDownCount +
      topGenerated.score.diagUpCount;
    expect(nonHorizontalWords).toBeGreaterThan(topGenerated.score.horizontalCount);

    for (const candidate of vertDiagBatch.candidates) {
      const check = validateLayoutSolution(candidate);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);
    }
  });
});
