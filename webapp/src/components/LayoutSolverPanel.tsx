import { useMemo, useState } from "react";
import {
  ALL_WORD_SECTION_CATEGORIES,
  CORE_CANONICAL_WORD_IDS,
  DEFAULT_SCORE_WEIGHTS,
  buildWordOrderingDag,
  canSwapWordListIndices,
  cloneDefaultSectionOrderRules,
  cloneDefaultWordListItems,
  ensureTopologicalWordListOrder,
  findFirstFreeHour12,
  hasDuplicateCustomWordText,
  makeUniqueWordId,
  sanitizeWordText,
  wouldAddingBeforeEdgeCreateCycle,
} from "../solver/vocabulary";
import type {
  LayoutSolution,
  SectionOrderRule,
  SolutionScoreWeights,
  StudioWordSectionCategory,
  WordListItem,
} from "../types/studio";

type WordFilterTab = "all" | "top_time" | "hour" | "suffix" | "custom";

const CATEGORY_LABELS: Record<StudioWordSectionCategory, string> = {
  prefix: "Prefix",
  minute: "Minute",
  relation: "Relation",
  hour: "Hour",
  suffix: "Suffix",
  custom: "Custom",
};

export interface InlineWordTextDraft {
  id: string;
  raw: string;
}

export function resolveDisplayedWordInputText(
  item: Pick<WordListItem, "id" | "text">,
  editingDraft: InlineWordTextDraft | null,
): string {
  return editingDraft && editingDraft.id === item.id ? editingDraft.raw : item.text;
}

export function stepInlineWordTextDraft(options: {
  wordList: readonly WordListItem[];
  itemId: string;
  rawInput: string;
  maxLen: number;
}): {
  draft: InlineWordTextDraft;
  nextWordList: WordListItem[] | null;
  errorMessage: string | null;
} {
  const { wordList, itemId, rawInput, maxLen } = options;
  const cleaned = sanitizeWordText(rawInput, maxLen);
  const draft: InlineWordTextDraft = { id: itemId, raw: cleaned };
  const current = wordList.find((w) => w.id === itemId);
  if (!current || cleaned.length === 0) {
    return { draft, nextWordList: null, errorMessage: null };
  }
  if (
    current.category === "custom" &&
    hasDuplicateCustomWordText(wordList, cleaned, itemId)
  ) {
    return {
      draft,
      nextWordList: null,
      errorMessage: `Custom word "${cleaned}" already exists in the word list.`,
    };
  }
  if (cleaned === current.text) {
    return { draft, nextWordList: null, errorMessage: null };
  }
  return {
    draft,
    nextWordList: wordList.map((w) =>
      w.id === itemId ? { ...w, text: cleaned } : w,
    ),
    errorMessage: null,
  };
}

export function applyWordCategoryChange(
  wordList: readonly WordListItem[],
  sectionOrderRules: readonly SectionOrderRule[],
  id: string,
  nextCat: StudioWordSectionCategory,
): { nextWordList: WordListItem[] | null; errorMessage: string | null } {
  if (CORE_CANONICAL_WORD_IDS.has(id)) {
    return {
      nextWordList: null,
      errorMessage: "Built-in grammar words keep their fixed grammar category.",
    };
  }
  const current = wordList.find((w) => w.id === id);
  if (!current || current.category === nextCat) {
    return { nextWordList: null, errorMessage: null };
  }
  if (
    nextCat === "custom" &&
    hasDuplicateCustomWordText(wordList, current.text, id)
  ) {
    return {
      nextWordList: null,
      errorMessage: `Custom word "${current.text}" already exists in the word list.`,
    };
  }

  let nextHour12: number | undefined;
  if (nextCat === "hour") {
    nextHour12 =
      current.category === "hour" && current.hour12 !== undefined
        ? current.hour12
        : findFirstFreeHour12(wordList, id);
    if (nextHour12 === undefined) {
      return {
        nextWordList: null,
        errorMessage: "All 12 hour slots (H1..H12) are already assigned.",
      };
    }
  }

  const updated = wordList.map((w) => {
    if (w.id !== id) return w;
    const { hour12: _prevHour, ...rest } = w;
    return {
      ...rest,
      ...(nextHour12 !== undefined ? { hour12: nextHour12 } : {}),
      category: nextCat,
    };
  });

  const nextDag = buildWordOrderingDag(updated, sectionOrderRules);
  if (nextDag.hasCycle) {
    // Strip both outgoing and incoming explicit beforeIds touching `id` so no cycle can remain
    const cycleFree = updated.map((w) =>
      w.id === id
        ? { ...w, beforeIds: [] }
        : { ...w, beforeIds: w.beforeIds.filter((b) => b !== id) },
    );
    const cleanDag = buildWordOrderingDag(cycleFree, sectionOrderRules);
    return {
      nextWordList: ensureTopologicalWordListOrder(cycleFree, cleanDag),
      errorMessage: null,
    };
  }
  return {
    nextWordList: ensureTopologicalWordListOrder(updated, nextDag),
    errorMessage: null,
  };
}

export interface LayoutSolverPanelProps {
  width: number;
  height: number;
  wordList: WordListItem[];
  sectionOrderRules: SectionOrderRule[];
  weights: SolutionScoreWeights;
  candidates: LayoutSolution[];
  selectedIndex: number;
  solveElapsedMs: number;
  solverError: string | null;
  onChangeDimensions: (width: number, height: number) => void;
  onChangeWordList: (next: WordListItem[]) => void;
  onChangeSectionOrderRules: (next: SectionOrderRule[]) => void;
  onChangeWeights: (weights: SolutionScoreWeights) => void;
  onSelectCandidateIndex: (idx: number) => void;
  onShuffleSeed: () => void;
}

export function LayoutSolverPanel({
  width,
  height,
  wordList,
  sectionOrderRules,
  weights,
  candidates,
  selectedIndex,
  solveElapsedMs,
  solverError,
  onChangeDimensions,
  onChangeWordList,
  onChangeSectionOrderRules,
  onChangeWeights,
  onSelectCandidateIndex,
  onShuffleSeed,
}: LayoutSolverPanelProps) {
  const [filterTab, setFilterTab] = useState<WordFilterTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [newWordDraft, setNewWordDraft] = useState("");
  const [newWordCategory, setNewWordCategory] =
    useState<StudioWordSectionCategory>("custom");
  const [openBeforePickerId, setOpenBeforePickerId] = useState<string | null>(null);
  const [editingTextDraft, setEditingTextDraft] =
    useState<InlineWordTextDraft | null>(null);
  const [wordInputNotice, setWordInputNotice] = useState<string | null>(null);

  const maxWordLen = Math.max(width, height);
  const active = candidates[selectedIndex] ?? null;
  const presetIndex = candidates.findIndex((c) => c.isPreset);
  const freeHour12 = useMemo(() => findFirstFreeHour12(wordList), [wordList]);
  const effectiveNewWordCategory: StudioWordSectionCategory =
    newWordCategory === "hour" && freeHour12 === undefined
      ? "custom"
      : newWordCategory;

  const dag = useMemo(
    () => buildWordOrderingDag(wordList, sectionOrderRules),
    [wordList, sectionOrderRules],
  );

  const oclockItem = wordList.find((w) => w.id === "oclock");
  const includeOclock = Boolean(oclockItem?.enabled);

  const applyEnabledToggle = (id: string, enabled: boolean) => {
    const updated = wordList.map((w) => (w.id === id ? { ...w, enabled } : w));
    if (!enabled) {
      onChangeWordList(updated);
      return;
    }
    const nextDag = buildWordOrderingDag(updated, sectionOrderRules);
    if (nextDag.hasCycle) {
      const cycleFree = updated.map((w) =>
        w.id === id
          ? { ...w, beforeIds: [] }
          : { ...w, beforeIds: w.beforeIds.filter((b) => b !== id) },
      );
      const cleanDag = buildWordOrderingDag(cycleFree, sectionOrderRules);
      onChangeWordList(ensureTopologicalWordListOrder(cycleFree, cleanDag));
      return;
    }
    onChangeWordList(ensureTopologicalWordListOrder(updated, nextDag));
  };

  const handleToggleIncludeOclock = (include: boolean) => {
    if (oclockItem) {
      applyEnabledToggle("oclock", include);
    } else if (include) {
      const next = [
        ...wordList,
        {
          id: "oclock",
          text: "OCLOCK",
          category: "suffix" as const,
          enabled: true,
          beforeIds: [],
        },
      ];
      onChangeWordList(
        ensureTopologicalWordListOrder(
          next,
          buildWordOrderingDag(next, sectionOrderRules),
        ),
      );
    }
  };

  const handleToggleSectionRule = (ruleId: string) => {
    const nextRules = sectionOrderRules.map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : { ...r },
    );
    onChangeSectionOrderRules(nextRules);
    const nextDag = buildWordOrderingDag(wordList, nextRules);
    if (!nextDag.hasCycle) {
      onChangeWordList(ensureTopologicalWordListOrder(wordList, nextDag));
    }
  };

  const handleToggleWordEnabled = (id: string, enabled: boolean) => {
    applyEnabledToggle(id, enabled);
  };

  const handleEditWordText = (id: string, rawVal: string) => {
    const res = stepInlineWordTextDraft({
      wordList,
      itemId: id,
      rawInput: rawVal,
      maxLen: maxWordLen,
    });
    setEditingTextDraft(res.draft);
    setWordInputNotice(res.errorMessage);
    if (res.nextWordList) {
      onChangeWordList(res.nextWordList);
    }
  };

  const handleBlurWordText = (id: string) => {
    setEditingTextDraft((prev) => (prev?.id === id ? null : prev));
    setWordInputNotice(null);
  };

  const handleChangeWordCategory = (
    id: string,
    nextCat: StudioWordSectionCategory,
  ) => {
    const res = applyWordCategoryChange(wordList, sectionOrderRules, id, nextCat);
    setWordInputNotice(res.errorMessage);
    if (res.nextWordList) {
      onChangeWordList(res.nextWordList);
    }
  };

  const handleToggleExplicitBeforeEdge = (fromId: string, toId: string) => {
    const source = wordList.find((w) => w.id === fromId);
    if (!source) return;
    const exists = source.beforeIds.includes(toId);
    if (exists) {
      onChangeWordList(
        wordList.map((w) =>
          w.id === fromId
            ? { ...w, beforeIds: w.beforeIds.filter((x) => x !== toId) }
            : w,
        ),
      );
      return;
    }
    if (
      wouldAddingBeforeEdgeCreateCycle(
        wordList,
        sectionOrderRules,
        fromId,
        toId,
      )
    ) {
      return;
    }
    const updated = wordList.map((w) =>
      w.id === fromId ? { ...w, beforeIds: [...w.beforeIds, toId] } : w,
    );
    const nextDag = buildWordOrderingDag(updated, sectionOrderRules);
    onChangeWordList(ensureTopologicalWordListOrder(updated, nextDag));
  };

  const handleSwapIndices = (idxA: number, idxB: number) => {
    const check = canSwapWordListIndices(wordList, idxA, idxB, dag);
    if (!check.allowed) return;
    const next = wordList.map((w) => ({ ...w, beforeIds: [...w.beforeIds] }));
    const tmp = next[idxA];
    next[idxA] = next[idxB];
    next[idxB] = tmp;
    onChangeWordList(next);
  };

  const handleRemoveWord = (id: string) => {
    if (openBeforePickerId === id) {
      setOpenBeforePickerId(null);
    }
    if (editingTextDraft?.id === id) {
      setEditingTextDraft(null);
    }
    setWordInputNotice(null);
    onChangeWordList(
      wordList
        .filter((w) => w.id !== id)
        .map((w) => ({
          ...w,
          beforeIds: w.beforeIds.filter((b) => b !== id),
        })),
    );
  };

  const handleAddWord = () => {
    const cleaned = sanitizeWordText(newWordDraft, maxWordLen);
    if (!cleaned) return;
    if (
      effectiveNewWordCategory === "custom" &&
      hasDuplicateCustomWordText(wordList, cleaned)
    ) {
      setWordInputNotice(
        `Custom word "${cleaned}" already exists in the word list.`,
      );
      return;
    }
    if (effectiveNewWordCategory === "hour" && freeHour12 === undefined) {
      setWordInputNotice("All 12 hour slots (H1..H12) are already assigned.");
      return;
    }

    const existingIds = new Set(wordList.map((w) => w.id));
    const id = makeUniqueWordId(cleaned, effectiveNewWordCategory, existingIds);
    const nextHour12 =
      effectiveNewWordCategory === "hour" ? freeHour12 : undefined;

    const newItem: WordListItem = {
      id,
      text: cleaned,
      category: effectiveNewWordCategory,
      ...(nextHour12 !== undefined ? { hour12: nextHour12 } : {}),
      enabled: true,
      beforeIds: [],
    };
    const appended = [...wordList, newItem];
    const nextDag = buildWordOrderingDag(appended, sectionOrderRules);
    onChangeWordList(ensureTopologicalWordListOrder(appended, nextDag));
    setNewWordDraft("");
    setWordInputNotice(null);
  };

  const handleResetDefaults = () => {
    setOpenBeforePickerId(null);
    setEditingTextDraft(null);
    setWordInputNotice(null);
    onChangeSectionOrderRules(cloneDefaultSectionOrderRules());
    onChangeWordList(cloneDefaultWordListItems());
  };

  const updateWeight = (key: keyof SolutionScoreWeights, value: number) => {
    onChangeWeights({
      ...weights,
      [key]: value,
    });
  };

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    const out: Array<{ item: WordListItem; fullIdx: number }> = [];
    wordList.forEach((item, fullIdx) => {
      if (filterTab === "top_time") {
        if (
          item.category !== "prefix" &&
          item.category !== "minute" &&
          item.category !== "relation"
        ) {
          return;
        }
      } else if (filterTab !== "all" && item.category !== filterTab) {
        return;
      }
      if (
        q.length > 0 &&
        !item.text.includes(q) &&
        !item.id.toUpperCase().includes(q)
      ) {
        return;
      }
      out.push({ item, fullIdx });
    });
    return out;
  }, [wordList, filterTab, searchQuery]);

  const enabledTotalCount = wordList.filter((w) => w.enabled).length;
  const topTimeCount = wordList.filter(
    (w) =>
      w.category === "prefix" ||
      w.category === "minute" ||
      w.category === "relation",
  ).length;
  const hourCount = wordList.filter((w) => w.category === "hour").length;
  const suffixCount = wordList.filter((w) => w.category === "suffix").length;
  const customCount = wordList.filter((w) => w.category === "custom").length;

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">2D Layout Solver</span>
          <h2>Grid Size, Categorized Word List &amp; Partial-Order Rules</h2>
        </div>
        <div className="header-actions">
          <span className="metric-chip">
            {width}×{height} ({width * height} / 256 LEDs)
          </span>
          <button
            type="button"
            className="btn-secondary btn-compact"
            onClick={onShuffleSeed}
            title="Run seeded solver batch with a fresh random seed"
          >
            Shuffle Candidates
          </button>
        </div>
      </div>

      {/* Dimensions & Quick O'CLOCK toggle */}
      <div className="form-grid-3">
        <label className="field-block">
          <span className="field-label">Columns (Width: {width})</span>
          <input
            type="range"
            min={10}
            max={16}
            value={width}
            onChange={(e) => onChangeDimensions(Number(e.target.value), height)}
          />
        </label>

        <label className="field-block">
          <span className="field-label">Rows (Height: {height})</span>
          <input
            type="range"
            min={10}
            max={16}
            value={height}
            onChange={(e) => onChangeDimensions(width, Number(e.target.value))}
          />
        </label>

        <div className="field-block checkbox-center">
          <label className="inline-checkbox">
            <input
              type="checkbox"
              checked={includeOclock}
              onChange={(e) => handleToggleIncludeOclock(e.target.checked)}
            />
            <span>Enable &ldquo;OCLOCK&rdquo; suffix</span>
          </label>
          <span className="field-hint">
            Off on 10×10 desk face; ideal on 11×11..16×16
          </span>
        </div>
      </div>

      {/* Section Ordering Rules Bar */}
      <div className="subpanel">
        <div className="subpanel-header" style={{ marginBottom: 6 }}>
          <div>
            <span className="field-label">Section Ordering Rules</span>
            <span className="field-hint" style={{ marginLeft: 8 }}>
              Click any section link to enforce or relax category reading order
            </span>
          </div>
          <button
            type="button"
            className="btn-ghost"
            onClick={handleResetDefaults}
          >
            Reset Default Words &amp; Rules
          </button>
        </div>

        <div className="section-order-bar">
          {sectionOrderRules.map((rule) => (
            <button
              key={rule.id}
              type="button"
              className={`section-rule-chip ${
                rule.enabled ? "section-rule-on" : "section-rule-off"
              }`}
              onClick={() => handleToggleSectionRule(rule.id)}
              title={
                rule.enabled
                  ? `Active: all ${CATEGORY_LABELS[rule.fromCategory]} words precede ${CATEGORY_LABELS[rule.toCategory]} words`
                  : `Disabled: ${CATEGORY_LABELS[rule.fromCategory]} and ${CATEGORY_LABELS[rule.toCategory]} words can interleave`
              }
            >
              <span>{rule.enabled ? "✓" : "○"}</span>
              <span>
                {CATEGORY_LABELS[rule.fromCategory]} →{" "}
                {CATEGORY_LABELS[rule.toCategory]}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Unified Flat Categorized Word List with Before / After DAG */}
      <div className="subpanel">
        <div className="subpanel-header">
          <div>
            <span className="field-label">
              Unified Word List ({enabledTotalCount} active / {wordList.length}{" "}
              total)
            </span>
            <div className="field-hint">
              Edit any word (or translate languages), assign categories, set{" "}
              <strong>Before / After</strong> dependencies, and reorder with ▲/▼
            </div>
          </div>
          <input
            type="text"
            className="word-filter-search"
            value={searchQuery}
            placeholder="Search word..."
            aria-label="Filter word list"
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        {/* Category Filter Tabs */}
        <div className="word-filter-pills" role="tablist" aria-label="Filter words by category">
          <button
            type="button"
            className={`seg-pill-btn ${filterTab === "all" ? "seg-pill-active" : ""}`}
            onClick={() => setFilterTab("all")}
          >
            All ({wordList.length})
          </button>
          <button
            type="button"
            className={`seg-pill-btn ${filterTab === "top_time" ? "seg-pill-active" : ""}`}
            onClick={() => setFilterTab("top_time")}
          >
            Prefix / Min / Rel ({topTimeCount})
          </button>
          <button
            type="button"
            className={`seg-pill-btn ${filterTab === "hour" ? "seg-pill-active" : ""}`}
            onClick={() => setFilterTab("hour")}
          >
            Hours ({hourCount})
          </button>
          <button
            type="button"
            className={`seg-pill-btn ${filterTab === "suffix" ? "seg-pill-active" : ""}`}
            onClick={() => setFilterTab("suffix")}
          >
            Suffix ({suffixCount})
          </button>
          <button
            type="button"
            className={`seg-pill-btn ${filterTab === "custom" ? "seg-pill-active" : ""}`}
            onClick={() => setFilterTab("custom")}
          >
            Custom ({customCount})
          </button>
        </div>

        <div className="unified-word-list-scroll">
          {visibleRows.length === 0 && (
            <div className="muted-note" style={{ padding: "8px 4px" }}>
              No words match this filter.
            </div>
          )}

          {visibleRows.map(({ item, fullIdx }, visIdx) => {
            const prevEntry = visIdx > 0 ? visibleRows[visIdx - 1] : null;
            const nextEntry =
              visIdx + 1 < visibleRows.length ? visibleRows[visIdx + 1] : null;

            const upCheck = prevEntry
              ? canSwapWordListIndices(wordList, prevEntry.fullIdx, fullIdx, dag)
              : { allowed: false, reason: "Already at top of list" };
            const downCheck = nextEntry
              ? canSwapWordListIndices(wordList, fullIdx, nextEntry.fullIdx, dag)
              : { allowed: false, reason: "Already at bottom of list" };

            const explicitBeforeIds = Array.from(
              dag.explicitBeforeById.get(item.id) ?? [],
            );
            const explicitAfterIds = Array.from(
              dag.explicitAfterById.get(item.id) ?? [],
            );
            const isPickerOpen = openBeforePickerId === item.id;
            const isCoreWord = CORE_CANONICAL_WORD_IDS.has(item.id);
            const displayedText = resolveDisplayedWordInputText(
              item,
              editingTextDraft,
            );
            const sectionBeforeCats = item.enabled
              ? Array.from(dag.sectionBeforeCategories.get(item.category) ?? [])
              : [];
            const sectionAfterCats = item.enabled
              ? Array.from(dag.sectionAfterCategories.get(item.category) ?? [])
              : [];

            return (
              <div
                key={item.id}
                className={`unified-word-row word-row-cat-${item.category} ${
                  !item.enabled ? "unified-word-row-disabled" : ""
                }`}
                data-word-id={item.id}
              >
                <div className="unified-word-main">
                  <input
                    type="checkbox"
                    checked={item.enabled}
                    aria-label={`Enable ${item.text}`}
                    title={
                      item.enabled
                        ? `Disable ${item.text} on face`
                        : `Enable ${item.text} on face`
                    }
                    onChange={(e) =>
                      handleToggleWordEnabled(item.id, e.target.checked)
                    }
                  />

                  {isCoreWord ? (
                    <span
                      className={`word-cat-badge word-cat-pill-${item.category}`}
                      title={`Built-in ${CATEGORY_LABELS[item.category]} grammar word (edit text to translate)`}
                    >
                      {CATEGORY_LABELS[item.category]}
                    </span>
                  ) : (
                    <select
                      aria-label={`Category for ${item.text}`}
                      className={`word-cat-select word-cat-pill-${item.category}`}
                      value={item.category}
                      onChange={(e) =>
                        handleChangeWordCategory(
                          item.id,
                          e.target.value as StudioWordSectionCategory,
                        )
                      }
                    >
                      {ALL_WORD_SECTION_CATEGORIES.map((cat) => {
                        const hourFull =
                          cat === "hour" &&
                          item.category !== "hour" &&
                          freeHour12 === undefined;
                        const dupCustom =
                          cat === "custom" &&
                          item.category !== "custom" &&
                          hasDuplicateCustomWordText(wordList, item.text, item.id);
                        return (
                          <option
                            key={cat}
                            value={cat}
                            disabled={hourFull || dupCustom}
                          >
                            {CATEGORY_LABELS[cat]}
                          </option>
                        );
                      })}
                    </select>
                  )}

                  <input
                    type="text"
                    className="word-inline-text-input"
                    aria-label={`Word text for ${item.id}`}
                    value={displayedText}
                    maxLength={maxWordLen}
                    onFocus={() =>
                      setEditingTextDraft({ id: item.id, raw: item.text })
                    }
                    onChange={(e) => handleEditWordText(item.id, e.target.value)}
                    onBlur={() => handleBlurWordText(item.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === "Escape") {
                        e.preventDefault();
                        handleBlurWordText(item.id);
                        e.currentTarget.blur();
                      }
                    }}
                  />

                  <span className="word-meta-tag">
                    {item.text.length}L
                    {item.hour12 !== undefined ? ` • H${item.hour12}` : ""}
                    {isCoreWord && item.text.toLowerCase() !== item.id.replace(/_hr$/, "")
                      ? ` • #${item.id}`
                      : ""}
                  </span>

                  <div className="ordered-word-actions">
                    <button
                      type="button"
                      className="btn-ghost btn-icon-xs"
                      aria-label={`Edit Before dependencies for ${item.text}`}
                      title="Choose which words this word must appear before"
                      onClick={() =>
                        setOpenBeforePickerId(isPickerOpen ? null : item.id)
                      }
                    >
                      {isPickerOpen ? "Done" : "+ Before"}
                    </button>

                    <button
                      type="button"
                      className="btn-ghost btn-icon-xs"
                      disabled={!upCheck.allowed}
                      aria-label={`Move ${item.text} up`}
                      title={
                        upCheck.allowed
                          ? `Move ${item.text} earlier`
                          : (upCheck.reason ?? "Blocked by Before/After rule")
                      }
                      onClick={() => {
                        if (prevEntry) {
                          handleSwapIndices(prevEntry.fullIdx, fullIdx);
                        }
                      }}
                    >
                      ▲
                    </button>

                    <button
                      type="button"
                      className="btn-ghost btn-icon-xs"
                      disabled={!downCheck.allowed}
                      aria-label={`Move ${item.text} down`}
                      title={
                        downCheck.allowed
                          ? `Move ${item.text} later`
                          : (downCheck.reason ?? "Blocked by Before/After rule")
                      }
                      onClick={() => {
                        if (nextEntry) {
                          handleSwapIndices(fullIdx, nextEntry.fullIdx);
                        }
                      }}
                    >
                      ▼
                    </button>

                    {!isCoreWord && (
                      <button
                        type="button"
                        className="btn-ghost btn-icon-xs"
                        aria-label={`Remove ${item.text}`}
                        title={`Remove ${item.text}`}
                        onClick={() => handleRemoveWord(item.id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>

                {/* Before / After Dependency Indicators */}
                {(explicitBeforeIds.length > 0 ||
                  explicitAfterIds.length > 0 ||
                  sectionBeforeCats.length > 0 ||
                  sectionAfterCats.length > 0) && (
                  <div className="word-dag-badges-row">
                    {(explicitBeforeIds.length > 0 ||
                      sectionBeforeCats.length > 0) && (
                      <span className="dag-badge-group">
                        <span className="dag-dir-label">Before:</span>
                        {explicitBeforeIds.map((targetId) => {
                          const targetWord = dag.itemById.get(targetId);
                          return (
                            <button
                              key={targetId}
                              type="button"
                              className="dag-edge-chip dag-chip-before"
                              title={`Click to remove "${item.text} before ${targetWord?.text ?? targetId}"`}
                              onClick={() =>
                                handleToggleExplicitBeforeEdge(item.id, targetId)
                              }
                            >
                              {targetWord?.text ?? targetId} ×
                            </button>
                          );
                        })}
                        {sectionBeforeCats.length > 0 && (
                          <span
                            className="dag-section-hint"
                            title={`Section rules place ${CATEGORY_LABELS[item.category]} before ${sectionBeforeCats.map((c) => CATEGORY_LABELS[c]).join(", ")}`}
                          >
                            §{CATEGORY_LABELS[sectionBeforeCats[0]]}
                            {sectionBeforeCats.length > 1
                              ? `+${sectionBeforeCats.length - 1}`
                              : ""}
                          </span>
                        )}
                      </span>
                    )}

                    {(explicitAfterIds.length > 0 ||
                      sectionAfterCats.length > 0) && (
                      <span className="dag-badge-group">
                        <span className="dag-dir-label">After:</span>
                        {explicitAfterIds.map((srcId) => {
                          const srcWord = dag.itemById.get(srcId);
                          return (
                            <span
                              key={srcId}
                              className="dag-edge-chip dag-chip-after"
                            >
                              {srcWord?.text ?? srcId}
                            </span>
                          );
                        })}
                        {sectionAfterCats.length > 0 && (
                          <span className="dag-section-hint">
                            §
                            {
                              CATEGORY_LABELS[
                                sectionAfterCats[sectionAfterCats.length - 1]
                              ]
                            }
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                )}

                {/* Inline Multi-Word 'Before' Dependency Popover with Cycle Prevention */}
                {isPickerOpen && (
                  <div className="before-picker-box">
                    <div className="field-hint" style={{ marginBottom: 6 }}>
                      Select words that <strong>{item.text}</strong> must appear{" "}
                      <strong>strictly before</strong> (grayed items would create
                      a cycle):
                    </div>
                    <div className="before-picker-grid">
                      {wordList
                        .filter(
                          (cand) =>
                            cand.id !== item.id &&
                            (cand.enabled || item.beforeIds.includes(cand.id)),
                        )
                        .map((cand) => {
                          const isExplicit = item.beforeIds.includes(cand.id);
                          const isViaSection = Boolean(
                            cand.category !== item.category &&
                              dag.sectionBeforeCategories
                                .get(item.category)
                                ?.has(cand.category),
                          );
                          const createsCycle =
                            !isExplicit &&
                            wouldAddingBeforeEdgeCreateCycle(
                              wordList,
                              sectionOrderRules,
                              item.id,
                              cand.id,
                            );

                          return (
                            <button
                              key={cand.id}
                              type="button"
                              disabled={createsCycle}
                              className={`before-target-pill ${
                                isExplicit
                                  ? "before-target-active"
                                  : isViaSection
                                    ? "before-target-section"
                                    : ""
                              }`}
                              title={
                                createsCycle
                                  ? `Cannot require "${item.text}" before "${cand.text}" (creates ordering cycle)`
                                  : isViaSection && !isExplicit
                                    ? `Already ordered via section rule (${CATEGORY_LABELS[item.category]} → ${CATEGORY_LABELS[cand.category]}); click to also pin explicitly`
                                    : `Toggle "${item.text}" before "${cand.text}"`
                              }
                              onClick={() =>
                                handleToggleExplicitBeforeEdge(item.id, cand.id)
                              }
                            >
                              {isExplicit
                                ? "✓ "
                                : isViaSection
                                  ? "§ "
                                  : "+ "}
                              {cand.text}
                              {cand.hour12 !== undefined ? ` (H${cand.hour12})` : ""}
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {wordInputNotice && (
          <div className="alert-banner alert-info" style={{ marginTop: 8, marginBottom: 0 }}>
            {wordInputNotice}
          </div>
        )}

        {/* Add Word Row */}
        <div className="word-add-box" style={{ marginTop: 10 }}>
          <input
            type="text"
            value={newWordDraft}
            maxLength={maxWordLen}
            placeholder="Add A-Z word..."
            aria-label="New word text"
            onChange={(e) => {
              setNewWordDraft(e.target.value.toUpperCase());
              setWordInputNotice(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddWord();
              }
            }}
          />
          <select
            aria-label="New word category"
            value={effectiveNewWordCategory}
            onChange={(e) => {
              setNewWordCategory(e.target.value as StudioWordSectionCategory);
              setWordInputNotice(null);
            }}
          >
            {ALL_WORD_SECTION_CATEGORIES.map((cat) => (
              <option
                key={cat}
                value={cat}
                disabled={cat === "hour" && freeHour12 === undefined}
              >
                {CATEGORY_LABELS[cat]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-secondary btn-compact"
            onClick={handleAddWord}
          >
            + Add Word
          </button>
        </div>
      </div>

      {/* Candidate Cycler & Score Breakdown */}
      {solverError ? (
        <div className="alert-banner alert-error">{solverError}</div>
      ) : (
        active && (
          <div className="cycler-box" style={{ marginBottom: 12 }}>
            <div className="cycler-controls">
              <button
                type="button"
                className="btn-secondary"
                disabled={candidates.length <= 1}
                onClick={() =>
                  onSelectCandidateIndex(
                    (selectedIndex - 1 + candidates.length) % candidates.length,
                  )
                }
              >
                ◀ Prev
              </button>

              <div className="cycler-title">
                <strong>
                  {active.label}{" "}
                  {active.isPreset && (
                    <span className="preset-tag">Pinned Preset</span>
                  )}
                </strong>
                <span className="muted-note">
                  Candidate {selectedIndex + 1} of {candidates.length} • Solved
                  in {solveElapsedMs.toFixed(0)} ms
                </span>
              </div>

              <button
                type="button"
                className="btn-secondary"
                disabled={candidates.length <= 1}
                onClick={() =>
                  onSelectCandidateIndex((selectedIndex + 1) % candidates.length)
                }
              >
                Next ▶
              </button>
            </div>

            {presetIndex >= 0 && presetIndex !== selectedIndex && (
              <div className="preset-jump-row">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => onSelectCandidateIndex(presetIndex)}
                >
                  Jump to Default 10×10 Preset (#{presetIndex + 1})
                </button>
              </div>
            )}

            <div className="score-breakdown-grid">
              <div className="score-tile">
                <span className="score-label">Horizontal</span>
                <strong>{active.score.horizontalCount}</strong>
                <span className="score-sub">× {weights.horizontal}</span>
              </div>
              <div className="score-tile">
                <span className="score-label">Vertical</span>
                <strong>{active.score.verticalCount}</strong>
                <span className="score-sub">× {weights.vertical}</span>
              </div>
              <div className="score-tile">
                <span className="score-label">Diag Down</span>
                <strong>{active.score.diagDownCount}</strong>
                <span className="score-sub">× {weights.diagDown}</span>
              </div>
              <div className="score-tile">
                <span className="score-label">Diag Up</span>
                <strong>{active.score.diagUpCount}</strong>
                <span className="score-sub">× {weights.diagUp}</span>
              </div>
              <div className="score-tile">
                <span className="score-label">Shared Cells</span>
                <strong>{active.score.sharedOverlapCells}</strong>
                <span className="score-sub">× +{weights.overlapBonus}</span>
              </div>
              <div className="score-tile score-tile-total">
                <span className="score-label">Solution Score</span>
                <strong>{active.score.totalScore}</strong>
                <span className="score-sub">Co-display checked</span>
              </div>
            </div>
          </div>
        )
      )}

      {/* Tunable Solution Score Weights */}
      <details className="subpanel" style={{ marginBottom: 0 }}>
        <summary className="field-label" style={{ cursor: "pointer" }}>
          Tunable Direction &amp; Overlap Score Weights
        </summary>

        <div className="subpanel-header" style={{ marginTop: 10 }}>
          <span className="field-hint">
            Adjust direction preferences across generated candidates
          </span>
          <div className="inline-btn-group">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onChangeWeights({ ...DEFAULT_SCORE_WEIGHTS })}
            >
              Horizontal (Default)
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() =>
                onChangeWeights({
                  horizontal: 20,
                  vertical: 120,
                  diagDown: 55,
                  diagUp: 30,
                  overlapBonus: 30,
                })
              }
            >
              Favor Vertical
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() =>
                onChangeWeights({
                  horizontal: 20,
                  vertical: 40,
                  diagDown: 120,
                  diagUp: 100,
                  overlapBonus: 35,
                })
              }
            >
              Favor Diagonal
            </button>
          </div>
        </div>

        <div className="weights-grid">
          <label className="slider-row">
            <span>1. Horizontal L→R</span>
            <strong>{weights.horizontal}</strong>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={weights.horizontal}
              onChange={(e) => updateWeight("horizontal", Number(e.target.value))}
            />
          </label>
          <label className="slider-row">
            <span>2. Vertical Top→Bottom</span>
            <strong>{weights.vertical}</strong>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={weights.vertical}
              onChange={(e) => updateWeight("vertical", Number(e.target.value))}
            />
          </label>
          <label className="slider-row">
            <span>3. Diagonal Down L→R</span>
            <strong>{weights.diagDown}</strong>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={weights.diagDown}
              onChange={(e) => updateWeight("diagDown", Number(e.target.value))}
            />
          </label>
          <label className="slider-row">
            <span>4. Diagonal Up L→R</span>
            <strong>{weights.diagUp}</strong>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={weights.diagUp}
              onChange={(e) => updateWeight("diagUp", Number(e.target.value))}
            />
          </label>
          <label className="slider-row">
            <span>Portmanteau Overlap Bonus</span>
            <strong>+{weights.overlapBonus}</strong>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={weights.overlapBonus}
              onChange={(e) =>
                updateWeight("overlapBonus", Number(e.target.value))
              }
            />
          </label>
        </div>
      </details>
    </section>
  );
}
