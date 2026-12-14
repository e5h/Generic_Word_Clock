import type {
  LayoutSolution,
  PlacedWord,
  SolutionScoreWeights,
  WordDirection,
} from "../types/studio";
import { validateLayoutSolution, wordReadingPosition } from "./validator";
import {
  DEFAULT_SCORE_WEIGHTS,
  HOUR_VOCAB_SPECS,
  OCLOCK_VOCAB_SPEC,
  PREFIX_VOCAB_SPECS,
  type VocabWordSpec,
  arePlacedWordsInlineAxisAdjacent,
  buildWordCells,
  canWordsCoDisplayInSameColor,
  canWordsShareMatchingCell,
  computeSolutionScore,
  directionStepDelta,
  sanitizeCustomWords,
} from "./vocabulary";

export interface WordLookupDiagnostic {
  id: string;
  text: string;
  reason: string;
}

export interface ExistingGridParseOptions {
  customWords?: readonly string[];
  /** `"auto"` (default) includes `OCLOCK` when present & valid on the grid. */
  includeOclock?: boolean | "auto";
  weights?: SolutionScoreWeights;
  label?: string;
}

export interface ExistingGridParseResult {
  valid: boolean;
  width: number;
  height: number;
  rows: string[];
  includeOclock: boolean;
  layout: LayoutSolution | null;
  foundTimeWords: PlacedWord[];
  missingTimeWords: WordLookupDiagnostic[];
  foundCustomWords: PlacedWord[];
  missingCustomWords: WordLookupDiagnostic[];
  errors: string[];
}

const ALL_DIRECTIONS: readonly WordDirection[] = [
  "horizontal",
  "vertical",
  "diag_down",
  "diag_up",
];

function directionPriority(dir: WordDirection, weights: SolutionScoreWeights): number {
  switch (dir) {
    case "horizontal":
      return weights.horizontal * 10 + 4;
    case "vertical":
      return weights.vertical * 10 + 3;
    case "diag_down":
      return weights.diagDown * 10 + 2;
    case "diag_up":
      return weights.diagUp * 10 + 1;
  }
}

/**
 * Formats a character grid in `mechanical/make_clock_body_characters.txt` `<BEGIN> ... <END>` format.
 */
export function formatMakeClockBodyCharactersTxt(
  rows: readonly string[],
  headerTitle = "Custom clock layout",
): string {
  const body = rows.map((row) => Array.from(row).join(" ")).join("\n");
  return `${headerTitle}\n\n<BEGIN>\n${body}\n<END>\n`;
}

/**
 * Extracts normalized uppercase `A..Z` row strings from raw character lines,
 * space-separated grids, `<BEGIN> ... <END>` `make_clock_body_characters.txt` files,
 * or quoted OpenSCAD / Luau row snippets.
 */
export function extractRowsFromExistingGridText(rawText: string): {
  rows: string[];
  errors: string[];
} {
  let working = rawText.replace(/\r\n/g, "\n");
  const beginMatch = /<\s*BEGIN\s*>/i.exec(working);
  if (beginMatch) {
    working = working.slice(beginMatch.index + beginMatch[0].length);
    const endMatch = /<\s*END\s*>/i.exec(working);
    if (endMatch) {
      working = working.slice(0, endMatch.index);
    }
  }

  const rawLines = working.split("\n");
  const rows: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("--")
    ) {
      continue;
    }

    const stripped = trimmed.replace(/[\s,"'[\]{};]+/g, "").toUpperCase();
    if (stripped.length === 0) {
      continue;
    }

    if (!/^[A-Z]+$/.test(stripped)) {
      errors.push(
        `Line ${i + 1} ("${trimmed}") contains non-A..Z characters.`,
      );
      continue;
    }
    rows.push(stripped);
  }

  if (rows.length === 0) {
    errors.push("Enter 10 to 16 rows of A–Z letters (10 to 16 columns per row).");
    return { rows: [], errors };
  }

  if (rows.length < 10 || rows.length > 16) {
    errors.push(
      `Grid has ${rows.length} rows; expected between 10 and 16 rows.`,
    );
  }

  const firstWidth = rows[0].length;
  if (firstWidth < 10 || firstWidth > 16) {
    errors.push(
      `Row 1 has ${firstWidth} columns; expected between 10 and 16 columns.`,
    );
  }

  for (let r = 0; r < rows.length; r++) {
    if (rows[r].length !== firstWidth) {
      errors.push(
        `Row ${r + 1} has ${rows[r].length} letters, but Row 1 has ${firstWidth} letters.`,
      );
    }
  }

  return { rows, errors };
}

function findWordOccurrencesOnGrid(
  rows: readonly string[],
  width: number,
  height: number,
  spec: VocabWordSpec,
  weights: SolutionScoreWeights,
): PlacedWord[] {
  const matches: PlacedWord[] = [];
  const len = spec.text.length;

  for (const dir of ALL_DIRECTIONS) {
    const { dRow, dCol } = directionStepDelta(dir);
    for (let r1 = 1; r1 <= height; r1++) {
      const endR = r1 + (len - 1) * dRow;
      if (endR < 1 || endR > height) continue;
      for (let c1 = 1; c1 <= width; c1++) {
        const endC = c1 + (len - 1) * dCol;
        if (endC < 1 || endC > width) continue;

        let ok = true;
        for (let k = 0; k < len; k++) {
          const ch = rows[r1 - 1 + k * dRow][c1 - 1 + k * dCol];
          if (ch !== spec.text[k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matches.push({
            id: spec.id,
            text: spec.text,
            category: spec.category,
            sectionCategory: spec.sectionCategory,
            slot: spec.slot,
            hour12: spec.hour12,
            row: r1,
            col: c1,
            direction: dir,
            cells: buildWordCells(r1, c1, len, dir),
          });
        }
      }
    }
  }

  matches.sort((a, b) => {
    const dirDiff = directionPriority(b.direction, weights) - directionPriority(a.direction, weights);
    if (dirDiff !== 0) return dirDiff;
    return wordReadingPosition(a, width) - wordReadingPosition(b, width);
  });

  return matches;
}

function isCompatibleWithPlaced(candidate: PlacedWord, placed: readonly PlacedWord[]): boolean {
  for (const existing of placed) {
    if (
      canWordsCoDisplayInSameColor(candidate, existing) &&
      arePlacedWordsInlineAxisAdjacent(candidate, existing)
    ) {
      return false;
    }
    let sharedCount = 0;
    for (const cA of candidate.cells) {
      for (const cB of existing.cells) {
        if (cA.row === cB.row && cA.col === cB.col) {
          sharedCount++;
          if (!canWordsShareMatchingCell(candidate.slot, existing.slot)) {
            return false;
          }
        }
      }
    }
    if (
      sharedCount > 0 &&
      sharedCount === candidate.cells.length &&
      sharedCount === existing.cells.length
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Parses an existing clock character grid (or `<BEGIN> ... <END>` `make_clock_body_characters.txt`),
 * locates all required English time words across all 4 directions (`horizontal`, `vertical`,
 * `diag_down`, `diag_up`) satisfying reading order and portmanteau rules, and locates any
 * user-specified custom words on remaining disjoint cells.
 */
export function parseExistingGridLayout(
  rawText: string,
  options: ExistingGridParseOptions = {},
): ExistingGridParseResult {
  const weights = options.weights ?? DEFAULT_SCORE_WEIGHTS;
  const requestedCustom = sanitizeCustomWords(options.customWords ?? [], 16);
  const extracted = extractRowsFromExistingGridText(rawText);
  const height = extracted.rows.length;
  const width = extracted.rows[0]?.length ?? 0;

  if (extracted.errors.length > 0) {
    return {
      valid: false,
      width,
      height,
      rows: extracted.rows,
      includeOclock: false,
      layout: null,
      foundTimeWords: [],
      missingTimeWords: [],
      foundCustomWords: [],
      missingCustomWords: [],
      errors: extracted.errors,
    };
  }

  const requiredSpecs: VocabWordSpec[] = [
    ...PREFIX_VOCAB_SPECS,
    ...HOUR_VOCAB_SPECS,
  ];
  const occurrencesById = new Map<string, PlacedWord[]>();
  const missingTimeWords: WordLookupDiagnostic[] = [];

  for (const spec of requiredSpecs) {
    const occ = findWordOccurrencesOnGrid(extracted.rows, width, height, spec, weights);
    occurrencesById.set(spec.id, occ);
    if (occ.length === 0) {
      missingTimeWords.push({
        id: spec.id,
        text: spec.text,
        reason: `"${spec.text}" not found in any direction`,
      });
    }
  }

  const oclockOccurrences = findWordOccurrencesOnGrid(
    extracted.rows,
    width,
    height,
    OCLOCK_VOCAB_SPEC,
    weights,
  );

  if (options.includeOclock === true && oclockOccurrences.length === 0) {
    missingTimeWords.push({
      id: OCLOCK_VOCAB_SPEC.id,
      text: OCLOCK_VOCAB_SPEC.text,
      reason: `"OCLOCK" requested, but not found on grid`,
    });
  }

  if (missingTimeWords.length > 0) {
    const partialFound: PlacedWord[] = [];
    for (const spec of requiredSpecs) {
      const first = occurrencesById.get(spec.id)?.[0];
      if (first) partialFound.push(first);
    }
    return {
      valid: false,
      width,
      height,
      rows: extracted.rows,
      includeOclock: Boolean(options.includeOclock === true),
      layout: null,
      foundTimeWords: partialFound,
      missingTimeWords,
      foundCustomWords: [],
      missingCustomWords: [],
      errors: missingTimeWords.map((m) => m.reason),
    };
  }

  // Pre-scan requested custom word occurrences so joint backtracking prevents single-letter "A"
  // from stealing an 'A' cell inside an earlier custom word (e.g. "HAPPY" or "ALICE" on Row 2).
  const presentCustomKeys: string[] = [];
  const customSpecByKey = new Map<string, VocabWordSpec>();
  const missingCustomWords: WordLookupDiagnostic[] = [];

  for (const cw of requestedCustom) {
    const spec: VocabWordSpec = {
      id: cw.toLowerCase(),
      text: cw,
      category: "custom",
      slot: "custom",
    };
    const lookupKey = `custom:${spec.id}`;
    const allMatches = findWordOccurrencesOnGrid(
      extracted.rows,
      width,
      height,
      spec,
      weights,
    );
    if (allMatches.length === 0) {
      missingCustomWords.push({
        id: spec.id,
        text: cw,
        reason: `"${cw}" was not found on this grid`,
      });
    } else {
      occurrencesById.set(lookupKey, allMatches);
      customSpecByKey.set(lookupKey, spec);
      presentCustomKeys.push(lookupKey);
    }
  }

  // Constrained search order: anchor IT, IS, TWENTY, QUARTER, custom words (fewest occurrences first),
  // then article 'A' immediately after QUARTER, followed by remaining modifiers and hours.
  const hourIdsSorted = [...HOUR_VOCAB_SPECS]
    .map((s) => s.id)
    .sort(
      (a, b) =>
        (occurrencesById.get(a)?.length ?? 0) - (occurrencesById.get(b)?.length ?? 0),
    );

  const customKeysSorted = [...presentCustomKeys].sort(
    (a, b) =>
      (occurrencesById.get(a)?.length ?? 0) - (occurrencesById.get(b)?.length ?? 0),
  );

  if (options.includeOclock !== false && oclockOccurrences.length > 0) {
    occurrencesById.set("oclock", oclockOccurrences);
  }

  const buildSearchScheduleForCustomKeys = (
    activeCustomKeys: readonly string[],
    withOclock = false,
  ): string[] => [
    "it",
    "is",
    "twenty",
    "quarter",
    ...activeCustomKeys,
    "a",
    "five",
    "ten",
    "to",
    "past",
    "half",
    ...(withOclock ? ["oclock"] : []),
    ...hourIdsSorted,
  ];

  const MAX_PARSE_STEPS = 16000;

  function solveJointAssignment(
    scheduleKeys: readonly string[],
  ): Map<string, PlacedWord> | null {
    const chosen = new Map<string, PlacedWord>();
    const chosenList: PlacedWord[] = [];
    let searchSteps = 0;

    const posOf = (id: string): number | undefined => {
      const w = chosen.get(id);
      return w ? wordReadingPosition(w, width) : undefined;
    };

    function satisfiesPartialReadingOrder(id: string, cand: PlacedWord): boolean {
      if (cand.category === "custom") {
        return true;
      }
      const p = wordReadingPosition(cand, width);
      const pIt = posOf("it");
      const pIs = posOf("is");
      const pA = posOf("a");
      const pTwenty = posOf("twenty");
      const pQuarter = posOf("quarter");
      const pFive = posOf("five");
      const pHalf = posOf("half");
      const pTen = posOf("ten");
      const pTo = posOf("to");
      const pPast = posOf("past");

      switch (id) {
        case "it":
          return pIs === undefined || p < pIs;
        case "is":
          return (
            (pIt === undefined || pIt < p) &&
            (pA === undefined || p < pA) &&
            (pTwenty === undefined || p < pTwenty) &&
            (pQuarter === undefined || p < pQuarter) &&
            (pFive === undefined || p < pFive) &&
            (pHalf === undefined || p < pHalf) &&
            (pTen === undefined || p < pTen)
          );
        case "twenty":
          return (
            (pIs === undefined || pIs < p) &&
            (pFive === undefined || p < pFive) &&
            (pTo === undefined || p < pTo) &&
            (pPast === undefined || p < pPast)
          );
        case "quarter":
          return (
            (pIs === undefined || pIs < p) &&
            (pA === undefined || pA < p) &&
            (pTo === undefined || p < pTo) &&
            (pPast === undefined || p < pPast)
          );
        case "five":
          return (
            (pIs === undefined || pIs < p) &&
            (pTwenty === undefined || pTwenty < p) &&
            (pTo === undefined || p < pTo) &&
            (pPast === undefined || p < pPast)
          );
        case "ten":
          return (
            (pIs === undefined || pIs < p) &&
            (pTo === undefined || p < pTo) &&
            (pPast === undefined || p < pPast)
          );
        case "half":
          return (pIs === undefined || pIs < p) && (pPast === undefined || p < pPast);
        case "to":
          return (
            (pTwenty === undefined || pTwenty < p) &&
            (pQuarter === undefined || pQuarter < p) &&
            (pFive === undefined || pFive < p) &&
            (pTen === undefined || pTen < p)
          );
        case "past":
          return (
            (pTwenty === undefined || pTwenty < p) &&
            (pQuarter === undefined || pQuarter < p) &&
            (pFive === undefined || pFive < p) &&
            (pTen === undefined || pTen < p) &&
            (pHalf === undefined || pHalf < p)
          );
        case "a":
          return (
            (pIs === undefined || pIs < p) && (pQuarter === undefined || p < pQuarter)
          );
        case "oclock": {
          if ((pTo !== undefined && !(pTo < p)) || (pPast !== undefined && !(pPast < p))) {
            return false;
          }
          for (const hId of hourIdsSorted) {
            const pH = posOf(hId);
            if (pH !== undefined && !(pH < p)) {
              return false;
            }
          }
          return true;
        }
        default: {
          // Hour words 1..12 must appear strictly after TO/PAST and strictly before OCLOCK
          const pOclock = posOf("oclock");
          return (
            (pTo === undefined || pTo < p) &&
            (pPast === undefined || pPast < p) &&
            (pOclock === undefined || p < pOclock)
          );
        }
      }
    }

    function assignDepth(depth: number): boolean {
      if (depth === scheduleKeys.length) {
        return true;
      }
      if (++searchSteps > MAX_PARSE_STEPS) {
        return false;
      }
      const key = scheduleKeys[depth];
      const candidates = occurrencesById.get(key) ?? [];

      for (const cand of candidates) {
        if (!satisfiesPartialReadingOrder(key, cand)) continue;
        if (!isCompatibleWithPlaced(cand, chosenList)) continue;

        chosen.set(key, cand);
        chosenList.push(cand);
        if (assignDepth(depth + 1)) {
          return true;
        }
        chosenList.pop();
        chosen.delete(key);
      }
      return false;
    }

    return assignDepth(0) ? chosen : null;
  }

  const wantAutoOrRequiredOclock =
    options.includeOclock !== false && oclockOccurrences.length > 0;

  // 1. Try joint assignment of all 22 time words (+ OCLOCK if present) + all present custom words simultaneously.
  let solvedMap =
    wantAutoOrRequiredOclock
      ? solveJointAssignment(
          buildSearchScheduleForCustomKeys(customKeysSorted, true),
        )
      : null;

  if (!solvedMap && customKeysSorted.length > 0) {
    solvedMap = solveJointAssignment(
      buildSearchScheduleForCustomKeys(customKeysSorted, false),
    );
  }

  let acceptedCustomKeys: string[] = [...presentCustomKeys];

  // 2. If joint assignment failed (either time words invalid, or one custom word overlaps a time word),
  //    verify required time words alone, then incrementally accept each non-conflicting custom word.
  if (!solvedMap) {
    const timeOnlyMap =
      (wantAutoOrRequiredOclock
        ? solveJointAssignment(buildSearchScheduleForCustomKeys([], true))
        : null) ?? solveJointAssignment(buildSearchScheduleForCustomKeys([], false));
    if (!timeOnlyMap) {
      const diagMissing: WordLookupDiagnostic[] = [];
      for (const duplicateText of ["FIVE", "TEN"]) {
        const modId = duplicateText.toLowerCase();
        const occ = occurrencesById.get(modId) ?? [];
        if (occ.length < 2) {
          diagMissing.push({
            id: modId,
            text: duplicateText,
            reason: `"${duplicateText}" only appears once on the grid (needs both minute "${duplicateText}" before TO/PAST and hour "${duplicateText}" after TO/PAST)`,
          });
        }
      }
      const fallbackErr =
        diagMissing.length > 0
          ? diagMissing.map((d) => d.reason)
          : [
              "All 22 time words appear on the grid, but their positions violate English time-phrase reading order (IT → IS → modifiers → TO/PAST → ONE..TWELVE) or collide illegally.",
            ];

      return {
        valid: false,
        width,
        height,
        rows: extracted.rows,
        includeOclock: false,
        layout: null,
        foundTimeWords: requiredSpecs
          .map((s) => occurrencesById.get(s.id)?.[0])
          .filter((w): w is PlacedWord => Boolean(w)),
        missingTimeWords: diagMissing,
        foundCustomWords: [],
        missingCustomWords: [],
        errors: fallbackErr,
      };
    }

    solvedMap = timeOnlyMap;
    acceptedCustomKeys = [];
    const withOclockLocked = solvedMap.has("oclock");
    for (const ck of presentCustomKeys) {
      const trialKeys = [...acceptedCustomKeys, ck];
      const trialMap = solveJointAssignment(
        buildSearchScheduleForCustomKeys(trialKeys, withOclockLocked),
      );
      if (trialMap) {
        solvedMap = trialMap;
        acceptedCustomKeys = trialKeys;
      } else {
        const cSpec = customSpecByKey.get(ck)!;
        missingCustomWords.push({
          id: cSpec.id,
          text: cSpec.text,
          reason: `"${cSpec.text}" exists on the grid, but overlaps a required time or custom word`,
        });
      }
    }
  }

  const timeWords: PlacedWord[] = requiredSpecs.map((s) => solvedMap!.get(s.id)!);
  let foundCustomWords: PlacedWord[] = acceptedCustomKeys
    .map((ck) => solvedMap!.get(ck))
    .filter((w): w is PlacedWord => Boolean(w));
  let includeOclock = false;

  if (solvedMap!.has("oclock")) {
    timeWords.push(solvedMap!.get("oclock")!);
    includeOclock = true;
  } else if (options.includeOclock !== false && oclockOccurrences.length > 0) {
    const maxHourPos = Math.max(
      ...HOUR_VOCAB_SPECS.map((s) => wordReadingPosition(solvedMap!.get(s.id)!, width)),
    );
    const validOclockDisjointAll = oclockOccurrences.find(
      (cand) =>
        wordReadingPosition(cand, width) > maxHourPos &&
        isCompatibleWithPlaced(cand, [...timeWords, ...foundCustomWords]),
    );
    const validOclockTimeOnly =
      validOclockDisjointAll ??
      oclockOccurrences.find(
        (cand) =>
          wordReadingPosition(cand, width) > maxHourPos &&
          isCompatibleWithPlaced(cand, timeWords),
      );

    if (validOclockDisjointAll) {
      timeWords.push(validOclockDisjointAll);
      includeOclock = true;
    } else if (validOclockTimeOnly) {
      timeWords.push(validOclockTimeOnly);
      includeOclock = true;
      // Drop any custom word that collided with OCLOCK and record diagnostic
      const keptCustom: PlacedWord[] = [];
      for (const cw of foundCustomWords) {
        if (isCompatibleWithPlaced(cw, [validOclockTimeOnly])) {
          keptCustom.push(cw);
        } else {
          missingCustomWords.push({
            id: cw.id,
            text: cw.text,
            reason: `"${cw.text}" exists on the grid, but overlaps "OCLOCK"`,
          });
        }
      }
      foundCustomWords = keptCustom;
    } else if (options.includeOclock === true) {
      return {
        valid: false,
        width,
        height,
        rows: extracted.rows,
        includeOclock: true,
        layout: null,
        foundTimeWords: timeWords,
        missingTimeWords: [
          {
            id: "oclock",
            text: "OCLOCK",
            reason: `"OCLOCK" must appear after all hour words without overlapping them`,
          },
        ],
        foundCustomWords: [],
        missingCustomWords: [],
        errors: [`"OCLOCK" must appear after all hour words without overlapping them.`],
      };
    }
  }

  const allWords = [...timeWords, ...foundCustomWords];
  const activeCustomNames = foundCustomWords.map((w) => w.text);
  const candidate: LayoutSolution = {
    id: `existing-${width}x${height}-${extracted.rows.join("").slice(0, 24)}-${activeCustomNames.join("-") || "none"}`,
    label: options.label ?? `Custom Existing Face (${width}×${height})`,
    isPreset: false,
    seed: 0,
    width,
    height,
    rows: extracted.rows,
    includeOclock,
    customWords: activeCustomNames,
    words: allWords,
    score: computeSolutionScore(allWords, weights),
  };

  const validation = validateLayoutSolution(candidate);
  if (!validation.valid) {
    return {
      valid: false,
      width,
      height,
      rows: extracted.rows,
      includeOclock,
      layout: null,
      foundTimeWords: timeWords,
      missingTimeWords: [],
      foundCustomWords,
      missingCustomWords,
      errors: validation.errors,
    };
  }

  return {
    valid: true,
    width,
    height,
    rows: extracted.rows,
    includeOclock,
    layout: candidate,
    foundTimeWords: timeWords,
    missingTimeWords: [],
    foundCustomWords,
    missingCustomWords,
    errors: [],
  };
}
