import type { LayoutSolution, PlacedWord } from "../types/studio";
import {
  BUCKET_PREFIX_MODS,
  DEFAULT_SECTION_ORDER_RULES,
  HOUR_VOCAB_SPECS,
  OCLOCK_VOCAB_SPEC,
  PREFIX_VOCAB_SPECS,
  arePlacedWordsInlineAxisAdjacent,
  buildWordCells,
  buildWordOrderingDag,
  canWordsCoDisplayInSameColor,
  canWordsShareMatchingCell,
  toLuauWordCategory,
} from "./vocabulary";

export interface LayoutValidationResult {
  valid: boolean;
  errors: string[];
}

export function wordReadingPosition(word: Pick<PlacedWord, "row" | "col">, width: number): number {
  return (word.row - 1) * width + (word.col - 1);
}

export function wordMinCellReadingIndex(
  word: Pick<PlacedWord, "cells">,
  width: number,
): number {
  let minIdx = Number.POSITIVE_INFINITY;
  for (const cell of word.cells) {
    const idx = (cell.row - 1) * width + (cell.col - 1);
    if (idx < minIdx) {
      minIdx = idx;
    }
  }
  return minIdx;
}

export function wordMaxCellReadingIndex(
  word: Pick<PlacedWord, "cells">,
  width: number,
): number {
  let maxIdx = Number.NEGATIVE_INFINITY;
  for (const cell of word.cells) {
    const idx = (cell.row - 1) * width + (cell.col - 1);
    if (idx > maxIdx) {
      maxIdx = idx;
    }
  }
  return maxIdx;
}

/**
 * Exhaustively verifies a 2D clock layout against:
 * 1. Grid bounds (`10..16`, `<= 256` LEDs) and uppercase `A..Z` matrix consistency.
 * 2. Presence of all enabled `wordList` items (or standard required vocabulary when `wordList` is omitted).
 * 3. Multi-word partial-order DAG edges (`beforeIds` + section ordering rules) and legacy `customWordOrder` locks.
 * 4. Same-slot portmanteau rule and strict custom-word disjointness from all time and custom words.
 * 5. Inline reading-axis non-adjacency rule for all pairs of words that can co-display in the same color.
 * 6. Zero cell collisions across all 144 `(bucket, hour)` active phrases + simultaneous custom words.
 */
export function validateLayoutSolution(solution: LayoutSolution): LayoutValidationResult {
  const errors: string[] = [];
  const { width, height, rows, words, includeOclock, customWords } = solution;

  if (!Number.isInteger(width) || width < 10 || width > 16) {
    errors.push(`Invalid width ${width} (expected 10..16)`);
  }
  if (!Number.isInteger(height) || height < 10 || height > 16) {
    errors.push(`Invalid height ${height} (expected 10..16)`);
  }
  if (width * height > 256) {
    errors.push(`Grid ${width}x${height} exceeds 256 LED limit`);
  }
  if (rows.length !== height) {
    errors.push(`Expected ${height} rows, got ${rows.length}`);
    return { valid: false, errors };
  }
  for (let r = 0; r < height; r++) {
    if (rows[r].length !== width || !/^[A-Z]+$/.test(rows[r])) {
      errors.push(`Row ${r + 1} ("${rows[r]}") must be ${width} uppercase A-Z characters`);
      return { valid: false, errors };
    }
  }

  const placedById = new Map<string, PlacedWord>();
  const prefixById = new Map<string, PlacedWord>();
  const hourByNum = new Map<number, PlacedWord>();
  const suffixById = new Map<string, PlacedWord>();
  const customById = new Map<string, PlacedWord>();
  const customByText = new Map<string, PlacedWord>();

  for (const w of words) {
    const luauCat = toLuauWordCategory(w.sectionCategory ?? w.category);
    const expectedCells = buildWordCells(w.row, w.col, w.text.length, w.direction);
    if (w.cells.length !== expectedCells.length) {
      errors.push(`Word "${w.id}" cell count mismatch`);
      continue;
    }
    for (let i = 0; i < expectedCells.length; i++) {
      const cell = w.cells[i];
      const exp = expectedCells[i];
      if (cell.row !== exp.row || cell.col !== exp.col) {
        errors.push(`Word "${w.id}" cell[${i}] mismatch`);
        break;
      }
      if (cell.row < 1 || cell.row > height || cell.col < 1 || cell.col > width) {
        errors.push(`Word "${w.id}" cell (${cell.row}, ${cell.col}) out of bounds`);
        break;
      }
      const gridChar = rows[cell.row - 1][cell.col - 1];
      if (gridChar !== w.text[i]) {
        errors.push(
          `Word "${w.id}" expects '${w.text[i]}' at (${cell.row}, ${cell.col}), found '${gridChar}'`,
        );
      }
    }

    if (placedById.has(w.id)) {
      errors.push(`Duplicate word id "${w.id}"`);
    }
    placedById.set(w.id, w);

    if (luauCat === "prefix") {
      if (prefixById.has(w.id)) errors.push(`Duplicate prefix word "${w.id}"`);
      prefixById.set(w.id, w);
    } else if (luauCat === "hour") {
      if (w.hour12 === undefined || w.hour12 < 1 || w.hour12 > 12) {
        errors.push(`Hour word "${w.id}" missing valid hour12`);
      } else {
        if (hourByNum.has(w.hour12)) errors.push(`Duplicate hour ${w.hour12}`);
        hourByNum.set(w.hour12, w);
      }
    } else if (luauCat === "suffix") {
      if (suffixById.has(w.id)) errors.push(`Duplicate suffix word "${w.id}"`);
      suffixById.set(w.id, w);
    } else if (luauCat === "custom") {
      const normId = w.id.toLowerCase();
      if (customById.has(normId)) errors.push(`Duplicate custom word "${normId}"`);
      customById.set(normId, w);
      customByText.set(w.text.toUpperCase(), w);
    }
  }

  if (solution.wordList) {
    const enabledItems = solution.wordList.filter((it) => it.enabled);
    for (const item of enabledItems) {
      const found = placedById.get(item.id);
      if (!found || found.text !== item.text) {
        errors.push(`Missing enabled word "${item.id}" (${item.text})`);
        continue;
      }
      if (toLuauWordCategory(found.sectionCategory ?? found.category) !== toLuauWordCategory(item.category)) {
        errors.push(`Category mismatch for word "${item.id}"`);
      }
      if (item.category === "hour" && item.hour12 !== undefined && found.hour12 !== item.hour12) {
        errors.push(`Hour number mismatch for word "${item.id}"`);
      }
    }

    const dag = buildWordOrderingDag(
      enabledItems,
      solution.sectionOrderRules ?? DEFAULT_SECTION_ORDER_RULES,
    );
    if (dag.hasCycle) {
      errors.push(`Ordering dependency cycle detected among [${dag.cycleIds.join(", ")}]`);
    } else {
      for (const u of enabledItems) {
        const wordA = placedById.get(u.id);
        if (!wordA) continue;
        const startA = wordReadingPosition(wordA, width);

        for (const vId of dag.directBeforeById.get(u.id) ?? []) {
          const v = dag.itemById.get(vId);
          const wordB = placedById.get(vId);
          if (!v || !wordB) continue;

          const startB = wordReadingPosition(wordB, width);
          if (!(startA < startB)) {
            errors.push(
              `Word ordering DAG violation: "${wordA.id}" ("${wordA.text}" at pos ${startA}) must precede "${wordB.id}" ("${wordB.text}" at pos ${startB})`,
            );
          }
        }
      }
    }
  } else {
    for (const spec of PREFIX_VOCAB_SPECS) {
      const found = prefixById.get(spec.id);
      if (!found || found.text !== spec.text) {
        errors.push(`Missing required prefix word "${spec.id}" (${spec.text})`);
      }
    }
    for (const spec of HOUR_VOCAB_SPECS) {
      const found = hourByNum.get(spec.hour12!);
      if (!found || found.text !== spec.text) {
        errors.push(`Missing required hour ${spec.hour12} (${spec.text})`);
      }
    }
    if (includeOclock) {
      const found = suffixById.get(OCLOCK_VOCAB_SPEC.id);
      if (!found || found.text !== OCLOCK_VOCAB_SPEC.text) {
        errors.push(`Missing required suffix word "oclock"`);
      }
    }
    for (const cw of customWords) {
      const found = customById.get(cw.toLowerCase()) ?? customByText.get(cw.toUpperCase());
      if (!found || found.text !== cw) {
        errors.push(`Missing requested custom word "${cw}"`);
      }
    }
  }

  if (solution.customWordOrder && solution.customWordOrder.length > 1) {
    for (let i = 0; i < solution.customWordOrder.length - 1; i++) {
      const currItem = solution.customWordOrder[i];
      const nextItem = solution.customWordOrder[i + 1];
      if (!currItem.lockOrderToNext) continue;
      const wordA =
        customById.get(currItem.text.toLowerCase()) ??
        customByText.get(currItem.text.toUpperCase());
      const wordB =
        customById.get(nextItem.text.toLowerCase()) ??
        customByText.get(nextItem.text.toUpperCase());
      if (wordA && wordB) {
        const maxA = wordMaxCellReadingIndex(wordA, width);
        const minB = wordMinCellReadingIndex(wordB, width);
        if (!(maxA < minB)) {
          errors.push(
            `Custom word reading-order lock violation: "${wordA.text}" (max cell ${maxA}) must finish before "${wordB.text}" (min cell ${minB}) begins`,
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  // Pairwise cell-sharing rules
  const cellOwners = new Map<string, PlacedWord[]>();
  for (const w of words) {
    const ownCells = new Set<string>();
    for (const c of w.cells) {
      const k = `${c.row}:${c.col}`;
      ownCells.add(k);
      const list = cellOwners.get(k);
      if (list) {
        list.push(w);
      } else {
        cellOwners.set(k, [w]);
      }
    }
    if (ownCells.size !== w.text.length) {
      errors.push(`Word "${w.id}" self-intersects`);
    }
  }

  for (const [coordKey, owners] of cellOwners.entries()) {
    if (owners.length <= 1) continue;
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        const a = owners[i];
        const b = owners[j];
        if (!canWordsShareMatchingCell(a.slot, b.slot)) {
          errors.push(
            `Forbidden cell overlap at (${coordKey}) between "${a.id}" (${a.slot}) and "${b.id}" (${b.slot})`,
          );
        }
        if (a.cells.length === b.cells.length) {
          const allSame = a.cells.every(
            (c, idx) => c.row === b.cells[idx].row && c.col === b.cells[idx].col,
          );
          if (allSame) {
            errors.push(`Words "${a.id}" and "${b.id}" occupy identical cell sets`);
          }
        }
      }
    }
  }

  // Pairwise Reading-Axis Co-Display Non-Adjacency Rule
  for (let i = 0; i < words.length; i++) {
    const wordA = words[i];
    for (let j = i + 1; j < words.length; j++) {
      const wordB = words[j];
      if (!canWordsCoDisplayInSameColor(wordA, wordB)) continue;
      if (arePlacedWordsInlineAxisAdjacent(wordA, wordB)) {
        errors.push(
          `Inline reading-axis co-display adjacency violation between "${wordA.id}" ("${wordA.text}" at R${wordA.row}C${wordA.col}) and "${wordB.id}" ("${wordB.text}" at R${wordB.row}C${wordB.col})`,
        );
      }
    }
  }

  // All 12 buckets x 12 hours = 144 active phrases
  const allCustomWords = Array.from(customById.values());
  const allExtraSuffixWords = Array.from(suffixById.values()).filter(
    (s) => s.id !== "oclock",
  );
  const allExtraTopWords = Array.from(prefixById.values()).filter(
    (p) => !PREFIX_VOCAB_SPECS.some((s) => s.id === p.id),
  );
  const checkLegacyPhraseOrder = !solution.wordList;

  for (let bucket = 0; bucket < 12; bucket++) {
    const modIds = BUCKET_PREFIX_MODS[bucket];
    for (let hour12 = 1; hour12 <= 12; hour12++) {
      const phrase: PlacedWord[] = [];
      const pushIfPresent = (w: PlacedWord | undefined) => {
        if (w) phrase.push(w);
      };

      pushIfPresent(prefixById.get("it"));
      pushIfPresent(prefixById.get("is"));
      for (const id of modIds) {
        pushIfPresent(prefixById.get(id));
      }
      pushIfPresent(hourByNum.get(hour12));
      if (bucket === 0) {
        pushIfPresent(suffixById.get("oclock"));
        for (const extraSuffix of allExtraSuffixWords) {
          phrase.push(extraSuffix);
        }
      }

      if (checkLegacyPhraseOrder) {
        for (let i = 0; i < phrase.length - 1; i++) {
          const posA = wordReadingPosition(phrase[i], width);
          const posB = wordReadingPosition(phrase[i + 1], width);
          if (!(posA < posB)) {
            errors.push(
              `Reading-order violation in bucket=${bucket} hour=${hour12}: "${phrase[i].id}" (pos ${posA}) must precede "${phrase[i + 1].id}" (pos ${posB})`,
            );
          }
        }
      }

      const activeCells = new Map<string, string>();
      for (const pw of [...phrase, ...allExtraTopWords, ...allCustomWords]) {
        for (const c of pw.cells) {
          const k = `${c.row}:${c.col}`;
          const prev = activeCells.get(k);
          if (prev !== undefined) {
            errors.push(
              `Simultaneous phrase collision at (${k}) in bucket=${bucket} hour=${hour12} between "${prev}" and "${pw.id}"`,
            );
          } else {
            activeCells.set(k, pw.id);
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
