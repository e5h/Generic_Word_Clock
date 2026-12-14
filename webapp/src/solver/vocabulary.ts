import type { TimeDisplayMode } from "../types/clockHost";
import type {
  CustomWordOrderItem,
  GridCoord,
  LayoutSolution,
  PlacedWord,
  SectionOrderRule,
  SolutionScoreBreakdown,
  SolutionScoreWeights,
  StudioWordSectionCategory,
  WordCategory,
  WordDirection,
  WordGrammarSlot,
  WordListItem,
} from "../types/studio";

export interface VocabWordSpec {
  id: string;
  text: string;
  category: WordCategory;
  sectionCategory?: StudioWordSectionCategory;
  slot: WordGrammarSlot;
  hour12?: number;
}

export const ALL_WORD_SECTION_CATEGORIES: readonly StudioWordSectionCategory[] = [
  "prefix",
  "minute",
  "relation",
  "hour",
  "suffix",
  "custom",
];

export const DEFAULT_SCORE_WEIGHTS: SolutionScoreWeights = {
  horizontal: 100,
  vertical: 65,
  diagDown: 35,
  diagUp: 15,
  overlapBonus: 25,
};

export const DEFAULT_CUSTOM_WORDS: readonly string[] = ["MY", "HAPPY", "BDAY"];

export const DEFAULT_CUSTOM_WORD_ITEMS: readonly CustomWordOrderItem[] = [
  { text: "MY", lockOrderToNext: true },
  { text: "HAPPY", lockOrderToNext: true },
  { text: "BDAY", lockOrderToNext: false },
];

export const DEFAULT_SECTION_ORDER_RULES: readonly SectionOrderRule[] = [
  {
    id: "prefix->minute",
    fromCategory: "prefix",
    toCategory: "minute",
    enabled: true,
  },
  {
    id: "minute->relation",
    fromCategory: "minute",
    toCategory: "relation",
    enabled: true,
  },
  {
    id: "relation->hour",
    fromCategory: "relation",
    toCategory: "hour",
    enabled: true,
  },
  {
    id: "hour->suffix",
    fromCategory: "hour",
    toCategory: "suffix",
    enabled: true,
  },
];

export const PREFIX_VOCAB_SPECS: readonly VocabWordSpec[] = [
  { id: "it", text: "IT", category: "prefix", sectionCategory: "prefix", slot: "it" },
  { id: "is", text: "IS", category: "prefix", sectionCategory: "prefix", slot: "is" },
  { id: "a", text: "A", category: "prefix", sectionCategory: "minute", slot: "article" },
  {
    id: "twenty",
    text: "TWENTY",
    category: "prefix",
    sectionCategory: "minute",
    slot: "twenty_mod",
  },
  { id: "half", text: "HALF", category: "prefix", sectionCategory: "minute", slot: "min_mod" },
  { id: "five", text: "FIVE", category: "prefix", sectionCategory: "minute", slot: "min_mod" },
  { id: "ten", text: "TEN", category: "prefix", sectionCategory: "minute", slot: "min_mod" },
  {
    id: "quarter",
    text: "QUARTER",
    category: "prefix",
    sectionCategory: "minute",
    slot: "min_mod",
  },
  { id: "to", text: "TO", category: "prefix", sectionCategory: "relation", slot: "rel" },
  { id: "past", text: "PAST", category: "prefix", sectionCategory: "relation", slot: "rel" },
];

export const HOUR_VOCAB_SPECS: readonly VocabWordSpec[] = [
  { id: "one", text: "ONE", category: "hour", sectionCategory: "hour", slot: "hour", hour12: 1 },
  { id: "two", text: "TWO", category: "hour", sectionCategory: "hour", slot: "hour", hour12: 2 },
  {
    id: "three",
    text: "THREE",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 3,
  },
  { id: "four", text: "FOUR", category: "hour", sectionCategory: "hour", slot: "hour", hour12: 4 },
  {
    id: "five_hr",
    text: "FIVE",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 5,
  },
  { id: "six", text: "SIX", category: "hour", sectionCategory: "hour", slot: "hour", hour12: 6 },
  {
    id: "seven",
    text: "SEVEN",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 7,
  },
  {
    id: "eight",
    text: "EIGHT",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 8,
  },
  { id: "nine", text: "NINE", category: "hour", sectionCategory: "hour", slot: "hour", hour12: 9 },
  {
    id: "ten_hr",
    text: "TEN",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 10,
  },
  {
    id: "eleven",
    text: "ELEVEN",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 11,
  },
  {
    id: "twelve",
    text: "TWELVE",
    category: "hour",
    sectionCategory: "hour",
    slot: "hour",
    hour12: 12,
  },
];

export const OCLOCK_VOCAB_SPEC: VocabWordSpec = {
  id: "oclock",
  text: "OCLOCK",
  category: "suffix",
  sectionCategory: "suffix",
  slot: "suffix",
};

export const ALL_HOUR12_NUMBERS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
];

export const CORE_CANONICAL_WORD_IDS: ReadonlySet<string> = new Set<string>([
  ...PREFIX_VOCAB_SPECS.map((s) => s.id),
  ...HOUR_VOCAB_SPECS.map((s) => s.id),
  OCLOCK_VOCAB_SPEC.id,
]);

export function findFirstFreeHour12(
  items: readonly WordListItem[],
  excludeId?: string,
): number | undefined {
  return ALL_HOUR12_NUMBERS.find(
    (h) =>
      !items.some(
        (w) => w.id !== excludeId && w.category === "hour" && w.hour12 === h,
      ),
  );
}

export function hasDuplicateCustomWordText(
  items: readonly WordListItem[],
  cleanText: string,
  excludeId?: string,
): boolean {
  const upper = cleanText.trim().toUpperCase();
  if (upper.length === 0) return false;
  return items.some(
    (w) => w.id !== excludeId && w.category === "custom" && w.text === upper,
  );
}

/**
 * Default unified flat word list containing all 22 core English time words, optional `OCLOCK`,
 * and `MY`, `HAPPY`, `BDAY` with multi-word partial-order `beforeIds` (`MY -> BDAY`, `HAPPY -> BDAY`).
 */
export const DEFAULT_WORD_LIST_ITEMS: readonly WordListItem[] = [
  { id: "it", text: "IT", category: "prefix", enabled: true, beforeIds: ["is"] },
  {
    id: "is",
    text: "IS",
    category: "prefix",
    enabled: true,
    beforeIds: ["a", "twenty", "half", "five", "ten", "quarter"],
  },
  { id: "a", text: "A", category: "minute", enabled: true, beforeIds: ["quarter"] },
  { id: "twenty", text: "TWENTY", category: "minute", enabled: true, beforeIds: ["five"] },
  { id: "half", text: "HALF", category: "minute", enabled: true, beforeIds: [] },
  { id: "five", text: "FIVE", category: "minute", enabled: true, beforeIds: [] },
  { id: "ten", text: "TEN", category: "minute", enabled: true, beforeIds: [] },
  { id: "quarter", text: "QUARTER", category: "minute", enabled: true, beforeIds: [] },
  { id: "to", text: "TO", category: "relation", enabled: true, beforeIds: [] },
  { id: "past", text: "PAST", category: "relation", enabled: true, beforeIds: [] },
  { id: "one", text: "ONE", category: "hour", hour12: 1, enabled: true, beforeIds: [] },
  { id: "two", text: "TWO", category: "hour", hour12: 2, enabled: true, beforeIds: [] },
  { id: "three", text: "THREE", category: "hour", hour12: 3, enabled: true, beforeIds: [] },
  { id: "four", text: "FOUR", category: "hour", hour12: 4, enabled: true, beforeIds: [] },
  { id: "five_hr", text: "FIVE", category: "hour", hour12: 5, enabled: true, beforeIds: [] },
  { id: "six", text: "SIX", category: "hour", hour12: 6, enabled: true, beforeIds: [] },
  { id: "seven", text: "SEVEN", category: "hour", hour12: 7, enabled: true, beforeIds: [] },
  { id: "eight", text: "EIGHT", category: "hour", hour12: 8, enabled: true, beforeIds: [] },
  { id: "nine", text: "NINE", category: "hour", hour12: 9, enabled: true, beforeIds: [] },
  { id: "ten_hr", text: "TEN", category: "hour", hour12: 10, enabled: true, beforeIds: [] },
  { id: "eleven", text: "ELEVEN", category: "hour", hour12: 11, enabled: true, beforeIds: [] },
  { id: "twelve", text: "TWELVE", category: "hour", hour12: 12, enabled: true, beforeIds: [] },
  { id: "oclock", text: "OCLOCK", category: "suffix", enabled: false, beforeIds: [] },
  { id: "my", text: "MY", category: "custom", enabled: true, beforeIds: ["bday"] },
  { id: "happy", text: "HAPPY", category: "custom", enabled: true, beforeIds: ["bday"] },
  { id: "bday", text: "BDAY", category: "custom", enabled: true, beforeIds: [] },
];

export function cloneDefaultWordListItems(): WordListItem[] {
  return DEFAULT_WORD_LIST_ITEMS.map((item) => ({
    ...item,
    beforeIds: [...item.beforeIds],
  }));
}

export function cloneDefaultSectionOrderRules(): SectionOrderRule[] {
  return DEFAULT_SECTION_ORDER_RULES.map((rule) => ({ ...rule }));
}

export function toLuauWordCategory(
  category: StudioWordSectionCategory | WordCategory,
): WordCategory {
  switch (category) {
    case "prefix":
    case "minute":
    case "relation":
      return "prefix";
    case "hour":
      return "hour";
    case "suffix":
      return "suffix";
    case "custom":
      return "custom";
  }
}

export function deriveWordGrammarSlot(
  item: Pick<WordListItem, "id" | "category">,
): WordGrammarSlot {
  if (item.category === "hour") return "hour";
  if (item.category === "suffix") return "suffix";
  if (item.category === "custom") return "custom";

  switch (item.id) {
    case "it":
      return "it";
    case "is":
      return "is";
    case "a":
      return "article";
    case "twenty":
      return "twenty_mod";
    case "half":
    case "five":
    case "ten":
    case "quarter":
      return item.category === "minute" ? "min_mod" : "it";
    case "to":
    case "past":
      return item.category === "relation" ? "rel" : "it";
    default:
      // User-added top-zone words stay non-overlapping conservatively.
      return "twenty_mod";
  }
}

export function wordItemToVocabSpec(item: WordListItem): VocabWordSpec {
  return {
    id: item.id,
    text: item.text,
    category: toLuauWordCategory(item.category),
    sectionCategory: item.category,
    slot: deriveWordGrammarSlot(item),
    ...(item.category === "hour" && item.hour12 !== undefined ? { hour12: item.hour12 } : {}),
  };
}

/** Exact 12 5-minute buckets matching `MOD_WORDS` / `phraseRebuild` in `luau/clock.luau`. */
export const BUCKET_PREFIX_MODS: ReadonlyArray<readonly string[]> = [
  [],
  ["five", "past"],
  ["ten", "past"],
  ["a", "quarter", "past"],
  ["twenty", "past"],
  ["twenty", "five", "past"],
  ["half", "past"],
  ["twenty", "five", "to"],
  ["twenty", "to"],
  ["a", "quarter", "to"],
  ["ten", "to"],
  ["five", "to"],
];

const STANDARD_TOP_PHRASE_IDS = new Set<string>(
  PREFIX_VOCAB_SPECS.map((s) => s.id),
);

const STANDARD_TOP_CO_DISPLAY_PAIRS: ReadonlySet<string> = (() => {
  const pairs = new Set<string>();
  for (let bucket = 0; bucket < BUCKET_PREFIX_MODS.length; bucket++) {
    const activeIds = ["it", "is", ...BUCKET_PREFIX_MODS[bucket]];
    for (let i = 0; i < activeIds.length; i++) {
      for (let j = i + 1; j < activeIds.length; j++) {
        const a = activeIds[i];
        const b = activeIds[j];
        if (a !== b) {
          pairs.add(`${a}::${b}`);
          pairs.add(`${b}::${a}`);
        }
      }
    }
  }
  return pairs;
})();

/**
 * Returns `true` when `wordA` and `wordB` can light simultaneously in the same color zone:
 * 1. Top phrase color zone (`prefix | minute | relation`): co-appear in at least one 5-minute bucket
 *    (`["it", "is", ...BUCKET_PREFIX_MODS[b]]`), or either word is a non-standard top-zone addition.
 * 2. Hour/Suffix color zone: one is `hour` and the other is `suffix` (both use `hourColor` at `bucket === 0`),
 *    or both are `suffix`. (Two distinct `hour` words never co-display.)
 * 3. Custom/Birthday overlay zone: both are `custom` (all active custom words light together on a birthday).
 */
export function canWordsCoDisplayInSameColor(
  wordA: {
    id: string;
    category: WordCategory | StudioWordSectionCategory;
    sectionCategory?: StudioWordSectionCategory;
  },
  wordB: {
    id: string;
    category: WordCategory | StudioWordSectionCategory;
    sectionCategory?: StudioWordSectionCategory;
  },
): boolean {
  if (wordA === wordB || wordA.id === wordB.id) {
    return false;
  }
  const zoneA = toLuauWordCategory(wordA.sectionCategory ?? wordA.category);
  const zoneB = toLuauWordCategory(wordB.sectionCategory ?? wordB.category);

  if (zoneA === "prefix" && zoneB === "prefix") {
    const idA = wordA.id.toLowerCase();
    const idB = wordB.id.toLowerCase();
    if (STANDARD_TOP_PHRASE_IDS.has(idA) && STANDARD_TOP_PHRASE_IDS.has(idB)) {
      return STANDARD_TOP_CO_DISPLAY_PAIRS.has(`${idA}::${idB}`);
    }
    return true;
  }

  if (
    (zoneA === "hour" && zoneB === "suffix") ||
    (zoneA === "suffix" && zoneB === "hour") ||
    (zoneA === "suffix" && zoneB === "suffix")
  ) {
    return true;
  }

  if (zoneA === "custom" && zoneB === "custom") {
    return true;
  }

  return false;
}

export function buildCoDisplaySameColorMatrix(
  words: ReadonlyArray<{
    id: string;
    category: WordCategory | StudioWordSectionCategory;
    sectionCategory?: StudioWordSectionCategory;
  }>,
): boolean[][] {
  const n = words.length;
  const matrix: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const co = canWordsCoDisplayInSameColor(words[i], words[j]);
      matrix[i][j] = co;
      matrix[j][i] = co;
    }
  }
  return matrix;
}

/**
 * Returns `true` when `wordA` and `wordB` touch immediately along either word's reading axis:
 * - Any `(rA ± dRA, cA ± dCA)` of `wordA` lands on a cell of `wordB`, OR
 * - Any `(rB ± dRB, cB ± dCB)` of `wordB` lands on a cell of `wordA`.
 */
export function arePlacedWordsInlineAxisAdjacent(
  wordA: Pick<PlacedWord, "direction" | "cells">,
  wordB: Pick<PlacedWord, "direction" | "cells">,
): boolean {
  const deltaA = directionStepDelta(wordA.direction);
  const deltaB = directionStepDelta(wordB.direction);

  for (let i = 0; i < wordA.cells.length; i++) {
    const rA = wordA.cells[i].row;
    const cA = wordA.cells[i].col;
    const prevRA = rA - deltaA.dRow;
    const prevCA = cA - deltaA.dCol;
    const nextRA = rA + deltaA.dRow;
    const nextCA = cA + deltaA.dCol;

    for (let j = 0; j < wordB.cells.length; j++) {
      const rB = wordB.cells[j].row;
      const cB = wordB.cells[j].col;
      if (
        (prevRA === rB && prevCA === cB) ||
        (nextRA === rB && nextCA === cB) ||
        (rA === rB && cA === cB)
      ) {
        return true;
      }
    }
  }

  for (let j = 0; j < wordB.cells.length; j++) {
    const rB = wordB.cells[j].row;
    const cB = wordB.cells[j].col;
    const prevRB = rB - deltaB.dRow;
    const prevCB = cB - deltaB.dCol;
    const nextRB = rB + deltaB.dRow;
    const nextCB = cB + deltaB.dCol;

    for (let i = 0; i < wordA.cells.length; i++) {
      const rA = wordA.cells[i].row;
      const cA = wordA.cells[i].col;
      if ((prevRB === rA && prevCB === cA) || (nextRB === rA && nextCB === cA)) {
        return true;
      }
    }
  }

  return false;
}

export interface WordOrderingDag {
  itemById: Map<string, WordListItem>;
  explicitBeforeById: Map<string, Set<string>>;
  explicitAfterById: Map<string, Set<string>>;
  sectionBeforeCategories: Map<StudioWordSectionCategory, Set<StudioWordSectionCategory>>;
  sectionAfterCategories: Map<StudioWordSectionCategory, Set<StudioWordSectionCategory>>;
  /** Direct edges (`explicit ∪ section`) over the given items. */
  directBeforeById: Map<string, Set<string>>;
  directAfterById: Map<string, Set<string>>;
  /** Full transitive reachability `u ->+ v`. */
  reachableFrom: Map<string, Set<string>>;
  reachableTo: Map<string, Set<string>>;
  hasCycle: boolean;
  cycleIds: string[];
}

export function buildWordOrderingDag(
  items: readonly WordListItem[],
  sectionRules: readonly SectionOrderRule[] = DEFAULT_SECTION_ORDER_RULES,
): WordOrderingDag {
  const itemById = new Map<string, WordListItem>();
  for (const it of items) {
    itemById.set(it.id, it);
  }

  // 1. Transitive closure over enabled section ordering rules so empty intermediate sections never break the chain
  const sectionBeforeCategories = new Map<
    StudioWordSectionCategory,
    Set<StudioWordSectionCategory>
  >();
  const sectionAfterCategories = new Map<
    StudioWordSectionCategory,
    Set<StudioWordSectionCategory>
  >();
  for (const cat of ALL_WORD_SECTION_CATEGORIES) {
    sectionBeforeCategories.set(cat, new Set());
    sectionAfterCategories.set(cat, new Set());
  }
  for (const rule of sectionRules) {
    if (rule.enabled && rule.fromCategory !== rule.toCategory) {
      sectionBeforeCategories.get(rule.fromCategory)?.add(rule.toCategory);
    }
  }
  for (const mid of ALL_WORD_SECTION_CATEGORIES) {
    for (const src of ALL_WORD_SECTION_CATEGORIES) {
      if (!sectionBeforeCategories.get(src)?.has(mid)) continue;
      for (const dst of ALL_WORD_SECTION_CATEGORIES) {
        if (sectionBeforeCategories.get(mid)?.has(dst)) {
          sectionBeforeCategories.get(src)?.add(dst);
        }
      }
    }
  }
  for (const [src, targets] of sectionBeforeCategories.entries()) {
    for (const dst of targets) {
      sectionAfterCategories.get(dst)?.add(src);
    }
  }

  // 2. Direct edges (explicit + section) over enabled items only so UI, solver, and validator share the exact same DAG
  const activeItems = items.filter((it) => it.enabled);
  const activeIds = new Set<string>(activeItems.map((it) => it.id));

  const explicitBeforeById = new Map<string, Set<string>>();
  const explicitAfterById = new Map<string, Set<string>>();
  const directBeforeById = new Map<string, Set<string>>();
  const directAfterById = new Map<string, Set<string>>();

  for (const it of items) {
    explicitBeforeById.set(it.id, new Set());
    explicitAfterById.set(it.id, new Set());
    directBeforeById.set(it.id, new Set());
    directAfterById.set(it.id, new Set());
  }

  for (const u of activeItems) {
    for (const targetId of u.beforeIds) {
      if (!activeIds.has(targetId) || targetId === u.id) continue;
      explicitBeforeById.get(u.id)!.add(targetId);
      explicitAfterById.get(targetId)!.add(u.id);
      directBeforeById.get(u.id)!.add(targetId);
      directAfterById.get(targetId)!.add(u.id);
    }
  }

  for (let i = 0; i < activeItems.length; i++) {
    const u = activeItems[i];
    const laterCats = sectionBeforeCategories.get(u.category);
    if (!laterCats || laterCats.size === 0) continue;
    for (let j = 0; j < activeItems.length; j++) {
      if (i === j) continue;
      const v = activeItems[j];
      if (u.category !== v.category && laterCats.has(v.category)) {
        directBeforeById.get(u.id)!.add(v.id);
        directAfterById.get(v.id)!.add(u.id);
      }
    }
  }

  // 3. Full transitive closure over enabled items
  const reachableFrom = new Map<string, Set<string>>();
  const reachableTo = new Map<string, Set<string>>();
  for (const it of items) {
    reachableFrom.set(it.id, new Set());
    reachableTo.set(it.id, new Set());
  }

  for (const start of activeItems) {
    const visited = reachableFrom.get(start.id)!;
    const queue = Array.from(directBeforeById.get(start.id) ?? []);
    for (const nxt of queue) {
      visited.add(nxt);
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++];
      for (const nxt of directBeforeById.get(curr) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    for (const target of visited) {
      reachableTo.get(target)?.add(start.id);
    }
  }

  const cycleIds: string[] = [];
  for (const it of activeItems) {
    if (reachableFrom.get(it.id)?.has(it.id)) {
      cycleIds.push(it.id);
    }
  }

  return {
    itemById,
    explicitBeforeById,
    explicitAfterById,
    sectionBeforeCategories,
    sectionAfterCategories,
    directBeforeById,
    directAfterById,
    reachableFrom,
    reachableTo,
    hasCycle: cycleIds.length > 0,
    cycleIds,
  };
}

/**
 * Checks whether adding an explicit `fromId -> toId` (`fromId` before `toId`) edge would introduce a cycle.
 */
export function wouldAddingBeforeEdgeCreateCycle(
  items: readonly WordListItem[],
  sectionRules: readonly SectionOrderRule[],
  fromId: string,
  toId: string,
): boolean {
  if (fromId === toId) {
    return true;
  }
  const dag = buildWordOrderingDag(items, sectionRules);
  if (dag.hasCycle) {
    return true;
  }
  return Boolean(dag.reachableFrom.get(toId)?.has(fromId));
}

/**
 * Checks whether swapping `items[idxA]` and `items[idxB]` (`idxA !== idxB`) in the flat list
 * respects every active DAG ordering dependency (`explicit ∪ section`).
 */
export function canSwapWordListIndices(
  items: readonly WordListItem[],
  idxA: number,
  idxB: number,
  dag: WordOrderingDag,
): { allowed: boolean; reason: string | null } {
  const lo = Math.min(idxA, idxB);
  const hi = Math.max(idxA, idxB);
  if (lo < 0 || hi >= items.length || lo === hi) {
    return { allowed: false, reason: "Out of bounds" };
  }

  const itemLo = items[lo];
  const itemHi = items[hi];

  // Moving itemLo down past itemlo+1..itemHi and moving itemHi up past itemLo..itemHi-1:
  for (let k = lo + 1; k <= hi; k++) {
    const mid = items[k];
    if (dag.reachableFrom.get(itemLo.id)?.has(mid.id)) {
      return {
        allowed: false,
        reason: `"${itemLo.text}" must appear before "${mid.text}"`,
      };
    }
  }
  for (let k = lo; k < hi; k++) {
    const mid = items[k];
    if (dag.reachableFrom.get(mid.id)?.has(itemHi.id)) {
      return {
        allowed: false,
        reason: `"${mid.text}" must appear before "${itemHi.text}"`,
      };
    }
  }

  return { allowed: true, reason: null };
}

/**
 * Produces a stable topological ordering that keeps the exact input list order whenever it is already
 * topologically valid (preserving unconstrained sibling orders like `MY, HAPPY` vs `HAPPY, MY`).
 */
export function ensureTopologicalWordListOrder(
  items: readonly WordListItem[],
  dag: WordOrderingDag,
): WordListItem[] {
  if (dag.hasCycle || items.length <= 1) {
    return items.map((it) => ({ ...it, beforeIds: [...it.beforeIds] }));
  }

  const origIndex = new Map<string, number>();
  const inDegree = new Map<string, number>();
  items.forEach((it, idx) => {
    origIndex.set(it.id, idx);
    inDegree.set(it.id, dag.directAfterById.get(it.id)?.size ?? 0);
  });

  const ready: string[] = [];
  for (const it of items) {
    if ((inDegree.get(it.id) ?? 0) === 0) {
      ready.push(it.id);
    }
  }

  const result: WordListItem[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (origIndex.get(a) ?? 0) - (origIndex.get(b) ?? 0));
    const pickId = ready.shift()!;
    const item = dag.itemById.get(pickId)!;
    result.push({ ...item, beforeIds: [...item.beforeIds] });

    for (const succId of dag.directBeforeById.get(pickId) ?? []) {
      const nextDeg = (inDegree.get(succId) ?? 1) - 1;
      inDegree.set(succId, nextDeg);
      if (nextDeg === 0) {
        ready.push(succId);
      }
    }
  }

  return result.length === items.length
    ? result
    : items.map((it) => ({ ...it, beforeIds: [...it.beforeIds] }));
}

export function sanitizeWordText(raw: string, maxLen = 16): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, maxLen);
}

export function makeUniqueWordId(
  rawText: string,
  category: StudioWordSectionCategory,
  existingIds: ReadonlySet<string>,
): string {
  const baseSlug =
    rawText
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || category;
  if (!existingIds.has(baseSlug)) {
    return baseSlug;
  }
  const withCat = `${baseSlug}_${category}`;
  if (!existingIds.has(withCat)) {
    return withCat;
  }
  let suffix = 2;
  while (existingIds.has(`${baseSlug}_${suffix}`)) {
    suffix++;
  }
  return `${baseSlug}_${suffix}`;
}

export function sanitizeWordListItems(
  rawItems: readonly WordListItem[],
  maxLen = 16,
): WordListItem[] {
  const seenIds = new Set<string>();
  const seenCustomTexts = new Set<string>();
  const usedHour12 = new Set<number>();
  const prelim: WordListItem[] = [];

  // Pre- identify enabled custom texts so an earlier disabled duplicate never shadows a later enabled custom word.
  const enabledCustomTexts = new Set<string>();
  for (const raw of rawItems) {
    const cat = ALL_WORD_SECTION_CATEGORIES.includes(raw.category)
      ? raw.category
      : "custom";
    if (cat === "custom" && raw.enabled) {
      const cleanText = sanitizeWordText(raw.text, maxLen);
      if (cleanText.length > 0) {
        enabledCustomTexts.add(cleanText);
      }
    }
  }

  for (const raw of rawItems) {
    const cleanText = sanitizeWordText(raw.text, maxLen);
    if (cleanText.length === 0) continue;
    const category: StudioWordSectionCategory = ALL_WORD_SECTION_CATEGORIES.includes(
      raw.category,
    )
      ? raw.category
      : "custom";

    if (category === "custom") {
      if (seenCustomTexts.has(cleanText)) {
        continue;
      }
      if (!raw.enabled && enabledCustomTexts.has(cleanText)) {
        continue;
      }
      seenCustomTexts.add(cleanText);
    }

    let resolvedHour12: number | undefined;
    if (category === "hour") {
      const candidateHour =
        typeof raw.hour12 === "number" &&
        raw.hour12 >= 1 &&
        raw.hour12 <= 12 &&
        !usedHour12.has(Math.floor(raw.hour12))
          ? Math.floor(raw.hour12)
          : ALL_HOUR12_NUMBERS.find((h) => !usedHour12.has(h));
      if (candidateHour === undefined) {
        continue;
      }
      resolvedHour12 = candidateHour;
      usedHour12.add(candidateHour);
    }

    const rawId = raw.id.trim().toLowerCase();
    const id =
      rawId.length > 0 && !seenIds.has(rawId)
        ? rawId
        : makeUniqueWordId(cleanText, category, seenIds);
    seenIds.add(id);
    prelim.push({
      id,
      text: cleanText,
      category,
      ...(resolvedHour12 !== undefined ? { hour12: resolvedHour12 } : {}),
      enabled: Boolean(raw.enabled),
      beforeIds: Array.isArray(raw.beforeIds) ? [...raw.beforeIds] : [],
    });
  }

  return prelim.map((it) => ({
    ...it,
    beforeIds: Array.from(
      new Set(
        it.beforeIds
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t !== it.id && seenIds.has(t)),
      ),
    ),
  }));
}

/**
 * Converts legacy `{ customWords, customWordOrder, includeOclock }` solver requests
 * into the unified flat `WordListItem[]` representation.
 */
export function buildWordListFromLegacyRequest(options: {
  customWords?: readonly string[];
  customWordOrder?: readonly CustomWordOrderItem[];
  includeOclock?: boolean;
  maxLen?: number;
}): WordListItem[] {
  const maxLen = options.maxLen ?? 16;
  const baseTimeItems = DEFAULT_WORD_LIST_ITEMS.filter(
    (it) => it.category !== "custom",
  ).map((it) => ({
    ...it,
    enabled: it.id === "oclock" ? Boolean(options.includeOclock) : true,
    beforeIds: [...it.beforeIds],
  }));

  const seenIds = new Set<string>(baseTimeItems.map((it) => it.id));
  const hasExplicitChain = options.customWordOrder !== undefined;
  const customOrder = coerceCustomWordOrderItems(
    options.customWords ?? [],
    options.customWordOrder,
    maxLen,
  );

  const customItems: WordListItem[] = customOrder.map((entry) => {
    const id = makeUniqueWordId(entry.text, "custom", seenIds);
    seenIds.add(id);
    return {
      id,
      text: entry.text,
      category: "custom",
      enabled: true,
      beforeIds: [],
    };
  });

  if (hasExplicitChain) {
    for (let i = 0; i < customOrder.length - 1; i++) {
      if (customOrder[i].lockOrderToNext) {
        customItems[i].beforeIds.push(customItems[i + 1].id);
      }
    }
  } else {
    // When legacy callers pass default ["MY", "HAPPY", "BDAY"] without explicit chain locks,
    // apply the default partial-order edges `my -> bday` and `happy -> bday`.
    const bdayItem = customItems.find((c) => c.text === "BDAY");
    if (bdayItem) {
      for (const c of customItems) {
        if (c.text === "MY" || c.text === "HAPPY") {
          c.beforeIds.push(bdayItem.id);
        }
      }
    }
  }

  return [...baseTimeItems, ...customItems];
}

/**
 * Computes 5-minute phrase bucket (`0..11`) and display 12-hour (`1..12`),
 * matching `phraseComputeBucket` in `luau/clock.luau` 1:1 across both `"floor"` and `"nearest"` modes.
 */
export function computePhraseBucket(
  hour24: number,
  min: number,
  sec = 0,
  mode: TimeDisplayMode = "floor",
): { bucket: number; hour12: number } {
  const safeHour = ((Math.floor(hour24) % 24) + 24) % 24;
  const secInHour =
    Math.min(59, Math.max(0, Math.floor(min))) * 60 +
    Math.min(59, Math.max(0, Math.floor(sec)));
  const offset = mode === "nearest" ? 150 : 0;
  const step = Math.min(12, Math.max(0, Math.floor((secInHour + offset) / 300)));
  const bucket = step % 12;
  const adjHour = step >= 7 ? (safeHour + 1) % 24 : safeHour;
  const rem = adjHour % 12;
  const hour12 = rem === 0 ? 12 : rem;
  return { bucket, hour12 };
}

/**
 * Computes floored 5-minute phrase bucket (`0..11`) and display 12-hour (`1..12`),
 * matching `phraseComputeBucket(..., "floor")` in `luau/clock.luau` 1:1 with zero rounding.
 */
export function computeFlooredPhraseBucket(
  hour24: number,
  min: number,
): { bucket: number; hour12: number } {
  return computePhraseBucket(hour24, min, 0, "floor");
}

export const DESK_CLOCK_ROWS: readonly string[] = [
  "ITUISJAXMY",
  "TWENTYHALF",
  "HAPPYHFIVE",
  "TENQUARTER",
  "TOPASTBDAY",
  "ONEFOURTWO",
  "FIVESIXTEN",
  "THREESEVEN",
  "TWELVEIGHT",
  "NINELEVENJ",
];

export function directionStepDelta(direction: WordDirection): { dRow: number; dCol: number } {
  switch (direction) {
    case "horizontal":
      return { dRow: 0, dCol: 1 };
    case "vertical":
      return { dRow: 1, dCol: 0 };
    case "diag_down":
      return { dRow: 1, dCol: 1 };
    case "diag_up":
      return { dRow: -1, dCol: 1 };
  }
}

export function buildWordCells(
  row: number,
  col: number,
  length: number,
  direction: WordDirection,
): GridCoord[] {
  const { dRow, dCol } = directionStepDelta(direction);
  const cells: GridCoord[] = [];
  for (let i = 0; i < length; i++) {
    cells.push({ row: row + i * dRow, col: col + i * dCol });
  }
  return cells;
}

export function sanitizeCustomWords(rawWords: readonly string[], maxLen = 16): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of rawWords) {
    const token = sanitizeWordText(raw, maxLen);
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      cleaned.push(token);
      if (cleaned.length >= 16) {
        break;
      }
    }
  }
  return cleaned;
}

export function sanitizeCustomWordOrderItems(
  rawItems: readonly CustomWordOrderItem[],
  maxLen = 16,
): CustomWordOrderItem[] {
  const seen = new Set<string>();
  const cleaned: CustomWordOrderItem[] = [];
  for (const item of rawItems) {
    const token = sanitizeWordText(item.text, maxLen);
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      cleaned.push({
        text: token,
        lockOrderToNext: Boolean(item.lockOrderToNext),
      });
      if (cleaned.length >= 16) {
        break;
      }
    } else if (cleaned.length > 0 && !item.lockOrderToNext) {
      cleaned[cleaned.length - 1].lockOrderToNext = false;
    }
  }
  if (cleaned.length > 0) {
    cleaned[cleaned.length - 1].lockOrderToNext = false;
  }
  return cleaned;
}

export function coerceCustomWordOrderItems(
  customWords: readonly string[],
  customWordOrder?: readonly CustomWordOrderItem[],
  maxLen = 16,
): CustomWordOrderItem[] {
  if (customWordOrder !== undefined) {
    return sanitizeCustomWordOrderItems(customWordOrder, maxLen);
  }
  return sanitizeCustomWords(customWords, maxLen).map((text) => ({
    text,
    lockOrderToNext: false,
  }));
}

export function canWordsShareMatchingCell(slotA: WordGrammarSlot, slotB: WordGrammarSlot): boolean {
  if (slotA !== slotB) return false;
  return slotA === "hour" || slotA === "rel" || slotA === "min_mod";
}

export function computeSolutionScore(
  words: readonly PlacedWord[],
  weights: SolutionScoreWeights,
): SolutionScoreBreakdown {
  let horizontalCount = 0;
  let verticalCount = 0;
  let diagDownCount = 0;
  let diagUpCount = 0;
  const cellUsage = new Map<string, number>();

  for (const w of words) {
    switch (w.direction) {
      case "horizontal":
        horizontalCount++;
        break;
      case "vertical":
        verticalCount++;
        break;
      case "diag_down":
        diagDownCount++;
        break;
      case "diag_up":
        diagUpCount++;
        break;
    }
    for (const cell of w.cells) {
      const key = `${cell.row}:${cell.col}`;
      cellUsage.set(key, (cellUsage.get(key) ?? 0) + 1);
    }
  }

  let sharedOverlapCells = 0;
  for (const count of cellUsage.values()) {
    if (count > 1) {
      sharedOverlapCells += count - 1;
    }
  }

  const directionScore =
    horizontalCount * weights.horizontal +
    verticalCount * weights.vertical +
    diagDownCount * weights.diagDown +
    diagUpCount * weights.diagUp;
  const overlapScore = sharedOverlapCells * weights.overlapBonus;

  return {
    horizontalCount,
    verticalCount,
    diagDownCount,
    diagUpCount,
    sharedOverlapCells,
    directionScore,
    overlapScore,
    totalScore: directionScore + overlapScore,
  };
}

function makeHorizontalDeskWord(
  spec: VocabWordSpec,
  row: number,
  col: number,
): PlacedWord {
  return {
    id: spec.id,
    text: spec.text,
    category: spec.category,
    sectionCategory: spec.sectionCategory,
    slot: spec.slot,
    hour12: spec.hour12,
    row,
    col,
    direction: "horizontal",
    cells: buildWordCells(row, col, spec.text.length, "horizontal"),
  };
}

const DESK_TIME_COORDS: Readonly<Record<string, { row: number; col: number }>> = {
  it: { row: 1, col: 1 },
  is: { row: 1, col: 4 },
  a: { row: 1, col: 7 },
  twenty: { row: 2, col: 1 },
  half: { row: 2, col: 7 },
  five: { row: 3, col: 7 },
  ten: { row: 4, col: 1 },
  quarter: { row: 4, col: 4 },
  to: { row: 5, col: 1 },
  past: { row: 5, col: 3 },
  one: { row: 6, col: 1 },
  two: { row: 6, col: 8 },
  three: { row: 8, col: 1 },
  four: { row: 6, col: 4 },
  five_hr: { row: 7, col: 1 },
  six: { row: 7, col: 5 },
  seven: { row: 8, col: 6 },
  eight: { row: 9, col: 6 },
  nine: { row: 10, col: 1 },
  ten_hr: { row: 7, col: 8 },
  eleven: { row: 10, col: 4 },
  twelve: { row: 9, col: 1 },
};

const DESK_CUSTOM_COORDS: Readonly<Record<string, { row: number; col: number }>> = {
  MY: { row: 1, col: 9 },
  HAPPY: { row: 3, col: 1 },
  BDAY: { row: 5, col: 7 },
};

export function isWordListCompatibleWithDeskPreset(
  width: number,
  height: number,
  enabledWords: readonly WordListItem[],
  dag: WordOrderingDag,
): boolean {
  if (width !== 10 || height !== 10 || dag.hasCycle) {
    return false;
  }

  const requiredTimeSpecs = [...PREFIX_VOCAB_SPECS, ...HOUR_VOCAB_SPECS];
  const enabledTime = enabledWords.filter((w) => w.category !== "custom");
  if (enabledTime.length !== requiredTimeSpecs.length) {
    return false;
  }

  const coordById = new Map<string, { row: number; col: number; len: number; category: StudioWordSectionCategory }>();
  for (const spec of requiredTimeSpecs) {
    const match = enabledTime.find((w) => w.id === spec.id);
    if (
      !match ||
      match.text !== spec.text ||
      toLuauWordCategory(match.category) !== spec.category ||
      match.hour12 !== spec.hour12
    ) {
      return false;
    }
    const coord = DESK_TIME_COORDS[spec.id];
    if (!coord) return false;
    coordById.set(match.id, {
      row: coord.row,
      col: coord.col,
      len: match.text.length,
      category: match.category,
    });
  }

  const enabledCustom = enabledWords.filter((w) => w.category === "custom");
  const seenCustomTexts = new Set<string>();
  for (const cw of enabledCustom) {
    if (
      !Object.prototype.hasOwnProperty.call(DESK_CUSTOM_COORDS, cw.text) ||
      seenCustomTexts.has(cw.text)
    ) {
      return false;
    }
    seenCustomTexts.add(cw.text);
    const coord = DESK_CUSTOM_COORDS[cw.text];
    coordById.set(cw.id, {
      row: coord.row,
      col: coord.col,
      len: cw.text.length,
      category: "custom",
    });
  }

  for (const u of enabledWords) {
    const posU = coordById.get(u.id);
    if (!posU) return false;
    const startU = (posU.row - 1) * 10 + (posU.col - 1);
    const maxCellU = startU + posU.len - 1;

    for (const vId of dag.directBeforeById.get(u.id) ?? []) {
      const posV = coordById.get(vId);
      if (!posV) continue;
      const startV = (posV.row - 1) * 10 + (posV.col - 1);
      if (!(startU < startV)) {
        return false;
      }
      if (maxCellU >= 100) {
        return false;
      }
    }
  }

  return true;
}

export function isCompatibleWithDeskPreset(
  width: number,
  height: number,
  includeOclock: boolean,
  customWords: readonly string[],
  customWordOrder?: readonly CustomWordOrderItem[],
): boolean {
  const wordList = buildWordListFromLegacyRequest({
    customWords,
    customWordOrder,
    includeOclock,
  });
  const enabledWords = wordList.filter((w) => w.enabled);
  const dag = buildWordOrderingDag(enabledWords, DEFAULT_SECTION_ORDER_RULES);
  return isWordListCompatibleWithDeskPreset(width, height, enabledWords, dag);
}

export function buildDeskClockPresetFromWordList(
  weights: SolutionScoreWeights,
  wordList: readonly WordListItem[],
  sectionOrderRules: readonly SectionOrderRule[] = DEFAULT_SECTION_ORDER_RULES,
): LayoutSolution {
  const enabledCustom = wordList.filter(
    (w) =>
      w.enabled &&
      w.category === "custom" &&
      Object.prototype.hasOwnProperty.call(DESK_CUSTOM_COORDS, w.text),
  );
  const customWords = enabledCustom.map((w) => w.text);

  const words: PlacedWord[] = [];
  for (const spec of [...PREFIX_VOCAB_SPECS, ...HOUR_VOCAB_SPECS]) {
    const coord = DESK_TIME_COORDS[spec.id];
    words.push(makeHorizontalDeskWord(spec, coord.row, coord.col));
  }
  for (const cw of enabledCustom) {
    const coord = DESK_CUSTOM_COORDS[cw.text];
    words.push(
      makeHorizontalDeskWord(
        {
          id: cw.id,
          text: cw.text,
          category: "custom",
          sectionCategory: "custom",
          slot: "custom",
        },
        coord.row,
        coord.col,
      ),
    );
  }

  return {
    id: `preset-default-10x10-clock-${customWords.join("-") || "none"}`,
    label: "Default 10×10 Clock Preset",
    isPreset: true,
    seed: 0,
    width: 10,
    height: 10,
    rows: [...DESK_CLOCK_ROWS],
    includeOclock: false,
    customWords,
    wordList: wordList.map((w) => ({ ...w, beforeIds: [...w.beforeIds] })),
    sectionOrderRules: sectionOrderRules.map((r) => ({ ...r })),
    words,
    score: computeSolutionScore(words, weights),
  };
}

export function buildDeskClockPresetSolution(
  weightsOrCustomWords: SolutionScoreWeights | readonly string[] = DEFAULT_SCORE_WEIGHTS,
  requestedCustomWords: readonly string[] = DEFAULT_CUSTOM_WORDS,
  customWordOrder?: readonly CustomWordOrderItem[],
): LayoutSolution {
  const weights: SolutionScoreWeights = Array.isArray(weightsOrCustomWords)
    ? DEFAULT_SCORE_WEIGHTS
    : (weightsOrCustomWords as SolutionScoreWeights);
  const rawCustomList: readonly string[] = Array.isArray(weightsOrCustomWords)
    ? weightsOrCustomWords
    : requestedCustomWords;

  const normalizedOrder = customWordOrder
    ? sanitizeCustomWordOrderItems(customWordOrder, 10).filter((item) =>
        Object.prototype.hasOwnProperty.call(DESK_CUSTOM_COORDS, item.text),
      )
    : undefined;
  if (normalizedOrder && normalizedOrder.length > 0) {
    normalizedOrder[normalizedOrder.length - 1].lockOrderToNext = false;
  }

  const filteredCustoms = normalizedOrder
    ? normalizedOrder.map((item) => item.text)
    : sanitizeCustomWords(rawCustomList, 10).filter((w) =>
        Object.prototype.hasOwnProperty.call(DESK_CUSTOM_COORDS, w),
      );

  const wordList = buildWordListFromLegacyRequest({
    customWords: filteredCustoms,
    customWordOrder: normalizedOrder,
    includeOclock: false,
    maxLen: 10,
  });

  const solution = buildDeskClockPresetFromWordList(
    weights,
    wordList,
    DEFAULT_SECTION_ORDER_RULES,
  );
  if (normalizedOrder) {
    solution.customWordOrder = normalizedOrder;
  }
  return solution;
}
