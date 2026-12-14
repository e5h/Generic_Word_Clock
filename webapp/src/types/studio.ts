import type { ReactNode } from "react";

export type WiringTopology = "serpentine" | "progressive";
export type WiringAxis = "column" | "row";
export type WiringOrigin = "bottom_right" | "bottom_left" | "top_left" | "top_right";

export interface WiringConfig {
  topology: WiringTopology;
  axis: WiringAxis;
  origin: WiringOrigin;
}

export interface GridCoord {
  /** 1-based row index (`1 .. height`), matching `luau/layout.luau`. */
  row: number;
  /** 1-based column index (`1 .. width`), matching `luau/layout.luau`. */
  col: number;
}

export interface WiringStepSegment {
  fromPixel: number;
  toPixel: number;
  from: GridCoord;
  to: GridCoord;
  kind: "run" | "serpentine_turn" | "progressive_flyback";
}

export interface GridWiringMap {
  width: number;
  height: number;
  ledCount: number;
  wiring: WiringConfig;
  /** 0-indexed `[row0][col0]` -> 0-based LED pixel index (`0 .. ledCount - 1`). */
  gridToPixel0: number[][];
  /** 0-indexed `[pixelIndex]` -> 1-based `{ row, col }`. */
  pixelToGrid: GridCoord[];
  /** Ordered segments from pixel `0` to `ledCount - 1`. */
  segments: WiringStepSegment[];
}

export type WordCategory = "prefix" | "hour" | "suffix" | "custom";

export type StudioWordSectionCategory =
  | "prefix"
  | "minute"
  | "relation"
  | "hour"
  | "suffix"
  | "custom";

export type WordDirection = "horizontal" | "vertical" | "diag_down" | "diag_up";

export type WordGrammarSlot =
  | "it"
  | "is"
  | "article"
  | "twenty_mod"
  | "min_mod"
  | "rel"
  | "hour"
  | "suffix"
  | "custom";

export interface WordListItem {
  /** Canonical ID (`"it"`, `"is"`, `"a"`, `"twenty"`, `"five"`, `"one"`..`"twelve"`, `"oclock"`, `"my"`, `"happy"`, `"bday"`, etc.). */
  id: string;
  /** Editable uppercase `A..Z` grid text. */
  text: string;
  /** Category controlling pill color, co-display rules, and section ordering. */
  category: StudioWordSectionCategory;
  /** `1 .. 12` when `category === "hour"`. */
  hour12?: number;
  /** Whether this word is active on the clock face. */
  enabled: boolean;
  /** Explicit per-word DAG edges: IDs of words that MUST appear strictly after this word (`this -> targetId`). */
  beforeIds: string[];
}

export interface SectionOrderRule {
  id: string;
  fromCategory: StudioWordSectionCategory;
  toCategory: StudioWordSectionCategory;
  enabled: boolean;
}

export interface PlacedWord {
  /** Key in `layout.luau` (`"it"`, `"quarter"`, `"one"`, `"five_hr"`, `"oclock"`, `"happy"`, etc.). */
  id: string;
  /** Uppercase grid text (`"IT"`, `"QUARTER"`, `"ELEVEN"`, `"HAPPY"`, etc.). */
  text: string;
  category: WordCategory;
  sectionCategory?: StudioWordSectionCategory;
  slot: WordGrammarSlot;
  /** `1 .. 12` when `category === "hour"`. */
  hour12?: number;
  /** 1-based starting row (`1 .. height`). */
  row: number;
  /** 1-based starting column (`1 .. width`). */
  col: number;
  direction: WordDirection;
  /** 1-based coordinates for each character of `text`. */
  cells: GridCoord[];
}

export interface SolutionScoreWeights {
  horizontal: number;
  vertical: number;
  diagDown: number;
  diagUp: number;
  overlapBonus: number;
}

export interface SolutionScoreBreakdown {
  horizontalCount: number;
  verticalCount: number;
  diagDownCount: number;
  diagUpCount: number;
  sharedOverlapCells: number;
  directionScore: number;
  overlapScore: number;
  totalScore: number;
}

export interface CustomWordOrderItem {
  text: string;
  /**
   * When true, every cell of this word MUST precede every cell of the next custom word
   * in reading order (`maxCellReadingIndex(word[i]) < minCellReadingIndex(word[i + 1])`).
   */
  lockOrderToNext: boolean;
}

export interface SolverRequest {
  width: number;
  height: number;
  /** Unified flat categorized word list with per-word `beforeIds` DAG edges. */
  wordList?: readonly WordListItem[];
  /** Section-level ordering rules (`prefix -> minute -> relation -> hour -> suffix`). */
  sectionOrderRules?: readonly SectionOrderRule[];
  /** Legacy custom words list (used when `wordList` is omitted). */
  customWords?: readonly string[];
  /** Legacy pairwise reading-order chain locks (used when `wordList` is omitted). */
  customWordOrder?: readonly CustomWordOrderItem[];
  /** Legacy `OCLOCK` toggle (used when `wordList` is omitted). */
  includeOclock?: boolean;
  weights: SolutionScoreWeights;
  targetCandidateCount?: number;
  baseSeed?: number;
}

export interface LayoutSolution {
  id: string;
  label: string;
  isPreset: boolean;
  seed: number;
  width: number;
  height: number;
  /** `height` uppercase row strings, each of exact length `width`. */
  rows: string[];
  includeOclock: boolean;
  /** Uppercase custom words in user declaration order. */
  customWords: string[];
  /** Ordered custom words with active chain-lock constraints, when applicable. */
  customWordOrder?: CustomWordOrderItem[];
  /** Active unified flat word list snapshot used to solve/validate this layout, when present. */
  wordList?: WordListItem[];
  /** Active section ordering rules used to solve/validate this layout, when present. */
  sectionOrderRules?: SectionOrderRule[];
  words: PlacedWord[];
  score: SolutionScoreBreakdown;
}

export interface LuauBundle {
  layoutLuau: string;
  settingsSchemaLuau: string;
  clockLuau: string;
  layoutBytes: number;
  settingsSchemaBytes: number;
  clockBytes: number;
  totalBytes: number;
  withinLimit64KiB: boolean;
}

export type BuiltinFontId = "secrets_stencil" | "wc_wunderbach" | "custom";

export interface StencilFontChoice {
  id: BuiltinFontId;
  /** OpenSCAD `ARG_font` family name (`"Secrets Stencil"`, `"WC Wunderbach BTA"`, or uploaded family). */
  familyName: string;
  /** Mounted virtual file name (`"Secrets-Stencil.ttf"`, `"WC_Wunderbach.otf"`, or uploaded `.ttf`/`.otf`). */
  fileName: string;
  /** Relative static URL for built-in font files (`./assets/fonts/...`). */
  assetUrl?: string;
  /** Raw font bytes when the user uploads a custom `.ttf` or `.otf`. */
  customFontBytes?: Uint8Array;
  /** OpenSCAD `ARG_font_size` in millimeters (clamped in SCAD by `char_bound_box - 2 = 12.6`). */
  fontSizeMm: number;
}

export interface CellCenterMm {
  xMm: number;
  yMm: number;
  zMm: number;
}

export interface FaceGeometryMetrics {
  widthCells: number;
  heightCells: number;
  charSpacingMm: number;
  charBoundBoxMm: number;
  dividerWallThicknessMm: number;
  dividerWidthXMm: number;
  dividerHeightZMm: number;
  bodyWidthXMm: number;
  bodyHeightZMm: number;
  bodyThicknessYMm: number;
  frontFaceYMinMm: number;
  frontFaceYMaxMm: number;
  usesImported10x10Body: boolean;
}

export interface OpenScadBuildState {
  status: "idle" | "building" | "ready" | "error";
  stlBytes: Uint8Array | null;
  scadSource: string;
  triangleCount: number;
  byteLength: number;
  elapsedMs: number;
  logs: string[];
  errorMessage: string | null;
  usesParametricBody: boolean;
}

export interface ConfirmedClockDesign {
  revision: number;
  layout: LayoutSolution;
  wiring: WiringConfig;
  pixelMap: GridWiringMap;
  bundle: LuauBundle;
  font: StencilFontChoice;
  geometry: FaceGeometryMetrics;
  customBodyStlBytes: Uint8Array | null;
  makeClockBodyScad: string;
}

export type StudioTab =
  | "design_layout"
  | "build_3d"
  | "configure"
  | "simulator"
  | "flash_download";

export type DesignLayoutSourceMode = "solver" | "existing_grid";

export interface StudioWorkspaceContext {
  activeTab?: StudioTab;
  layoutSourceMode?: DesignLayoutSourceMode;
  confirmedDesign: ConfirmedClockDesign;
  draftLayout: LayoutSolution;
  draftWiring: WiringConfig;
  draftBundle: LuauBundle;
  draftFont: StencilFontChoice;
  openScadBuild: OpenScadBuildState;
  confirmCurrentDesignAndBuildStl: () => Promise<void>;
}

export interface StudioExtensionSlots {
  renderLiveSimulatorPanel?: (ctx: StudioWorkspaceContext) => ReactNode;
  renderSettingsConfiguratorPanel?: (ctx: StudioWorkspaceContext) => ReactNode;
  renderProvisionerPanel?: (ctx: StudioWorkspaceContext) => ReactNode;
}
