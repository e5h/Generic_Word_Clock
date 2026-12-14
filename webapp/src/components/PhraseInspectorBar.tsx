import { useContext, useMemo } from "react";
import { StudioRuntimeContext } from "../simulator/StudioRuntimeContext";
import {
  BUCKET_PREFIX_MODS,
  PREFIX_VOCAB_SPECS,
  computePhraseBucket,
  toLuauWordCategory,
} from "../solver/vocabulary";
import type { TimeDisplayMode } from "../types/clockHost";
import type { GridWiringMap, LayoutSolution, PlacedWord } from "../types/studio";
import { mapCellsToPixels } from "../wiring/wiring";

export interface PhraseInspectorBarProps {
  layout: LayoutSolution;
  wiringMap: GridWiringMap;
  hour24: number;
  minute5: number;
  overlayCustomWords: boolean;
  highlightedWordId: string | null;
  timeDisplayMode?: TimeDisplayMode;
  onChangeTime: (hour24: number, minute5: number) => void;
  onToggleOverlayCustomWords: (enabled: boolean) => void;
  onSelectWordId: (wordId: string | null) => void;
}

export function computePhraseWordIds(
  layout: LayoutSolution,
  hour24: number,
  minute5: number,
  overlayCustomWords: boolean,
  sec = 0,
  mode: TimeDisplayMode = "floor",
): PlacedWord[] {
  const { bucket, hour12 } = computePhraseBucket(hour24, minute5, sec, mode);

  const prefixById = new Map<string, PlacedWord>();
  const extraTopWords: PlacedWord[] = [];
  const hourByNum = new Map<number, PlacedWord>();
  let oclockWord: PlacedWord | undefined;
  const extraSuffixWords: PlacedWord[] = [];
  const customWords: PlacedWord[] = [];
  const standardTopIds = new Set(PREFIX_VOCAB_SPECS.map((s) => s.id));

  for (const w of layout.words) {
    const luauCat = toLuauWordCategory(w.sectionCategory ?? w.category);
    if (luauCat === "prefix") {
      prefixById.set(w.id, w);
      if (!standardTopIds.has(w.id)) {
        extraTopWords.push(w);
      }
    } else if (luauCat === "hour" && w.hour12 !== undefined) {
      hourByNum.set(w.hour12, w);
    } else if (luauCat === "suffix") {
      if (w.id === "oclock") oclockWord = w;
      else extraSuffixWords.push(w);
    } else if (luauCat === "custom") {
      customWords.push(w);
    }
  }

  const compareReadingOrder = (a: PlacedWord, b: PlacedWord): number => {
    const posDiff = a.row * layout.width + a.col - (b.row * layout.width + b.col);
    return posDiff !== 0 ? posDiff : a.id.localeCompare(b.id);
  };
  extraTopWords.sort(compareReadingOrder);
  extraSuffixWords.sort(compareReadingOrder);

  const ordered: PlacedWord[] = [];
  const pushIf = (w: PlacedWord | undefined) => {
    if (w) ordered.push(w);
  };

  pushIf(prefixById.get("it"));
  pushIf(prefixById.get("is"));
  for (const modId of BUCKET_PREFIX_MODS[bucket] ?? []) {
    pushIf(prefixById.get(modId));
  }
  ordered.push(...extraTopWords);
  pushIf(hourByNum.get(hour12));
  if (bucket === 0) {
    if (layout.includeOclock || oclockWord) {
      pushIf(oclockWord);
    }
    ordered.push(...extraSuffixWords);
  }
  if (overlayCustomWords) {
    ordered.push(...customWords);
  }

  return ordered;
}

export function PhraseInspectorBar({
  layout,
  wiringMap,
  hour24,
  minute5,
  overlayCustomWords,
  highlightedWordId,
  timeDisplayMode,
  onChangeTime,
  onToggleOverlayCustomWords,
  onSelectWordId,
}: PhraseInspectorBarProps) {
  const runtime = useContext(StudioRuntimeContext);
  const effectiveTimeDisplayMode: TimeDisplayMode =
    timeDisplayMode ?? runtime?.settings?.timeDisplayMode ?? "floor";

  const activeWords = useMemo(
    () =>
      computePhraseWordIds(
        layout,
        hour24,
        minute5,
        overlayCustomWords,
        0,
        effectiveTimeDisplayMode,
      ),
    [layout, hour24, minute5, overlayCustomWords, effectiveTimeDisplayMode],
  );

  const totalSteps = 12 * 12; // 12 hours x 12 5-min steps
  const stepValue = (hour24 % 12) * 12 + Math.floor(minute5 / 5);
  const formattedTime = `${String(hour24 % 12 === 0 ? 12 : hour24 % 12).padStart(
    2,
    "0",
  )}:${String(minute5).padStart(2, "0")}`;

  return (
    <div className="phrase-inspector">
      <div className="phrase-scrubber-row">
        <span className="field-label">2D Phrase &amp; Pixel Inspector ({formattedTime})</span>
        <input
          type="range"
          min={0}
          max={totalSteps - 1}
          value={stepValue}
          onChange={(e) => {
            const v = Number(e.target.value);
            const h = Math.floor(v / 12);
            const m = (v % 12) * 5;
            onChangeTime(h, m);
          }}
        />
        {layout.customWords.length > 0 && (
          <label className="inline-checkbox">
            <input
              type="checkbox"
              checked={overlayCustomWords}
              onChange={(e) => onToggleOverlayCustomWords(e.target.checked)}
            />
            <span>Overlay B-Day</span>
          </label>
        )}
      </div>

      <div className="phrase-tokens-row">
        {activeWords.map((w) => {
          const pixels = mapCellsToPixels(wiringMap, w.cells);
          const isSelected = highlightedWordId === w.id;
          return (
            <button
              key={w.id}
              type="button"
              className={`phrase-token-btn token-${w.category} ${
                isSelected ? "token-selected" : ""
              }`}
              onMouseEnter={() => onSelectWordId(w.id)}
              onMouseLeave={() => onSelectWordId(null)}
              title={`R${w.row}C${w.col} (${w.direction}) • LEDs [${pixels.join(", ")}]`}
            >
              <strong>{w.text}</strong>
              <span>
                R{w.row}C{w.col} • [{pixels.join(",")}]
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
