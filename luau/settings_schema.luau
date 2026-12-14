--!strict
-- User settings schema, on-demand UI field descriptors, defaults, validation, and forward v0->v1 migration.

export type RgbColor = { r: number, g: number, b: number }
export type TimeDisplayMode = "floor" | "nearest"
export type BirthdayEffect = "rainbow" | "snake" | "pulse" | "solid"
export type TransitionEffect =
	"terminal"
	| "snake_fade"
	| "matrix_drop"
	| "cipher_roll"
	| "ember_dissolve"
	| "none"

export type BirthdayEntry = {
	month: number,
	day: number,
	label: string,
	words: { string },
	effect: BirthdayEffect,
	primaryColor: RgbColor,
	secondaryColor: RgbColor,
}

export type SettingsData = {
	version: number,
	timeDisplayMode: TimeDisplayMode,
	prefixColor: RgbColor,
	hourColor: RgbColor,
	transitionEffect: TransitionEffect,
	transitionCharStepMs: number,
	transitionDecayMs: number,
	cursorBlinkCount: number,
	manualBrightnessPct: number,
	nightDimEnabled: boolean,
	ambientMinPct: number,
	ambientMaxPct: number,
	scheduledSyncEnabled: boolean,
	scheduledSyncHour: number,
	birthdays: { BirthdayEntry },
}

export type FieldType =
	"color"
	| "boolean"
	| "enum"
	| "number"
	| "string"
	| "string_list"
	| "table_list"

export type FieldDescriptor = {
	key: string,
	label: string,
	group: string?,
	type: FieldType,
	description: string?,
	toggleLabel: string?,
	default: any,
	min: number?,
	max: number?,
	step: number?,
	maxLength: number?,
	placeholder: string?,
	options: { string }?,
	optionLabels: { [string]: string }?,
	itemLabel: string?,
	itemFields: { FieldDescriptor }?,
}

export type SchemaDocument = {
	version: number,
	title: string,
	customWords: { string }?,
	fields: { FieldDescriptor },
}

export type TableType = {
	SCHEMA_VERSION: number,
	settingsCreateDefaults: () -> SettingsData,
	schemaGetDocument: (customWords: { string }?) -> SchemaDocument,
	migrate: (rawSaved: any) -> (SettingsData, boolean),
	settingsMergePatch: (current: SettingsData, rawPatch: any) -> SettingsData,
}

local SCHEMA_VERSION = 1
local MAX_BDAYS, MAX_WORDS, MAX_WORD_LEN, MAX_LABEL_LEN = 16, 16, 16, 32
local V1_KEY_COUNT = 15

local DEF_PREFIX: RgbColor = { r = 0, g = 255, b = 255 }
local DEF_HOUR: RgbColor = { r = 255, g = 128, b = 0 }
local DEF_PRI: RgbColor = { r = 255, g = 0, b = 128 }
local DEF_SEC: RgbColor = { r = 0, g = 255, b = 255 }

local function colorClone(c: RgbColor): RgbColor
	return { r = c.r, g = c.g, b = c.b }
end

local function numberIsFinite(val: any): boolean
	return type(val) == "number" and val == val and val ~= math.huge and val ~= -math.huge
end

local function colorClampByte(val: number): number
	return math.clamp(math.floor(val + 0.5), 0, 255)
end

local function tableCountKeys(tbl: { [any]: any }): number
	local n = 0
	for _ in pairs(tbl) do
		n += 1
	end
	return n
end

local function colorSanitize(raw: any, fallback: RgbColor): (RgbColor, boolean)
	if type(raw) == "string" then
		local rH, gH, bH = string.match(raw, "^%s*#?(%x%x)(%x%x)(%x%x)%s*$")
		local rN, gN, bN = tonumber(rH or "", 16), tonumber(gH or "", 16), tonumber(bH or "", 16)
		if rN ~= nil and gN ~= nil and bN ~= nil then
			return { r = rN, g = gN, b = bN }, true
		end
		return colorClone(fallback), true
	end
	if
		type(raw) == "table"
		and numberIsFinite(raw.r)
		and numberIsFinite(raw.g)
		and numberIsFinite(raw.b)
	then
		local r, g, b = colorClampByte(raw.r), colorClampByte(raw.g), colorClampByte(raw.b)
		local mutated = (r ~= raw.r) or (g ~= raw.g) or (b ~= raw.b) or (tableCountKeys(raw) ~= 3)
		return { r = r, g = g, b = b }, mutated
	end
	return colorClone(fallback), true
end

local function numberSanitizeInt(raw: any, lo: number, hi: number, def: number): (number, boolean)
	if not numberIsFinite(raw) then
		return def, true
	end
	local clamped = math.clamp(math.floor((raw :: number) + 0.5), lo, hi)
	return clamped, clamped ~= raw
end

local function booleanSanitize(raw: any, fallback: boolean): (boolean, boolean)
	return if type(raw) == "boolean" then raw else fallback, type(raw) ~= "boolean"
end

local function timeDisplayModeSanitize(raw: any, def: TimeDisplayMode): (TimeDisplayMode, boolean)
	if raw == "floor" or raw == "nearest" then
		return raw, false
	end
	return def, true
end

local function birthdayEffectSanitize(raw: any, fallback: BirthdayEffect): (BirthdayEffect, boolean)
	if raw == "rainbow" or raw == "snake" or raw == "pulse" or raw == "solid" then
		return raw, false
	end
	return fallback, true
end

local function transitionEffectSanitize(
	raw: any,
	def: TransitionEffect
): (TransitionEffect, boolean)
	if
		raw == "terminal"
		or raw == "snake_fade"
		or raw == "matrix_drop"
		or raw == "cipher_roll"
		or raw == "ember_dissolve"
		or raw == "none"
	then
		return raw, false
	end
	return def, true
end

local function labelSanitize(raw: any, fallback: string): (string, boolean)
	if type(raw) ~= "string" then
		return fallback, true
	end
	local clean = string.gsub(raw, "%z", "")
	if #clean > MAX_LABEL_LEN then
		clean = string.sub(clean, 1, MAX_LABEL_LEN)
	end
	return clean, clean ~= raw
end

local function wordNormalizeToken(token: string): string
	local stripped = string.gsub(string.match(token, "^%s*(.-)%s*$") or "", "%z", "")
	local upper = string.upper(stripped)
	return if #upper > MAX_WORD_LEN then string.sub(upper, 1, MAX_WORD_LEN) else upper
end

local function wordListSanitize(raw: any): ({ string }, boolean)
	if type(raw) == "string" then
		local words: { string } = {}
		for token in string.gmatch(raw, "[^,%s]+") do
			local clean = wordNormalizeToken(token)
			if #clean > 0 then
				table.insert(words, clean)
				if #words >= MAX_WORDS then
					break
				end
			end
		end
		return words, true
	end
	if type(raw) == "table" then
		local n = #raw
		if n == 0 then
			return {}, next(raw) ~= nil
		end
		local mutated = (tableCountKeys(raw) ~= n) or (n > MAX_WORDS)
		local words: { string } = {}
		for i = 1, math.min(n, MAX_WORDS) do
			local item = raw[i]
			local clean = if type(item) == "string" then wordNormalizeToken(item) else ""
			if #clean > 0 then
				table.insert(words, clean)
				mutated = mutated or (clean ~= item)
			else
				mutated = true
			end
		end
		return words, mutated
	end
	return {}, true
end

local function birthdayEntrySanitize(rawEntry: any): (BirthdayEntry?, boolean)
	if type(rawEntry) ~= "table" then
		return nil, true
	end
	local month, mCh = numberSanitizeInt(rawEntry.month, 1, 12, 1)
	local day, dCh = numberSanitizeInt(rawEntry.day, 1, 31, 1)
	local label, lblCh = labelSanitize(rawEntry.label, "Birthday")
	local words, wrdCh = wordListSanitize(rawEntry.words)
	local effect: BirthdayEffect, effCh = birthdayEffectSanitize(rawEntry.effect, "rainbow")
	local primaryColor, priCh = colorSanitize(rawEntry.primaryColor, DEF_PRI)
	local secondaryColor, secCh = colorSanitize(rawEntry.secondaryColor, DEF_SEC)

	local changed = mCh
		or dCh
		or lblCh
		or wrdCh
		or effCh
		or priCh
		or secCh
		or (tableCountKeys(rawEntry) ~= 7)
	return {
		month = month,
		day = day,
		label = label,
		words = words,
		effect = effect,
		primaryColor = primaryColor,
		secondaryColor = secondaryColor,
	},
		changed
end

local function birthdayListSanitize(rawList: any): ({ BirthdayEntry }, boolean)
	if type(rawList) ~= "table" then
		return {}, true
	end
	local n = #rawList
	if n == 0 then
		return {}, next(rawList) ~= nil
	end
	local changed = (tableCountKeys(rawList) ~= n) or (n > MAX_BDAYS)
	local entries: { BirthdayEntry } = {}
	for i = 1, math.min(n, MAX_BDAYS) do
		local entry, entryCh = birthdayEntrySanitize(rawList[i])
		changed = changed or entryCh
		if entry ~= nil then
			table.insert(entries, entry)
		end
	end
	return entries, changed
end

--[=[
	Validates and upgrades a decoded persisted settings payload to `SCHEMA_VERSION`, returning `(settings, changed)`.
]=]
local function migrate(rawSaved: any): (SettingsData, boolean)
	local isNil = rawSaved == nil
	local tbl: { [string]: any } = if type(rawSaved) == "table" then rawSaved else {}

	local timeDisplayMode: TimeDisplayMode, tdmCh =
		timeDisplayModeSanitize(tbl.timeDisplayMode, "floor")
	local prefixColor, pCh = colorSanitize(tbl.prefixColor, DEF_PREFIX)
	local hourColor, hCh = colorSanitize(tbl.hourColor, DEF_HOUR)
	local transitionEffect: TransitionEffect, teCh =
		transitionEffectSanitize(tbl.transitionEffect, "terminal")
	local transitionCharStepMs, tcsCh = numberSanitizeInt(tbl.transitionCharStepMs, 30, 400, 90)
	local transitionDecayMs, tdCh = numberSanitizeInt(tbl.transitionDecayMs, 500, 8000, 5000)
	local cursorBlinkCount, cbCh = numberSanitizeInt(tbl.cursorBlinkCount, 0, 10, 5)
	local manualBrightnessPct, bCh = numberSanitizeInt(tbl.manualBrightnessPct, 10, 100, 100)
	local nightDimEnabled, nCh = booleanSanitize(tbl.nightDimEnabled, false)
	local ambientMinPct, aMinCh = numberSanitizeInt(tbl.ambientMinPct, 5, 50, 10)
	local ambientMaxPct, aMaxCh = numberSanitizeInt(tbl.ambientMaxPct, 50, 100, 100)
	if ambientMaxPct < ambientMinPct then
		ambientMaxPct, aMaxCh = ambientMinPct, true
	end
	local scheduledSyncEnabled, syCh = booleanSanitize(tbl.scheduledSyncEnabled, true)
	local scheduledSyncHour, shCh = numberSanitizeInt(tbl.scheduledSyncHour, 0, 23, 3)
	local birthdays, bdCh = birthdayListSanitize(tbl.birthdays)

	local changed = (type(rawSaved) ~= "table")
		or (tbl.version ~= SCHEMA_VERSION)
		or tdmCh
		or pCh
		or hCh
		or teCh
		or tcsCh
		or tdCh
		or cbCh
	changed = changed or bCh or nCh or aMinCh or aMaxCh or syCh or shCh or bdCh
	if tableCountKeys(tbl) ~= V1_KEY_COUNT then
		changed = true
	end

	return {
		version = SCHEMA_VERSION,
		timeDisplayMode = timeDisplayMode,
		prefixColor = prefixColor,
		hourColor = hourColor,
		transitionEffect = transitionEffect,
		transitionCharStepMs = transitionCharStepMs,
		transitionDecayMs = transitionDecayMs,
		cursorBlinkCount = cursorBlinkCount,
		manualBrightnessPct = manualBrightnessPct,
		nightDimEnabled = nightDimEnabled,
		ambientMinPct = ambientMinPct,
		ambientMaxPct = ambientMaxPct,
		scheduledSyncEnabled = scheduledSyncEnabled,
		scheduledSyncHour = scheduledSyncHour,
		birthdays = birthdays,
	},
		if isNil then false else changed
end

--[=[
	Creates a fresh default `SettingsData` table at `SCHEMA_VERSION`.
]=]
local function settingsCreateDefaults(): SettingsData
	local defaults, _ = migrate(nil)
	return defaults
end

type SettingsPatchMap = SettingsData & { [string]: any }

--[=[
	Overlays a partial or full JSON patch table onto `current` and returns validated `SettingsData`.
]=]
local function settingsMergePatch(current: SettingsData, rawPatch: any): SettingsData
	if type(rawPatch) ~= "table" then
		local copy, _ = migrate(current)
		return copy
	end
	local combined: SettingsPatchMap = table.clone(current :: SettingsPatchMap)
	for k, v in pairs(rawPatch) do
		if type(k) == "string" and k ~= "version" then
			combined[k] = v
		end
	end
	local migrated, _ = migrate(combined)
	return migrated
end

local function fieldMakeNum(
	key: string,
	lbl: string,
	grp: string?,
	lo: number,
	hi: number
): FieldDescriptor
	local step = if hi >= 500 then 100 elseif hi >= 200 then 10 elseif hi >= 50 then 5 else 1
	local def = if hi == 8000
		then 5000
		elseif hi == 400 then 90
		elseif hi == 100 then 100
		elseif lo == 5 then 10
		elseif hi == 23 then 3
		elseif hi == 10 then 5
		else lo
	return {
		key = key,
		label = lbl,
		group = grp,
		type = "number",
		min = lo,
		max = hi,
		step = step,
		default = def,
	}
end

local function fieldMakeColor(
	key: string,
	lbl: string,
	def: RgbColor,
	grp: string?
): FieldDescriptor
	return { key = key, label = lbl, group = grp, type = "color", default = colorClone(def) }
end

local function fieldMakeBool(
	key: string,
	lbl: string,
	grp: string,
	def: boolean,
	tog: string
): FieldDescriptor
	return {
		key = key,
		label = lbl,
		group = grp,
		type = "boolean",
		default = def,
		toggleLabel = tog,
	}
end

local function fieldMakeEnum(
	key: string,
	lbl: string,
	grp: string?,
	opts: { string }
): FieldDescriptor
	return { key = key, label = lbl, group = grp, type = "enum", options = opts, default = opts[1] }
end

--[=[
	Builds the UI schema document consumed by `GET /api/app/schema` on the ESP32 portal and companion webapp.
]=]
local function schemaGetDocument(customWords: { string }?): SchemaDocument
	local gCol, gTrans, gBrt, gDate, gSync =
		"Colors",
		"Transitions & Effects",
		"Brightness & Ambient",
		"Special Dates & Birthdays",
		"Scheduled Sync"

	local hasWords = customWords ~= nil and #customWords > 0
	local hint = if hasWords then table.concat(customWords :: { string }, ", ") else ""
	local desc = if hasWords
		then "Available custom words: " .. hint
		else "No custom overlay words are defined on this face."

	local itemLabel: FieldDescriptor = {
		key = "label",
		label = "Occasion Label",
		type = "string",
		maxLength = MAX_LABEL_LEN,
		placeholder = "Birthday",
		default = "Birthday",
	}

	local wordsField: FieldDescriptor = {
		key = "words",
		label = "Custom Words",
		type = "string_list",
		placeholder = if hasWords then hint else nil,
		description = desc,
		default = if hasWords then table.clone(customWords :: { string }) else nil,
	}

	local birthdaysField: FieldDescriptor = {
		key = "birthdays",
		label = "Special Dates & Birthdays",
		group = gDate,
		type = "table_list",
		itemLabel = "Special Date",
		description = desc,
		itemFields = {
			fieldMakeNum("month", "Month (1-12)", nil, 1, 12),
			fieldMakeNum("day", "Day (1-31)", nil, 1, 31),
			itemLabel,
			wordsField,
			fieldMakeEnum("effect", "Effect", nil, { "rainbow", "snake", "pulse", "solid" }),
			fieldMakeColor("primaryColor", "Primary Color", DEF_PRI, nil),
			fieldMakeColor("secondaryColor", "Secondary Color", DEF_SEC, nil),
		},
	}

	local transOpts: { string } = {
		"terminal",
		"snake_fade",
		"matrix_drop",
		"cipher_roll",
		"ember_dissolve",
		"none",
	}

	local fields: { FieldDescriptor } = {
		{
			key = "timeDisplayMode",
			label = "5-Minute Phrase Timing",
			group = "Time Display",
			type = "enum",
			options = { "floor", "nearest" },
			default = "floor",
			optionLabels = {
				floor = "Wait Until Time Is Reached (12:58 → Five to One)",
				nearest = "Round to Nearest 5 Minutes (12:58 → One)",
			},
			description = 'Controls when phrases advance: "Wait Until Time Is Reached" keeps the current phrase until the next 5-minute mark arrives; "Round to Nearest 5 Minutes" switches 2m 30s early.',
		},
		fieldMakeColor("prefixColor", "Prefix Words Color", DEF_PREFIX, gCol),
		fieldMakeColor("hourColor", "Hour Words Color", DEF_HOUR, gCol),
		fieldMakeEnum("transitionEffect", "Transition Effect", gTrans, transOpts),
		fieldMakeNum("transitionCharStepMs", "Character Step (ms)", gTrans, 30, 400),
		fieldMakeNum("transitionDecayMs", "Fade Decay (ms)", gTrans, 500, 8000),
		fieldMakeNum("cursorBlinkCount", "Terminal Cursor Blinks", gTrans, 0, 10),
		fieldMakeNum("manualBrightnessPct", "Manual Brightness (%)", gBrt, 10, 100),
		fieldMakeNum("ambientMinPct", "Dark-Room Minimum (%)", gBrt, 5, 50),
		fieldMakeNum("ambientMaxPct", "Daylight Maximum (%)", gBrt, 50, 100),
		fieldMakeBool(
			"nightDimEnabled",
			"Quiet-Hours Cap",
			gBrt,
			false,
			"Cap to 20% (11 PM - 6 AM)"
		),
		birthdaysField,
		fieldMakeBool(
			"scheduledSyncEnabled",
			"Daily NTP Sync",
			gSync,
			true,
			"Wake Wi-Fi briefly to sync RTC"
		),
		fieldMakeNum("scheduledSyncHour", "Daily Sync Hour (0-23)", gSync, 0, 23),
	}

	return {
		version = SCHEMA_VERSION,
		title = "Word Clock Settings",
		customWords = if hasWords then table.clone(customWords :: { string }) else nil,
		fields = fields,
	}
end

local SettingsSchemaModule: TableType = {
	SCHEMA_VERSION = SCHEMA_VERSION,
	settingsCreateDefaults = settingsCreateDefaults,
	schemaGetDocument = schemaGetDocument,
	migrate = migrate,
	settingsMergePatch = settingsMergePatch,
}

return SettingsSchemaModule
