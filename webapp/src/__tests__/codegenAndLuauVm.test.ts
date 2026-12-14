import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LuauState } from "luau-web";
import { describe, expect, it } from "vitest";
import {
  MAX_LUAU_BUNDLE_BYTES,
  buildLuauBundle,
  generateLayoutLuau,
} from "../codegen/luauCodegen";
import { solveLayoutCandidates } from "../solver/solver";
import {
  DEFAULT_SCORE_WEIGHTS,
  buildDeskClockPresetSolution,
} from "../solver/vocabulary";
import { DESK_CLOCK_WIRING } from "../wiring/wiring";

describe("--!strict Luau Bundle Codegen & luau-web VM Execution", () => {
  it("emits --!strict layout.luau and keeps even 16x16 + OCLOCK + 10 custom words well under 64 KB", () => {
    const solved16 = solveLayoutCandidates({
      width: 16,
      height: 16,
      customWords: [
        "HAPPY",
        "BIRTHDAY",
        "ALICE",
        "BOB",
        "FAMILY",
        "FRIENDS",
        "CHEERS",
        "PARTY",
        "AND",
        "CELEBRATE",
      ],
      includeOclock: true,
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 9,
    });

    expect(solved16.errorMessage).toBeNull();
    expect(solved16.candidates.length).toBeGreaterThanOrEqual(8);

    const candidate = solved16.candidates[0];
    const bundle = buildLuauBundle(candidate, {
      topology: "progressive",
      axis: "row",
      origin: "top_left",
    });

    expect(bundle.layoutLuau.startsWith("--!strict\n")).toBe(true);
    // Reserved keyword "and" must be bracket-quoted ["and"] in CUSTOM_WORDS
    expect(bundle.layoutLuau).toContain('["and"] = wordBuildEntry(');
    // Exported functions in generated layout.luau must carry --[=[ ... ]=] docblocks
    for (const exportedFn of [
      "pixelFromGrid",
      "gridCoordFromPixel",
      "charFromGrid",
      "wordGetPrefixPixels",
      "wordGetHourPixels",
      "wordGetSuffixPixels",
      "wordGetCustomPixels",
      "wordListCustom",
    ]) {
      expect(bundle.layoutLuau).toMatch(
        new RegExp(`--\\[=\\[[\\s\\S]*?\\]=\\]\\r?\\nlocal function ${exportedFn}\\(`),
      );
    }
    expect(bundle.withinLimit64KiB).toBe(true);
    expect(bundle.totalBytes).toBeLessThan(MAX_LUAU_BUNDLE_BYTES);
  });

  it("executes generated layout.luau + settings_schema.luau + clock.luau inside luau-web WASM VM", async () => {
    const vertDiagBatch = solveLayoutCandidates({
      width: 11,
      height: 11,
      customWords: ["ALICE", "AND", "BDAY"],
      includeOclock: true,
      weights: {
        horizontal: 25,
        vertical: 115,
        diagDown: 95,
        diagUp: 80,
        overlapBonus: 30,
      },
      targetCandidateCount: 9,
    });
    expect(vertDiagBatch.errorMessage).toBeNull();
    const candidate = vertDiagBatch.candidates[0];
    const bundle = buildLuauBundle(candidate, DESK_CLOCK_WIRING);

    const litPixels = new Map<number, [number, number, number]>();
    let registeredHandlers: Record<string, (...args: unknown[]) => unknown> | null = null;
    let savedJson: string | null = null;
    let ledCount = 100;

    const luau = await LuauState.createAsync({
      led: {
        clear: () => litPixels.clear(),
        setCount: (n: number) => {
          ledCount = n;
        },
        getCount: () => ledCount,
        setPixel: (idx: number, r: number, g: number, b: number) => {
          litPixels.set(idx, [r, g, b]);
        },
        setGlobalBrightness: () => {},
        getGlobalBrightness: () => 100,
        show: () => {},
        setIndicator: () => {},
      },
      time: {
        now: () => ({
          year: 2026,
          month: 7,
          day: 4,
          hour: 12,
          min: 0,
          sec: 0,
          wday: 6,
          valid: true,
          batteryLow: false,
        }),
        uptimeMs: () => 1000,
      },
      store: {
        loadJson: () => savedJson,
        saveJson: (s: string) => {
          savedJson = s;
          return true;
        },
        jsonEncode: (val: unknown) => JSON.stringify(val),
        jsonDecode: (str: string) => JSON.parse(str),
      },
      net: {
        getState: () => ({
          mode: "off",
          staConnected: false,
          apActive: false,
          portalActive: false,
          ip: "",
          ssid: "",
          hasSavedCredentials: false,
          jp1Mode: "button",
        }),
        setPortal: () => {},
        requestSync: () => {},
        fetch: () => [false, "offline"],
      },
      clock: {
        register: (handlers: Record<string, (...args: unknown[]) => unknown>) => {
          registeredHandlers = handlers;
        },
        log: () => {},
      },
    });

    try {
      // Pre-evaluate sibling modules first so require() never triggers Lua -> JS -> Lua re-entrancy on Asyncify runtimes (Safari/Firefox/Node)!
      const [layoutMod] = await luau.loadstring(bundle.layoutLuau, "@layout.luau", true)();
      const [schemaMod] = await luau.loadstring(
        bundle.settingsSchemaLuau,
        "@settings_schema.luau",
        true,
      )();
      const modCache = new Map<string, unknown>([
        ["layout", layoutMod],
        ["settings_schema", schemaMod],
      ]);
      luau.env.set(
        "require",
        (modName: string) => {
          if (!modCache.has(modName)) {
            throw new Error(`Unknown module ${modName}`);
          }
          return modCache.get(modName);
        },
        true,
      );

      const bootFn = luau.loadstring(bundle.clockLuau, "@clock.luau", true);
      await bootFn();

      expect(registeredHandlers).not.toBeNull();
      await registeredHandlers!.onInit();
      await registeredHandlers!.onRender(0.016);

      expect(ledCount).toBe(121);
      // At 12:00 with includeOclock = true, IT + IS + TWELVE + OCLOCK must be lit!
      expect(litPixels.size).toBeGreaterThanOrEqual(2 + 2 + 6 + 6);

      // Verify Desk Clock pixel contract inside Luau VM as well
      const deskLayoutSrc = generateLayoutLuau(
        buildDeskClockPresetSolution(),
        DESK_CLOCK_WIRING,
      );
      const deskFn = luau.loadstring(deskLayoutSrc, "@desk_layout.luau", true);
      const [deskMod] = await deskFn();
      const [itPixels] = await deskMod.wordGetPrefixPixels("it");
      const [happyPixels] = await deskMod.wordGetCustomPixels("HAPPY");
      const [elevenPixels] = await deskMod.wordGetHourPixels(11);
      const toValues = (tbl: Iterable<[number, number]>): number[] =>
        Array.from(tbl, ([, val]) => val);
      expect(toValues(itPixels)).toEqual([90, 89]);
      expect(toValues(happyPixels)).toEqual([92, 87, 72, 67, 52]);
      expect(toValues(elevenPixels)).toEqual([60, 59, 40, 39, 20, 19]);
    } finally {
      luau.destroy();
    }
  });

  it("passes luau-lsp --!strict analyze and selene lint on solver-generated 4-direction layout.luau", () => {
    let hasLuauLsp = false;
    try {
      execFileSync("luau-lsp", ["--version"], { stdio: "ignore" });
      hasLuauLsp = true;
    } catch {
      hasLuauLsp = false;
    }

    let hasSelene = false;
    try {
      execFileSync("selene", ["--version"], { stdio: "ignore" });
      hasSelene = true;
    } catch {
      hasSelene = false;
    }
    if (!hasLuauLsp && !hasSelene) return;

    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "gwc-luau-codegen-"));
    try {
      const batch = solveLayoutCandidates({
        width: 12,
        height: 12,
        customWords: ["ALICE", "BOB", "AND"],
        includeOclock: true,
        weights: {
          horizontal: 30,
          vertical: 110,
          diagDown: 95,
          diagUp: 80,
          overlapBonus: 25,
        },
        targetCandidateCount: 9,
      });
      expect(batch.errorMessage).toBeNull();
      const bundle = buildLuauBundle(batch.candidates[0], DESK_CLOCK_WIRING);

      fs.writeFileSync(path.join(scratchDir, "layout.luau"), bundle.layoutLuau, "utf8");
      fs.writeFileSync(
        path.join(scratchDir, "settings_schema.luau"),
        bundle.settingsSchemaLuau,
        "utf8",
      );
      fs.writeFileSync(path.join(scratchDir, "clock.luau"), bundle.clockLuau, "utf8");

      if (hasLuauLsp) {
        const lspOut = execFileSync(
          "luau-lsp",
          [
            "analyze",
            `--definitions=${path.join(repoRoot, "clock_host.d.luau")}`,
            scratchDir,
          ],
          { cwd: repoRoot, encoding: "utf8" },
        );
        expect(lspOut.trim()).toBe("");
      }

      if (hasSelene) {
        const seleneOut = execFileSync(
          "selene",
          [`--config=${path.join(repoRoot, "selene.toml")}`, scratchDir],
          {
            cwd: repoRoot,
            encoding: "utf8",
          },
        );
        expect(seleneOut).not.toContain("error[");
        expect(seleneOut).not.toContain("warning[");
      }
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
