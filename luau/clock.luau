--!strict
-- Portable Luau word-clock app: 5-minute phrases, word-diff VFX, birthdays, buttons, and REST hooks.

local layout = require("layout")
local schema = require("settings_schema")

type RgbColor = schema.RgbColor
type TimeDisplayMode = schema.TimeDisplayMode
type TransitionEffect = schema.TransitionEffect
type SettingsData = schema.SettingsData
type BirthdayRun = { pixels: { number }, entry: schema.BirthdayEntry }
type WordSpan = { pixels: { number }, role: number, key: number }
type ExtraWordOrder = { pixels: { number }, pos: number, id: string }

local N_LED = math.clamp(layout.ledCount, 1, 256)
local N_RGB = N_LED * 3
local R_NONE, R_PRE, R_HR = 0, 1, 2
local BRT_STEPS: { number } = { 10, 25, 45, 70, 100 }
local MOD_WORDS: { string } = { "five", "ten", "a quarter", "twenty", "twenty five", "half" }
local CANON_PRE: { [string]: boolean } = {
	it = true,
	is = true,
	a = true,
	twenty = true,
	half = true,
	five = true,
	ten = true,
	quarter = true,
	to = true,
	past = true,
}

local function wordsCollectExtra(
	dict: { [string]: layout.WordEntry },
	canon: { [string]: boolean }
): { { number } }
	local tmp: { ExtraWordOrder } = {}
	for key, entry in pairs(dict) do
		local normKey = string.lower(key)
		local normId = string.lower(entry.id)
		if not canon[normKey] and not canon[normId] then
			table.insert(tmp, {
				pixels = entry.pixels,
				pos = (entry.row * layout.width) + entry.col,
				id = normId,
			})
		end
	end
	table.sort(tmp, function(a: ExtraWordOrder, b: ExtraWordOrder): boolean
		if a.pos ~= b.pos then
			return a.pos < b.pos
		end
		return a.id < b.id
	end)
	local out: { { number } } = table.create(#tmp)
	for i, item in ipairs(tmp) do
		out[i] = item.pixels
	end
	return out
end

local EXTRA_PRE = wordsCollectExtra(layout.words.prefix, CANON_PRE)
local EXTRA_SUF = wordsCollectExtra(layout.words.suffix, { oclock = true })
local EMBER_U: { number } = { 0.0, 0.25, 0.55, 0.80, 1.0 }
local EMBER_R: { number } = { 0, 255, 255, 140, 0 }
local EMBER_G: { number } = { 0, 235, 110, 15, 0 }
local EMBER_B: { number } = { 0, 170, 20, 0, 0 }

local PRESET_HEX = "ff0000ff8000ffff0080ff0000ff0000ff8000ffff0080ff0000ff8000ffff00ffff0080"
local PRESETS: { RgbColor } = {}
for i = 1, #PRESET_HEX, 6 do
	table.insert(PRESETS, {
		r = tonumber(string.sub(PRESET_HEX, i, i + 1), 16) or 0,
		g = tonumber(string.sub(PRESET_HEX, i + 2, i + 3), 16) or 0,
		b = tonumber(string.sub(PRESET_HEX, i + 4, i + 5), 16) or 0,
	})
end
local WHEEL_HOUR_OFFSET = 7

local bufNew, bufRead, bufWrite = buffer.create, buffer.readu8, buffer.writeu8
local goalBuf, prevGoalBuf, frameBuf = bufNew(N_RGB), bufNew(N_RGB), bufNew(N_RGB)
local roleBuf, prevRoleBuf, seenBuf, stayBuf =
	bufNew(N_LED), bufNew(N_LED), bufNew(N_LED), bufNew(N_LED)
local outPxBuf, inPxBuf, outRgbBuf, inRgbBuf =
	bufNew(N_LED), bufNew(N_LED), bufNew(N_RGB), bufNew(N_RGB)

local settings: SettingsData = schema.settingsCreateDefaults()
local nowTime: DateTimeTable = time.now()
local netState: NetStateTable = net.getState()
local previewSec, previewCfg: SettingsData?, previewTime: DateTimeTable? = 0.0, nil, nil

local curBucket, curHour12, curMonth, curDay = -1, -1, -1, -1
local curOrder: { number }, bdayRuns: { BirthdayRun }, bdayAnim = {}, {}, false

local fxActive, fxFirst, fxMode: TransitionEffect = false, false, "terminal"
local fxSec, fxDurSec, fxP1Sec, fxOutN, fxInN = 0.0, 0.0, 0.0, 0, 0
local fxStep, fxDecay, fxBlinks = 0.09, 5.0, 5

local frameShown, ambSeeded, faceDirty, animSec = false, false, true, 0.0
local editRole, editIdle, editPulse = R_NONE, 0.0, 0.0
local editIdx = 1
local sleeping, sensorPct, curBrt, goalBrt = false, 100, 100.0, 100.0
local portalWanted, bootSynced, lastSyncDay = false, false, -1
local battLogged, lastBattLow = false, false

local function numberIsFinite(v: any): boolean
	return type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge
end

local function byteClamp(v: number): number
	return math.clamp(math.floor(v + 0.5), 0, 255)
end

local function byteLerp(a: number, b: number, t: number): number
	return byteClamp(a + ((b - a) * t))
end

local function colorMatch(a: RgbColor, b: RgbColor): boolean
	return a.r == b.r and a.g == b.g and a.b == b.b
end

local function rgbRead(buf: buffer, px: number): (number, number, number)
	local b = px * 3
	return bufRead(buf, b), bufRead(buf, b + 1), bufRead(buf, b + 2)
end

local function rgbWrite(buf: buffer, px: number, r: number, g: number, b: number)
	local base = px * 3
	bufWrite(buf, base, r)
	bufWrite(buf, base + 1, g)
	bufWrite(buf, base + 2, b)
end

local function frameCopy(src: buffer, idx: number, px: number)
	rgbWrite(frameBuf, px, rgbRead(src, idx))
end

local function frameScale(src: buffer, idx: number, px: number, gain: number)
	local r, g, b = rgbRead(src, idx)
	rgbWrite(frameBuf, px, byteClamp(r * gain), byteClamp(g * gain), byteClamp(b * gain))
end

local function frameIsUnlit(px: number): boolean
	local r, g, b = rgbRead(frameBuf, px)
	return bufRead(roleBuf, px) == R_NONE and r == 0 and g == 0 and b == 0
end

local function hsvChannel(hSec: number, sat: number, val: number, n: number): number
	local k = (n + hSec) % 6.0
	return byteClamp((val - (val * sat * math.clamp(math.min(k, 4.0 - k), 0.0, 1.0))) * 255)
end

local function colorFromHsv(hueDeg: number, sat: number, val: number): (number, number, number)
	local h = (hueDeg % 360.0) / 60.0
	return hsvChannel(h, sat, val, 5.0), hsvChannel(h, sat, val, 3.0), hsvChannel(h, sat, val, 1.0)
end

local function wheelNearestIndex(col: RgbColor): number
	local lo = math.min(col.r, col.g, col.b)
	local hi = math.max(col.r, col.g, col.b)
	local span = hi - lo
	if span <= 0 then
		return 7
	end
	local nr = ((col.r - lo) * 255.0) / span
	local ng = ((col.g - lo) * 255.0) / span
	local nb = ((col.b - lo) * 255.0) / span
	local bestIdx, bestDist = 1, math.huge
	for i, p in ipairs(PRESETS) do
		local dr, dg, db = nr - p.r, ng - p.g, nb - p.b
		local dist = (dr * dr) + (dg * dg) + (db * db)
		if dist < bestDist then
			bestIdx, bestDist = i, dist
		end
	end
	return bestIdx
end

local function previewClear()
	previewSec, previewCfg, previewTime = 0.0, nil, nil
end

local function brightnessPush()
	led.setGlobalBrightness(math.clamp(math.floor(curBrt + 0.5), 0, 100))
end

local function settingsPersist()
	local ok, enc = pcall(store.jsonEncode, settings)
	if ok and type(enc) == "string" then
		pcall(store.saveJson, enc)
	else
		clock.log("error", "Failed to encode settings JSON.")
	end
end

local function editFinish()
	editRole, editIdle = R_NONE, 0.0
	settingsPersist()
end

local function settingsLoad()
	local okL, raw = pcall(store.loadJson)
	local okD, dec: any = false, nil
	if okL and type(raw) == "string" and raw ~= "" then
		okD, dec = pcall(store.jsonDecode, raw)
		if not okD then
			clock.log("warn", "Corrupt settings JSON; using defaults without overwriting.")
		end
	end
	local migrated, upgraded = schema.migrate(if okD then dec else nil)
	settings = migrated
	if upgraded then
		settingsPersist()
		clock.log("info", "Upgraded persisted user settings to schema v1.")
	end
end

local function phraseComputeBucket(
	hour24: number,
	min: number,
	sec: number,
	mode: TimeDisplayMode
): (number, number)
	local safeHour = math.floor(hour24) % 24
	local secInHour = (math.clamp(math.floor(min), 0, 59) * 60) + math.clamp(math.floor(sec), 0, 59)
	local offset = if mode == "nearest" then 150 else 0
	local step = math.clamp(math.floor((secInHour + offset) / 300), 0, 12)
	local bucket = step % 12
	local adj = if step >= 7 then (safeHour + 1) % 24 else safeHour
	local hour12 = if (adj % 12) == 0 then 12 else (adj % 12)
	return bucket, hour12
end

local function phraseAddSpan(list: { WordSpan }, px: { number }?, role: number)
	if px and #px > 0 then
		local r, c = layout.gridCoordFromPixel(px[1])
		local k = ((r or 999) * 65536) + ((c or 999) * 256) + #list
		table.insert(list, { pixels = px, role = role, key = k })
	end
end

local function phraseRebuild(bucket: number, hour12: number, cfg: SettingsData)
	buffer.fill(goalBuf, 0, 0, N_RGB)
	buffer.fill(roleBuf, 0, R_NONE, N_LED)
	buffer.fill(seenBuf, 0, 0, N_LED)
	local spans: { WordSpan }, order: { number } = {}, {}
	local dir = if bucket <= 6 then " past" else " to"
	local mod = if bucket == 0 then "" else MOD_WORDS[math.min(bucket, 12 - bucket)] .. dir
	for key in string.gmatch("it is " .. mod, "%a+") do
		phraseAddSpan(spans, layout.wordGetPrefixPixels(key), R_PRE)
	end
	for _, px in ipairs(EXTRA_PRE) do
		phraseAddSpan(spans, px, R_PRE)
	end
	if bucket == 0 then
		phraseAddSpan(spans, layout.wordGetSuffixPixels("oclock"), R_HR)
		for _, px in ipairs(EXTRA_SUF) do
			phraseAddSpan(spans, px, R_HR)
		end
	end
	phraseAddSpan(spans, layout.wordGetHourPixels(hour12), R_HR)
	table.sort(spans, function(a: WordSpan, b: WordSpan): boolean
		return a.key < b.key
	end)
	for _, sp in ipairs(spans) do
		local c = if sp.role == R_PRE then cfg.prefixColor else cfg.hourColor
		for _, px in ipairs(sp.pixels) do
			if px >= 0 and px < N_LED then
				rgbWrite(goalBuf, px, c.r, c.g, c.b)
				bufWrite(roleBuf, px, sp.role)
				if bufRead(seenBuf, px) == 0 then
					bufWrite(seenBuf, px, 1)
					table.insert(order, px)
				end
			end
		end
	end
	curOrder = order
end

local function diffPackPixels(ord: { number }, src: buffer, pxB: buffer, rgbB: buffer): number
	local n = 0
	for _, px in ipairs(ord) do
		if bufRead(stayBuf, px) == 0 then
			bufWrite(pxB, n, px)
			rgbWrite(rgbB, n, rgbRead(src, px))
			n += 1
		end
	end
	return n
end

local function transitionStart(oldOrder: { number }, cfg: SettingsData)
	for px = 0, N_LED - 1 do
		local keep = bufRead(prevRoleBuf, px) ~= R_NONE and bufRead(roleBuf, px) ~= R_NONE
		bufWrite(stayBuf, px, if keep then 1 else 0)
	end
	local outN = diffPackPixels(oldOrder, prevGoalBuf, outPxBuf, outRgbBuf)
	local inN = diffPackPixels(curOrder, goalBuf, inPxBuf, inRgbBuf)
	local eff: TransitionEffect = cfg.transitionEffect
	local s = math.clamp(cfg.transitionCharStepMs, 30, 400) / 1000.0
	local d = math.clamp(cfg.transitionDecayMs, 500, 8000) / 1000.0
	local bl = math.clamp(math.floor(cfg.cursorBlinkCount + 0.5), 0, 10)
	fxMode = eff
	fxOutN, fxInN, fxStep, fxDecay, fxBlinks, fxSec = outN, inN, s, d, bl, 0.0
	local dur = 0.0
	if eff == "terminal" then
		fxP1Sec = if outN > 0 then (bl * 0.5) + (outN * s) else 0.0
		local p2 = if inN == 0 then 0.0 elseif bl > 0 then ((inN - 1) * s) + (bl * 0.5) else inN * s
		dur = fxP1Sec + p2
	elseif eff == "snake_fade" or eff == "ember_dissolve" then
		local span = if eff == "ember_dissolve" then math.min(d, 2.2) else d
		local mul = if eff == "ember_dissolve" then 0.45 else 0.35
		local a = if outN > 0 then (((outN - 1) * s) + span) else 0.0
		local b = if inN > 0 then ((outN * s * mul) + ((inN - 1) * s) + span) else 0.0
		dur = math.max(a, b)
	elseif eff == "matrix_drop" then
		local rs, p1, p2 = s * 0.65, 0.0, 0.0
		for i = 0, outN - 1 do
			local r = layout.gridCoordFromPixel(bufRead(outPxBuf, i)) or 1
			p1 = math.max(p1, (i * s * 0.25) + ((layout.height + 3 - r) * rs))
		end
		for i = 0, inN - 1 do
			local r = layout.gridCoordFromPixel(bufRead(inPxBuf, i)) or 1
			p2 = math.max(p2, (i * s * 0.35) + (r * rs))
		end
		fxP1Sec, dur = p1, p1 + p2
	elseif eff == "cipher_roll" then
		local a = if outN > 0 then (((outN - 1) * s * 0.5) + (s * 5.0)) else 0.0
		local b = if inN > 0 then ((outN * s * 0.5) + ((inN + 2) * s)) else 0.0
		dur = math.max(a, b)
	end
	fxDurSec = dur
	if (outN == 0 and inN == 0) or dur <= 0.0 then
		fxActive = false
		return
	end
	fxActive, fxFirst = true, true
end

local function transitionTerminal()
	local t, outN, inN, s, bl = fxSec, fxOutN, fxInN, fxStep, fxBlinks
	local pxB, rgbB, hi, cur = inPxBuf, inRgbBuf, -1, -1
	if outN > 0 and t < fxP1Sec then
		local pre = bl * 0.5
		pxB, rgbB = outPxBuf, outRgbBuf
		hi = if t < pre then outN - 1 else (outN - 1) - math.floor((t - pre) / s)
		cur = if t < pre and (t % 0.5) >= 0.25 then -1 else hi
	elseif inN > 0 then
		local t2, typeSec = math.max(0.0, t - fxP1Sec), (if bl > 0 then inN - 1 else inN) * s
		hi = if t2 < typeSec then math.clamp(math.floor(t2 / s), 0, inN - 1) else inN - 1
		cur = if t2 >= typeSec and ((t2 - typeSec) % 0.5) >= 0.25 then -1 else hi
	end
	for idx = 0, hi do
		local r, g, b = rgbRead(rgbB, idx)
		if idx == cur then
			local hiLum = r >= 200 and g >= 200 and b >= 200
			r, g, b = if hiLum then 0 else 255, if hiLum then 225 else 255, 255
		end
		rgbWrite(frameBuf, bufRead(pxB, idx), r, g, b)
	end
end

local function transitionStagger(n: number, pxB: buffer, rgbB: buffer, t0: number, out: boolean)
	local ember = fxMode == "ember_dissolve"
	local dur = if ember then math.min(fxDecay, 2.2) else fxDecay
	for i = 0, n - 1 do
		local raw = (fxSec - t0 - (i * fxStep)) / dur
		local u, px = if out then raw else 1.0 - raw, bufRead(pxB, i)
		if ember then
			if u <= 0.0 then
				frameCopy(rgbB, i, px)
			elseif u < 1.0 then
				local seg = if u < 0.25 then 1 elseif u < 0.55 then 2 elseif u < 0.80 then 3 else 4
				local r0, g0, b0 = rgbRead(rgbB, i)
				if seg > 1 then
					r0, g0, b0 = EMBER_R[seg], EMBER_G[seg], EMBER_B[seg]
				end
				local k =
					math.clamp((u - EMBER_U[seg]) / (EMBER_U[seg + 1] - EMBER_U[seg]), 0.0, 1.0)
				local r, g = byteLerp(r0, EMBER_R[seg + 1], k), byteLerp(g0, EMBER_G[seg + 1], k)
				rgbWrite(frameBuf, px, r, g, byteLerp(b0, EMBER_B[seg + 1], k))
			end
		else
			local c = math.clamp(1.0 - u, 0.0, 1.0)
			local gain = c * c * (3.0 - (2.0 * c))
			if gain > 0.002 then
				frameScale(rgbB, i, px, gain)
			end
		end
	end
end

local function transitionMatrixTrail(
	col: number,
	headR: number,
	minR: number,
	rgbB: buffer,
	i: number
)
	local wr, wg, wb = rgbRead(rgbB, i)
	for off = 0, 2 do
		local px = if headR - off >= minR then layout.pixelFromGrid(headR - off, col) else nil
		if px and px >= 0 and px < N_LED and bufRead(stayBuf, px) == 0 then
			local r, g, b = wr, wg, wb
			if off == 0 and rgbB == inRgbBuf then
				r, g, b = byteLerp(wr, 255, 0.55), byteLerp(wg, 255, 0.55), byteLerp(wb, 255, 0.55)
			elseif off > 0 then
				local sc = if off == 1 then 0.45 else 0.15
				r, g, b = byteClamp(wr * sc), byteClamp(wg * sc), byteClamp(wb * sc)
			end
			local cr, cg, cb = rgbRead(frameBuf, px)
			rgbWrite(frameBuf, px, math.max(cr, r), math.max(cg, g), math.max(cb, b))
		end
	end
end

local function transitionMatrix()
	local isIn = not (fxOutN > 0 and fxSec < fxP1Sec)
	local cnt = if isIn then fxInN else fxOutN
	local pxB, rgbB = if isIn then inPxBuf else outPxBuf, if isIn then inRgbBuf else outRgbBuf
	local el = if isIn then math.max(0.0, fxSec - fxP1Sec) else fxSec
	local stag, rs = if isIn then 0.35 else 0.25, fxStep * 0.65
	for i = 0, cnt - 1 do
		local px, t0 = bufRead(pxB, i), i * fxStep * stag
		if not isIn and el < t0 then
			frameCopy(rgbB, i, px)
		elseif el >= t0 then
			local sr, sc = layout.gridCoordFromPixel(px)
			local r0, steps = sr or 1, math.floor((el - t0) / rs)
			if isIn and steps >= r0 then
				frameCopy(rgbB, i, px)
			else
				local minR = if isIn then 1 else r0
				transitionMatrixTrail(sc or 1, minR + steps, minR, rgbB, i)
			end
		end
	end
end

local function transitionCipher()
	local t, s = fxSec, fxStep
	local slot, dur = math.floor(t / 0.045), s * 5.0
	for i = 0, fxOutN - 1 do
		local px, t0 = bufRead(outPxBuf, i), i * s * 0.5
		if t < t0 then
			frameCopy(outRgbBuf, i, px)
		elseif t < (t0 + dur) then
			local h = (((px + 19) * 25173) + ((slot + i + 7) * 13849)) % 65536
			if (h % 5) ~= 0 then
				local v = (0.3 + (0.7 * ((h % 97) / 97))) * (1 - ((t - t0) / dur))
				rgbWrite(frameBuf, px, colorFromHsv(h % 360, 0.65, v))
			end
		end
	end
	local fBase, lBase = fxOutN * s * 0.35, (fxOutN * s * 0.5) + (s * 3.0)
	for i = 0, fxInN - 1 do
		local px = bufRead(inPxBuf, i)
		if t >= (lBase + (i * s)) then
			frameCopy(inRgbBuf, i, px)
		elseif t >= (fBase + (i * s * 0.35)) then
			local h = (((px + 120) * 25173) + ((slot + (i * 3) + 7) * 13849)) % 65536
			rgbWrite(frameBuf, px, colorFromHsv(h % 360, 0.8, 0.2 + (0.4 * ((h % 89) / 89))))
		end
	end
end

local function birthdayRebuild(month: number, day: number, cfg: SettingsData)
	local runs: { BirthdayRun }, anim = {}, false
	for _, e in ipairs(cfg.birthdays) do
		if e.month == month and e.day == day then
			local pix: { number }, seen: { [number]: boolean } = {}, {}
			for _, w in ipairs(e.words) do
				for _, px in ipairs(layout.wordGetCustomPixels(w) or {}) do
					if px >= 0 and px < N_LED and not seen[px] then
						seen[px] = true
						table.insert(pix, px)
					end
				end
			end
			if #pix > 0 then
				anim = anim or (e.effect ~= "solid")
				table.insert(runs, { pixels = pix, entry = e })
			end
		end
	end
	curMonth, curDay, bdayRuns, bdayAnim = month, day, runs, anim
end

local function brightnessTarget(): number
	if sleeping then
		return 0
	end
	local cfg = previewCfg or settings
	local pct = cfg.manualBrightnessPct
	if netState.jp1Mode == "sensor" then
		local ratio = (math.clamp(sensorPct, 10, 100) - 10.0) / 90.0
		pct =
			math.floor(cfg.ambientMinPct + (ratio * (cfg.ambientMaxPct - cfg.ambientMinPct)) + 0.5)
	end
	local hr = (previewTime or nowTime).hour
	if cfg.nightDimEnabled and (hr >= 23 or hr < 6) then
		pct = math.min(pct, 20)
	end
	return math.clamp(pct, 0, 100)
end

local function birthdayPaint(run: BirthdayRun)
	local e = run.entry
	local p, s, eff = e.primaryColor, e.secondaryColor, e.effect
	local hueStep = 360.0 / math.max(#run.pixels, 6)
	local pulse = 0.5 - (0.5 * math.cos(animSec * math.pi * 1.6))
	local same = colorMatch(p, s)
	for idx, px in ipairs(run.pixels) do
		if frameIsUnlit(px) then
			local r, g, b = p.r, p.g, p.b
			if eff == "rainbow" then
				r, g, b = colorFromHsv((animSec * 90.0) + ((idx - 1) * hueStep), 1.0, 1.0)
			elseif eff == "pulse" and same then
				local sc = 0.35 + (0.65 * pulse)
				r, g, b = byteClamp(p.r * sc), byteClamp(p.g * sc), byteClamp(p.b * sc)
			elseif eff ~= "solid" then
				local wave = 0.5 + (0.5 * math.sin((animSec * 4.0) - ((idx - 1) * 0.75)))
				local k = if eff == "pulse" then pulse else wave
				r, g, b = byteLerp(p.r, s.r, k), byteLerp(p.g, s.g, k), byteLerp(p.b, s.b, k)
			end
			rgbWrite(frameBuf, px, r, g, b)
		end
	end
end

local function frameRender()
	faceDirty = false
	if fxActive then
		buffer.fill(frameBuf, 0, 0, N_RGB)
		for px = 0, N_LED - 1 do
			if bufRead(stayBuf, px) == 1 then
				frameCopy(goalBuf, px, px)
			end
		end
		if fxMode == "terminal" then
			transitionTerminal()
		elseif fxMode == "snake_fade" or fxMode == "ember_dissolve" then
			local mul = if fxMode == "ember_dissolve" then 0.45 else 0.35
			transitionStagger(fxOutN, outPxBuf, outRgbBuf, 0.0, true)
			transitionStagger(fxInN, inPxBuf, inRgbBuf, fxOutN * fxStep * mul, false)
		elseif fxMode == "matrix_drop" then
			transitionMatrix()
		elseif fxMode == "cipher_roll" then
			transitionCipher()
		end
	else
		buffer.copy(frameBuf, 0, goalBuf, 0, N_RGB)
	end
	if editRole ~= R_NONE then
		local sc = 0.775 + (0.225 * math.cos(editPulse * math.pi * 3.0))
		for px = 0, N_LED - 1 do
			if bufRead(roleBuf, px) == editRole then
				frameScale(frameBuf, px, px, sc)
			end
		end
	end
	for _, run in ipairs(bdayRuns) do
		birthdayPaint(run)
	end
	if (previewTime or nowTime).batteryLow and frameIsUnlit(0) then
		rgbWrite(frameBuf, 0, 180, 60, 0)
	end
	led.clear()
	for px = 0, N_LED - 1 do
		local r, g, b = rgbRead(frameBuf, px)
		if r > 0 or g > 0 or b > 0 then
			led.setPixel(px, r, g, b, 100)
		end
	end
	led.show()
	frameShown = true
end

local function brightnessSnap()
	goalBrt = brightnessTarget()
	curBrt = goalBrt
	brightnessPush()
	if frameShown then
		frameRender()
	else
		faceDirty = true
	end
end

local function visualSync(force: boolean)
	local now, cfg = previewTime or nowTime, previewCfg or settings
	if now.batteryLow ~= lastBattLow then
		lastBattLow, faceDirty = now.batteryLow, true
		if now.batteryLow and not battLogged then
			battLogged = true
			clock.log("warn", "RTC battery low or oscillator stop flag detected.")
		end
	end
	if force or now.month ~= curMonth or now.day ~= curDay then
		birthdayRebuild(now.month, now.day, cfg)
		faceDirty = true
	end
	local bucket, hour12 = phraseComputeBucket(now.hour, now.min, now.sec, cfg.timeDisplayMode)
	if force then
		fxActive, curBucket, curHour12, faceDirty = false, bucket, hour12, true
		phraseRebuild(bucket, hour12, cfg)
	elseif bucket ~= curBucket or hour12 ~= curHour12 then
		local prevB, oldOrder = curBucket, curOrder
		buffer.copy(prevGoalBuf, 0, goalBuf, 0, N_RGB)
		buffer.copy(prevRoleBuf, 0, roleBuf, 0, N_LED)
		curBucket, curHour12, faceDirty = bucket, hour12, true
		phraseRebuild(bucket, hour12, cfg)
		local canFx = frameShown and prevB >= 0 and cfg.transitionEffect ~= "none"
		if canFx and not sleeping and editRole == R_NONE then
			transitionStart(oldOrder, cfg)
		else
			fxActive = false
		end
	end
	goalBrt = brightnessTarget()
	if force then
		if netState.jp1Mode == "button" or not frameShown then
			brightnessSnap()
		else
			frameRender()
		end
	end
end

local function ntpEvaluate(now: DateTimeTable)
	local ready = settings.scheduledSyncEnabled and netState.hasSavedCredentials
	if not ready or netState.mode ~= "off" then
		return
	end
	if not bootSynced and (not now.valid or now.batteryLow) then
		bootSynced = true
		net.requestSync()
	elseif now.valid and now.hour == settings.scheduledSyncHour and now.min == 5 then
		local dayKey = (now.year * 10000) + (now.month * 100) + now.day
		if dayKey ~= lastSyncDay then
			lastSyncDay = dayKey
			net.requestSync()
		end
	end
end

local function httpJson(status: number, payload: any): HttpResponseTable
	local okE, enc = pcall(store.jsonEncode, payload)
	local ok = okE and type(enc) == "string"
	return {
		status = if ok then status else 500,
		contentType = "application/json",
		body = if ok then enc else '{"error":"encode_failed"}',
	}
end

local function httpClamp(v: any, lo: number, hi: number, def: number): number
	return if numberIsFinite(v) then math.clamp(math.floor((v :: number) + 0.5), lo, hi) else def
end

local function onNetState(st: NetStateTable)
	local prevJp1, m = netState.jp1Mode, st.mode
	netState, portalWanted = st, st.portalActive
	local netLed: IndicatorMode = if m == "connecting"
		then "blink_fast"
		elseif m == "error" then "blink_slow"
		elseif m == "off" then "off"
		else "breathe"
	led.setIndicator("internet", netLed)
	led.setIndicator("status", if m == "error" then "blink_slow" else "breathe")
	if st.jp1Mode ~= prevJp1 then
		if st.jp1Mode == "button" then
			ambSeeded = false
			brightnessSnap()
		else
			goalBrt = brightnessTarget()
		end
	end
	ntpEvaluate(nowTime)
end

local function onInit()
	frameShown, ambSeeded, fxActive = false, false, false
	settingsLoad()
	led.setCount(N_LED)
	nowTime, netState = time.now(), net.getState()
	onNetState(netState)
	visualSync(true)
	clock.log("info", "Luau word clock v1 initialized.")
end

local function onTick(now: DateTimeTable)
	nowTime = now
	visualSync(false)
	ntpEvaluate(now)
end

local function onRender(dtSec: number): boolean
	local dt = if numberIsFinite(dtSec) and dtSec > 0.0 then dtSec else 0.0
	animSec = (animSec + dt) % 86400.0
	if previewSec > 0.0 then
		previewSec -= dt
		if previewSec <= 0.0 then
			previewClear()
			visualSync(true)
		end
	end
	if editRole ~= R_NONE then
		editIdle, editPulse, faceDirty = editIdle + dt, editPulse + dt, true
		if editIdle >= 30.0 then
			editFinish()
		end
	end
	if fxActive then
		if fxFirst then
			fxFirst = false
		else
			fxSec += dt
		end
		if fxSec >= fxDurSec then
			fxActive = false
		end
		faceDirty = true
	end
	local brtDelta = goalBrt - curBrt
	local brtAnim = math.abs(brtDelta) > 0.05
	if brtAnim then
		local step = math.max(0.5, dt * 90.0)
		curBrt += math.clamp(brtDelta, -step, step)
		brtAnim = math.abs(goalBrt - curBrt) > 0.05
		if not brtAnim then
			curBrt = goalBrt
		end
		brightnessPush()
		faceDirty = true
	end
	if faceDirty or bdayAnim then
		frameRender()
	end
	return fxActive or brtAnim or (editRole ~= R_NONE) or bdayAnim or (previewSec > 0.0)
end

local function onButton(button: ButtonId, action: ButtonAction)
	if button == "color" then
		if action == "held" then
			if previewSec > 0.0 then
				previewClear()
				visualSync(true)
			end
			fxActive, editIdle, editPulse, faceDirty = false, 0.0, 0.0, true
			if editRole == R_NONE then
				editRole, editIdx = R_PRE, wheelNearestIndex(settings.prefixColor)
			elseif editRole == R_PRE then
				editRole, editIdx = R_HR, wheelNearestIndex(settings.hourColor)
			else
				editFinish()
			end
		elseif action == "press_released" then
			if editRole == R_NONE then
				previewClear()
				local preIdx = (wheelNearestIndex(settings.prefixColor) % #PRESETS) + 1
				local hrIdx = ((preIdx - 1 + WHEEL_HOUR_OFFSET) % #PRESETS) + 1
				settings.prefixColor = table.clone(PRESETS[preIdx])
				settings.hourColor = table.clone(PRESETS[hrIdx])
				visualSync(true)
				settingsPersist()
			else
				local hadPreview = previewSec > 0.0
				previewClear()
				editIdx = (editIdx % #PRESETS) + 1
				local col = table.clone(PRESETS[editIdx])
				if editRole == R_PRE then
					settings.prefixColor = col
				else
					settings.hourColor = col
				end
				editIdle, faceDirty = 0.0, true
				if hadPreview then
					visualSync(true)
				else
					phraseRebuild(curBucket, curHour12, settings)
				end
			end
		end
	elseif button == "light" then
		if action == "held" then
			local hadPreview = previewSec > 0.0
			previewClear()
			sleeping = not sleeping
			fxActive = fxActive and not sleeping
			if hadPreview then
				curBrt = brightnessTarget()
				brightnessPush()
				visualSync(true)
			else
				brightnessSnap()
			end
		elseif action == "press_released" then
			local hadPreview = previewSec > 0.0
			previewClear()
			if sleeping then
				sleeping = false
				if hadPreview then
					curBrt = brightnessTarget()
					brightnessPush()
					visualSync(true)
				else
					brightnessSnap()
				end
			elseif netState.jp1Mode == "button" then
				local nxt = BRT_STEPS[1]
				for _, v in ipairs(BRT_STEPS) do
					if v > settings.manualBrightnessPct then
						nxt = v
						break
					end
				end
				settings.manualBrightnessPct = nxt
				if hadPreview then
					visualSync(true)
				else
					brightnessSnap()
				end
				settingsPersist()
			elseif hadPreview then
				visualSync(true)
			end
		end
	elseif button == "wifi" and action == "held" then
		portalWanted = not portalWanted
		net.setPortal(portalWanted)
		led.setIndicator("internet", if portalWanted then "blink_fast" else "off")
	end
end

local function onAmbient(brightnessPct: number)
	sensorPct = math.clamp(math.floor(brightnessPct + 0.5), 10, 100)
	if netState.jp1Mode == "sensor" then
		local snap = not ambSeeded or not frameShown
		ambSeeded = true
		if not sleeping then
			goalBrt = brightnessTarget()
			if snap then
				curBrt, faceDirty = goalBrt, true
				brightnessPush()
			end
		end
	end
end

local function onHttp(method: string, path: string, body: string): HttpResponseTable
	local m = string.upper(method)
	local p = string.gsub(string.match(path, "^[^?]*") or "", "^/?(.-)/?$", "/%1")
	if m == "GET" and p == "/schema" then
		return httpJson(200, schema.schemaGetDocument(layout.wordListCustom()))
	elseif m == "GET" and p == "/settings" then
		return httpJson(200, settings)
	elseif m == "GET" and p == "/layout" then
		local custom = layout.wordListCustom()
		return httpJson(200, {
			width = layout.width,
			height = layout.height,
			ledCount = layout.ledCount,
			wiring = layout.wiring,
			rows = layout.rows,
			hasCustomWords = #custom > 0,
			customWords = if #custom > 0 then custom else nil,
		})
	elseif m == "POST" and (p == "/settings" or p == "/preview") then
		local okD, dec = pcall(store.jsonDecode, body)
		if not okD or type(dec) ~= "table" then
			return httpJson(400, { error = "invalid_json" })
		end
		previewClear()
		if p == "/preview" then
			if dec.clear ~= true and dec.durationSec ~= 0 then
				local dVal = dec.durationSec
				previewSec =
					math.clamp(if numberIsFinite(dVal) then dVal :: number else 10.0, 1.0, 120.0)
				if type(dec.settings) == "table" then
					previewCfg = schema.settingsMergePatch(settings, dec.settings)
				end
				local td = dec.testDate
				if type(td) == "table" then
					local pt = table.clone(nowTime)
					pt.year = httpClamp(td.year, 2000, 2099, pt.year)
					pt.month = httpClamp(td.month, 1, 12, pt.month)
					pt.day = httpClamp(td.day, 1, 31, pt.day)
					pt.hour = httpClamp(td.hour, 0, 23, pt.hour)
					pt.min = httpClamp(td.min, 0, 59, pt.min)
					pt.sec = httpClamp(td.sec, 0, 59, 0)
					pt.valid, pt.batteryLow, previewTime = true, false, pt
				end
				sleeping = false
			end
			visualSync(true)
			local on = previewSec > 0.0
			return httpJson(
				200,
				{ ok = true, previewActive = on, durationSec = if on then previewSec else nil }
			)
		end
		editRole, editIdle, sleeping = R_NONE, 0.0, false
		local patch = if type(dec.values) == "table" then dec.values else dec
		settings = schema.settingsMergePatch(settings, patch)
		visualSync(true)
		settingsPersist()
		return httpJson(200, settings)
	end
	return httpJson(404, { error = "not_found" })
end

clock.register({
	onInit = onInit,
	onTick = onTick,
	onRender = onRender,
	onButton = onButton,
	onAmbient = onAmbient,
	onNetState = onNetState,
	onHttp = onHttp,
})
