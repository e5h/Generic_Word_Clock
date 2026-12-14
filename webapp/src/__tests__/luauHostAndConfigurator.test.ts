import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildLuauBundle } from "../codegen/luauCodegen";
import {
  PhraseInspectorBar,
  computePhraseWordIds,
} from "../components/PhraseInspectorBar";
import { SettingsConfiguratorPanel } from "../configurator/SettingsConfiguratorPanel";
import { computeFaceGeometryMetrics } from "../openscad/scadGenerator";
import {
  POSIX_TZ_PRESETS,
  createClockConnectionOrchestrator,
  detectBrowserPosixTimezone,
  resolveHardwareConfigTzAfterDevicePoll,
} from "../serial/ClockConnectionContext";
import { WebSerialClockClient } from "../serial/serialProtocol";
import {
  computeStencilTextureDimensions,
  computeThreeLinearChannelFromHardwarePwm,
  computeThreeWorldCellCenter,
} from "../simulator/Clock3DCanvas";
import {
  StudioRuntimeContext,
  createOptimisticSettingsController,
  type StudioRuntimeValue,
} from "../simulator/StudioRuntimeContext";
import {
  LuauClockHost,
  applyHardwareGammaAndDimFloor,
  createMemorySettingsStore,
  normalizeSettingsDataFromJson,
} from "../simulator/luauHost";
import { solveLayoutCandidates } from "../solver/solver";
import {
  DEFAULT_SCORE_WEIGHTS,
  buildDeskClockPresetSolution,
  computeFlooredPhraseBucket,
  computePhraseBucket,
} from "../solver/vocabulary";
import type {
  SchemaDocument,
  SettingsData,
  ShellHardwareConfig,
} from "../types/clockHost";
import type { StudioWorkspaceContext } from "../types/studio";
import { DESK_CLOCK_WIRING, buildGridWiringMap } from "../wiring/wiring";

function getPixelGammaRgb(
  frame: { gammaRgb: Uint8Array },
  px: number,
): [number, number, number] {
  const base = px * 3;
  return [frame.gammaRgb[base], frame.gammaRgb[base + 1], frame.gammaRgb[base + 2]];
}

function isPixelLit(frame: { gammaRgb: Uint8Array }, px: number): boolean {
  const [r, g, b] = getPixelGammaRgb(frame, px);
  return r > 0 || g > 0 || b > 0;
}

describe("LuauClockHost 1:1 Hardware Parity & Schema Configurator Round-Trips", () => {
  it("matches esp32-c3-web/main/rgb_rmt.c gamma-2.0 and non-zero dim-floor LED math", () => {
    expect(applyHardwareGammaAndDimFloor(0, 100)).toBe(0);
    expect(applyHardwareGammaAndDimFloor(255, 0)).toBe(0);
    expect(applyHardwareGammaAndDimFloor(255, 100)).toBe(255);

    // Mid-scale gamma-2.0 check: 128 at 100% -> round(255 * (128/255)^2) = 64
    expect(applyHardwareGammaAndDimFloor(128, 100)).toBe(64);

    // Non-zero dim-floor preservation (`effectivePct >= 5` and `channel * effectivePct >= 128`)
    expect(applyHardwareGammaAndDimFloor(30, 5)).toBe(1);
    expect(applyHardwareGammaAndDimFloor(26, 5)).toBe(1); // 26 * 5 = 130 >= 128
    expect(applyHardwareGammaAndDimFloor(25, 5)).toBe(0); // 25 * 5 = 125 < 128
    expect(applyHardwareGammaAndDimFloor(255, 4)).toBe(0); // effectivePct < 5 -> no floor

    // Three.js linear input from gammaRgb (`rgb_rmt.c` gamma-2.0 PWM):
    // 10% brightness white (pwm=3) -> max(0.025, 3/255) = 0.025 (~19% sRGB, never washed out at 77%!)
    expect(computeThreeLinearChannelFromHardwarePwm(0, 255)).toBe(0);
    expect(computeThreeLinearChannelFromHardwarePwm(3, 255)).toBeCloseTo(0.025, 5);
    expect(computeThreeLinearChannelFromHardwarePwm(64, 255)).toBeCloseTo(64 / 255, 5);
    expect(computeThreeLinearChannelFromHardwarePwm(255, 255)).toBe(1);
  });

  it("seeds dark-room JP1=sensor brightness without flash, steps LIGHT button in button mode, and sleeps at 0 Hz when static", async () => {
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "sensor",
      initialAmbientPct: 10, // Dark room 10%
      initialTime: {
        year: 2026,
        month: 3,
        day: 10,
        hour: 9,
        min: 25,
        sec: 0,
        wday: 2,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(deskBundle);

      // Immediately snapped to dark-room minimum (10%) on first boot frame without slewing from 100%!
      expect(host.getCommittedFrame().globalBrightnessPct).toBe(10);
      // Static time phrase with no active transitions/birthdays/edit -> 0 Hz idle sleep!
      expect(host.getWantsFrames()).toBe(false);

      // In sensor mode, LIGHT button presses on GPIO5 are ignored (matching button.c).
      await host.pressButton("light", "press_released");
      expect(host.getCommittedFrame().globalBrightnessPct).toBe(10);

      // Switch JP1 jumper to "button" mode -> snaps to manualBrightnessPct (100%).
      await host.setJp1Mode("button");
      expect(host.getCommittedFrame().globalBrightnessPct).toBe(100);

      // Short press LIGHT cycles {10, 25, 45, 70, 100} and persists!
      const expectedSteps = [10, 25, 45, 70, 100];
      for (const stepPct of expectedSteps) {
        await host.pressButton("light", "press_released");
        expect(host.getCommittedFrame().globalBrightnessPct).toBe(stepPct);
      }

      // Hold LIGHT puts display to sleep (0%); next tap wakes back to 100%.
      await host.pressButton("light", "held");
      expect(host.getCommittedFrame().globalBrightnessPct).toBe(0);
      await host.pressButton("light", "press_released");
      expect(host.getCommittedFrame().globalBrightnessPct).toBe(100);
    } finally {
      await host.destroy();
    }
  });

  it("runs COLOR button hold/tap edit cycle, pulses active group, and persists without redundant flash writes", async () => {
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "button",
      initialTime: {
        year: 2026,
        month: 4,
        day: 15,
        hour: 12,
        min: 0,
        sec: 0,
        wday: 3,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(deskBundle);
      expect(host.getWantsFrames()).toBe(false);

      // Idle short-presses on COLOR step the 100% saturated 12-step rainbow wheel monotonically (+1 on both prefix & hour)
      const expectedWheel = [
        { r: 255, g: 0, b: 0 },
        { r: 255, g: 128, b: 0 },
        { r: 255, g: 255, b: 0 },
        { r: 128, g: 255, b: 0 },
        { r: 0, g: 255, b: 0 },
        { r: 0, g: 255, b: 128 },
        { r: 0, g: 255, b: 255 },
        { r: 0, g: 128, b: 255 },
        { r: 0, g: 0, b: 255 },
        { r: 128, g: 0, b: 255 },
        { r: 255, g: 0, b: 255 },
        { r: 255, g: 0, b: 128 },
      ];
      for (let step = 1; step <= 12; step++) {
        await host.pressButton("color", "press_released");
        expect(host.getWantsFrames()).toBe(false);
        const cur = JSON.parse(
          (await host.invokeHttp("GET", "/settings", "")).body,
        ) as SettingsData;
        const preIdx = (7 - 1 + step) % 12;
        const hrIdx = (preIdx + 7) % 12;
        expect(cur.prefixColor).toEqual(expectedWheel[preIdx]);
        expect(cur.hourColor).toEqual(expectedWheel[hrIdx]);
        expect(
          Math.min(cur.prefixColor.r, cur.prefixColor.g, cur.prefixColor.b),
        ).toBe(0);
        expect(
          Math.min(cur.hourColor.r, cur.hourColor.g, cur.hourColor.b),
        ).toBe(0);
      }
      expect(store.getWriteCount()).toBe(12);

      // 1st COLOR hold -> enters EDIT_PREFIX (60 Hz pulsing active)
      await host.pressButton("color", "held");
      expect(host.getWantsFrames()).toBe(true);

      // Tap COLOR -> steps prefixColor from preset #7 Cyan (0,255,255) to preset #8 Azure (0,128,255)
      await host.pressButton("color", "press_released");

      // 2nd COLOR hold -> advances to EDIT_HOUR
      await host.pressButton("color", "held");
      expect(host.getWantsFrames()).toBe(true);

      // Tap COLOR -> steps hourColor from preset #2 Orange (255,128,0) to preset #3 Yellow (255,255,0)
      await host.pressButton("color", "press_released");

      // 3rd COLOR hold -> saves to store and exits edit mode back to 0 Hz sleep!
      await host.pressButton("color", "held");
      expect(host.getWantsFrames()).toBe(false);
      expect(store.getWriteCount()).toBe(13);

      const getRes = await host.invokeHttp("GET", "/settings", "");
      expect(getRes.status).toBe(200);
      const saved = JSON.parse(getRes.body) as SettingsData;
      expect(saved.prefixColor).toEqual({ r: 0, g: 128, b: 255 });
      expect(saved.hourColor).toEqual({ r: 255, g: 255, b: 0 });

      // Posting identical settings skips byte-identical store write!
      const writesBefore = store.getWriteCount();
      const postSame = await host.invokeHttp("POST", "/settings", JSON.stringify(saved));
      expect(postSame.status).toBe(200);
      expect(store.getWriteCount()).toBe(writesBefore);
    } finally {
      await host.destroy();
    }
  });

  it("round-trips GET /schema & POST/GET /settings with nested birthdays, renders rainbow & snake overlays, and preserves settings across hot-reload", async () => {
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "button",
      initialTime: {
        year: 2026,
        month: 1,
        day: 20,
        hour: 9,
        min: 25,
        sec: 0,
        wday: 2,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(deskBundle);

      // 1. Verify GET /schema returns customWords & table_list birthday descriptors
      const schemaRes = await host.invokeHttp("GET", "/schema", "");
      expect(schemaRes.status).toBe(200);
      const schema = JSON.parse(schemaRes.body) as SchemaDocument;
      expect(schema.version).toBe(1);
      expect(schema.customWords).toEqual(["MY", "HAPPY", "BDAY"]);
      const bdayField = schema.fields.find((f) => f.key === "birthdays");
      expect(bdayField?.type).toBe("table_list");
      expect(bdayField?.itemFields?.length).toBe(7);

      // 2. Verify initial empty birthdays serializes as `{}` (ESP32 cJSON parity) and normalizes to `[]`
      const initSettingsRes = await host.invokeHttp("GET", "/settings", "");
      const rawInitSettings = JSON.parse(initSettingsRes.body) as SettingsData;
      expect(rawInitSettings.birthdays).toEqual({});
      const initSettings = normalizeSettingsDataFromJson(rawInitSettings);
      expect(initSettings.birthdays).toEqual([]);

      // 3. POST /settings with nested rainbow & snake birthdays + unicode emoji label
      const patch = {
        prefixColor: { r: 34, g: 211, b: 238 },
        hourColor: { r: 251, g: 146, b: 60 },
        birthdays: [
          {
            month: 5,
            day: 14,
            label: "🎂 Alice Bday",
            words: ["MY", "HAPPY", "BDAY"],
            effect: "rainbow",
            primaryColor: { r: 255, g: 80, b: 190 },
            secondaryColor: { r: 40, g: 220, b: 255 },
          },
          {
            month: 10,
            day: 31,
            label: "Spooky Day",
            words: ["HAPPY"],
            effect: "snake",
            primaryColor: { r: 255, g: 110, b: 0 },
            secondaryColor: { r: 160, g: 30, b: 255 },
          },
        ],
      };

      const postRes = await host.invokeHttp("POST", "/settings", JSON.stringify(patch));
      expect(postRes.status).toBe(200);

      const getAfterPost = await host.invokeHttp("GET", "/settings", "");
      const roundTripped = JSON.parse(getAfterPost.body) as SettingsData;
      expect(roundTripped.prefixColor).toEqual({ r: 34, g: 211, b: 238 });
      expect(roundTripped.hourColor).toEqual({ r: 251, g: 146, b: 60 });
      expect(roundTripped.transitionStyle).toBeUndefined();
      expect(roundTripped.transitionMs).toBeUndefined();
      expect(roundTripped.birthdays).toHaveLength(2);
      expect(roundTripped.birthdays[0]).toEqual(patch.birthdays[0]);
      expect(roundTripped.birthdays[1]).toEqual(patch.birthdays[1]);

      // On Jan 20 (non-birthday), HAPPY ([92, 87, 72, 67, 52]), MY ([10, 9]), and BDAY ([34, 25, 14, 5]) are unlit
      const janFrame = host.getCommittedFrame();
      expect(isPixelLit(janFrame, 90)).toBe(true); // IT pixel 90 lit
      expect(isPixelLit(janFrame, 92)).toBe(false); // HAPPY pixel 92 unlit
      expect(isPixelLit(janFrame, 10)).toBe(false); // MY pixel 10 unlit
      expect(isPixelLit(janFrame, 34)).toBe(false); // BDAY pixel 34 unlit

      // 4. Jump calendar to May 14 -> rainbow birthday lights MY + HAPPY + BDAY alongside time phrase!
      await host.tick({
        year: 2026,
        month: 5,
        day: 14,
        hour: 9,
        min: 25,
        sec: 0,
        wday: 4,
        valid: true,
        batteryLow: false,
      });
      expect(host.getWantsFrames()).toBe(true);

      const mayFrame0 = host.getCommittedFrame();
      for (const px of [90, 89, 10, 9, 92, 87, 72, 67, 52, 34, 25, 14, 5]) {
        expect(isPixelLit(mayFrame0, px)).toBe(true);
      }
      const happyColorT0 = getPixelGammaRgb(mayFrame0, 92);

      // Advance animation 0.6s -> rainbow colors shift while IT stays steady
      await host.render(0.6);
      const mayFrame1 = host.getCommittedFrame();
      const happyColorT1 = getPixelGammaRgb(mayFrame1, 92);
      expect(happyColorT1).not.toEqual(happyColorT0);

      // 5. Jump calendar to Oct 31 -> snake effect lights HAPPY only; MY & BDAY turn off!
      await host.tick({
        year: 2026,
        month: 10,
        day: 31,
        hour: 9,
        min: 25,
        sec: 0,
        wday: 6,
        valid: true,
        batteryLow: false,
      });
      expect(host.getWantsFrames()).toBe(true);
      const octFrame0 = host.getCommittedFrame();
      expect(isPixelLit(octFrame0, 92)).toBe(true); // HAPPY lit
      expect(isPixelLit(octFrame0, 10)).toBe(false); // MY off
      expect(isPixelLit(octFrame0, 34)).toBe(false); // BDAY off

      const snakeT0 = getPixelGammaRgb(octFrame0, 92);
      await host.render(0.45);
      const snakeT1 = getPixelGammaRgb(host.getCommittedFrame(), 92);
      expect(snakeT1).not.toEqual(snakeT0);

      // 6. Hot-reload a new 12x12 solver layout bundle and verify store settings survive 100% intact!
      const solved12 = solveLayoutCandidates({
        width: 12,
        height: 12,
        customWords: ["HAPPY", "BDAY", "PARTY"],
        includeOclock: true,
        weights: DEFAULT_SCORE_WEIGHTS,
        targetCandidateCount: 4,
      });
      expect(solved12.errorMessage).toBeNull();
      const bundle12 = buildLuauBundle(solved12.candidates[0], DESK_CLOCK_WIRING);

      await host.loadBundle(bundle12);
      expect(host.getCommittedFrame().ledCount).toBe(144);

      const postReloadSettings = JSON.parse(
        (await host.invokeHttp("GET", "/settings", "")).body,
      ) as SettingsData;
      expect(postReloadSettings.prefixColor).toEqual({ r: 34, g: 211, b: 238 });
      expect(postReloadSettings.hourColor).toEqual({ r: 251, g: 146, b: 60 });
      expect(postReloadSettings.birthdays).toHaveLength(2);
      expect(postReloadSettings.birthdays[0].label).toBe("🎂 Alice Bday");

      // 7. Concurrent promise queue stress check (zero re-entrant WASM corruption)
      await Promise.all([
        host.render(0.016),
        host.invokeHttp("GET", "/schema", ""),
        host.pressButton("color", "pressed"),
        host.pressButton("color", "press_released"),
        host.pushAmbient(55),
        host.render(0.016),
        host.invokeHttp("GET", "/layout", ""),
      ]);
    } finally {
      await host.destroy();
    }
  });

  it("simulates WIFI portal connection progression and synchronized slow-blink error indicators", async () => {
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);

    const host = new LuauClockHost({
      store,
      wifiConnectDelayMs: 15,
    });

    try {
      await host.loadBundle(deskBundle);
      expect(host.getIndicators()).toEqual({ internet: "off", status: "breathe" });

      // Hold WIFI button -> enters "connecting" (`blink_fast`) while STATUS keeps breathing
      await host.pressButton("wifi", "held");
      expect(host.getNetState().mode).toBe("connecting");
      expect(host.getIndicators()).toEqual({
        internet: "blink_fast",
        status: "breathe",
      });

      await new Promise((r) => setTimeout(r, 40));
      // Drain queue
      await host.render(0);
      expect(host.getNetState().mode).toBe("connected");
      expect(host.getIndicators()).toEqual({
        internet: "breathe",
        status: "breathe",
      });

      // Inject simulated Wi-Fi failure -> both INTERNET and STATUS enter `blink_slow`!
      host.setSimulateWifiError(true);
      await host.render(0);
      expect(host.getNetState().mode).toBe("error");
      expect(host.getIndicators()).toEqual({
        internet: "blink_slow",
        status: "blink_slow",
      });
    } finally {
      await host.destroy();
    }
  });

  it("enforces ESP32 store.jsonEncode table parity, replaces lone UTF-16 surrogates, and cleans up failed loadBundle states", async () => {
    const store = createMemorySettingsStore();
    const baseBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);

    // Custom test clock.luau probing `store.jsonEncode` & `store.jsonDecode` directly via `onHttp`
    const probeClockLuau = `
--!strict
local layout = require("layout")
local _schema = require("settings_schema")

clock.register({
	onInit = function()
		led.setCount(layout.ledCount)
	end,
	onHttp = function(method: string, path: string, body: string): HttpResponseTable
		if path == "/empty" then
			return { status = 200, body = store.jsonEncode({}) }
		elseif path == "/sparse" then
			local ok, err = pcall(function()
				return store.jsonEncode({ [1] = "A", [3] = "B" })
			end)
			return { status = if ok then 200 else 400, body = tostring(err) }
		elseif path == "/mixed" then
			local ok, err = pcall(function()
				local t: { [any]: any } = { [1] = "A", foo = "B" }
				return store.jsonEncode(t)
			end)
			return { status = if ok then 200 else 400, body = tostring(err) }
		elseif path == "/surrogate" then
			local decoded = store.jsonDecode(body)
			return { status = 200, body = store.jsonEncode(decoded) }
		end
		return { status = 404, body = "{}" }
	end,
})
`;

    const host = new LuauClockHost({ store });
    try {
      // 1. Verify syntax error in bundle cleans up VM and allows clean recovery on next loadBundle!
      await expect(
        host.loadBundle({ ...baseBundle, clockLuau: "local broken = (" }),
      ).rejects.toThrow();

      await host.loadBundle({ ...baseBundle, clockLuau: probeClockLuau });

      // Empty Luau table `{}` -> `"{}"` (matching ESP32 cJSON)
      const emptyRes = await host.invokeHttp("GET", "/empty", "");
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body).toBe("{}");

      // Sparse numeric array `{ [1] = "A", [3] = "B" }` -> rejected!
      const sparseRes = await host.invokeHttp("GET", "/sparse", "");
      expect(sparseRes.status).toBe(400);
      expect(sparseRes.body).toContain("contiguous 1..N array or string-keyed object");

      // Mixed numeric + string table `{ [1] = "A", foo = "B" }` -> rejected!
      const mixedRes = await host.invokeHttp("GET", "/mixed", "");
      expect(mixedRes.status).toBe(400);
      expect(mixedRes.body).toContain("contiguous 1..N array or string-keyed object");

      // Lone UTF-16 surrogate `\uD800` -> replaced safely with U+FFFD without crashing utf8.char!
      const surrRes = await host.invokeHttp(
        "POST",
        "/surrogate",
        '{"label":"hi\\uD800there"}',
      );
      expect(surrRes.status).toBe(200);
      expect(JSON.parse(surrRes.body)).toEqual({ label: "hi\uFFFDthere" });

      // Also verify standard clock.luau round-trips `POST /settings` with empty `birthdays: []` cleanly
      await host.loadBundle(baseBundle);
      const emptyBdayPost = await host.invokeHttp(
        "POST",
        "/settings",
        JSON.stringify({ birthdays: [] }),
      );
      expect(emptyBdayPost.status).toBe(200);
      const normalized = normalizeSettingsDataFromJson(
        JSON.parse(emptyBdayPost.body) as SettingsData,
      );
      expect(normalized.birthdays).toEqual([]);
    } finally {
      await host.destroy();
    }
  });

  it("distinguishes Desk Clock Preset custom-word subset IDs and preserves 3D world orientation & rectangular stencil aspect ratio", () => {
    const fullPreset = buildDeskClockPresetSolution(["MY", "HAPPY", "BDAY"]);
    const subsetPreset = buildDeskClockPresetSolution(["HAPPY"]);
    const emptyPreset = buildDeskClockPresetSolution([]);

    expect(fullPreset.id).not.toBe(subsetPreset.id);
    expect(subsetPreset.id).not.toBe(emptyPreset.id);

    // Verify 3D world-space coordinates after `clockRoot.rotation.x = -Math.PI / 2`:
    // R1C1 ('I') -> top-left (X < 0, Y > 0)
    // R1C10 ('Y') -> top-right (X > 0, Y > 0)
    // R10C10 ('J', pixel 0) -> bottom-right (X > 0, Y < 0)
    const m10 = computeFaceGeometryMetrics(10, 10);
    const r1c1 = computeThreeWorldCellCenter(m10, 1, 1);
    const r1c10 = computeThreeWorldCellCenter(m10, 1, 10);
    const r10c10 = computeThreeWorldCellCenter(m10, 10, 10);
    const frontFace = computeThreeWorldCellCenter(m10, 1, 1, 0.05);

    expect(r1c1.x).toBeLessThan(0);
    expect(r1c1.y).toBeGreaterThan(0);
    expect(r1c10.x).toBeGreaterThan(0);
    expect(r1c10.y).toBeGreaterThan(0);
    expect(r10c10.x).toBeGreaterThan(0);
    expect(r10c10.y).toBeLessThan(0);
    // Front stencil plate sits closer to +Z camera than recessed LED diffuser tile
    expect(frontFace.z).toBeGreaterThan(r1c1.z);

    // Verify rectangular 16x10 stencil canvas preserves exact physical body aspect ratio
    const m16x10 = computeFaceGeometryMetrics(16, 10);
    const texDims = computeStencilTextureDimensions(m16x10);
    expect(texDims.widthPx).toBe(2048);
    expect(texDims.heightPx).toBeLessThan(texDims.widthPx);
    expect(texDims.widthPx / texDims.heightPx).toBeCloseTo(
      m16x10.bodyWidthXMm / m16x10.bodyHeightZMm,
      2,
    );
  });

  it("floors 5-minute time phrases with zero rounding and updates time ticks instantaneously with 0 Hz sleep", async () => {
    const deskSolution = buildDeskClockPresetSolution();
    const deskBundle = buildLuauBundle(deskSolution, DESK_CLOCK_WIRING);

    // 2D PhraseInspectorBar floored check: 16:52 -> IT IS TEN TO FIVE (never FIVE TO SIX!)
    const words1652 = computePhraseWordIds(deskSolution, 16, 52, false).map((w) => w.text);
    expect(words1652).toEqual(["IT", "IS", "TEN", "TO", "FIVE"]);
    expect(computePhraseWordIds(deskSolution, 0, 4, false).map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 34, false).map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "HALF",
      "PAST",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 35, false).map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWENTY",
      "FIVE",
      "TO",
      "ONE",
    ]);

    // Legacy flash JSON containing transitionStyle/transitionMs migrates forward without losing user colors
      const store = createMemorySettingsStore(
      JSON.stringify({
        version: 1,
        prefixColor: { r: 20, g: 220, b: 140 },
        hourColor: { r: 250, g: 120, b: 40 },
        transitionEffect: "none",
        transitionStyle: "wave",
        transitionMs: 650,
        manualBrightnessPct: 100,
        nightDimEnabled: false,
        ambientMinPct: 10,
        ambientMaxPct: 100,
        scheduledSyncEnabled: true,
        scheduledSyncHour: 3,
        birthdays: [],
      }),
    );

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "button",
      initialTime: {
        year: 2026,
        month: 6,
        day: 1,
        hour: 16,
        min: 49,
        sec: 59,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(deskBundle);
      expect(host.getWantsFrames()).toBe(false);

      // Tick to 16:52:00 -> immediately renders IT IS TEN TO FIVE in 1 frame with wantsFrames === false!
      const seqBefore = host.getCommittedFrame().frameSeq;
      await host.tick({
        year: 2026,
        month: 6,
        day: 1,
        hour: 16,
        min: 52,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      });
      const frame1652 = host.getCommittedFrame();
      expect(frame1652.frameSeq).toBe(seqBefore + 1);
      expect(host.getWantsFrames()).toBe(false);

      // TEN ([93, 86, 73]), TO ([94, 85]), and FIVE hour ([96, 83, 76, 63]) lit at full target color; SIX ([56, 43, 36]) and FIVE prefix ([32, 27, 12, 7]) dark!
      expect(frame1652.rawRgb[93 * 3]).toBe(20);
      expect(frame1652.rawRgb[93 * 3 + 1]).toBe(220);
      expect(frame1652.rawRgb[96 * 3]).toBe(250);
      expect(isPixelLit(frame1652, 56)).toBe(false);
      expect(isPixelLit(frame1652, 32)).toBe(false);

      // Tick to 23:59:59 -> IT IS FIVE TO TWELVE (floored bucket 11, never rounded to 00:00!)
      await host.tick({
        year: 2026,
        month: 6,
        day: 1,
        hour: 23,
        min: 59,
        sec: 59,
        wday: 1,
        valid: true,
        batteryLow: false,
      });
      const frame2359 = host.getCommittedFrame();
      expect(host.getWantsFrames()).toBe(false);
      expect(isPixelLit(frame2359, 32)).toBe(true); // FIVE prefix
      expect(isPixelLit(frame2359, 94)).toBe(true); // TO
      expect(isPixelLit(frame2359, 98)).toBe(true); // TWELVE
    } finally {
      await host.destroy();
    }
  });

  it("flushes debounced color-picker edits immediately before pushing settings and auto-detects POSIX timezones", async () => {
    // 1. Auto-detected browser timezone mapping + POSIX offset fallbacks + portal_ui.h preset parity
    expect(detectBrowserPosixTimezone("America/Chicago")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Winnipeg")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Indiana/Knox")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Menominee")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Matamoros")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Mexico_City")).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Regina")).toBe("CST6");
    expect(detectBrowserPosixTimezone("America/New_York")).toBe("EST5EDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("America/Phoenix")).toBe("MST7");
    expect(detectBrowserPosixTimezone("America/Los_Angeles")).toBe("PST8PDT,M3.2.0,M11.1.0");
    expect(detectBrowserPosixTimezone("Europe/London")).toBe("GMT0BST,M3.5.0/1,M10.5.0");
    expect(detectBrowserPosixTimezone("Europe/Berlin")).toBe("CET-1CEST,M3.5.0,M10.5.0/3");
    expect(detectBrowserPosixTimezone("Asia/Tokyo")).toBe("JST-9");
    expect(detectBrowserPosixTimezone("Unknown/Custom_Zone", 360)).toBe("UTC6");
    expect(detectBrowserPosixTimezone("Unknown/Custom_Zone", -540)).toBe("UTC-9");
    expect(detectBrowserPosixTimezone("", 0)).toBe("UTC0");
    expect(detectBrowserPosixTimezone(undefined, -330)).toBe("UTC-5:30");

    // Device GET_CONFIG / /api/system/status returning old "EST5EDT,M3.2.0,M11.1.0" or factory "MST7MDT,M3.2.0,M11.1.0"
    // MUST NOT clobber browser-detected "CST6CDT,M3.2.0,M11.1.0" unless the user explicitly edited tz_posix!
    expect(
      resolveHardwareConfigTzAfterDevicePoll({
        currentTzPosix: "CST6CDT,M3.2.0,M11.1.0",
        deviceTzPosix: "EST5EDT,M3.2.0,M11.1.0",
        userEditedTz: false,
        browserTzPosix: "CST6CDT,M3.2.0,M11.1.0",
      }),
    ).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(
      resolveHardwareConfigTzAfterDevicePoll({
        currentTzPosix: "CST6CDT,M3.2.0,M11.1.0",
        deviceTzPosix: "MST7MDT,M3.2.0,M11.1.0",
        userEditedTz: false,
        browserTzPosix: "CST6CDT,M3.2.0,M11.1.0",
      }),
    ).toBe("CST6CDT,M3.2.0,M11.1.0");
    expect(
      resolveHardwareConfigTzAfterDevicePoll({
        currentTzPosix: "JST-9",
        deviceTzPosix: "EST5EDT,M3.2.0,M11.1.0",
        userEditedTz: true,
        browserTzPosix: "CST6CDT,M3.2.0,M11.1.0",
      }),
    ).toBe("JST-9");

    // Shared computeFlooredPhraseBucket verification
    expect(computeFlooredPhraseBucket(16, 52)).toEqual({ bucket: 10, hour12: 5 });
    expect(computeFlooredPhraseBucket(0, 4)).toEqual({ bucket: 0, hour12: 12 });
    expect(computeFlooredPhraseBucket(12, 34)).toEqual({ bucket: 6, hour12: 12 });
    expect(computeFlooredPhraseBucket(12, 35)).toEqual({ bucket: 7, hour12: 1 });
    expect(computeFlooredPhraseBucket(23, 59)).toEqual({ bucket: 11, hour12: 12 });

    const presetValues = POSIX_TZ_PRESETS.map((p) => p.value);
    for (const portalPreset of [
      "UTC0",
      "PST8PDT,M3.2.0,M11.1.0",
      "MST7MDT,M3.2.0,M11.1.0",
      "MST7",
      "CST6CDT,M3.2.0,M11.1.0",
      "EST5EDT,M3.2.0,M11.1.0",
      "GMT0BST,M3.5.0/1,M10.5.0",
      "CET-1CEST,M3.5.0,M10.5.0/3",
      "EET-2EEST,M3.5.0/3,M10.5.0/4",
      "CST-8",
      "JST-9",
      "AEST-10AEDT,M10.1.0,M4.1.0/3",
      "NZST-12NZDT,M9.5.0,M4.1.0/3",
    ]) {
      expect(presetValues).toContain(portalPreset);
    }

    // 2. Immediate color-picker edit + push flush race & pre-loadBundle 503 recovery via createOptimisticSettingsController!
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(buildDeskClockPresetSolution(), DESK_CLOCK_WIRING);
    const host = new LuauClockHost({ store });

    try {
      // A. User edits prefixColor BEFORE loadBundle finishes (host.invokeHttp returns 503 luau_vm_unavailable)
      const earlyCtrl = createOptimisticSettingsController({
        debounceMs: 10,
        invokePostSettings: (patchJson) =>
          host.invokeHttp("POST", "/settings", patchJson),
      });

      const earlyPrefix = { r: 211, g: 34, b: 145 };
      earlyCtrl.queueSettingsPatch({ prefixColor: earlyPrefix }, false);
      // Let 10 ms debounce fire against unloaded VM (returns 503 luau_vm_unavailable)
      await new Promise((r) => setTimeout(r, 25));
      expect(earlyCtrl.hasPendingOrInFlight()).toBe(true);

      // Now finish loadBundle and run refreshSchemaAndSettings -> seedFromVm MUST preserve earlyPrefix AND flush it to VM!
      await host.loadBundle(deskBundle);
      const vmBootRes = await host.invokeHttp("GET", "/settings", "");
      const vmBootSettings = normalizeSettingsDataFromJson(
        JSON.parse(vmBootRes.body) as SettingsData,
      );
      earlyCtrl.seedFromVm(vmBootSettings);

      const earlyFlushedJson = await earlyCtrl.flushLatestSettingsJson();
      expect(earlyCtrl.hasPendingOrInFlight()).toBe(false);
      expect(JSON.parse(earlyFlushedJson)).toMatchObject({
        prefixColor: earlyPrefix,
      });
      const vmAfterEarlyFlush = JSON.parse(
        (await host.invokeHttp("GET", "/settings", "")).body,
      ) as SettingsData;
      expect(vmAfterEarlyFlush.prefixColor).toEqual(earlyPrefix);
      earlyCtrl.dispose();

      // B. User picks new prefixColor & hourColor and clicks Push 0 ms later (before 75 ms debounce timer fires)
      const ctrl = createOptimisticSettingsController({
        debounceMs: 75,
        invokePostSettings: (patchJson) =>
          host.invokeHttp("POST", "/settings", patchJson),
      });
      ctrl.seedFromVm(vmAfterEarlyFlush);

      const pickedPrefix = { r: 233, g: 45, b: 170 };
      const pickedHour = { r: 50, g: 245, b: 190 };
      ctrl.queueSettingsPatch({ prefixColor: pickedPrefix }, false);
      ctrl.queueSettingsPatch({ hourColor: pickedHour }, false);
      expect(ctrl.hasPendingOrInFlight()).toBe(true);

      const flushedJson = await ctrl.flushLatestSettingsJson();
      expect(ctrl.hasPendingOrInFlight()).toBe(false);

      const pushedPayload = JSON.parse(flushedJson) as SettingsData;
      expect(pushedPayload.prefixColor).toEqual(pickedPrefix);
      expect(pushedPayload.hourColor).toEqual(pickedHour);
      const vmAfterPush = JSON.parse(
        (await host.invokeHttp("GET", "/settings", "")).body,
      ) as SettingsData;
      expect(vmAfterPush).toMatchObject({
        prefixColor: pickedPrefix,
        hourColor: pickedHour,
      });
      ctrl.dispose();
    } finally {
      await host.destroy();
    }
  });

  it("supports floor vs nearest 5-minute phrase timing midpoints, forward migration without timeDisplayMode, and friendly SettingsConfiguratorPanel optionLabels", async () => {
    const deskSolution = buildDeskClockPresetSolution();
    const deskBundle = buildLuauBundle(deskSolution, DESK_CLOCK_WIRING);

    // 1. Verify TS computePhraseBucket / computePhraseWordIds parity across floor & nearest midpoints
    expect(computePhraseBucket(11, 58, 0, "floor")).toEqual({ bucket: 11, hour12: 12 });
    expect(computePhraseBucket(11, 58, 0, "nearest")).toEqual({ bucket: 0, hour12: 12 });
    expect(computePhraseWordIds(deskSolution, 11, 58, false, 0, "floor").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "FIVE",
      "TO",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 11, 58, false, 0, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWELVE",
    ]);
    expect(computePhraseBucket(12, 58, 0, "floor")).toEqual({ bucket: 11, hour12: 1 });
    expect(computePhraseBucket(12, 58, 0, "nearest")).toEqual({ bucket: 0, hour12: 1 });
    expect(computePhraseWordIds(deskSolution, 12, 58, false, 0, "floor").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "FIVE",
      "TO",
      "ONE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 58, false, 0, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "ONE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 2, false, 29, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 2, false, 30, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "FIVE",
      "PAST",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 32, false, 29, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "HALF",
      "PAST",
      "TWELVE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 32, false, 30, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWENTY",
      "FIVE",
      "TO",
      "ONE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 57, false, 29, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "FIVE",
      "TO",
      "ONE",
    ]);
    expect(computePhraseWordIds(deskSolution, 12, 57, false, 30, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "ONE",
    ]);
    expect(computePhraseWordIds(deskSolution, 23, 58, false, 0, "nearest").map((w) => w.text)).toEqual([
      "IT",
      "IS",
      "TWELVE",
    ]);

    // 2. Pre-existing settings_data.json without timeDisplayMode migrates forward to "floor" while preserving colors & birthdays
    const store = createMemorySettingsStore(
      JSON.stringify({
        version: 1,
        prefixColor: { r: 24, g: 205, b: 145 },
        hourColor: { r: 248, g: 150, b: 48 },
        transitionEffect: "none",
        transitionCharStepMs: 90,
        transitionDecayMs: 5000,
        cursorBlinkCount: 5,
        manualBrightnessPct: 80,
        nightDimEnabled: true,
        ambientMinPct: 12,
        ambientMaxPct: 95,
        scheduledSyncEnabled: true,
        scheduledSyncHour: 3,
        birthdays: [
          {
            month: 7,
            day: 19,
            label: "Preserved Birthday",
            words: ["HAPPY", "BDAY"],
            effect: "rainbow",
            primaryColor: { r: 255, g: 90, b: 180 },
            secondaryColor: { r: 60, g: 230, b: 255 },
          },
        ],
      }),
    );

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "button",
      initialTime: {
        year: 2026,
        month: 6,
        day: 1,
        hour: 12,
        min: 58,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(deskBundle);

      const schemaRes = await host.invokeHttp("GET", "/schema", "");
      expect(schemaRes.status).toBe(200);
      const schemaDoc = JSON.parse(schemaRes.body) as SchemaDocument;
      expect(schemaDoc.fields).toHaveLength(14);
      const timeModeField = schemaDoc.fields.find((f) => f.key === "timeDisplayMode");
      expect(timeModeField).toBeDefined();
      expect(timeModeField?.group).toBe("Time Display");
      expect(timeModeField?.default).toBe("floor");
      expect(timeModeField?.optionLabels).toEqual({
        floor: "Wait Until Time Is Reached (12:58 → Five to One)",
        nearest: "Round to Nearest 5 Minutes (12:58 → One)",
      });

      const migratedSettings = normalizeSettingsDataFromJson(
        JSON.parse((await host.invokeHttp("GET", "/settings", "")).body) as SettingsData,
      );
      expect(migratedSettings.timeDisplayMode).toBe("floor");
      expect(migratedSettings.prefixColor).toEqual({ r: 24, g: 205, b: 145 });
      expect(migratedSettings.hourColor).toEqual({ r: 248, g: 150, b: 48 });
      expect(migratedSettings.birthdays).toHaveLength(1);
      expect(migratedSettings.birthdays[0].label).toBe("Preserved Birthday");

      // Desk Clock pixel lookup helper for exact phrase assertion inside Luau WASM VM
      const PX = {
        IT: [90, 89],
        IS: [69, 50],
        TWENTY: [91, 88, 71, 68, 51, 48],
        HALF: [31, 28, 11, 8],
        FIVE_MOD: [32, 27, 12, 7],
        PAST: [74, 65, 54, 45],
        TO: [94, 85],
        ONE: [95, 84, 75],
        TWELVE: [98, 81, 78, 61, 58, 41],
      };

      const expectLitAndDark = (litGroups: number[][], darkGroups: number[][]) => {
        const frame = host.getCommittedFrame();
        const litSet = new Set<number>(litGroups.flat());
        for (const px of litSet) {
          expect(isPixelLit(frame, px)).toBe(true);
        }
        for (const px of darkGroups.flat()) {
          if (!litSet.has(px)) {
            expect(isPixelLit(frame, px)).toBe(false);
          }
        }
      };

      // At 12:58:00 in default "floor" mode -> "IT IS FIVE TO ONE"
      expectLitAndDark(
        [PX.IT, PX.IS, PX.FIVE_MOD, PX.TO, PX.ONE],
        [PX.TWENTY, PX.HALF, PX.PAST, PX.TWELVE],
      );

      // Tick helper for live Luau WASM VM assertions
      const tickTime = async (hour: number, min: number, sec: number) => {
        await host.tick({
          year: 2026,
          month: 6,
          day: 1,
          hour,
          min,
          sec,
          wday: 1,
          valid: true,
          batteryLow: false,
        });
      };

      // At 11:58:00 (AM-to-PM noon wrap) in "floor" mode -> "IT IS FIVE TO TWELVE"
      await tickTime(11, 58, 0);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.FIVE_MOD, PX.TO, PX.TWELVE],
        [PX.TWENTY, PX.HALF, PX.PAST, PX.ONE],
      );

      // Switch to "nearest" mode at 11:58:00 -> immediately updates to "IT IS TWELVE"!
      const postNearest = await host.invokeHttp(
        "POST",
        "/settings",
        JSON.stringify({ timeDisplayMode: "nearest" }),
      );
      expect(postNearest.status).toBe(200);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.TWELVE],
        [PX.FIVE_MOD, PX.TO, PX.TWENTY, PX.HALF, PX.PAST, PX.ONE],
      );

      // At 12:58:00 in "nearest" mode -> "IT IS ONE"
      await tickTime(12, 58, 0);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.ONE],
        [PX.FIVE_MOD, PX.TO, PX.TWENTY, PX.HALF, PX.PAST, PX.TWELVE],
      );

      // 12:02:29 -> "IT IS TWELVE"
      await tickTime(12, 2, 29);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.TWELVE],
        [PX.FIVE_MOD, PX.PAST, PX.HALF, PX.TWENTY, PX.TO, PX.ONE],
      );

      // 12:02:30 -> "IT IS FIVE PAST TWELVE"
      await tickTime(12, 2, 30);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.FIVE_MOD, PX.PAST, PX.TWELVE],
        [PX.HALF, PX.TWENTY, PX.TO, PX.ONE],
      );

      // 12:32:29 -> "IT IS HALF PAST TWELVE"
      await tickTime(12, 32, 29);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.HALF, PX.PAST, PX.TWELVE],
        [PX.FIVE_MOD, PX.TWENTY, PX.TO, PX.ONE],
      );

      // 12:32:30 -> "IT IS TWENTY FIVE TO ONE"
      await tickTime(12, 32, 30);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.TWENTY, PX.FIVE_MOD, PX.TO, PX.ONE],
        [PX.HALF, PX.PAST, PX.TWELVE],
      );

      // 12:57:29 -> "IT IS FIVE TO ONE"
      await tickTime(12, 57, 29);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.FIVE_MOD, PX.TO, PX.ONE],
        [PX.TWENTY, PX.HALF, PX.PAST, PX.TWELVE],
      );

      // 12:57:30 -> "IT IS ONE"
      await tickTime(12, 57, 30);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.ONE],
        [PX.FIVE_MOD, PX.TO, PX.TWENTY, PX.HALF, PX.PAST, PX.TWELVE],
      );

      // 23:58:00 -> "IT IS TWELVE"
      await tickTime(23, 58, 0);
      expectLitAndDark(
        [PX.IT, PX.IS, PX.TWELVE],
        [PX.FIVE_MOD, PX.TO, PX.TWENTY, PX.HALF, PX.PAST, PX.ONE],
      );

      // 3. Render SettingsConfiguratorPanel against live Luau schema & settings and verify friendly optionLabels!
      const mockRuntime: StudioRuntimeValue = {
        host,
        vmReady: true,
        vmError: null,
        ledFrame: host.getCommittedFrame(),
        indicators: host.getIndicators(),
        netState: host.getNetState(),
        wantsFrames: host.getWantsFrames(),
        clockMode: "paused",
        simDateTime: host.getDateTime(),
        roomAmbientPct: 75,
        jp1Mode: "button",
        batteryLow: false,
        simulateWifiError: false,
        schema: schemaDoc,
        settings: migratedSettings,
        settingsJson: JSON.stringify(migratedSettings, null, 2),
        getLatestSettingsJson: () => JSON.stringify(migratedSettings, null, 2),
        queueSettingsPatch: () => {},
        flushLatestSettingsJson: async () =>
          JSON.stringify(migratedSettings, null, 2),
        simLogs: [],
        customSimBundle: null,
        setClockMode: () => {},
        setTimeHm: () => {},
        setCalendarDate: () => {},
        setRoomAmbientPct: () => {},
        setJp1Mode: () => {},
        setBatteryLow: () => {},
        setSimulateWifiError: () => {},
        sendButtonAction: () => {},
        applySettingsPatch: async () => migratedSettings,
        resetSettingsToDefaults: async () => migratedSettings,
        refreshSchemaAndSettings: async () => {},
        clearSimLogs: () => {},
        runCustomBundleInSimulator: async () => true,
        clearCustomBundleOverride: () => {},
      };

      const fontChoice = {
        id: "secrets_stencil" as const,
        familyName: "Secrets Stencil",
        fileName: "Secrets-Stencil.ttf",
        fontSizeMm: 10.5,
      };
      const mockWorkspace: StudioWorkspaceContext = {
        confirmedDesign: {
          revision: 1,
          layout: deskSolution,
          wiring: DESK_CLOCK_WIRING,
          pixelMap: buildGridWiringMap(DESK_CLOCK_WIRING, 10, 10),
          bundle: deskBundle,
          font: fontChoice,
          geometry: computeFaceGeometryMetrics(10, 10),
          customBodyStlBytes: null,
          makeClockBodyScad: "",
        },
        draftLayout: deskSolution,
        draftWiring: DESK_CLOCK_WIRING,
        draftBundle: deskBundle,
        draftFont: fontChoice,
        openScadBuild: {
          status: "idle",
          stlBytes: null,
          scadSource: "",
          triangleCount: 0,
          byteLength: 0,
          elapsedMs: 0,
          logs: [],
          errorMessage: null,
          usesParametricBody: false,
        },
        confirmCurrentDesignAndBuildStl: async () => {},
      };

      const html = renderToStaticMarkup(
        createElement(
          StudioRuntimeContext.Provider,
          { value: mockRuntime },
          createElement(SettingsConfiguratorPanel, {
            ctx: mockWorkspace,
            showClockPushButtons: false,
          }),
        ),
      );

      expect(html).toContain("Time Display");
      expect(html).toContain("5-Minute Phrase Timing");
      expect(html).toContain("Wait Until Time Is Reached (12:58 → Five to One)");
      expect(html).toContain("Round to Nearest 5 Minutes (12:58 → One)");

      // 4. Verify PhraseInspectorBar respects active timeDisplayMode from StudioRuntimeContext and explicit prop at 11:58
      const inspectorFloorHtml = renderToStaticMarkup(
        createElement(
          StudioRuntimeContext.Provider,
          { value: mockRuntime },
          createElement(PhraseInspectorBar, {
            layout: deskSolution,
            wiringMap: mockWorkspace.confirmedDesign.pixelMap,
            hour24: 11,
            minute5: 58,
            overlayCustomWords: false,
            highlightedWordId: null,
            onChangeTime: () => {},
            onToggleOverlayCustomWords: () => {},
            onSelectWordId: () => {},
          }),
        ),
      );
      expect(inspectorFloorHtml).toContain("<strong>FIVE</strong>");
      expect(inspectorFloorHtml).toContain("<strong>TO</strong>");
      expect(inspectorFloorHtml).toContain("<strong>TWELVE</strong>");

      const inspectorNearestHtml = renderToStaticMarkup(
        createElement(
          StudioRuntimeContext.Provider,
          {
            value: {
              ...mockRuntime,
              settings: { ...migratedSettings, timeDisplayMode: "nearest" },
            },
          },
          createElement(PhraseInspectorBar, {
            layout: deskSolution,
            wiringMap: mockWorkspace.confirmedDesign.pixelMap,
            hour24: 11,
            minute5: 58,
            overlayCustomWords: false,
            highlightedWordId: null,
            onChangeTime: () => {},
            onToggleOverlayCustomWords: () => {},
            onSelectWordId: () => {},
          }),
        ),
      );
      expect(inspectorNearestHtml).not.toContain("<strong>FIVE</strong>");
      expect(inspectorNearestHtml).not.toContain("<strong>TO</strong>");
      expect(inspectorNearestHtml).toContain("<strong>TWELVE</strong>");
    } finally {
      await host.destroy();
    }
  });

  it("pushes newly picked colors reliably over USB-C across CH9102 port-open reset AND immediate Tab 3 -> Tab 5 Update Clock Program", async () => {
    const origNav = globalThis.navigator;
    const deskBundle = buildLuauBundle(
      buildDeskClockPresetSolution(),
      DESK_CLOCK_WIRING,
    );

    // 1. Browser simulator VM (Tab 3)
    const simHost = new LuauClockHost({
      store: createMemorySettingsStore(),
      initialTime: {
        year: 2026,
        month: 6,
        day: 1,
        hour: 12,
        min: 0,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });

    // 2. Physical ESP32-C3 VM that PREVIOUSLY had different colors saved on flash from physical COLOR presses!
    const deviceStore = createMemorySettingsStore(
      JSON.stringify({
        version: 1,
        prefixColor: { r: 255, g: 0, b: 0 },
        hourColor: { r: 0, g: 128, b: 255 },
      }),
    );
    const deviceHost = new LuauClockHost({
      store: deviceStore,
      initialTime: {
        year: 2026,
        month: 6,
        day: 1,
        hour: 12,
        min: 0,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });

    await simHost.loadBundle(deskBundle);
    await deviceHost.loadBundle(deskBundle);

    const simInitSettings = normalizeSettingsDataFromJson(
      JSON.parse((await simHost.invokeHttp("GET", "/settings", "")).body) as SettingsData,
    );
    const settingsCtrl = createOptimisticSettingsController({
      debounceMs: 75,
      invokePostSettings: (patchJson) =>
        simHost.invokeHttp("POST", "/settings", patchJson),
    });
    settingsCtrl.seedFromVm(simInitSettings);

    // Mock CH9102 SerialPort where open() resets the board:
    // - records setSignals(R0 -> D0)
    // - drops the first 2 PING attempts (simulating 850 ms UART0 boot window)
    // - returns active_slot="uninitialized" on 3rd PING, then "app_current" on 4th PING
    const signalTrace: string[] = [];
    let pingCount = 0;
    let readResolve: ((r: ReadableStreamReadResult<Uint8Array>) => void) | null = null;
    const rxQueue: Uint8Array[] = [];

    const pushDeviceLine = (line: string) => {
      const bytes = new TextEncoder().encode(line);
      if (readResolve) {
        const r = readResolve;
        readResolve = null;
        r({ done: false, value: bytes });
      } else {
        rxQueue.push(bytes);
      }
    };

    const mockPort = {
      open: async () => {
        signalTrace.push("open");
      },
      setSignals: async (sig: {
        dataTerminalReady?: boolean;
        requestToSend?: boolean;
      }) => {
        if (sig.requestToSend !== undefined) {
          signalTrace.push(`R${sig.requestToSend ? 1 : 0}`);
        }
        if (sig.dataTerminalReady !== undefined) {
          signalTrace.push(`D${sig.dataTerminalReady ? 1 : 0}`);
        }
      },
      close: async () => {
        signalTrace.push("close");
      },
      readable: {
        getReader: () => ({
          read: () => {
            if (rxQueue.length > 0) {
              return Promise.resolve({ done: false, value: rxQueue.shift()! });
            }
            return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
              readResolve = resolve;
            });
          },
          cancel: async () => {
            readResolve?.({ done: true, value: undefined });
            readResolve = null;
          },
          releaseLock: () => {},
        }),
      },
      writable: {
        getWriter: () => ({
          write: async (chunk: Uint8Array) => {
            const text = new TextDecoder().decode(chunk);
            const m = /@WC_REQ\s+(\S+)\s+(\S+)\s+([\s\S]+?)\s*$/.exec(text.trim());
            if (!m) return;
            const [, reqId, cmd, rawPayload] = m;
            const payload = JSON.parse(rawPayload) as Record<string, unknown>;

            if (cmd === "PING") {
              pingCount += 1;
              if (pingCount <= 2) {
                // Simulate CH9102 auto-reset dropping early PING bytes before uart_driver_install
                return;
              }
              const slot = pingCount === 3 ? "uninitialized" : "app_current";
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"version":"1.0","git_tag":"v1.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"${slot}","jp1_mode":"button"}\n`,
              );
            } else if (cmd === "GET_CONFIG" || cmd === "SET_CONFIG") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"wifi_ssid":"","has_password":false,"hostname":"word-clock","jp1_mode":"button","tz_posix":"UTC0","ntp_server":"pool.ntp.org"}\n`,
              );
            } else if (cmd === "SET_LOG_STREAM") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"ok":true,"usb_logs":true,"engine_logs":false,"active_slot":"app_current"}\n`,
              );
            } else if (cmd === "GET_LOGS") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"ok":true,"latest_seq":0,"usb_logs":true,"engine_logs":false,"active_slot":"app_current","logs":[]}\n`,
              );
            } else if (cmd === "BUNDLE_COMMIT") {
              await deviceHost.loadBundle(deskBundle);
              pushDeviceLine(`@WC_RES ${reqId} 1 {"ok":true}\n`);
            } else if (cmd === "APP_HTTP") {
              const method = String(payload.method ?? "GET");
              const path = String(payload.path ?? "/");
              const bodyStr =
                typeof payload.body === "string"
                  ? payload.body
                  : JSON.stringify(payload.body ?? {});
              const devRes = await deviceHost.invokeHttp(method, path, bodyStr);
              pushDeviceLine(
                `@WC_RES ${reqId} ${devRes.status >= 200 && devRes.status < 300 ? 1 : 0} ${JSON.stringify(
                  {
                    status: devRes.status,
                    content_type: "application/json",
                    body: devRes.body,
                  },
                )}\n`,
              );
            } else {
              pushDeviceLine(`@WC_RES ${reqId} 1 {"ok":true}\n`);
            }
          },
          releaseLock: () => {},
        }),
      },
    } as unknown as SerialPort;

    Object.defineProperty(globalThis, "navigator", {
      value: {
        serial: {
          requestPort: async () => mockPort,
        },
      },
      configurable: true,
    });

    const usbClient = new WebSerialClockClient();
    const origPingUntilReady = usbClient.pingUntilReady.bind(usbClient);
    usbClient.pingUntilReady = (maxAttempts = 6) =>
      origPingUntilReady(maxAttempts, 30, 15);

    let hwConfig: ShellHardwareConfig = {
      wifi_ssid: "",
      wifi_pass: "",
      has_password: false,
      hostname: "word-clock",
      jp1_mode: "button",
      tz_posix: "UTC0",
      ntp_server: "pool.ntp.org",
    };
    let lastError: string | null = null;
    let lastSuccess: string | null = null;

    const orchestrator = createClockConnectionOrchestrator({
      usbClient,
      dirtyHwFields: new Set<keyof ShellHardwareConfig>(),
      getHwConfig: () => hwConfig,
      setHwConfig: (u) => {
        hwConfig = typeof u === "function" ? u(hwConfig) : u;
      },
      getUserEditedTz: () => false,
      setUserEditedTz: () => {},
      getLanHost: () => "word-clock.local",
      getLatestSettingsJson: () => settingsCtrl.getLatestSettingsJson(),
      flushLatestSettingsJson: () => settingsCtrl.flushLatestSettingsJson(),
      getLatestLogSeq: () => 0,
      getRuntimeJp1Mode: () => "button",
      setRuntimeJp1Mode: () => {},
      setUsbConnected: () => {},
      setUsbPing: () => {},
      setUsbLogStreamState: () => {},
      setLanStatus: () => {},
      setEngineLogsMirrored: () => {},
      setDeviceReportedTz: () => {},
      setBusyMessage: () => {},
      setUploadPct: () => {},
      scheduleClearUploadPct: () => {},
      clearFeedback: () => {
        lastError = null;
        lastSuccess = null;
      },
      setConnError: (e) => {
        lastError = e;
      },
      setConnSuccess: (s) => {
        lastSuccess = s;
      },
    });

    try {
      // A. User edits ONLY prefixColor in Tab 3 and clicks Push Settings 0 ms later while USB is unconnected!
      settingsCtrl.queueSettingsPatch({ prefixColor: { r: 255, g: 0, b: 128 } }, false);
      // Synchronous optimistic update ALREADY reflects the new color on the very same tick:
      expect(JSON.parse(settingsCtrl.getLatestSettingsJson()).prefixColor).toEqual({
        r: 255,
        g: 0,
        b: 128,
      });

      await orchestrator.pushSettingsOverUsb();

      expect(lastError).toBeNull();
      expect(lastSuccess).toContain("pushed over USB-C");
      expect(signalTrace.slice(0, 3)).toEqual(["open", "R0", "D0"]);
      expect(pingCount).toBe(4);

      // Physical device MUST now match Tab 3 100% on BOTH prefixColor (#12 Rose) AND hourColor (#2 Orange),
      // replacing its old flash values ({255,0,0} / {0,128,255})!
      const devAfterPush = deviceHost.getCommittedFrame();
      expect([
        devAfterPush.rawRgb[90 * 3],
        devAfterPush.rawRgb[90 * 3 + 1],
        devAfterPush.rawRgb[90 * 3 + 2],
      ]).toEqual([255, 0, 128]); // IT pixel 90
      expect([
        devAfterPush.rawRgb[98 * 3],
        devAfterPush.rawRgb[98 * 3 + 1],
        devAfterPush.rawRgb[98 * 3 + 2],
      ]).toEqual([255, 128, 0]); // TWELVE pixel 98

      // B. User picks a new hourColor (#4 Chartreuse) in Tab 3 and immediately (< 10 ms, before 75 ms debounce)
      // switches to Tab 5 and runs Update Clock Program!
      settingsCtrl.queueSettingsPatch({ hourColor: { r: 128, g: 255, b: 0 } }, false);
      expect(settingsCtrl.hasPendingOrInFlight()).toBe(true);

      const updatedOk = await orchestrator.updateClockProgramOverUsb(deskBundle);
      expect(updatedOk).toBe(true);
      expect(lastError).toBeNull();

      const devAfterProgramUpdate = deviceHost.getCommittedFrame();
      expect([
        devAfterProgramUpdate.rawRgb[90 * 3],
        devAfterProgramUpdate.rawRgb[90 * 3 + 1],
        devAfterProgramUpdate.rawRgb[90 * 3 + 2],
      ]).toEqual([255, 0, 128]);
      expect([
        devAfterProgramUpdate.rawRgb[98 * 3],
        devAfterProgramUpdate.rawRgb[98 * 3 + 1],
        devAfterProgramUpdate.rawRgb[98 * 3 + 2],
      ]).toEqual([128, 255, 0]);
    } finally {
      settingsCtrl.dispose();
      await usbClient.disconnect();
      await simHost.destroy();
      await deviceHost.destroy();
      Object.defineProperty(globalThis, "navigator", {
        value: origNav,
        configurable: true,
      });
    }
  });
});
