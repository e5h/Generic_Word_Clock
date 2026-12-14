import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  App,
  STUDIO_TABS,
  reconcileOpenScadBuildOnDesignChange,
} from "../App";
import { buildLuauBundle } from "../codegen/luauCodegen";
import {
  LayoutSolverPanel,
  applyWordCategoryChange,
  resolveDisplayedWordInputText,
  stepInlineWordTextDraft,
} from "../components/LayoutSolverPanel";
import { reconcileLuauEditorStateOnBundleChange } from "../components/LuauLiveEditorPanel";
import { OpenScadBuilderPanel } from "../components/OpenScadBuilderPanel";
import { computePhraseWordIds } from "../components/PhraseInspectorBar";
import {
  BUILTIN_STENCIL_FONTS,
  generateMakeClockBodyScad,
} from "../openscad/scadGenerator";
import { createClockConnectionOrchestrator } from "../serial/ClockConnectionContext";
import { resolveWifiOtaFirmwareBytes } from "../serial/ProvisionerPanel";
import { flashEsp32C3Firmware } from "../serial/firmwareFlasher";
import { WebSerialClockClient } from "../serial/serialProtocol";
import { reconcileCustomSimBundleOnLayoutChange } from "../simulator/StudioRuntimeContext";
import {
  LuauClockHost,
  createMemorySettingsStore,
} from "../simulator/luauHost";
import { solveLayoutCandidates } from "../solver/solver";
import {
  validateLayoutSolution,
  wordReadingPosition,
} from "../solver/validator";
import {
  DEFAULT_SCORE_WEIGHTS,
  DESK_CLOCK_ROWS,
  arePlacedWordsInlineAxisAdjacent,
  buildDeskClockPresetSolution,
  buildWordCells,
  buildWordOrderingDag,
  canSwapWordListIndices,
  canWordsCoDisplayInSameColor,
  cloneDefaultSectionOrderRules,
  cloneDefaultWordListItems,
  ensureTopologicalWordListOrder,
  findFirstFreeHour12,
  sanitizeWordListItems,
  wouldAddingBeforeEdgeCreateCycle,
} from "../solver/vocabulary";
import type { ShellHardwareConfig } from "../types/clockHost";
import type {
  LayoutSolution,
  OpenScadBuildState,
  PlacedWord,
} from "../types/studio";
import {
  DESK_CLOCK_WIRING,
  buildGridWiringMap,
  mapCellsToPixels,
} from "../wiring/wiring";

const esptoolTrace: string[] = [];

vi.mock("esptool-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("esptool-js")>();
  class MockTransport {
    public readonly port: SerialPort;
    constructor(port: SerialPort) {
      this.port = port;
      esptoolTrace.push("transport:new");
    }
    async disconnect(): Promise<void> {
      esptoolTrace.push("transport:disconnect");
    }
  }
  class MockESPLoader {
    async main(): Promise<string> {
      esptoolTrace.push("loader:main");
      return "ESP32-C3";
    }
    async writeFlash(): Promise<void> {
      esptoolTrace.push("loader:writeFlash");
    }
    async after(mode: string, _hard?: boolean, seq?: string): Promise<void> {
      esptoolTrace.push(`loader:after:${mode}:${seq ?? ""}`);
    }
  }
  return {
    ...actual,
    Transport: MockTransport,
    ESPLoader: MockESPLoader,
  };
});

function mutateWordInLayout(
  base: LayoutSolution,
  wordId: string,
  row: number,
  col: number,
  direction: PlacedWord["direction"] = "horizontal",
): LayoutSolution {
  const words = base.words.map((w) =>
    w.id === wordId
      ? {
          ...w,
          row,
          col,
          direction,
          cells: buildWordCells(row, col, w.text.length, direction),
        }
      : { ...w, cells: w.cells.map((c) => ({ ...c })) },
  );

  // Rebuild grid characters from placed words over filler 'J'
  const grid: string[][] = Array.from({ length: base.height }, () =>
    new Array<string>(base.width).fill("J"),
  );
  for (const w of words) {
    for (let i = 0; i < w.cells.length; i++) {
      const c = w.cells[i];
      grid[c.row - 1][c.col - 1] = w.text[i];
    }
  }

  return {
    ...base,
    rows: grid.map((r) => r.join("")),
    words,
  };
}

describe("Reading-Axis Co-Display Non-Adjacency Rule", () => {
  it("accepts default 10x10 reference face (ITUISJAXMY..NINELEVENJ) with 0 validation errors", () => {
    const desk = buildDeskClockPresetSolution();
    expect(desk.rows).toEqual(DESK_CLOCK_ROWS);

    // Confirm vertical separate-row adjacency (`IT` at R1C1..2 above `TWENTY` at R2C1..6) is allowed
    const itWord = desk.words.find((w) => w.id === "it")!;
    const twentyWord = desk.words.find((w) => w.id === "twenty")!;
    expect(canWordsCoDisplayInSameColor(itWord, twentyWord)).toBe(true);
    expect(arePlacedWordsInlineAxisAdjacent(itWord, twentyWord)).toBe(false);

    // Confirm non-co-displaying horizontal neighbors (`TWENTYHALF`, `TENQUARTER`, `TOPAST`, `ONEFOURTWO`, `PASTBDAY`)
    const find = (id: string) => desk.words.find((w) => w.id === id)!;
    expect(canWordsCoDisplayInSameColor(find("twenty"), find("half"))).toBe(false);
    expect(canWordsCoDisplayInSameColor(find("ten"), find("quarter"))).toBe(false);
    expect(canWordsCoDisplayInSameColor(find("to"), find("past"))).toBe(false);
    expect(canWordsCoDisplayInSameColor(find("one"), find("four"))).toBe(false);
    expect(canWordsCoDisplayInSameColor(find("past"), find("bday"))).toBe(false);

    const validation = validateLayoutSolution(desk);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  });

  it("rejects inline reading-axis touching co-displaying words: ITIS, ISA, TWENTYFIVE, HAPPYBDAY, and ONEOCLOCK", () => {
    const desk = buildDeskClockPresetSolution();

    // 1. ITIS: move IS from (1,4) to (1,3) right next to IT at (1,1..2)
    const itisLayout = mutateWordInLayout(desk, "is", 1, 3);
    const itisCheck = validateLayoutSolution(itisLayout);
    expect(itisCheck.valid).toBe(false);
    expect(
      itisCheck.errors.some((e) =>
        e.includes('Inline reading-axis co-display adjacency violation between "it"'),
      ),
    ).toBe(true);

    // 2. ISA: move A from (1,7) to (1,6) right next to IS at (1,4..5)
    const isaLayout = mutateWordInLayout(desk, "a", 1, 6);
    const isaCheck = validateLayoutSolution(isaLayout);
    expect(isaCheck.valid).toBe(false);
    expect(
      isaCheck.errors.some(
        (e) =>
          e.includes("Inline reading-axis co-display adjacency violation") &&
          e.includes('"is"') &&
          e.includes('"a"'),
      ),
    ).toBe(true);

    // 3. TWENTYFIVE (minute): swap HALF (R2C7..10) and FIVE (R3C7..10) so Row 2 is TWENTYFIVE inline!
    const desk11: LayoutSolution = {
      ...desk,
      width: 11,
      height: 11,
      rows: [...desk.rows.map((r) => `${r}J`), "JJJJJJJJJJJ"],
      wordList: undefined,
    };
    const twentyFiveInline = mutateWordInLayout(
      mutateWordInLayout(desk11, "half", 3, 7),
      "five",
      2,
      7,
    );
    const tfCheck = validateLayoutSolution(twentyFiveInline);
    expect(tfCheck.valid).toBe(false);
    expect(
      tfCheck.errors.some(
        (e) =>
          e.includes("Inline reading-axis co-display adjacency violation") &&
          e.includes('"twenty"') &&
          e.includes('"five"'),
      ),
    ).toBe(true);

    // 4. HAPPYBDAY: move BDAY from (5,7) to (3,6) right after HAPPY at (3,1..5) on 11x11 (with FIVE moved to Row 11? No, move FIVE to R3C1 is wrong; move HAPPY to R11C1..5 and BDAY to R11C6..9!)
    const happyRow11 = mutateWordInLayout(desk11, "happy", 11, 1);
    const happyBdayInline = mutateWordInLayout(happyRow11, "bday", 11, 6);
    const hbCheck = validateLayoutSolution(happyBdayInline);
    expect(hbCheck.valid).toBe(false);
    expect(
      hbCheck.errors.some(
        (e) =>
          e.includes("Inline reading-axis co-display adjacency violation") &&
          e.includes('"happy"') &&
          e.includes('"bday"'),
      ),
    ).toBe(true);

    // 5. ONEOCLOCK: place ONE at R11C1..3 and OCLOCK at R11C4..9 inline on 11x11
    const withOclockBase: LayoutSolution = {
      ...desk11,
      includeOclock: true,
      words: [
        ...desk11.words,
        {
          id: "oclock",
          text: "OCLOCK",
          category: "suffix",
          sectionCategory: "suffix",
          slot: "suffix",
          row: 11,
          col: 5,
          direction: "horizontal",
          cells: buildWordCells(11, 5, 6, "horizontal"),
        },
      ],
    };
    // First confirm separated ONE (R6C1..3) + OCLOCK (R11C5..10) is 100% VALID
    const validOclock = mutateWordInLayout(withOclockBase, "oclock", 11, 5);
    expect(validateLayoutSolution(validOclock).valid).toBe(true);

    // Now move ONE to R11C2..4 right before OCLOCK at R11C5..10 (`ONEOCLOCK` inline)!
    const oneOclockInline = mutateWordInLayout(validOclock, "one", 11, 2);
    const ocCheck = validateLayoutSolution(oneOclockInline);
    expect(ocCheck.valid).toBe(false);
    expect(
      ocCheck.errors.some(
        (e) =>
          e.includes("Inline reading-axis co-display adjacency violation") &&
          e.includes('"one"') &&
          e.includes('"oclock"'),
      ),
    ).toBe(true);
  });
});

describe("Multi-Word Partial-Order DAG, Cycle Detection & Reorder Arrows", () => {
  it("allows MY and HAPPY to swap freely while both precede BDAY, rejects BDAY before MY/HAPPY, and detects cycles", () => {
    const items = cloneDefaultWordListItems();
    const rules = cloneDefaultSectionOrderRules();
    const dag = buildWordOrderingDag(items, rules);
    expect(dag.hasCycle).toBe(false);

    const myIdx = items.findIndex((w) => w.id === "my");
    const happyIdx = items.findIndex((w) => w.id === "happy");
    const bdayIdx = items.findIndex((w) => w.id === "bday");
    expect(myIdx).toBeGreaterThan(0);
    expect(happyIdx).toBe(myIdx + 1);
    expect(bdayIdx).toBe(happyIdx + 1);

    // MY and HAPPY have Before: BDAY, with NO edge between MY and HAPPY -> freely swappable!
    expect(canSwapWordListIndices(items, myIdx, happyIdx, dag)).toEqual({
      allowed: true,
      reason: null,
    });

    // HAPPY cannot move below BDAY (`happy -> bday`)
    const happyBdaySwap = canSwapWordListIndices(items, happyIdx, bdayIdx, dag);
    expect(happyBdaySwap.allowed).toBe(false);
    expect(happyBdaySwap.reason).toContain('"HAPPY" must appear before "BDAY"');

    // Swap MY and HAPPY -> [HAPPY, MY, BDAY]; topological sort preserves [HAPPY, MY, BDAY] unchanged!
    const swapped = items.map((w) => ({ ...w, beforeIds: [...w.beforeIds] }));
    [swapped[myIdx], swapped[happyIdx]] = [swapped[happyIdx], swapped[myIdx]];
    const swappedDag = buildWordOrderingDag(swapped, rules);
    const topoPreserved = ensureTopologicalWordListOrder(swapped, swappedDag);
    expect(
      topoPreserved.filter((w) => w.category === "custom").map((w) => w.id),
    ).toEqual(["happy", "my", "bday"]);

    // Now MY is directly above BDAY, so MY cannot move below BDAY either!
    expect(canSwapWordListIndices(swapped, happyIdx, bdayIdx, swappedDag).allowed).toBe(
      false,
    );

    // Verify validator accepts BOTH `MY ... HAPPY ... BDAY` AND `HAPPY ... MY ... BDAY`,
    // and rejects `BDAY ... MY` or `BDAY ... HAPPY`!
    const desk = buildDeskClockPresetSolution();
    expect(validateLayoutSolution({ ...desk, wordList: items, sectionOrderRules: rules }).valid).toBe(
      true,
    );

    // Swap HAPPY (R3C1..5) and MY (R1C9..10) on an 11x11 face so HAPPY is on Row 1 and MY is on Row 3, both before BDAY on Row 5:
    const happyFirstBatch = solveLayoutCandidates({
      width: 10,
      height: 10,
      wordList: swapped.map((w) =>
        w.id === "happy" ? { ...w, beforeIds: ["my", "bday"] } : w,
      ),
      sectionOrderRules: rules,
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 5,
    });
    expect(happyFirstBatch.errorMessage).toBeNull();
    expect(happyFirstBatch.candidates.length).toBeGreaterThan(0);
    for (const cand of happyFirstBatch.candidates) {
      expect(validateLayoutSolution(cand).valid).toBe(true);
      const pHappy = wordReadingPosition(
        cand.words.find((w) => w.id === "happy")!,
        cand.width,
      );
      const pMy = wordReadingPosition(
        cand.words.find((w) => w.id === "my")!,
        cand.width,
      );
      const pBday = wordReadingPosition(
        cand.words.find((w) => w.id === "bday")!,
        cand.width,
      );
      expect(pHappy).toBeLessThan(pMy);
      expect(pMy).toBeLessThan(pBday);
    }

    // Mutate desk face so BDAY is at Row 1 Col 9..10 (4 letters -> on 12x10) and MY is at Row 5 Col 7..8 -> rejected!
    const desk12: LayoutSolution = {
      ...desk,
      width: 12,
      rows: desk.rows.map((r) => `${r}JJ`),
      wordList: items,
      sectionOrderRules: rules,
    };
    const bdayAtTop = mutateWordInLayout(
      mutateWordInLayout(desk12, "my", 5, 7),
      "bday",
      1,
      9,
    );
    const badBdayOrder = validateLayoutSolution(bdayAtTop);
    expect(badBdayOrder.valid).toBe(false);
    expect(
      badBdayOrder.errors.some((e) => e.includes("Word ordering DAG violation")),
    ).toBe(true);

    // Cycle detection: BDAY -> MY creates a cycle `my -> bday -> my`
    expect(wouldAddingBeforeEdgeCreateCycle(items, rules, "bday", "my")).toBe(true);
    expect(wouldAddingBeforeEdgeCreateCycle(items, rules, "bday", "happy")).toBe(true);
    // Cross-section cycle: ONE (hour) -> IT (prefix) creates a cycle via `prefix -> minute -> relation -> hour`
    expect(wouldAddingBeforeEdgeCreateCycle(items, rules, "one", "it")).toBe(true);

    const cyclicList = items.map((w) =>
      w.id === "bday" ? { ...w, beforeIds: ["my"] } : w,
    );
    const cyclicSolve = solveLayoutCandidates({
      width: 10,
      height: 10,
      wordList: cyclicList,
      sectionOrderRules: rules,
      weights: DEFAULT_SCORE_WEIGHTS,
    });
    expect(cyclicSolve.candidates).toHaveLength(0);
    expect(cyclicSolve.errorMessage).toMatch(/cycle/i);
  });

  it("solves customized / translated flat word lists on 11x11 with OCLOCK across 20+ seeds and boots < 55 KB bundle in LuauClockHost", async () => {
    const translatedList = cloneDefaultWordListItems().map((item) => {
      switch (item.id) {
        case "it":
          return { ...item, text: "ES" };
        case "is":
          return { ...item, text: "ESSE" };
        case "oclock":
          return { ...item, text: "UHR", enabled: true };
        default:
          return item;
      }
    });
    translatedList.push({
      id: "prost",
      text: "PROST",
      category: "custom",
      enabled: true,
      beforeIds: [],
    });

    const batch = solveLayoutCandidates({
      width: 11,
      height: 11,
      wordList: translatedList,
      sectionOrderRules: cloneDefaultSectionOrderRules(),
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 22,
      baseSeed: 2026,
    });

    expect(batch.errorMessage).toBeNull();
    expect(batch.candidates.length).toBeGreaterThanOrEqual(20);

    for (const cand of batch.candidates) {
      const check = validateLayoutSolution(cand);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);

      // Double-verify zero co-display inline adjacency across every placed pair
      for (let i = 0; i < cand.words.length; i++) {
        for (let j = i + 1; j < cand.words.length; j++) {
          if (canWordsCoDisplayInSameColor(cand.words[i], cand.words[j])) {
            expect(
              arePlacedWordsInlineAxisAdjacent(cand.words[i], cand.words[j]),
            ).toBe(false);
          }
        }
      }
    }

    const bundle = buildLuauBundle(batch.candidates[0], DESK_CLOCK_WIRING);
    expect(bundle.withinLimit64KiB).toBe(true);
    expect(bundle.totalBytes).toBeLessThan(55 * 1024);

    const host = new LuauClockHost({
      store: createMemorySettingsStore(),
      initialTime: {
        year: 2026,
        month: 6,
        day: 15,
        hour: 3,
        min: 0,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });
    try {
      await host.loadBundle(bundle);
      const frame = host.getCommittedFrame();
      expect(frame.ledCount).toBe(121);

      let lit = 0;
      for (let px = 0; px < frame.ledCount; px++) {
        const b = px * 3;
        if (
          frame.gammaRgb[b] > 0 ||
          frame.gammaRgb[b + 1] > 0 ||
          frame.gammaRgb[b + 2] > 0
        ) {
          lit++;
        }
      }
      // ES (2) + ESSE (4) + THREE (5) + UHR (3) = 14 lit pixels at 03:00!
      expect(lit).toBe(14);

      const layoutRes = await host.invokeHttp("GET", "/layout", "");
      expect(layoutRes.status).toBe(200);
      const layoutPayload = JSON.parse(layoutRes.body) as {
        customWords: string[];
        width: number;
        height: number;
      };
      expect(layoutPayload.width).toBe(11);
      expect(layoutPayload.height).toBe(11);
      expect(layoutPayload.customWords).toEqual(["MY", "HAPPY", "BDAY", "PROST"]);
    } finally {
      await host.destroy();
    }
  });
});

describe("Post-Flash Hardware Reset, Boot-Noise Serial Flush & 5-Tab Studio UI", () => {
  it("executes pulseHardwareResetOnPort AFTER transport.disconnect() in flashEsp32C3Firmware", async () => {
    esptoolTrace.length = 0;
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      value: { serial: {} },
      configurable: true,
    });

    const mockPort = {
      readable: null,
      writable: null,
      open: async (opts: { baudRate: number }) => {
        esptoolTrace.push(`port:open:${opts.baudRate}`);
      },
      setSignals: async (sig: {
        dataTerminalReady?: boolean;
        requestToSend?: boolean;
      }) => {
        const parts: string[] = [];
        if (sig.dataTerminalReady !== undefined) {
          parts.push(`D${sig.dataTerminalReady ? 1 : 0}`);
        }
        if (sig.requestToSend !== undefined) {
          parts.push(`R${sig.requestToSend ? 1 : 0}`);
        }
        esptoolTrace.push(`port:sig:${parts.join("")}`);
      },
      close: async () => {
        esptoolTrace.push("port:close");
      },
    } as unknown as SerialPort;

    try {
      const chip = await flashEsp32C3Firmware({
        existingPort: mockPort,
        segments: [
          {
            name: "esp32-c3-web.bin",
            address: 0x10000,
            data: new Uint8Array([0xe9, 0x00, 0x02, 0x20]),
          },
        ],
      });
      expect(chip).toBe("ESP32-C3");

      const disconnectIdx = esptoolTrace.indexOf("transport:disconnect");
      const postResetOpenIdx = esptoolTrace.indexOf("port:open:115200");
      expect(disconnectIdx).toBeGreaterThan(0);
      expect(postResetOpenIdx).toBeGreaterThan(disconnectIdx);
      expect(esptoolTrace.slice(postResetOpenIdx)).toEqual([
        "port:open:115200",
        "port:sig:R0",
        "port:sig:D0",
        "port:sig:R1",
        "port:sig:D0",
        "port:sig:R0",
        "port:sig:D0",
        "port:close",
      ]);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: origNav,
        configurable: true,
      });
    }
  });

  it("flushes leading newline on browser SerialPort open & command writes to guard @WC_REQ against UART0 boot noise", async () => {
    const writtenChunks: string[] = [];
    let readResolve: ((r: ReadableStreamReadResult<Uint8Array>) => void) | null =
      null;

    const mockPort = {
      open: async () => {},
      close: async () => {},
      readable: {
        getReader: () => ({
          read: () =>
            new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
              readResolve = resolve;
            }),
          cancel: async () => {
            readResolve?.({ done: true, value: undefined });
          },
          releaseLock: () => {},
        }),
      },
      writable: {
        getWriter: () => ({
          write: async (chunk: Uint8Array) => {
            const text = new TextDecoder().decode(chunk);
            writtenChunks.push(text);
            const m = /@WC_REQ\s+(\S+)\s+PING/.exec(text);
            if (m && readResolve) {
              const r = readResolve;
              readResolve = null;
              r({
                done: false,
                value: new TextEncoder().encode(
                  `@WC_RES ${m[1]} 1 {"version":"1.0","git_tag":"v1.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"app_current","jp1_mode":"button"}\n`,
                ),
              });
            }
          },
          releaseLock: () => {},
        }),
      },
    } as unknown as SerialPort;

    const client = new WebSerialClockClient();
    try {
      await client.connectBrowserPort(mockPort);
      expect(writtenChunks[0]).toBe("\n");

      const ping = await client.ping();
      expect(ping.active_slot).toBe("app_current");
      expect(writtenChunks[1].startsWith("\n@WC_REQ ")).toBe(true);
    } finally {
      await client.disconnect();
    }
  });

  it("renders single 5-tab Studio bar (no New/Existing 10-tab clutter), solver + existing-grid modes on Tab 1, and ONLY 2 hardware action buttons on Tab 5", () => {
    expect(STUDIO_TABS.map((t) => `${t.step}. ${t.label}`)).toEqual([
      "1. Design Layout",
      "2. Build 3D",
      "3. Configure",
      "4. Simulator",
      "5. Flash & Download",
    ]);

    // 1. Default Tab 1 (Design Layout -> Solver mode)
    const tab1SolverHtml = renderToStaticMarkup(<App />);
    expect(tab1SolverHtml).not.toContain("workflow-switcher-grid");
    expect(tab1SolverHtml).not.toContain("I am building a new word clock");
    expect(tab1SolverHtml).not.toContain("I am using an existing word clock");

    for (const label of [
      "Design Layout",
      "Build 3D",
      "Configure",
      "Simulator",
      "Flash &amp; Download",
    ]) {
      expect(tab1SolverHtml).toContain(label);
    }
    expect(tab1SolverHtml).toContain("Solve Layout from Word List");
    expect(tab1SolverHtml).toContain("Use / Import Existing Stencil Grid");
    expect(tab1SolverHtml).toContain('data-word-id="my"');
    expect(tab1SolverHtml).toContain('data-word-id="happy"');
    expect(tab1SolverHtml).toContain('data-word-id="bday"');

    // Verify HAPPY's ▲ button (swapping with MY) is enabled, while HAPPY's ▼ button (blocked by BDAY) is disabled
    const moveHappyUpTag =
      /<button[^>]*aria-label="Move HAPPY up"[^>]*>/.exec(tab1SolverHtml)?.[0] ?? "";
    const moveHappyDownTag =
      /<button[^>]*aria-label="Move HAPPY down"[^>]*>/.exec(tab1SolverHtml)?.[0] ?? "";
    expect(moveHappyUpTag).not.toBe("");
    expect(moveHappyUpTag).not.toContain("disabled");
    expect(moveHappyDownTag).toContain("disabled");

    // 2. Tab 1 (Design Layout -> Existing Grid Import mode)
    const tab1ExistingHtml = renderToStaticMarkup(
      <App initialLayoutSourceMode="existing_grid" />,
    );
    expect(tab1ExistingHtml).toContain("Specify Your Physical Stencil Character Grid");
    expect(tab1ExistingHtml).toContain("Enter / Paste My Own Grid");
    expect(tab1ExistingHtml).toContain("Pull Layout from Clock");

    // 3. Tab 3 (Configure -> App Settings + Wi-Fi Hardware Shell Config)
    const tab3ConfigureHtml = renderToStaticMarkup(<App initialTab="configure" />);
    expect(tab3ConfigureHtml).toContain("Wi-Fi");
    expect(tab3ConfigureHtml).toContain("Timezone");

    // 4. Tab 5 (Flash & Download -> Quick-Start Guide + ONLY TWO Hardware Action Buttons + Downloads + Advanced Luau <details>)
    const tab5FlashHtml = renderToStaticMarkup(<App initialTab="flash_download" />);
    expect(tab5FlashHtml).toContain("Quick-Start Guide");
    expect(tab5FlashHtml).toContain("USB-C (WebSerial)");
    expect(tab5FlashHtml).toContain("Wi-Fi LAN");
    expect(tab5FlashHtml).toContain(
      "Advanced: Inspect / Edit Generated Luau Scripts",
    );

    const hwCardMatch =
      /<section[^>]*data-testid="hardware-update-card"[^>]*>([\s\S]*?)<\/section>/.exec(
        tab5FlashHtml,
      );
    expect(hwCardMatch).not.toBeNull();
    const hwCardHtml = hwCardMatch![1];
    const buttonLabels = Array.from(
      hwCardHtml.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g),
      (m) => m[1].trim(),
    );
    expect(buttonLabels).toEqual([
      "Update Device Firmware",
      "Update Clock Program",
    ]);
  });
});

describe("Studio Runtime & Connection Regressions", () => {
  it("1. preserves user-entered wifi_ssid, wifi_pass, and hostname across unconnected connectUsb() GET_CONFIG poll and clears wifi_pass after SET_CONFIG / LAN connect", async () => {
    const origNav = globalThis.navigator;
    const origFetch = globalThis.fetch;

    const sentUsbCommands: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
    let readResolve: ((r: ReadableStreamReadResult<Uint8Array>) => void) | null = null;
    const rxQueue: Uint8Array[] = [];

    const pushDeviceLine = (line: string) => {
      const encoded = new TextEncoder().encode(line);
      if (readResolve) {
        const r = readResolve;
        readResolve = null;
        r({ done: false, value: encoded });
      } else {
        rxQueue.push(encoded);
      }
    };

    const mockPort = {
      open: async () => {},
      close: async () => {},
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
            sentUsbCommands.push({ cmd, payload });

            if (cmd === "PING") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"version":"1.0","git_tag":"v1.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"app_current","jp1_mode":"button"}\n`,
              );
            } else if (cmd === "GET_CONFIG") {
              // Simulate board returning OLD factory NVS config during connectUsb()!
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"wifi_ssid":"OldFactorySSID","has_password":true,"hostname":"old-clock","jp1_mode":"button","tz_posix":"UTC0","ntp_server":"time.nist.gov"}\n`,
              );
            } else if (cmd === "SET_LOG_STREAM") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"ok":true,"usb_logs":true,"engine_logs":false,"active_slot":"app_current"}\n`,
              );
            } else if (cmd === "GET_LOGS") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"ok":true,"latest_seq":0,"usb_logs":true,"engine_logs":false,"active_slot":"app_current","logs":[]}\n`,
              );
            } else if (cmd === "SET_CONFIG") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"wifi_ssid":${JSON.stringify(payload.wifi_ssid)},"has_password":true,"hostname":${JSON.stringify(payload.hostname)},"jp1_mode":${JSON.stringify(payload.jp1_mode)},"tz_posix":${JSON.stringify(payload.tz_posix)},"ntp_server":${JSON.stringify(payload.ntp_server)}}\n`,
              );
            } else if (cmd === "APP_HTTP") {
              pushDeviceLine(
                `@WC_RES ${reqId} 1 {"status":200,"content_type":"application/json","body":"{\\"ok\\":true}"}\n`,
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
    const dirtyHwFields = new Set<keyof ShellHardwareConfig>();
    let userEditedTz = false;
    let runtimeJp1: "button" | "sensor" = "button";
    let hwConfig: ShellHardwareConfig = {
      wifi_ssid: "",
      wifi_pass: "",
      has_password: false,
      hostname: "word-clock",
      jp1_mode: "button",
      tz_posix: "CST6CDT,M3.2.0,M11.1.0",
      ntp_server: "pool.ntp.org",
    };

    const orchestrator = createClockConnectionOrchestrator({
      usbClient,
      dirtyHwFields,
      getHwConfig: () => hwConfig,
      setHwConfig: (updater) => {
        hwConfig = typeof updater === "function" ? updater(hwConfig) : updater;
      },
      getUserEditedTz: () => userEditedTz,
      setUserEditedTz: (edited) => {
        userEditedTz = edited;
      },
      getLanHost: () => "word-clock.local",
      getLatestSettingsJson: () => '{"version":1}',
      getLatestLogSeq: () => 0,
      getRuntimeJp1Mode: () => runtimeJp1,
      setRuntimeJp1Mode: (m) => {
        runtimeJp1 = m;
      },
      setUsbConnected: () => {},
      setUsbPing: () => {},
      setUsbLogStreamState: () => {},
      setLanStatus: () => {},
      setEngineLogsMirrored: () => {},
      setDeviceReportedTz: () => {},
      setBusyMessage: () => {},
      setUploadPct: () => {},
      scheduleClearUploadPct: () => {},
      clearFeedback: () => {},
      setConnError: () => {},
      setConnSuccess: () => {},
    });

    try {
      expect(usbClient.isConnected()).toBe(false);

      // User edits Wi-Fi credentials & hostname in Tab 3 BEFORE USB is connected
      orchestrator.updateHwConfig({
        wifi_ssid: "AliceHome24G",
        wifi_pass: "TopSecretPassphrase!",
        hostname: "desk-word-clock",
        jp1_mode: "sensor",
      });

      const bundle = buildLuauBundle(
        buildDeskClockPresetSolution(),
        DESK_CLOCK_WIRING,
      );

      // User clicks "Update Clock Program" on Tab 5 while unconnected
      const ok = await orchestrator.updateClockProgramOverUsb(bundle);
      expect(ok).toBe(true);
      expect(usbClient.isConnected()).toBe(true);

      const getCfgIdx = sentUsbCommands.findIndex((c) => c.cmd === "GET_CONFIG");
      const setCfgIdx = sentUsbCommands.findIndex((c) => c.cmd === "SET_CONFIG");
      expect(getCfgIdx).toBeGreaterThanOrEqual(0);
      expect(setCfgIdx).toBeGreaterThan(getCfgIdx);

      // SET_CONFIG MUST carry the user's locally edited fields, NOT the old NVS GET_CONFIG response!
      expect(sentUsbCommands[setCfgIdx].payload).toMatchObject({
        wifi_ssid: "AliceHome24G",
        wifi_pass: "TopSecretPassphrase!",
        hostname: "desk-word-clock",
        jp1_mode: "sensor",
      });
      // Non-edited ntp_server was populated from board's GET_CONFIG ("time.nist.gov")!
      expect(sentUsbCommands[setCfgIdx].payload.ntp_server).toBe("time.nist.gov");
      expect(runtimeJp1).toBe("sensor");

      // After SET_CONFIG succeeds, wifi_pass is cleared so subsequent saves don't re-send plaintext password
      expect(hwConfig.wifi_pass).toBe("");
      expect(dirtyHwFields.size).toBe(0);

      // Also verify LAN updateClockProgramOverLan clears wifi_pass after /api/system/wifi/connect
      const lanCalls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        lanCalls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            wifi: {
              ssid: "AliceHome24G",
              has_password: true,
              hostname: "desk-word-clock",
            },
            hardware: { jp1_mode: "sensor" },
            time: { tz_posix: "CST6CDT,M3.2.0,M11.1.0", ntp_server: "time.nist.gov" },
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      orchestrator.updateHwConfig({
        wifi_ssid: "AliceHome24G",
        wifi_pass: "NewLanPass123",
      });
      expect(await orchestrator.updateClockProgramOverLan(bundle)).toBe(true);
      expect(lanCalls.filter((u) => u.endsWith("/api/system/wifi/connect"))).toHaveLength(1);
      expect(hwConfig.wifi_pass).toBe("");

      // Second LAN Update Clock Program click does NOT re-POST /api/system/wifi/connect!
      lanCalls.length = 0;
      expect(await orchestrator.updateClockProgramOverLan(bundle)).toBe(true);
      expect(lanCalls.filter((u) => u.endsWith("/api/system/wifi/connect"))).toHaveLength(0);
    } finally {
      await usbClient.disconnect();
      Object.defineProperty(globalThis, "navigator", {
        value: origNav,
        configurable: true,
      });
      globalThis.fetch = origFetch;
    }
  });

  it("2. allows clearing inline word text input to empty while focused, reverts on blur, locks built-in grammar categories, prevents duplicate hour12 & custom text, and strips incoming/outgoing cycles", () => {
    let list = cloneDefaultWordListItems();
    const rules = cloneDefaultSectionOrderRules();

    // Focus HAPPY and clear to "" via Backspace
    const happyItem = list.find((w) => w.id === "happy")!;
    const cleared = stepInlineWordTextDraft({
      wordList: list,
      itemId: "happy",
      rawInput: "",
      maxLen: 10,
    });
    expect(cleared.draft).toEqual({ id: "happy", raw: "" });
    expect(cleared.nextWordList).toBeNull();
    // While focused with empty draft, controlled <input> displays "" while wordList keeps last valid "HAPPY"
    expect(resolveDisplayedWordInputText(happyItem, cleared.draft)).toBe("");
    expect(list.find((w) => w.id === "happy")!.text).toBe("HAPPY");

    // Blurring while empty (draft -> null) reverts displayed text cleanly to "HAPPY"
    expect(resolveDisplayedWordInputText(happyItem, null)).toBe("HAPPY");

    // Typing replacement characters "CHEERS" after clearing to "" updates wordList live
    const typed = stepInlineWordTextDraft({
      wordList: list,
      itemId: "happy",
      rawInput: "cheers",
      maxLen: 10,
    });
    expect(typed.nextWordList).not.toBeNull();
    list = typed.nextWordList!;
    expect(list.find((w) => w.id === "happy")!.text).toBe("CHEERS");

    // Duplicate custom word text ("BDAY") is blocked while editing "happy"
    const dupAttempt = stepInlineWordTextDraft({
      wordList: list,
      itemId: "happy",
      rawInput: "BDAY",
      maxLen: 10,
    });
    expect(dupAttempt.nextWordList).toBeNull();
    expect(dupAttempt.errorMessage).toMatch(/already exists/i);

    // sanitizeWordListItems also deduplicates duplicate custom word texts and duplicate hour12s
    const sanitized = sanitizeWordListItems([
      ...list,
      {
        id: "dup_bday",
        text: "BDAY",
        category: "custom",
        enabled: true,
        beforeIds: [],
      },
      {
        id: "extra_hour",
        text: "NOON",
        category: "hour",
        hour12: 12,
        enabled: true,
        beforeIds: [],
      },
    ]);
    expect(
      sanitized.filter((w) => w.category === "custom" && w.text === "BDAY"),
    ).toHaveLength(1);
    expect(sanitized.filter((w) => w.category === "hour")).toHaveLength(12);

    // Built-in grammar words keep read-only category badges; custom words have <select> with Hour disabled when H1..H12 full
    expect(findFirstFreeHour12(list)).toBeUndefined();
    expect(
      applyWordCategoryChange(list, rules, "it", "custom").nextWordList,
    ).toBeNull();
    expect(
      applyWordCategoryChange(list, rules, "happy", "hour").nextWordList,
    ).toBeNull();

    const solverBatch = solveLayoutCandidates({
      width: 10,
      height: 10,
      wordList: list,
      sectionOrderRules: rules,
      weights: DEFAULT_SCORE_WEIGHTS,
    });
    const panelHtml = renderToStaticMarkup(
      <LayoutSolverPanel
        width={10}
        height={10}
        wordList={list}
        sectionOrderRules={rules}
        weights={DEFAULT_SCORE_WEIGHTS}
        candidates={solverBatch.candidates}
        selectedIndex={0}
        solveElapsedMs={10}
        solverError={null}
        onChangeDimensions={() => {}}
        onChangeWordList={() => {}}
        onChangeSectionOrderRules={() => {}}
        onChangeWeights={() => {}}
        onSelectCandidateIndex={() => {}}
        onShuffleSeed={() => {}}
      />,
    );
    expect(panelHtml).not.toContain('aria-label="Category for IT"');
    expect(panelHtml).toContain('aria-label="Word text for it"');
    expect(panelHtml).toContain('aria-label="Category for CHEERS"');
    expect(panelHtml).toMatch(/<option value="hour" disabled="">Hour<\/option>/);

    // Remove hour 7 ("seven") -> findFirstFreeHour12 returns 7 and changing custom word to "hour" assigns hour12 = 7!
    const withoutSeven = list.filter((w) => w.id !== "seven");
    expect(findFirstFreeHour12(withoutSeven)).toBe(7);
    const promotedToHour = applyWordCategoryChange(
      withoutSeven,
      rules,
      "happy",
      "hour",
    );
    expect(promotedToHour.nextWordList).not.toBeNull();
    expect(
      promotedToHour.nextWordList!.find((w) => w.id === "happy")?.hour12,
    ).toBe(7);

    // Incoming cycle cleanup: add incoming edge `one -> my` (`ONE` before `MY`), then move `MY` to `"prefix"`.
    // Section rules enforce `prefix -> ... -> hour` (`MY -> ONE`), so `one.beforeIds` referencing `"my"` MUST be stripped!
    const withIncomingEdge = list.map((w) =>
      w.id === "one" ? { ...w, beforeIds: [...w.beforeIds, "my"] } : w,
    );
    const movedToPrefix = applyWordCategoryChange(
      withIncomingEdge,
      rules,
      "my",
      "prefix",
    );
    expect(movedToPrefix.nextWordList).not.toBeNull();
    const afterMoveDag = buildWordOrderingDag(movedToPrefix.nextWordList!, rules);
    expect(afterMoveDag.hasCycle).toBe(false);
    expect(
      movedToPrefix.nextWordList!.find((w) => w.id === "one")!.beforeIds,
    ).not.toContain("my");

    // Disabled-word DAG consistency: a disabled word's beforeIds do NOT create phantom edges or cycles
    const withDisabledCycleWord = list.map((w) =>
      w.id === "oclock"
        ? { ...w, enabled: false, beforeIds: ["it"] }
        : w,
    );
    const dagWithDisabled = buildWordOrderingDag(withDisabledCycleWord, rules);
    const dagEnabledOnly = buildWordOrderingDag(
      withDisabledCycleWord.filter((w) => w.enabled),
      rules,
    );
    expect(dagWithDisabled.hasCycle).toBe(false);
    expect(dagWithDisabled.explicitAfterById.get("it")?.size ?? 0).toBe(
      dagEnabledOnly.explicitAfterById.get("it")?.size ?? 0,
    );
  });

  it("3. lights user-added non-canonical prefix and suffix words with 1:1 pixel parity between 2D computePhraseWordIds and LuauClockHost (clock.luau)", async () => {
    const wordList = cloneDefaultWordListItems().map((w) =>
      w.id === "oclock" ? { ...w, enabled: true } : w,
    );
    wordList.push(
      {
        id: "now",
        text: "NOW",
        category: "prefix",
        enabled: true,
        beforeIds: [],
      },
      {
        id: "sharp",
        text: "SHARP",
        category: "suffix",
        enabled: true,
        beforeIds: [],
      },
    );

    const batch = solveLayoutCandidates({
      width: 12,
      height: 12,
      wordList,
      sectionOrderRules: cloneDefaultSectionOrderRules(),
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 4,
    });
    expect(batch.errorMessage).toBeNull();
    const layout = batch.candidates[0];
    expect(validateLayoutSolution(layout).valid).toBe(true);

    const wiringMap = buildGridWiringMap(
      DESK_CLOCK_WIRING,
      layout.width,
      layout.height,
    );
    const bundle = buildLuauBundle(layout, DESK_CLOCK_WIRING);

    const expectedLitPixelSet = (hour24: number, min5: number): Set<number> => {
      const words = computePhraseWordIds(layout, hour24, min5, false);
      const pxSet = new Set<number>();
      for (const w of words) {
        for (const px of mapCellsToPixels(wiringMap, w.cells)) {
          pxSet.add(px);
        }
      }
      return pxSet;
    };

    const actualHostLitPixelSet = (host: LuauClockHost): Set<number> => {
      const frame = host.getCommittedFrame();
      const pxSet = new Set<number>();
      for (let px = 0; px < frame.ledCount; px++) {
        const b = px * 3;
        if (
          frame.gammaRgb[b] > 0 ||
          frame.gammaRgb[b + 1] > 0 ||
          frame.gammaRgb[b + 2] > 0
        ) {
          pxSet.add(px);
        }
      }
      return pxSet;
    };

    const host = new LuauClockHost({
      store: createMemorySettingsStore(),
      initialTime: {
        year: 2026,
        month: 6,
        day: 15,
        hour: 3,
        min: 0,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      await host.loadBundle(bundle);

      // 1. At 03:00 (bucket === 0): IT, IS, NOW, THREE, OCLOCK, and SHARP all light 1:1!
      const words0300 = computePhraseWordIds(layout, 3, 0, false).map((w) => w.id);
      expect(words0300).toContain("now");
      expect(words0300).toContain("oclock");
      expect(words0300).toContain("sharp");

      const expected0300 = Array.from(expectedLitPixelSet(3, 0)).sort((a, b) => a - b);
      const actual0300 = Array.from(actualHostLitPixelSet(host)).sort((a, b) => a - b);
      expect(actual0300).toEqual(expected0300);

      // 2. At 03:25 (bucket === 5): NOW stays lit with TWENTY FIVE PAST THREE, while OCLOCK & SHARP turn dark!
      await host.tick({
        year: 2026,
        month: 6,
        day: 15,
        hour: 3,
        min: 25,
        sec: 0,
        wday: 1,
        valid: true,
        batteryLow: false,
      });
      await host.render(10.0); // Settle any transition effect

      const words0325 = computePhraseWordIds(layout, 3, 25, false).map((w) => w.id);
      expect(words0325).toContain("now");
      expect(words0325).not.toContain("oclock");
      expect(words0325).not.toContain("sharp");

      const expected0325 = Array.from(expectedLitPixelSet(3, 25)).sort((a, b) => a - b);
      const actual0325 = Array.from(actualHostLitPixelSet(host)).sort((a, b) => a - b);
      expect(actual0325).toEqual(expected0325);
    } finally {
      await host.destroy();
    }
  });

  it("4. rejects merged 0x0 binaries and missing idf4 app images in resolveWifiOtaFirmwareBytes without falling back to stale singleBinFile", async () => {
    const mergedBytes = new Uint8Array([0xe9, 0x00, 0x00, 0x00]);
    const appBytes = new Uint8Array([0xe9, 0x10, 0x00, 0x20]);
    const bundledBytes = new Uint8Array([0xe9, 0xbb, 0xcc, 0xdd]);

    const manifest = {
      available: true,
      files: [
        {
          name: "esp32-c3-web.bin",
          address: 0x10000,
          addressHex: "0x10000",
          url: "./assets/firmware/esp32-c3-web.bin",
          size: 4,
        },
      ],
    };

    // 1. "merged" 0x0 binary rejected over Wi-Fi OTA with clear instructions
    await expect(
      resolveWifiOtaFirmwareBytes({
        useCustomFirmwareOverride: true,
        customBinLayout: "merged",
        singleBinFile: { name: "merged_0x0.bin", data: mergedBytes },
        idf4AppFile: null,
        manifest,
      }),
    ).rejects.toThrow(/Merged 0x0 flash images include the bootloader and partition table/i);

    // 2. "idf4" without app file rejects even when singleBinFile has stale bytes!
    await expect(
      resolveWifiOtaFirmwareBytes({
        useCustomFirmwareOverride: true,
        customBinLayout: "idf4",
        singleBinFile: { name: "merged_0x0.bin", data: mergedBytes },
        idf4AppFile: null,
        manifest,
      }),
    ).rejects.toThrow(/esp32-c3-web\.bin/i);

    // 3. "idf4" with app file uses idf4AppFile exclusively
    const resolvedIdf4 = await resolveWifiOtaFirmwareBytes({
      useCustomFirmwareOverride: true,
      customBinLayout: "idf4",
      singleBinFile: { name: "merged_0x0.bin", data: mergedBytes },
      idf4AppFile: { name: "esp32-c3-web.bin", address: 0x10000, data: appBytes },
      manifest,
    });
    expect(Array.from(resolvedIdf4)).toEqual(Array.from(appBytes));

    // 4. When useCustomFirmwareOverride is false, stale singleBinFile is ignored and bundled firmware is used
    const resolvedBundled = await resolveWifiOtaFirmwareBytes({
      useCustomFirmwareOverride: false,
      customBinLayout: "merged",
      singleBinFile: { name: "merged_0x0.bin", data: mergedBytes },
      idf4AppFile: null,
      manifest,
      fetchImpl: (async () => new Response(bundledBytes, { status: 200 })) as typeof fetch,
    });
    expect(Array.from(resolvedBundled)).toEqual(Array.from(bundledBytes));
  });

  it("5. invalidates stale OpenSCAD STL build and updates/clears stale layout.luau in customSimBundle and Luau editor when Tab 1 layout changes", () => {
    const layout10 = buildDeskClockPresetSolution();
    const solved11 = solveLayoutCandidates({
      width: 11,
      height: 11,
      customWords: ["ALICE", "BOB"],
      includeOclock: true,
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 2,
    });
    expect(solved11.errorMessage).toBeNull();
    const layout11 = solved11.candidates[0];

    const bundle10 = buildLuauBundle(layout10, DESK_CLOCK_WIRING);
    const bundle11 = buildLuauBundle(layout11, DESK_CLOCK_WIRING);
    const font0 = { ...BUILTIN_STENCIL_FONTS[0] };
    const scad10 = generateMakeClockBodyScad(layout10, font0);
    const scad11 = generateMakeClockBodyScad(layout11, font0);

    // A. OpenSCAD STL ready state invalidates back to idle + stlBytes: null + new scadSource when layout rows or font change
    const readyBuild10: OpenScadBuildState = {
      status: "ready",
      stlBytes: new Uint8Array(184),
      scadSource: scad10,
      triangleCount: 2,
      byteLength: 184,
      elapsedMs: 450,
      logs: ["Built 10x10"],
      errorMessage: null,
      usesParametricBody: false,
    };

    // Unchanged rows & font (e.g. only LED wiring changed) preserves built STL!
    const keptOnWiringOnly = reconcileOpenScadBuildOnDesignChange({
      prevBuild: readyBuild10,
      prevRowsKey: layout10.rows.join("|"),
      prevFont: font0,
      nextLayout: layout10,
      nextFont: font0,
      nextDraftScad: scad10,
    });
    expect(keptOnWiringOnly.status).toBe("ready");
    expect(keptOnWiringOnly.stlBytes).not.toBeNull();

    // Changing Tab 1 layout to 11x11 resets openScadBuild to idle / null STL / scad11!
    const invalidatedOnLayoutEdit = reconcileOpenScadBuildOnDesignChange({
      prevBuild: readyBuild10,
      prevRowsKey: layout10.rows.join("|"),
      prevFont: font0,
      nextLayout: layout11,
      nextFont: font0,
      nextDraftScad: scad11,
    });
    expect(invalidatedOnLayoutEdit.status).toBe("idle");
    expect(invalidatedOnLayoutEdit.stlBytes).toBeNull();
    expect(invalidatedOnLayoutEdit.scadSource).toBe(scad11);
    expect(invalidatedOnLayoutEdit.usesParametricBody).toBe(true);

    const builderHtml = renderToStaticMarkup(
      <OpenScadBuilderPanel
        layout={layout11}
        font={font0}
        buildState={invalidatedOnLayoutEdit}
        onChangeFont={() => {}}
        onConfirmAndBuildStl={() => {}}
      />,
    );
    expect(builderHtml).not.toContain("Custom_Body.stl Ready");
    expect(builderHtml).toContain("Download make_clock_body.scad (11×11)");

    // B1. Custom simulator bundle with ONLY old layout.luau clears to null when Tab 1 layout changes
    const staleLayoutOnlyCustomBundle = {
      ...bundle10,
      layoutLuau: `${bundle10.layoutLuau}\n-- old manual comment\n`,
    };
    expect(
      reconcileCustomSimBundleOnLayoutChange(
        staleLayoutOnlyCustomBundle,
        bundle10,
        bundle11,
      ),
    ).toBeNull();

    // B2. Custom simulator bundle with user-edited clock.luau preserves edited clock.luau while auto-updating layout.luau to bundle11!
    const customClockSrc = `${bundle10.clockLuau}\n-- custom user clock hook\n`;
    const customClockBundle = buildLuauBundle(layout10, DESK_CLOCK_WIRING, {
      clockLuau: customClockSrc,
    });
    const reconciledCustomClockBundle = reconcileCustomSimBundleOnLayoutChange(
      customClockBundle,
      bundle10,
      bundle11,
    );
    expect(reconciledCustomClockBundle).not.toBeNull();
    expect(reconciledCustomClockBundle!.layoutLuau).toBe(bundle11.layoutLuau);
    expect(reconciledCustomClockBundle!.clockLuau).toBe(customClockSrc);

    // B3. LuauLiveEditorPanel draft state also auto-updates layoutSource while keeping edited clockSource
    const reconciledEditorState = reconcileLuauEditorStateOnBundleChange(
      {
        activeFile: "clock.luau",
        clockSource: customClockSrc,
        schemaSource: bundle10.settingsSchemaLuau,
        layoutSource: bundle10.layoutLuau,
        hasUserEdits: true,
        hasEditedClock: true,
        hasEditedSchema: false,
      },
      bundle10,
      bundle11,
    );
    expect(reconciledEditorState.layoutSource).toBe(bundle11.layoutLuau);
    expect(reconciledEditorState.clockSource).toBe(customClockSrc);
    expect(reconciledEditorState.hasUserEdits).toBe(true);
  });
});
