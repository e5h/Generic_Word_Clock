--!strict
-- Default 10x10 physical desk clock grid, serpentine LED wiring map, and categorized word dictionary.

export type WiringTopology = "serpentine" | "progressive"
export type WiringAxis = "column" | "row"
export type WiringOrigin = "bottom_right" | "bottom_left" | "top_left" | "top_right"

export type WiringConfig = {
	topology: WiringTopology,
	axis: WiringAxis,
	origin: WiringOrigin,
}

export type WordCategory = "prefix" | "hour" | "suffix" | "custom"
export type WordDirection = "horizontal" | "vertical" | "diag_down" | "diag_up"

export type WordEntry = {
	id: string,
	text: string,
	category: WordCategory,
	row: number,
	col: number,
	direction: WordDirection,
	pixels: { number },
}

export type WordSpecPayload = {
	id: string,
	text: string,
	category: WordCategory,
	row: number,
	col: number,
	direction: WordDirection,
}

export type WordDictionary = {
	prefix: { [string]: WordEntry },
	hour: { [number]: WordEntry },
	suffix: { [string]: WordEntry },
	custom: { [string]: WordEntry },
}

export type TableType = {
	width: number,
	height: number,
	ledCount: number,
	wiring: WiringConfig,
	rows: { string },
	gridToPixel: { { number } },
	pixelRowBuf: buffer,
	pixelColBuf: buffer,
	words: WordDictionary,
	pixelFromGrid: (row: number, col: number) -> number?,
	gridCoordFromPixel: (pixelIndex: number) -> (number?, number?),
	charFromGrid: (row: number, col: number) -> string?,
	wordGetPrefixPixels: (key: string) -> { number }?,
	wordGetHourPixels: (hour12: number) -> { number }?,
	wordGetSuffixPixels: (key: string) -> { number }?,
	wordGetCustomPixels: (wordKey: string) -> { number }?,
	wordListCustom: () -> { string },
}

local WIDTH = 10
local HEIGHT = 10
local LED_COUNT = WIDTH * HEIGHT

local WIRING: WiringConfig = {
	topology = "serpentine",
	axis = "column",
	origin = "bottom_right",
}

local ROWS: { string } = {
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
}

local function pixelComputeWiredIndex(
	wiring: WiringConfig,
	w: number,
	h: number,
	row: number,
	col: number
): number
	local xIdx = if wiring.origin == "bottom_right" or wiring.origin == "top_right"
		then (w - col)
		else (col - 1)
	local yIdx = if wiring.origin == "bottom_right" or wiring.origin == "bottom_left"
		then (h - row)
		else (row - 1)

	local major = if wiring.axis == "column" then xIdx else yIdx
	local minor = if wiring.axis == "column" then yIdx else xIdx
	local minorSpan = if wiring.axis == "column" then h else w
	if wiring.topology == "serpentine" and (major % 2 == 1) then
		minor = (minorSpan - 1) - minor
	end
	return (major * minorSpan) + minor
end

local gridToPixel: { { number } } = table.create(HEIGHT)
local pixelRowBuf = buffer.create(LED_COUNT)
local pixelColBuf = buffer.create(LED_COUNT)

for r = 1, HEIGHT do
	local rowPixels: { number } = table.create(WIDTH)
	for c = 1, WIDTH do
		local px = pixelComputeWiredIndex(WIRING, WIDTH, HEIGHT, r, c)
		rowPixels[c] = px
		buffer.writeu8(pixelRowBuf, px, r)
		buffer.writeu8(pixelColBuf, px, c)
	end
	gridToPixel[r] = rowPixels
end

local function directionStepDelta(direction: WordDirection): (number, number)
	if direction == "vertical" then
		return 1, 0
	elseif direction == "diag_down" then
		return 1, 1
	elseif direction == "diag_up" then
		return -1, 1
	end
	return 0, 1
end

local function wordBuildEntry(spec: WordSpecPayload): WordEntry
	local len = #spec.text
	local pixels: { number } = table.create(len)
	local dR, dC = directionStepDelta(spec.direction)
	for i = 0, len - 1 do
		pixels[i + 1] = gridToPixel[spec.row + (i * dR)][spec.col + (i * dC)]
	end
	return {
		id = spec.id,
		text = spec.text,
		category = spec.category,
		row = spec.row,
		col = spec.col,
		direction = spec.direction,
		pixels = pixels,
	}
end

local function wordMakeHorizontal(
	id: string,
	text: string,
	category: WordCategory,
	row: number,
	col: number
): WordEntry
	return wordBuildEntry({
		id = id,
		text = text,
		category = category,
		row = row,
		col = col,
		direction = "horizontal",
	})
end

local function wordNormalizeKey(rawKey: string): string
	return string.lower(string.match(rawKey, "^%s*(.-)%s*$") or "")
end

local PREFIX_WORDS: { [string]: WordEntry } = {
	it = wordMakeHorizontal("it", "IT", "prefix", 1, 1),
	is = wordMakeHorizontal("is", "IS", "prefix", 1, 4),
	a = wordMakeHorizontal("a", "A", "prefix", 1, 7),
	twenty = wordMakeHorizontal("twenty", "TWENTY", "prefix", 2, 1),
	half = wordMakeHorizontal("half", "HALF", "prefix", 2, 7),
	five = wordMakeHorizontal("five", "FIVE", "prefix", 3, 7),
	ten = wordMakeHorizontal("ten", "TEN", "prefix", 4, 1),
	quarter = wordMakeHorizontal("quarter", "QUARTER", "prefix", 4, 4),
	to = wordMakeHorizontal("to", "TO", "prefix", 5, 1),
	past = wordMakeHorizontal("past", "PAST", "prefix", 5, 3),
}

local HOUR_WORDS: { [number]: WordEntry } = {
	[1] = wordMakeHorizontal("one", "ONE", "hour", 6, 1),
	[2] = wordMakeHorizontal("two", "TWO", "hour", 6, 8),
	[3] = wordMakeHorizontal("three", "THREE", "hour", 8, 1),
	[4] = wordMakeHorizontal("four", "FOUR", "hour", 6, 4),
	[5] = wordMakeHorizontal("five_hr", "FIVE", "hour", 7, 1),
	[6] = wordMakeHorizontal("six", "SIX", "hour", 7, 5),
	[7] = wordMakeHorizontal("seven", "SEVEN", "hour", 8, 6),
	[8] = wordMakeHorizontal("eight", "EIGHT", "hour", 9, 6),
	[9] = wordMakeHorizontal("nine", "NINE", "hour", 10, 1),
	[10] = wordMakeHorizontal("ten_hr", "TEN", "hour", 7, 8),
	[11] = wordMakeHorizontal("eleven", "ELEVEN", "hour", 10, 4),
	[12] = wordMakeHorizontal("twelve", "TWELVE", "hour", 9, 1),
}

local SUFFIX_WORDS: { [string]: WordEntry } = {}
local CUSTOM_WORD_ORDER: { string } = { "MY", "HAPPY", "BDAY" }

local CUSTOM_WORDS: { [string]: WordEntry } = {
	my = wordMakeHorizontal("my", "MY", "custom", 1, 9),
	happy = wordMakeHorizontal("happy", "HAPPY", "custom", 3, 1),
	bday = wordMakeHorizontal("bday", "BDAY", "custom", 5, 7),
}

local PREFIX_ALIASES: { [string]: string } = {
	five_min = "five",
	ten_min = "ten",
}

--[=[
	Returns the 0-based LED strip pixel index for 1-based `(row, col)`, or `nil` when out of bounds.
]=]
local function pixelFromGrid(row: number, col: number): number?
	local rowPixels = gridToPixel[row]
	return if rowPixels ~= nil then rowPixels[col] else nil
end

--[=[
	Returns 1-based `(row, col)` for 0-based `pixelIndex`, or `(nil, nil)` when out of range.
]=]
local function gridCoordFromPixel(pixelIndex: number): (number?, number?)
	local idx = math.floor(pixelIndex)
	if idx ~= pixelIndex or idx < 0 or idx >= LED_COUNT then
		return nil, nil
	end
	return buffer.readu8(pixelRowBuf, idx), buffer.readu8(pixelColBuf, idx)
end

--[=[
	Returns the single uppercase grid character at 1-based `(row, col)`, or `nil` when out of bounds.
]=]
local function charFromGrid(row: number, col: number): string?
	local rowText = ROWS[row]
	if rowText == nil or col < 1 or col > #rowText then
		return nil
	end
	return string.sub(rowText, col, col)
end

--[=[
	Returns the pixel array for a prefix modifier word key (e.g. `"it"`, `"quarter"`, `"five"`).
]=]
local function wordGetPrefixPixels(key: string): { number }?
	local k = wordNormalizeKey(key)
	local entry = PREFIX_WORDS[k] or PREFIX_WORDS[PREFIX_ALIASES[k] or ""]
	return if entry ~= nil then entry.pixels else nil
end

--[=[
	Returns the pixel array for 12-hour value `hour12` (`1..12`), or `nil` if invalid.
]=]
local function wordGetHourPixels(hour12: number): { number }?
	local entry = HOUR_WORDS[hour12]
	return if entry ~= nil then entry.pixels else nil
end

--[=[
	Returns the pixel array for an optional suffix word (e.g. `"oclock"` on larger grids), or `nil`.
]=]
local function wordGetSuffixPixels(key: string): { number }?
	local entry = SUFFIX_WORDS[wordNormalizeKey(key)]
	return if entry ~= nil then entry.pixels else nil
end

--[=[
	Resolves a custom/birthday word case-insensitively (e.g. `"happy"`, `"BDAY"`) to its pixel list.
]=]
local function wordGetCustomPixels(wordKey: string): { number }?
	local entry = CUSTOM_WORDS[wordNormalizeKey(wordKey)]
	return if entry ~= nil then entry.pixels else nil
end

--[=[
	Returns a fresh array listing the uppercase names of all custom words available on this face.
]=]
local function wordListCustom(): { string }
	return table.clone(CUSTOM_WORD_ORDER)
end

local LayoutModule: TableType = {
	width = WIDTH,
	height = HEIGHT,
	ledCount = LED_COUNT,
	wiring = WIRING,
	rows = ROWS,
	gridToPixel = gridToPixel,
	pixelRowBuf = pixelRowBuf,
	pixelColBuf = pixelColBuf,
	words = {
		prefix = PREFIX_WORDS,
		hour = HOUR_WORDS,
		suffix = SUFFIX_WORDS,
		custom = CUSTOM_WORDS,
	},
	pixelFromGrid = pixelFromGrid,
	gridCoordFromPixel = gridCoordFromPixel,
	charFromGrid = charFromGrid,
	wordGetPrefixPixels = wordGetPrefixPixels,
	wordGetHourPixels = wordGetHourPixels,
	wordGetSuffixPixels = wordGetSuffixPixels,
	wordGetCustomPixels = wordGetCustomPixels,
	wordListCustom = wordListCustom,
}

return LayoutModule
