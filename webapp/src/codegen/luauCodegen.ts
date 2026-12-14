import {
  CANONICAL_CLOCK_LUAU,
  CANONICAL_SETTINGS_SCHEMA_LUAU,
} from "../generated/luauTemplates";
import { toLuauWordCategory } from "../solver/vocabulary";
import type { LayoutSolution, LuauBundle, PlacedWord, WiringConfig } from "../types/studio";

const LUAU_KEYWORDS = new Set([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
]);

function escapeLuauString(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLuauKey(key: string): string {
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && !LUAU_KEYWORDS.has(key)) {
    return key;
  }
  return `["${escapeLuauString(key)}"]`;
}

function formatWordEntryCall(w: PlacedWord): string {
  const luauCategory = toLuauWordCategory(w.sectionCategory ?? w.category);
  return `wordBuildEntry({ id = "${escapeLuauString(w.id)}", text = "${escapeLuauString(
    w.text,
  )}", category = "${luauCategory}", row = ${w.row}, col = ${w.col}, direction = "${w.direction}" })`;
}

const PREFIX_KEY_ORDER = [
  "it",
  "is",
  "a",
  "twenty",
  "half",
  "five",
  "ten",
  "quarter",
  "to",
  "past",
];

/**
 * Generates a `--!strict` `layout.luau` module implementing the exact `TableType` contract in `luau/layout.luau`.
 */
export function generateLayoutLuau(layout: LayoutSolution, wiring: WiringConfig): string {
  const prefixMap = new Map<string, PlacedWord>();
  const hourMap = new Map<number, PlacedWord>();
  const suffixList: PlacedWord[] = [];
  const customByTextKey = new Map<string, PlacedWord>();

  for (const w of layout.words) {
    const luauCategory = toLuauWordCategory(w.sectionCategory ?? w.category);
    if (luauCategory === "prefix") {
      prefixMap.set(w.id, w);
    } else if (luauCategory === "hour" && w.hour12 !== undefined) {
      hourMap.set(w.hour12, w);
    } else if (luauCategory === "suffix") {
      suffixList.push(w);
    } else if (luauCategory === "custom") {
      customByTextKey.set(w.text.toLowerCase(), w);
      customByTextKey.set(w.id.toLowerCase(), w);
    }
  }

  const rowsLines = layout.rows.map((r) => `\t"${escapeLuauString(r)}",`).join("\n");

  const prefixEntries: string[] = [];
  for (const key of PREFIX_KEY_ORDER) {
    const w = prefixMap.get(key);
    if (w) {
      prefixEntries.push(`\t${formatLuauKey(key)} = ${formatWordEntryCall(w)},`);
    }
  }
  for (const [key, w] of prefixMap.entries()) {
    if (!PREFIX_KEY_ORDER.includes(key)) {
      prefixEntries.push(`\t${formatLuauKey(key)} = ${formatWordEntryCall(w)},`);
    }
  }

  const hourEntries: string[] = [];
  for (let h = 1; h <= 12; h++) {
    const w = hourMap.get(h);
    if (w) {
      hourEntries.push(`\t[${h}] = ${formatWordEntryCall(w)},`);
    }
  }

  const suffixEntries = suffixList.map(
    (w) => `\t${formatLuauKey(w.id.toLowerCase())} = ${formatWordEntryCall(w)},`,
  );

  const customOrderLiteral =
    layout.customWords.length === 0
      ? "{}"
      : `{ ${layout.customWords.map((cw) => `"${escapeLuauString(cw)}"`).join(", ")} }`;

  const customEntries: string[] = [];
  const emittedCustomKeys = new Set<string>();
  for (const cw of layout.customWords) {
    const key = cw.toLowerCase();
    if (emittedCustomKeys.has(key)) continue;
    const w = customByTextKey.get(key);
    if (w) {
      emittedCustomKeys.add(key);
      customEntries.push(`\t${formatLuauKey(key)} = ${formatWordEntryCall(w)},`);
    }
  }

  const suffixBlock =
    suffixEntries.length === 0
      ? "local SUFFIX_WORDS: { [string]: WordEntry } = {}"
      : `local SUFFIX_WORDS: { [string]: WordEntry } = {\n${suffixEntries.join("\n")}\n}`;

  const customBlock =
    customEntries.length === 0
      ? "local CUSTOM_WORDS: { [string]: WordEntry } = {}"
      : `local CUSTOM_WORDS: { [string]: WordEntry } = {\n${customEntries.join("\n")}\n}`;

  return `--!strict
-- Generated ${layout.width}x${layout.height} word-clock layout, LED wiring map, and categorized word dictionary.

export type WiringTopology = "serpentine" | "progressive"
export type WiringAxis = "column" | "row"
export type WiringOrigin = "bottom_right" | "bottom_left" | "top_left" | "top_right"

export type WiringConfig = {
\ttopology: WiringTopology,
\taxis: WiringAxis,
\torigin: WiringOrigin,
}

export type WordCategory = "prefix" | "hour" | "suffix" | "custom"
export type WordDirection = "horizontal" | "vertical" | "diag_down" | "diag_up"

export type WordEntry = {
\tid: string,
\ttext: string,
\tcategory: WordCategory,
\trow: number,
\tcol: number,
\tdirection: WordDirection,
\tpixels: { number },
}

export type WordSpecPayload = {
\tid: string,
\ttext: string,
\tcategory: WordCategory,
\trow: number,
\tcol: number,
\tdirection: WordDirection,
}

export type WordDictionary = {
\tprefix: { [string]: WordEntry },
\thour: { [number]: WordEntry },
\tsuffix: { [string]: WordEntry },
\tcustom: { [string]: WordEntry },
}

export type TableType = {
\twidth: number,
\theight: number,
\tledCount: number,
\twiring: WiringConfig,
\trows: { string },
\tgridToPixel: { { number } },
\tpixelRowBuf: buffer,
\tpixelColBuf: buffer,
\twords: WordDictionary,
\tpixelFromGrid: (row: number, col: number) -> number?,
\tgridCoordFromPixel: (pixelIndex: number) -> (number?, number?),
\tcharFromGrid: (row: number, col: number) -> string?,
\twordGetPrefixPixels: (key: string) -> { number }?,
\twordGetHourPixels: (hour12: number) -> { number }?,
\twordGetSuffixPixels: (key: string) -> { number }?,
\twordGetCustomPixels: (wordKey: string) -> { number }?,
\twordListCustom: () -> { string },
}

local WIDTH = ${layout.width}
local HEIGHT = ${layout.height}
local LED_COUNT = WIDTH * HEIGHT

local WIRING: WiringConfig = {
\ttopology = "${wiring.topology}",
\taxis = "${wiring.axis}",
\torigin = "${wiring.origin}",
}

local ROWS: { string } = {
${rowsLines}
}

local function pixelComputeWiredIndex(
\twiring: WiringConfig,
\tw: number,
\th: number,
\trow: number,
\tcol: number
): number
\tlocal xIdx = if wiring.origin == "bottom_right" or wiring.origin == "top_right"
\t\tthen (w - col)
\t\telse (col - 1)
\tlocal yIdx = if wiring.origin == "bottom_right" or wiring.origin == "bottom_left"
\t\tthen (h - row)
\t\telse (row - 1)

\tlocal major = if wiring.axis == "column" then xIdx else yIdx
\tlocal minor = if wiring.axis == "column" then yIdx else xIdx
\tlocal minorSpan = if wiring.axis == "column" then h else w
\tif wiring.topology == "serpentine" and (major % 2 == 1) then
\t\tminor = (minorSpan - 1) - minor
\tend
\treturn (major * minorSpan) + minor
end

local gridToPixel: { { number } } = table.create(HEIGHT)
local pixelRowBuf = buffer.create(LED_COUNT)
local pixelColBuf = buffer.create(LED_COUNT)

for r = 1, HEIGHT do
\tlocal rowPixels: { number } = table.create(WIDTH)
\tfor c = 1, WIDTH do
\t\tlocal px = pixelComputeWiredIndex(WIRING, WIDTH, HEIGHT, r, c)
\t\trowPixels[c] = px
\t\tbuffer.writeu8(pixelRowBuf, px, r)
\t\tbuffer.writeu8(pixelColBuf, px, c)
\tend
\tgridToPixel[r] = rowPixels
end

local function directionStepDelta(direction: WordDirection): (number, number)
\tif direction == "vertical" then
\t\treturn 1, 0
\telseif direction == "diag_down" then
\t\treturn 1, 1
\telseif direction == "diag_up" then
\t\treturn -1, 1
\tend
\treturn 0, 1
end

local function wordBuildEntry(spec: WordSpecPayload): WordEntry
\tlocal len = #spec.text
\tlocal pixels: { number } = table.create(len)
\tlocal dR, dC = directionStepDelta(spec.direction)
\tfor i = 0, len - 1 do
\t\tpixels[i + 1] = gridToPixel[spec.row + (i * dR)][spec.col + (i * dC)]
\tend
\treturn {
\t\tid = spec.id,
\t\ttext = spec.text,
\t\tcategory = spec.category,
\t\trow = spec.row,
\t\tcol = spec.col,
\t\tdirection = spec.direction,
\t\tpixels = pixels,
\t}
end

local function wordNormalizeKey(rawKey: string): string
\treturn string.lower(string.match(rawKey, "^%s*(.-)%s*$") or "")
end

local PREFIX_WORDS: { [string]: WordEntry } = {
${prefixEntries.join("\n")}
}

local HOUR_WORDS: { [number]: WordEntry } = {
${hourEntries.join("\n")}
}

${suffixBlock}
local CUSTOM_WORD_ORDER: { string } = ${customOrderLiteral}

${customBlock}

local PREFIX_ALIASES: { [string]: string } = {
\tfive_min = "five",
\tten_min = "ten",
}

--[=[
\tReturns the 0-based LED strip pixel index for 1-based \`(row, col)\`, or \`nil\` when out of bounds.
]=]
local function pixelFromGrid(row: number, col: number): number?
\tlocal rowPixels = gridToPixel[row]
\treturn if rowPixels ~= nil then rowPixels[col] else nil
end

--[=[
\tReturns 1-based \`(row, col)\` for 0-based \`pixelIndex\`, or \`(nil, nil)\` when out of range.
]=]
local function gridCoordFromPixel(pixelIndex: number): (number?, number?)
\tlocal idx = math.floor(pixelIndex)
\tif idx ~= pixelIndex or idx < 0 or idx >= LED_COUNT then
\t\treturn nil, nil
\tend
\treturn buffer.readu8(pixelRowBuf, idx), buffer.readu8(pixelColBuf, idx)
end

--[=[
\tReturns the single uppercase grid character at 1-based \`(row, col)\`, or \`nil\` when out of bounds.
]=]
local function charFromGrid(row: number, col: number): string?
\tlocal rowText = ROWS[row]
\tif rowText == nil or col < 1 or col > #rowText then
\t\treturn nil
\tend
\treturn string.sub(rowText, col, col)
end

--[=[
\tReturns the pixel array for a prefix modifier word key (e.g. \`"it"\`, \`"quarter"\`, \`"five"\`).
]=]
local function wordGetPrefixPixels(key: string): { number }?
\tlocal k = wordNormalizeKey(key)
\tlocal entry = PREFIX_WORDS[k] or PREFIX_WORDS[PREFIX_ALIASES[k] or ""]
\treturn if entry ~= nil then entry.pixels else nil
end

--[=[
\tReturns the pixel array for 12-hour value \`hour12\` (\`1..12\`), or \`nil\` if invalid.
]=]
local function wordGetHourPixels(hour12: number): { number }?
\tlocal entry = HOUR_WORDS[hour12]
\treturn if entry ~= nil then entry.pixels else nil
end

--[=[
\tReturns the pixel array for an optional suffix word (e.g. \`"oclock"\` on larger grids), or \`nil\`.
]=]
local function wordGetSuffixPixels(key: string): { number }?
\tlocal entry = SUFFIX_WORDS[wordNormalizeKey(key)]
\treturn if entry ~= nil then entry.pixels else nil
end

--[=[
\tResolves a custom/birthday word case-insensitively (e.g. \`"happy"\`, \`"BDAY"\`) to its pixel list.
]=]
local function wordGetCustomPixels(wordKey: string): { number }?
\tlocal entry = CUSTOM_WORDS[wordNormalizeKey(wordKey)]
\treturn if entry ~= nil then entry.pixels else nil
end

--[=[
\tReturns a fresh array listing the uppercase names of all custom words available on this face.
]=]
local function wordListCustom(): { string }
\treturn table.clone(CUSTOM_WORD_ORDER)
end

local LayoutModule: TableType = {
\twidth = WIDTH,
\theight = HEIGHT,
\tledCount = LED_COUNT,
\twiring = WIRING,
\trows = ROWS,
\tgridToPixel = gridToPixel,
\tpixelRowBuf = pixelRowBuf,
\tpixelColBuf = pixelColBuf,
\twords = {
\t\tprefix = PREFIX_WORDS,
\t\thour = HOUR_WORDS,
\t\tsuffix = SUFFIX_WORDS,
\t\tcustom = CUSTOM_WORDS,
\t},
\tpixelFromGrid = pixelFromGrid,
\tgridCoordFromPixel = gridCoordFromPixel,
\tcharFromGrid = charFromGrid,
\twordGetPrefixPixels = wordGetPrefixPixels,
\twordGetHourPixels = wordGetHourPixels,
\twordGetSuffixPixels = wordGetSuffixPixels,
\twordGetCustomPixels = wordGetCustomPixels,
\twordListCustom = wordListCustom,
}

return LayoutModule
`;
}

export const MAX_LUAU_BUNDLE_BYTES = 65536;

export function buildLuauBundle(
  layout: LayoutSolution,
  wiring: WiringConfig,
  overrides?: {
    settingsSchemaLuau?: string;
    clockLuau?: string;
  },
): LuauBundle {
  const encoder = new TextEncoder();
  const layoutLuau = generateLayoutLuau(layout, wiring);
  const settingsSchemaLuau = overrides?.settingsSchemaLuau ?? CANONICAL_SETTINGS_SCHEMA_LUAU;
  const clockLuau = overrides?.clockLuau ?? CANONICAL_CLOCK_LUAU;

  const layoutBytes = encoder.encode(layoutLuau).byteLength;
  const settingsSchemaBytes = encoder.encode(settingsSchemaLuau).byteLength;
  const clockBytes = encoder.encode(clockLuau).byteLength;
  const totalBytes = layoutBytes + settingsSchemaBytes + clockBytes;

  return {
    layoutLuau,
    settingsSchemaLuau,
    clockLuau,
    layoutBytes,
    settingsSchemaBytes,
    clockBytes,
    totalBytes,
    withinLimit64KiB: totalBytes <= MAX_LUAU_BUNDLE_BYTES,
  };
}
