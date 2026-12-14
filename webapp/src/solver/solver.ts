import type {
  LayoutSolution,
  PlacedWord,
  SectionOrderRule,
  SolutionScoreWeights,
  SolverRequest,
  WordDirection,
  WordGrammarSlot,
  WordListItem,
} from "../types/studio";
import { validateLayoutSolution } from "./validator";
import {
  DEFAULT_SCORE_WEIGHTS,
  DEFAULT_SECTION_ORDER_RULES,
  type VocabWordSpec,
  type WordOrderingDag,
  buildCoDisplaySameColorMatrix,
  buildDeskClockPresetFromWordList,
  buildWordCells,
  buildWordListFromLegacyRequest,
  buildWordOrderingDag,
  computeSolutionScore,
  directionStepDelta,
  ensureTopologicalWordListOrder,
  isWordListCompatibleWithDeskPreset,
  sanitizeWordListItems,
  wordItemToVocabSpec,
} from "./vocabulary";

interface PrecomputedPlacement {
  row: number;
  col: number;
  direction: WordDirection;
  startPos: number;
  endPos: number;
  minCellPos: number;
  maxCellPos: number;
  cells: Int32Array;
  edgeTouches: number;
  /** Reading-axis cell index immediately preceding `cells[0]`, or `-1` when out of bounds. */
  beforeCell: number;
  /** Reading-axis cell index immediately following `cells[len - 1]`, or `-1` when out of bounds. */
  afterCell: number;
}

type PlacementTableByLength = Map<number, PrecomputedPlacement[]>;

const SLOT_CODE: Record<WordGrammarSlot, number> = {
  it: 1,
  is: 2,
  article: 3,
  twenty_mod: 4,
  min_mod: 5,
  rel: 6,
  hour: 7,
  suffix: 8,
  custom: 9,
};

const ALL_DIRECTIONS: readonly WordDirection[] = [
  "horizontal",
  "vertical",
  "diag_down",
  "diag_up",
];

const FILLER_ALPHABET = "JXUHKVZWBGMPRLCDFNYAEIOSTQ";

const placementCache = new Map<string, PlacementTableByLength>();

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getPrecomputedPlacements(width: number, height: number): PlacementTableByLength {
  const cacheKey = `${width}x${height}`;
  const cached = placementCache.get(cacheKey);
  if (cached) return cached;

  const maxLen = Math.max(width, height);
  const table: PlacementTableByLength = new Map();

  for (let len = 1; len <= maxLen; len++) {
    const list: PrecomputedPlacement[] = [];
    for (const dir of ALL_DIRECTIONS) {
      const { dRow, dCol } = directionStepDelta(dir);
      for (let r = 1; r <= height; r++) {
        const endR = r + (len - 1) * dRow;
        if (endR < 1 || endR > height) continue;
        for (let c = 1; c <= width; c++) {
          const endC = c + (len - 1) * dCol;
          if (endC < 1 || endC > width) continue;

          const cells = new Int32Array(len);
          let edgeTouches = 0;
          let minCellPos = Number.POSITIVE_INFINITY;
          let maxCellPos = Number.NEGATIVE_INFINITY;
          for (let i = 0; i < len; i++) {
            const cr = r + i * dRow;
            const cc = c + i * dCol;
            const cellIdx = (cr - 1) * width + (cc - 1);
            cells[i] = cellIdx;
            if (cellIdx < minCellPos) minCellPos = cellIdx;
            if (cellIdx > maxCellPos) maxCellPos = cellIdx;
            if (cr === 1 || cr === height || cc === 1 || cc === width) {
              edgeTouches++;
            }
          }

          const prevR = r - dRow;
          const prevC = c - dCol;
          const beforeCell =
            prevR >= 1 && prevR <= height && prevC >= 1 && prevC <= width
              ? (prevR - 1) * width + (prevC - 1)
              : -1;

          const nextR = endR + dRow;
          const nextC = endC + dCol;
          const afterCell =
            nextR >= 1 && nextR <= height && nextC >= 1 && nextC <= width
              ? (nextR - 1) * width + (nextC - 1)
              : -1;

          list.push({
            row: r,
            col: c,
            direction: dir,
            startPos: (r - 1) * width + (c - 1),
            endPos: (endR - 1) * width + (endC - 1),
            minCellPos,
            maxCellPos,
            cells,
            edgeTouches,
            beforeCell,
            afterCell,
          });
        }
      }
    }
    table.set(len, list);
  }

  placementCache.set(cacheKey, table);
  return table;
}

function weightForDirection(weights: SolutionScoreWeights, dir: WordDirection): number {
  switch (dir) {
    case "horizontal":
      return weights.horizontal;
    case "vertical":
      return weights.vertical;
    case "diag_down":
      return weights.diagDown;
    case "diag_up":
      return weights.diagUp;
  }
}

interface CustomWordDagMeta {
  listIndex: number;
  ancestorItems: WordListItem[];
  descendantItems: WordListItem[];
  chainCellsBefore: number;
  chainCellsAfter: number;
  idealCenterRatio: number;
  idealBiasWeight: number;
}

interface SearchTaskItem {
  item: WordListItem;
  spec: VocabWordSpec;
  slotCode: number;
  canOverlapSameSlot: boolean;
  charCodes: Uint8Array;
  bitLo: number;
  bitHi: number;
  coDisplayMaskLo: number;
  coDisplayMaskHi: number;
  afterIndices: number[];
  beforeIndices: number[];
  maxPosRatio: number;
  minPosRatio: number;
  remMinCellsAfter: number;
  strictCellAfterIndices: number[];
  strictCellBeforeIndices: number[];
  chainCellsBefore: number;
  chainCellsAfter: number;
  unplacedChainCellsBefore: number;
  unplacedChainCellsAfter: number;
  idealCenterRatio: number;
  idealBiasWeight: number;
}

function shuffleInPlace<T>(arr: T[], rng: () => number): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

function bitPairForTaskIndex(taskIdx: number): { bitLo: number; bitHi: number } {
  if (taskIdx < 32) {
    return { bitLo: (1 << taskIdx) >>> 0, bitHi: 0 };
  }
  return { bitLo: 0, bitHi: (1 << (taskIdx - 32)) >>> 0 };
}

function buildSearchSchedule(
  enabledWords: readonly WordListItem[],
  dag: WordOrderingDag,
  strictCellCustomLock: boolean,
  weights: SolutionScoreWeights,
  rng: () => number,
  mode: number,
): SearchTaskItem[] {
  const prefixes = ensureTopologicalWordListOrder(
    enabledWords.filter((w) => w.category === "prefix"),
    buildWordOrderingDag(
      enabledWords.filter((w) => w.category === "prefix"),
      [],
    ),
  );
  const rawMinutes = enabledWords.filter((w) => w.category === "minute");
  const relations = [...enabledWords.filter((w) => w.category === "relation")];
  const suffixes = ensureTopologicalWordListOrder(
    enabledWords.filter((w) => w.category === "suffix"),
    buildWordOrderingDag(
      enabledWords.filter((w) => w.category === "suffix"),
      [],
    ),
  );
  const hoursOrdered = [...enabledWords.filter((w) => w.category === "hour")].sort(
    (a, b) => b.text.length - a.text.length,
  );
  const customs = enabledWords.filter((w) => w.category === "custom");

  // Shuffle within equal-length hour tiers for candidate diversity
  let tierStart = 0;
  while (tierStart < hoursOrdered.length) {
    let tierEnd = tierStart + 1;
    while (
      tierEnd < hoursOrdered.length &&
      hoursOrdered[tierEnd].text.length === hoursOrdered[tierStart].text.length
    ) {
      tierEnd++;
    }
    const slice = hoursOrdered.slice(tierStart, tierEnd);
    shuffleInPlace(slice, rng);
    for (let i = 0; i < slice.length; i++) {
      hoursOrdered[tierStart + i] = slice[i];
    }
    tierStart = tierEnd;
  }

  // Custom word partial-order DAG metadata
  const customMetaById = new Map<string, CustomWordDagMeta>();
  const customCount = customs.length;
  for (let i = 0; i < customCount; i++) {
    const cItem = customs[i];
    const ancestorItems = customs.filter((other) =>
      dag.reachableFrom.get(other.id)?.has(cItem.id),
    );
    const descendantItems = customs.filter((other) =>
      dag.reachableFrom.get(cItem.id)?.has(other.id),
    );
    const ancestorGapPad = ancestorItems.length;
    const descendantGapPad = descendantItems.length;
    const chainCellsBefore =
      ancestorItems.reduce((acc, s) => acc + s.text.length, 0) + ancestorGapPad;
    const chainCellsAfter =
      descendantItems.reduce((acc, s) => acc + s.text.length, 0) + descendantGapPad;
    const ownLen = cItem.text.length;
    const isConstrained = ancestorItems.length > 0 || descendantItems.length > 0;
    const chainSpan = chainCellsBefore + ownLen + chainCellsAfter;

    const idealCenterRatio = isConstrained
      ? (chainCellsBefore + ownLen * 0.5) / Math.max(1, chainSpan)
      : customCount > 1
        ? (i + 0.5) / customCount
        : 0.5;
    const idealBiasWeight = isConstrained ? 34 : customCount > 1 ? 18 : 0;

    customMetaById.set(cItem.id, {
      listIndex: i,
      ancestorItems,
      descendantItems,
      chainCellsBefore,
      chainCellsAfter,
      idealCenterRatio,
      idealBiasWeight,
    });
  }

  const customDag = buildWordOrderingDag(customs, []);
  const orderedCustoms = [...customs];
  if (mode % 2 === 0) {
    orderedCustoms.sort((a, b) => {
      const lenDiff = b.text.length - a.text.length;
      if (lenDiff !== 0) return lenDiff;
      return (
        (customMetaById.get(a.id)?.listIndex ?? 0) -
        (customMetaById.get(b.id)?.listIndex ?? 0)
      );
    });
  }
  const topoCustoms = ensureTopologicalWordListOrder(orderedCustoms, customDag);
  const earlyCustoms = topoCustoms.filter((s) => s.text.length >= 4);
  const shortCustoms = topoCustoms.filter((s) => s.text.length < 4);

  // Minute block: place constrained / long modifiers (`twenty`, `a`, `quarter`, etc.) early
  const minuteDag = buildWordOrderingDag(rawMinutes, []);
  const earlyMinuteCandidates = rawMinutes.filter(
    (m) =>
      (minuteDag.directBeforeById.get(m.id)?.size ?? 0) > 0 ||
      (minuteDag.directAfterById.get(m.id)?.size ?? 0) > 0 ||
      m.text.length >= 6,
  );
  if (rng() < 0.5) {
    earlyMinuteCandidates.reverse();
  }
  const earlyMinutes = ensureTopologicalWordListOrder(earlyMinuteCandidates, minuteDag);
  const earlyIds = new Set(earlyMinutes.map((m) => m.id));
  const midMinutes = rawMinutes.filter((m) => !earlyIds.has(m.id));
  shuffleInPlace(midMinutes, rng);

  if (relations.length === 2 && relations[0].id === "to" && relations[1].id === "past") {
    if (rng() < 0.65) {
      relations.reverse();
    }
  } else {
    shuffleInPlace(relations, rng);
    const relOrdered = ensureTopologicalWordListOrder(
      relations,
      buildWordOrderingDag(relations, []),
    );
    relations.splice(0, relations.length, ...relOrdered);
  }

  const orderedItems: WordListItem[] = [];

  if (mode === 0 && earlyCustoms.length > 0) {
    orderedItems.push(...earlyCustoms);
  }

  orderedItems.push(...prefixes);

  if (mode === 1 && earlyCustoms.length > 0) {
    orderedItems.push(...earlyCustoms);
  }

  orderedItems.push(...earlyMinutes, ...midMinutes, ...relations, ...suffixes);

  if (mode === 2 && earlyCustoms.length > 0) {
    orderedItems.push(...earlyCustoms);
  }

  orderedItems.push(...hoursOrdered);

  if (mode === 3 && earlyCustoms.length > 0) {
    orderedItems.push(...earlyCustoms);
  }

  orderedItems.push(...shortCustoms);

  // Deduplicate defensively while ensuring 100% of enabledWords appear once
  const seenIds = new Set<string>();
  const finalOrdered: WordListItem[] = [];
  for (const it of [...orderedItems, ...enabledWords]) {
    if (!seenIds.has(it.id)) {
      seenIds.add(it.id);
      finalOrdered.push(it);
    }
  }

  const indexById = new Map<string, number>();
  finalOrdered.forEach((it, idx) => indexById.set(it.id, idx));
  const idxOf = (id: string): number => indexById.get(id) ?? -1;

  const verticalOrDiagHeavy =
    Math.max(weights.vertical, weights.diagDown) > weights.horizontal;
  const hasSuffixes = suffixes.length > 0;
  const standardSectionFlow =
    Boolean(dag.sectionBeforeCategories.get("prefix")?.has("hour")) &&
    Boolean(dag.sectionBeforeCategories.get("minute")?.has("hour")) &&
    Boolean(dag.sectionBeforeCategories.get("relation")?.has("hour")) &&
    hoursOrdered.length > 0;

  const topLetters =
    prefixes.reduce((s, w) => s + w.text.length, 0) +
    rawMinutes.reduce((s, w) => s + w.text.length, 0) +
    relations.reduce((s, w) => s + w.text.length, 0);
  const bottomLetters =
    hoursOrdered.reduce((s, w) => s + w.text.length, 0) +
    suffixes.reduce((s, w) => s + w.text.length, 0);
  const baseRelUpper = verticalOrDiagHeavy
    ? hasSuffixes
      ? 0.43
      : 0.47
    : hasSuffixes
      ? 0.49
      : 0.55;
  const topShareDelta =
    topLetters / Math.max(1, topLetters + bottomLetters) - 35 / 86;
  const relUpperRatio = Math.max(0.28, Math.min(0.84, baseRelUpper + topShareDelta));

  const specs = finalOrdered.map((it) => wordItemToVocabSpec(it));
  const coDisplayMatrix = buildCoDisplaySameColorMatrix(specs);

  const items: SearchTaskItem[] = finalOrdered.map((item, myIdx) => {
    const spec = specs[myIdx];
    const slotCode = SLOT_CODE[spec.slot];
    const canOverlapSameSlot =
      spec.slot === "hour" || spec.slot === "rel" || spec.slot === "min_mod";
    const charCodes = new Uint8Array(spec.text.length);
    for (let i = 0; i < spec.text.length; i++) {
      charCodes[i] = spec.text.charCodeAt(i);
    }

    const { bitLo, bitHi } = bitPairForTaskIndex(myIdx);
    let coDisplayMaskLo = 0;
    let coDisplayMaskHi = 0;
    for (let otherIdx = 0; otherIdx < finalOrdered.length; otherIdx++) {
      if (otherIdx !== myIdx && coDisplayMatrix[myIdx][otherIdx]) {
        const otherBits = bitPairForTaskIndex(otherIdx);
        coDisplayMaskLo = (coDisplayMaskLo | otherBits.bitLo) >>> 0;
        coDisplayMaskHi = (coDisplayMaskHi | otherBits.bitHi) >>> 0;
      }
    }

    const afterIndices: number[] = [];
    const beforeIndices: number[] = [];
    for (let prevIdx = 0; prevIdx < myIdx; prevIdx++) {
      const prevId = finalOrdered[prevIdx].id;
      if (dag.reachableFrom.get(prevId)?.has(item.id)) {
        afterIndices.push(prevIdx);
      }
      if (dag.reachableFrom.get(item.id)?.has(prevId)) {
        beforeIndices.push(prevIdx);
      }
    }

    let minPosRatio = 0;
    let maxPosRatio = 1.0;

    if (standardSectionFlow) {
      if (item.category === "prefix") {
        const prefixPredCount = prefixes.filter((p) =>
          dag.reachableFrom.get(p.id)?.has(item.id),
        ).length;
        maxPosRatio =
          prefixPredCount === 0
            ? Math.min(relUpperRatio - 0.12, 0.20)
            : Math.min(relUpperRatio - 0.08, 0.30);
      } else if (item.category === "minute") {
        const hasMinuteSucc = rawMinutes.some((m) =>
          dag.reachableFrom.get(item.id)?.has(m.id),
        );
        maxPosRatio = hasMinuteSucc
          ? relUpperRatio - 0.09
          : item.text.length >= 6
            ? relUpperRatio - 0.05
            : relUpperRatio - 0.03;
      } else if (item.category === "relation") {
        maxPosRatio = relUpperRatio;
      } else if (
        item.category === "suffix" &&
        dag.sectionBeforeCategories.get("hour")?.has("suffix")
      ) {
        minPosRatio = 0.72;
      }
    }

    const cMeta = item.category === "custom" ? customMetaById.get(item.id) : undefined;
    const strictCellAfterIndices: number[] = [];
    const strictCellBeforeIndices: number[] = [];
    let unplacedChainCellsBefore = 0;
    let unplacedChainCellsAfter = 0;

    if (cMeta && strictCellCustomLock) {
      for (const pred of cMeta.ancestorItems) {
        const pIdx = idxOf(pred.id);
        if (pIdx >= 0 && pIdx < myIdx) {
          strictCellAfterIndices.push(pIdx);
        } else {
          unplacedChainCellsBefore += pred.text.length + 1;
        }
      }
      for (const succ of cMeta.descendantItems) {
        const sIdx = idxOf(succ.id);
        if (sIdx >= 0 && sIdx < myIdx) {
          strictCellBeforeIndices.push(sIdx);
        } else {
          unplacedChainCellsAfter += succ.text.length + 1;
        }
      }
    }

    return {
      item,
      spec,
      slotCode,
      canOverlapSameSlot,
      charCodes,
      bitLo,
      bitHi,
      coDisplayMaskLo,
      coDisplayMaskHi,
      afterIndices,
      beforeIndices,
      maxPosRatio: Math.max(0.05, Math.min(1.0, maxPosRatio)),
      minPosRatio: Math.max(0, Math.min(0.95, minPosRatio)),
      remMinCellsAfter: 0,
      strictCellAfterIndices,
      strictCellBeforeIndices,
      chainCellsBefore: strictCellCustomLock ? (cMeta?.chainCellsBefore ?? 0) : 0,
      chainCellsAfter: strictCellCustomLock ? (cMeta?.chainCellsAfter ?? 0) : 0,
      unplacedChainCellsBefore,
      unplacedChainCellsAfter,
      idealCenterRatio: cMeta?.idealCenterRatio ?? 0.5,
      idealBiasWeight: cMeta?.idealBiasWeight ?? 0,
    };
  });

  // Backward pass for tight lower-bound cell reservation pruning
  let remExclusive = 0;
  let remHour = 0;
  let remMinMod = 0;
  let remRel = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const minNeededAfter =
      remExclusive +
      Math.max(0, remHour - 7) +
      Math.max(0, remMinMod - 2) +
      Math.max(0, remRel - 1);
    items[i].remMinCellsAfter = minNeededAfter;

    const len = items[i].spec.text.length;
    const slot = items[i].spec.slot;
    if (slot === "hour") remHour += len;
    else if (slot === "min_mod") remMinMod += len;
    else if (slot === "rel") remRel += len;
    else remExclusive += len;
  }

  return items;
}

function fillUnusedGridCells(
  gridChar: Uint8Array,
  width: number,
  height: number,
  seed: number,
): string[] {
  const rng = mulberry32(seed ^ 0x9e3779b9);
  const copy = new Uint8Array(gridChar);
  const total = width * height;

  for (let idx = 0; idx < total; idx++) {
    if (copy[idx] !== 0) continue;
    const col0 = idx % width;
    const leftChar = col0 > 0 ? copy[idx - 1] : 0;
    const rightChar = col0 + 1 < width ? copy[idx + 1] : 0;

    const startOffset = Math.floor(rng() * FILLER_ALPHABET.length);
    let chosen = 74; // 'J'
    for (let k = 0; k < FILLER_ALPHABET.length; k++) {
      const code = FILLER_ALPHABET.charCodeAt((startOffset + k) % FILLER_ALPHABET.length);
      if (leftChar === 73 && (code === 84 || code === 83)) continue;
      if (code === 73 && (rightChar === 84 || rightChar === 83)) continue;
      chosen = code;
      break;
    }
    copy[idx] = chosen;
  }

  const rows: string[] = [];
  for (let r = 0; r < height; r++) {
    let line = "";
    const rowBase = r * width;
    for (let c = 0; c < width; c++) {
      line += String.fromCharCode(copy[rowBase + c]);
    }
    rows.push(line);
  }
  return rows;
}

function attemptSingleSeedSolve(
  width: number,
  height: number,
  fullWordList: readonly WordListItem[],
  enabledWords: readonly WordListItem[],
  sectionOrderRules: readonly SectionOrderRule[],
  dag: WordOrderingDag,
  legacyCustomWordOrder: SolverRequest["customWordOrder"],
  weights: SolutionScoreWeights,
  seed: number,
  maxSteps: number,
): LayoutSolution | null {
  const totalCells = width * height;
  const rng = mulberry32(seed);
  const mode = seed % 4;
  const strictCellCustomLock = Boolean(
    legacyCustomWordOrder && legacyCustomWordOrder.some((it) => it.lockOrderToNext),
  );
  const tasks = buildSearchSchedule(
    enabledWords,
    dag,
    strictCellCustomLock,
    weights,
    rng,
    mode,
  );
  const placementsByLen = getPrecomputedPlacements(width, height);

  const gridChar = new Uint8Array(totalCells);
  const gridSlot = new Uint8Array(totalCells);
  const gridCount = new Uint8Array(totalCells);
  const cellOwnerMaskLo = new Uint32Array(totalCells);
  const cellOwnerMaskHi = new Uint32Array(totalCells);
  const cellAxisExtMaskLo = new Uint32Array(totalCells);
  const cellAxisExtMaskHi = new Uint32Array(totalCells);
  const freePrefix = new Int32Array(totalCells + 1);
  const chosenPlacements: Array<PrecomputedPlacement | null> = new Array(tasks.length).fill(null);

  let usedCells = 0;
  let steps = 0;
  const jitterAmp = 18 + (seed % 5) * 24;
  const maxBranchTry = totalCells <= 100 ? 28 : 22;
  const edgeWeight =
    Math.max(weights.vertical, weights.diagDown) > weights.horizontal ? 1.2 : 3.0;

  function dfs(depth: number): boolean {
    if (depth === tasks.length) {
      return true;
    }
    if (++steps > maxSteps) {
      return false;
    }

    const task = tasks[depth];
    const wordLen = task.charCodes.length;
    const allForLen = placementsByLen.get(wordLen);
    if (!allForLen || allForLen.length === 0) {
      return false;
    }

    let minPos = Math.floor(totalCells * task.minPosRatio);
    for (let i = 0; i < task.afterIndices.length; i++) {
      const prev = chosenPlacements[task.afterIndices[i]];
      if (prev && prev.startPos + 1 > minPos) {
        minPos = prev.startPos + 1;
      }
    }

    let maxPos = Math.min(totalCells - 1, Math.floor(totalCells * task.maxPosRatio));
    for (let i = 0; i < task.beforeIndices.length; i++) {
      const boundPlacement = chosenPlacements[task.beforeIndices[i]];
      if (boundPlacement && boundPlacement.startPos - 1 < maxPos) {
        maxPos = boundPlacement.startPos - 1;
      }
    }

    let minCellAllowed = task.chainCellsBefore;
    for (let i = 0; i < task.strictCellAfterIndices.length; i++) {
      const prev = chosenPlacements[task.strictCellAfterIndices[i]];
      if (prev && prev.maxCellPos + 1 > minCellAllowed) {
        minCellAllowed = prev.maxCellPos + 1;
      }
    }

    let maxCellAllowed = totalCells - 1 - task.chainCellsAfter;
    for (let i = 0; i < task.strictCellBeforeIndices.length; i++) {
      const next = chosenPlacements[task.strictCellBeforeIndices[i]];
      if (next && next.minCellPos - 1 < maxCellAllowed) {
        maxCellAllowed = next.minCellPos - 1;
      }
    }

    if (minPos > maxPos || minCellAllowed > maxCellAllowed) {
      return false;
    }

    const checkFreeChainHeadroom =
      task.unplacedChainCellsBefore > 0 || task.unplacedChainCellsAfter > 0;
    if (checkFreeChainHeadroom) {
      freePrefix[0] = 0;
      for (let idx = 0; idx < totalCells; idx++) {
        freePrefix[idx + 1] = freePrefix[idx] + (gridCount[idx] === 0 ? 1 : 0);
      }
    }

    const freeCellsNow = totalCells - usedCells;
    const coLo = task.coDisplayMaskLo;
    const coHi = task.coDisplayMaskHi;
    const hasCoDisplayPeers = (coLo | coHi) !== 0;
    const scored: Array<{ p: PrecomputedPlacement; score: number }> = [];

    for (let pIdx = 0; pIdx < allForLen.length; pIdx++) {
      const p = allForLen[pIdx];
      if (p.startPos < minPos || p.startPos > maxPos) continue;
      if (p.minCellPos < minCellAllowed || p.maxCellPos > maxCellAllowed) continue;
      if (checkFreeChainHeadroom) {
        if (freePrefix[p.minCellPos] < task.unplacedChainCellsBefore) continue;
        if (
          freePrefix[totalCells] - freePrefix[p.maxCellPos + 1] <
          task.unplacedChainCellsAfter
        ) {
          continue;
        }
      }

      // Fast O(1) check: candidate's own reading-axis extensions (`beforeCell`, `afterCell`)
      // must not touch any cell belonging to an already-placed co-displaying word.
      if (hasCoDisplayPeers) {
        if (
          p.beforeCell >= 0 &&
          ((cellOwnerMaskLo[p.beforeCell] & coLo) !== 0 ||
            (cellOwnerMaskHi[p.beforeCell] & coHi) !== 0)
        ) {
          continue;
        }
        if (
          p.afterCell >= 0 &&
          ((cellOwnerMaskLo[p.afterCell] & coLo) !== 0 ||
            (cellOwnerMaskHi[p.afterCell] & coHi) !== 0)
        ) {
          continue;
        }
      }

      let overlaps = 0;
      let newCells = 0;
      let possible = true;

      for (let cIdx = 0; cIdx < wordLen; cIdx++) {
        const cell = p.cells[cIdx];

        // Symmetric check: candidate cells must not land on any reading-axis extension
        // (or owned cell) of an already-placed co-displaying word.
        if (
          hasCoDisplayPeers &&
          (((cellAxisExtMaskLo[cell] | cellOwnerMaskLo[cell]) & coLo) !== 0 ||
            ((cellAxisExtMaskHi[cell] | cellOwnerMaskHi[cell]) & coHi) !== 0)
        ) {
          possible = false;
          break;
        }

        const existingCount = gridCount[cell];
        if (existingCount === 0) {
          newCells++;
        } else if (
          task.canOverlapSameSlot &&
          gridSlot[cell] === task.slotCode &&
          gridChar[cell] === task.charCodes[cIdx]
        ) {
          overlaps++;
        } else {
          possible = false;
          break;
        }
      }

      if (!possible || overlaps >= wordLen) continue;
      if (freeCellsNow - newCells < task.remMinCellsAfter) continue;

      const rawDirW = weightForDirection(weights, p.direction);
      const dirScore = rawDirW <= 0 ? -240 : rawDirW * 1.25;
      const overlapScore = overlaps * (weights.overlapBonus * 2.4 + 22);

      const earlyPackBias =
        task.spec.category === "prefix"
          ? ((maxPos - p.startPos) / Math.max(1, totalCells)) * 22
          : 0;

      const centerRatio =
        (p.minCellPos + p.maxCellPos) * 0.5 / Math.max(1, totalCells - 1);
      const customOrderBias =
        task.idealBiasWeight > 0
          ? (1 - Math.abs(centerRatio - task.idealCenterRatio)) * task.idealBiasWeight
          : 0;

      const score =
        dirScore +
        overlapScore +
        p.edgeTouches * edgeWeight +
        earlyPackBias +
        customOrderBias +
        rng() * jitterAmp;

      scored.push({ p, score });
    }

    if (scored.length === 0) {
      return false;
    }

    scored.sort((a, b) => b.score - a.score);
    const limit = Math.min(scored.length, maxBranchTry);
    const bitLo = task.bitLo;
    const bitHi = task.bitHi;
    const invBitLo = ~bitLo;
    const invBitHi = ~bitHi;

    for (let i = 0; i < limit; i++) {
      const p = scored[i].p;
      let addedCells = 0;
      for (let k = 0; k < wordLen; k++) {
        const cell = p.cells[k];
        if (gridCount[cell] === 0) {
          gridChar[cell] = task.charCodes[k];
          gridSlot[cell] = task.slotCode;
          addedCells++;
        }
        gridCount[cell]++;
        cellOwnerMaskLo[cell] = (cellOwnerMaskLo[cell] | bitLo) >>> 0;
        cellOwnerMaskHi[cell] = (cellOwnerMaskHi[cell] | bitHi) >>> 0;
      }
      if (p.beforeCell >= 0) {
        cellAxisExtMaskLo[p.beforeCell] =
          (cellAxisExtMaskLo[p.beforeCell] | bitLo) >>> 0;
        cellAxisExtMaskHi[p.beforeCell] =
          (cellAxisExtMaskHi[p.beforeCell] | bitHi) >>> 0;
      }
      if (p.afterCell >= 0) {
        cellAxisExtMaskLo[p.afterCell] = (cellAxisExtMaskLo[p.afterCell] | bitLo) >>> 0;
        cellAxisExtMaskHi[p.afterCell] = (cellAxisExtMaskHi[p.afterCell] | bitHi) >>> 0;
      }

      usedCells += addedCells;
      chosenPlacements[depth] = p;

      if (dfs(depth + 1)) {
        return true;
      }

      chosenPlacements[depth] = null;
      usedCells -= addedCells;
      if (p.beforeCell >= 0) {
        cellAxisExtMaskLo[p.beforeCell] =
          (cellAxisExtMaskLo[p.beforeCell] & invBitLo) >>> 0;
        cellAxisExtMaskHi[p.beforeCell] =
          (cellAxisExtMaskHi[p.beforeCell] & invBitHi) >>> 0;
      }
      if (p.afterCell >= 0) {
        cellAxisExtMaskLo[p.afterCell] =
          (cellAxisExtMaskLo[p.afterCell] & invBitLo) >>> 0;
        cellAxisExtMaskHi[p.afterCell] =
          (cellAxisExtMaskHi[p.afterCell] & invBitHi) >>> 0;
      }
      for (let k = 0; k < wordLen; k++) {
        const cell = p.cells[k];
        cellOwnerMaskLo[cell] = (cellOwnerMaskLo[cell] & invBitLo) >>> 0;
        cellOwnerMaskHi[cell] = (cellOwnerMaskHi[cell] & invBitHi) >>> 0;
        gridCount[cell]--;
        if (gridCount[cell] === 0) {
          gridChar[cell] = 0;
          gridSlot[cell] = 0;
        }
      }
      if (steps > maxSteps) {
        return false;
      }
    }

    return false;
  }

  if (!dfs(0)) {
    return null;
  }

  const rows = fillUnusedGridCells(gridChar, width, height, seed);
  const placedWords: PlacedWord[] = tasks.map((task, idx) => {
    const p = chosenPlacements[idx]!;
    return {
      id: task.spec.id,
      text: task.spec.text,
      category: task.spec.category,
      sectionCategory: task.spec.sectionCategory,
      slot: task.spec.slot,
      hour12: task.spec.hour12,
      row: p.row,
      col: p.col,
      direction: p.direction,
      cells: buildWordCells(p.row, p.col, task.spec.text.length, p.direction),
    };
  });

  const customWords = enabledWords
    .filter((w) => w.category === "custom")
    .map((w) => w.text);
  const includeOclock = enabledWords.some(
    (w) => w.category === "suffix" && w.id === "oclock",
  );

  const candidate: LayoutSolution = {
    id: `solved-${width}x${height}-seed-${seed}`,
    label: "Candidate",
    isPreset: false,
    seed,
    width,
    height,
    rows,
    includeOclock,
    customWords,
    ...(legacyCustomWordOrder
      ? { customWordOrder: legacyCustomWordOrder.map((item) => ({ ...item })) }
      : {}),
    wordList: fullWordList.map((w) => ({ ...w, beforeIds: [...w.beforeIds] })),
    sectionOrderRules: sectionOrderRules.map((r) => ({ ...r })),
    words: placedWords,
    score: computeSolutionScore(placedWords, weights),
  };

  const check = validateLayoutSolution(candidate);
  if (!check.valid) {
    return null;
  }
  return candidate;
}

export interface SolveLayoutBatchResult {
  candidates: LayoutSolution[];
  elapsedMs: number;
  errorMessage: string | null;
}

/**
 * Generates a scored, deduplicated batch of valid 2D word-clock layouts (target 10+ distinct grids).
 * Supports both the unified flat categorized `wordList` (with multi-word `beforeIds` DAG + section rules)
 * and legacy `{ customWords, customWordOrder, includeOclock }` requests.
 */
export function solveLayoutCandidates(request: SolverRequest): SolveLayoutBatchResult {
  const t0 = performance.now();
  const width = Math.max(10, Math.min(16, Math.floor(request.width)));
  const height = Math.max(10, Math.min(16, Math.floor(request.height)));
  const maxWordLen = Math.max(width, height);

  const sectionOrderRules: SectionOrderRule[] = (
    request.sectionOrderRules ?? DEFAULT_SECTION_ORDER_RULES
  ).map((r) => ({ ...r }));

  // Pre-check raw custom word lengths before sanitization truncates > 16-char tokens
  if (request.wordList) {
    for (const rawItem of request.wordList) {
      if (!rawItem.enabled) continue;
      const clean = rawItem.text.trim().toUpperCase().replace(/[^A-Z]/g, "");
      if (clean.length > maxWordLen) {
        return {
          candidates: [],
          elapsedMs: performance.now() - t0,
          errorMessage: `Word "${clean}" (${clean.length} letters) is longer than the ${width}×${height} grid span (${maxWordLen}).`,
        };
      }
    }
  } else {
    const rawSourceList = request.customWordOrder
      ? request.customWordOrder.map((item) => item.text)
      : (request.customWords ?? []);
    for (const raw of rawSourceList) {
      const clean = raw.trim().toUpperCase().replace(/[^A-Z]/g, "");
      if (clean.length > maxWordLen) {
        return {
          candidates: [],
          elapsedMs: performance.now() - t0,
          errorMessage: `Custom word "${clean}" (${clean.length} letters) is longer than the ${width}×${height} grid span (${maxWordLen}).`,
        };
      }
    }
  }

  const normalizedWordList = request.wordList
    ? sanitizeWordListItems(request.wordList, maxWordLen)
    : buildWordListFromLegacyRequest({
        customWords: request.customWords,
        customWordOrder: request.customWordOrder,
        includeOclock: request.includeOclock,
        maxLen: maxWordLen,
      });

  const enabledWords = normalizedWordList.filter(
    (w) => w.enabled && w.text.length > 0,
  );
  if (enabledWords.length === 0) {
    return {
      candidates: [],
      elapsedMs: performance.now() - t0,
      errorMessage: "Enable at least one word in the word list to solve a layout.",
    };
  }
  if (enabledWords.length > 64) {
    return {
      candidates: [],
      elapsedMs: performance.now() - t0,
      errorMessage: `Too many active words (${enabledWords.length} > 64 max). Disable or remove unused words.`,
    };
  }

  const dag = buildWordOrderingDag(enabledWords, sectionOrderRules);
  if (dag.hasCycle) {
    const cycleNames = dag.cycleIds
      .map((id) => dag.itemById.get(id)?.text ?? id)
      .join(" → ");
    return {
      candidates: [],
      elapsedMs: performance.now() - t0,
      errorMessage: `Word ordering rules contain a cycle (${cycleNames}). Remove conflicting Before/After or section rules.`,
    };
  }

  let exclusiveCells = 0;
  let hourCells = 0;
  let minModCells = 0;
  let relCells = 0;
  for (const w of enabledWords) {
    const spec = wordItemToVocabSpec(w);
    if (spec.slot === "hour") hourCells += spec.text.length;
    else if (spec.slot === "min_mod") minModCells += spec.text.length;
    else if (spec.slot === "rel") relCells += spec.text.length;
    else exclusiveCells += spec.text.length;
  }
  const minTotalCellsApprox =
    exclusiveCells +
    Math.max(0, hourCells - 7) +
    Math.max(0, minModCells - 2) +
    Math.max(0, relCells - 1);

  if (minTotalCellsApprox > width * height) {
    return {
      candidates: [],
      elapsedMs: performance.now() - t0,
      errorMessage: `Too many active letters (~${minTotalCellsApprox} minimum cells needed) for a ${width}×${height} (${width * height}-LED) grid. Increase grid size or disable extra words.`,
    };
  }

  const weights = request.weights ?? DEFAULT_SCORE_WEIGHTS;
  const targetCount = Math.max(9, request.targetCandidateCount ?? 11);
  const baseSeed = request.baseSeed ?? 1337;

  const bySignature = new Map<string, LayoutSolution>();

  if (isWordListCompatibleWithDeskPreset(width, height, enabledWords, dag)) {
    const preset = buildDeskClockPresetFromWordList(
      weights,
      normalizedWordList,
      sectionOrderRules,
    );
    if (request.customWordOrder) {
      preset.customWordOrder = request.customWordOrder.map((it) => ({ ...it }));
    }
    const valid = validateLayoutSolution(preset);
    if (valid.valid) {
      bySignature.set(preset.rows.join("|"), preset);
    }
  }

  const maxSeedAttempts = 220;
  const timeBudgetMs = 240;

  for (let attempt = 0; attempt < maxSeedAttempts; attempt++) {
    if (bySignature.size >= targetCount) break;
    if (bySignature.size >= 9 && performance.now() - t0 >= timeBudgetMs) break;

    const seed = (baseSeed + attempt * 7919) >>> 0;
    const maxSteps = attempt < 64 ? 1400 : 3200;
    const solved = attemptSingleSeedSolve(
      width,
      height,
      normalizedWordList,
      enabledWords,
      sectionOrderRules,
      dag,
      request.customWordOrder,
      weights,
      seed,
      maxSteps,
    );
    if (solved) {
      const sig = solved.rows.join("|");
      if (!bySignature.has(sig)) {
        bySignature.set(sig, solved);
      }
    }
  }

  const candidates = Array.from(bySignature.values());
  candidates.sort((a, b) => {
    if (b.score.totalScore !== a.score.totalScore) {
      return b.score.totalScore - a.score.totalScore;
    }
    if (a.isPreset !== b.isPreset) {
      return a.isPreset ? -1 : 1;
    }
    return a.seed - b.seed;
  });

  let genIdx = 1;
  for (const c of candidates) {
    if (!c.isPreset) {
      c.label = `Generated Layout #${genIdx++}`;
    }
  }

  const elapsedMs = performance.now() - t0;
  if (candidates.length === 0) {
    const customNames = enabledWords
      .filter((w) => w.category === "custom")
      .map((w) => w.text);
    return {
      candidates: [],
      elapsedMs,
      errorMessage: `No valid layout found for ${width}×${height} (${enabledWords.length} active words${customNames.length > 0 ? `, custom: [${customNames.join(", ")}]` : ""}). Try increasing grid dimensions or relaxing word ordering constraints.`,
    };
  }

  return {
    candidates,
    elapsedMs,
    errorMessage: null,
  };
}

export function rescoreLayoutCandidates(
  candidates: readonly LayoutSolution[],
  weights: SolutionScoreWeights,
): LayoutSolution[] {
  const updated = candidates.map((c) => ({
    ...c,
    score: computeSolutionScore(c.words, weights),
  }));
  updated.sort((a, b) => {
    if (b.score.totalScore !== a.score.totalScore) {
      return b.score.totalScore - a.score.totalScore;
    }
    if (a.isPreset !== b.isPreset) {
      return a.isPreset ? -1 : 1;
    }
    return a.seed - b.seed;
  });
  return updated;
}
