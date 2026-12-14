import { describe, expect, it } from "vitest";
import { buildLuauBundle } from "../codegen/luauCodegen";
import {
  ConsoleSequenceDeduplicator,
  WifiConsoleWebSocketClient,
  normalizeClockHost,
  parseWsConsoleMessage,
  type WebSocketLike,
  type WsConsoleClientState,
} from "../serial/remoteConsoleClient";
import {
  WebSerialClockClient,
  parseWcLogLine,
} from "../serial/serialProtocol";
import {
  LuauClockHost,
  createMemorySettingsStore,
  normalizeSettingsDataFromJson,
} from "../simulator/luauHost";
import {
  formatMakeClockBodyCharactersTxt,
  parseExistingGridLayout,
} from "../solver/existingGridParser";
import { solveLayoutCandidates } from "../solver/solver";
import {
  validateLayoutSolution,
  wordMaxCellReadingIndex,
  wordMinCellReadingIndex,
} from "../solver/validator";
import {
  DEFAULT_CUSTOM_WORD_ITEMS,
  DEFAULT_SCORE_WEIGHTS,
  DESK_CLOCK_ROWS,
  buildDeskClockPresetSolution,
} from "../solver/vocabulary";
import type {
  CommittedLedFrame,
  DeviceConsoleLogEntry,
  SchemaDocument,
  SettingsData,
} from "../types/clockHost";
import type { CustomWordOrderItem } from "../types/studio";
import { DESK_CLOCK_WIRING } from "../wiring/wiring";

function countLitPixels(frame: CommittedLedFrame): number {
  let count = 0;
  for (let i = 0; i < frame.ledCount; i++) {
    const base = i * 3;
    if (
      frame.gammaRgb[base] > 0 ||
      frame.gammaRgb[base + 1] > 0 ||
      frame.gammaRgb[base + 2] > 0
    ) {
      count++;
    }
  }
  return count;
}

describe("React 19 <StrictMode> Double-Mount Lifecycle", () => {
  it("survives mount -> unmount -> remount with non-null schema, settings, and lit pixels on default desk layout", async () => {
    const store = createMemorySettingsStore();
    const deskBundle = buildLuauBundle(
      buildDeskClockPresetSolution(),
      DESK_CLOCK_WIRING,
    );

    const host = new LuauClockHost({
      store,
      initialJp1Mode: "button",
      initialAmbientPct: 75,
      initialTime: {
        year: 2026,
        month: 4,
        day: 12,
        hour: 9,
        min: 25,
        sec: 0,
        wday: 0,
        valid: true,
        batteryLow: false,
      },
    });

    try {
      // 1. Mount 1 (synchronous effects):
      void host.setMounted(true);
      let mount1Frames = 0;
      const unsubFrame1 = host.subscribeFrame(() => {
        mount1Frames++;
      });
      const unsubState1 = host.subscribeState(() => {});
      const unsubSettings1 = host.subscribeSettingsPersisted(() => {});

      // Start async loadBundle WITHOUT awaiting (exact Effect 3 behavior before StrictMode cleanup)
      const mount1LoadPromise = host.loadBundle(deskBundle);

      // 2. React 19 <StrictMode> immediate synchronous cleanup of Mount 1:
      unsubFrame1();
      unsubState1();
      unsubSettings1();
      void host.setMounted(false);

      // 3. React 19 <StrictMode> immediate synchronous Remount 2 on the SAME hostRef instance:
      void host.setMounted(true);
      const mount2Frames: CommittedLedFrame[] = [];
      let stateNotifications = 0;
      const persistedSnapshots: string[] = [];

      const unsubFrame2 = host.subscribeFrame((frame) => {
        mount2Frames.push(frame);
      });
      const unsubState2 = host.subscribeState(() => {
        stateNotifications++;
      });
      const unsubSettings2 = host.subscribeSettingsPersisted((raw) => {
        persistedSnapshots.push(raw);
      });

      await Promise.all([mount1LoadPromise, host.loadBundle(deskBundle)]);

      const [schemaRes, settingsRes] = await Promise.all([
        host.invokeHttp("GET", "/schema", ""),
        host.invokeHttp("GET", "/settings", ""),
      ]);

      expect(schemaRes.status).toBe(200);
      expect(settingsRes.status).toBe(200);

      const schema = JSON.parse(schemaRes.body) as SchemaDocument;
      const settings = normalizeSettingsDataFromJson(
        JSON.parse(settingsRes.body) as SettingsData,
      );

      expect(schema).not.toBeNull();
      expect(schema.fields.length).toBeGreaterThan(0);
      expect(schema.customWords).toEqual(["MY", "HAPPY", "BDAY"]);
      expect(settings).not.toBeNull();
      expect(settings.prefixColor).toEqual({ r: 0, g: 255, b: 255 });
      expect(settings.hourColor).toEqual({ r: 255, g: 128, b: 0 });

      // Mount 2's frame listener was NOT wiped by Mount 1's queued unmount teardown!
      expect(mount2Frames.length).toBeGreaterThan(0);
      expect(stateNotifications).toBeGreaterThan(0);
      expect(countLitPixels(host.getCommittedFrame())).toBeGreaterThan(10);
      expect(countLitPixels(mount2Frames[mount2Frames.length - 1])).toBeGreaterThan(10);
      expect(mount1Frames).toBe(0);

      // Subsequent settings save notifies Mount 2's listener cleanly
      const postRes = await host.invokeHttp(
        "POST",
        "/settings",
        JSON.stringify({ manualBrightnessPct: 70 }),
      );
      expect(postRes.status).toBe(200);
      expect(persistedSnapshots.length).toBe(1);

      unsubFrame2();
      unsubState2();
      unsubSettings2();
    } finally {
      await host.destroy();
    }
  });
});

describe("Ordered & Chain-Locked (🔗) Custom Words", () => {
  it("keeps Desk Preset pinned for MY 🔗 HAPPY 🔗 BDAY and strictly forbids BDAY before HAPPY", () => {
    const batch = solveLayoutCandidates({
      width: 10,
      height: 10,
      customWords: ["MY", "HAPPY", "BDAY"],
      customWordOrder: DEFAULT_CUSTOM_WORD_ITEMS,
      includeOclock: false,
      weights: DEFAULT_SCORE_WEIGHTS,
    });

    expect(batch.errorMessage).toBeNull();
    expect(batch.candidates.length).toBeGreaterThanOrEqual(8);
    expect(batch.candidates.some((c) => c.isPreset)).toBe(true);

    for (const cand of batch.candidates) {
      const check = validateLayoutSolution(cand);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);

      const myWord = cand.words.find((w) => w.id === "my")!;
      const happyWord = cand.words.find((w) => w.id === "happy")!;
      const bdayWord = cand.words.find((w) => w.id === "bday")!;

      expect(wordMaxCellReadingIndex(myWord, 10)).toBeLessThan(
        wordMinCellReadingIndex(happyWord, 10),
      );
      expect(wordMaxCellReadingIndex(happyWord, 10)).toBeLessThan(
        wordMinCellReadingIndex(bdayWord, 10),
      );
    }
  });

  it("unpins Desk Preset when swapped to BDAY 🔗 HAPPY and solves grids where every cell of BDAY precedes HAPPY", () => {
    const swappedOrder: CustomWordOrderItem[] = [
      { text: "MY", lockOrderToNext: true },
      { text: "BDAY", lockOrderToNext: true },
      { text: "HAPPY", lockOrderToNext: false },
    ];

    // Confirm validator explicitly rejects Desk Preset under BDAY 🔗 HAPPY
    const violatedPreset = {
      ...buildDeskClockPresetSolution(),
      customWordOrder: swappedOrder,
    };
    const presetValidation = validateLayoutSolution(violatedPreset);
    expect(presetValidation.valid).toBe(false);
    expect(
      presetValidation.errors.some((e) =>
        e.includes("Custom word reading-order lock violation"),
      ),
    ).toBe(true);

    const batch = solveLayoutCandidates({
      width: 10,
      height: 10,
      customWords: ["MY", "BDAY", "HAPPY"],
      customWordOrder: swappedOrder,
      includeOclock: false,
      weights: DEFAULT_SCORE_WEIGHTS,
    });

    expect(batch.errorMessage).toBeNull();
    expect(batch.candidates.length).toBeGreaterThan(0);
    // Desk Preset MUST NOT appear when its custom word positions violate BDAY 🔗 HAPPY!
    expect(batch.candidates.some((c) => c.isPreset)).toBe(false);

    for (const cand of batch.candidates) {
      const check = validateLayoutSolution(cand);
      expect(check.errors).toEqual([]);
      expect(check.valid).toBe(true);

      const myWord = cand.words.find((w) => w.id === "my")!;
      const bdayWord = cand.words.find((w) => w.id === "bday")!;
      const happyWord = cand.words.find((w) => w.id === "happy")!;

      expect(wordMaxCellReadingIndex(myWord, 10)).toBeLessThan(
        wordMinCellReadingIndex(bdayWord, 10),
      );
      expect(wordMaxCellReadingIndex(bdayWord, 10)).toBeLessThan(
        wordMinCellReadingIndex(happyWord, 10),
      );
    }
  });

  it("allows unlocked custom words to float while changing solved placements when order is swapped", () => {
    const orderAB: CustomWordOrderItem[] = [
      { text: "ALPHA", lockOrderToNext: false },
      { text: "BRAVO", lockOrderToNext: false },
    ];
    const orderBA: CustomWordOrderItem[] = [
      { text: "BRAVO", lockOrderToNext: false },
      { text: "ALPHA", lockOrderToNext: false },
    ];

    const solvedAB = solveLayoutCandidates({
      width: 11,
      height: 11,
      customWords: ["ALPHA", "BRAVO"],
      customWordOrder: orderAB,
      includeOclock: false,
      weights: DEFAULT_SCORE_WEIGHTS,
      baseSeed: 4242,
    });
    const solvedBA = solveLayoutCandidates({
      width: 11,
      height: 11,
      customWords: ["BRAVO", "ALPHA"],
      customWordOrder: orderBA,
      includeOclock: false,
      weights: DEFAULT_SCORE_WEIGHTS,
      baseSeed: 4242,
    });

    expect(solvedAB.errorMessage).toBeNull();
    expect(solvedBA.errorMessage).toBeNull();
    expect(solvedAB.candidates[0].rows.join("|")).not.toBe(
      solvedBA.candidates[0].rows.join("|"),
    );
  });
});

describe("Existing Manual Grid Parser (parseExistingGridLayout)", () => {
  it("parses both raw 10-row ITUISJAXMY..NINELEVENJ and <BEGIN>..<END> make_clock_body_characters.txt formats", () => {
    const rawRes = parseExistingGridLayout(DESK_CLOCK_ROWS.join("\n"), {
      customWords: ["MY", "HAPPY", "BDAY"],
    });
    expect(rawRes.valid).toBe(true);
    expect(rawRes.errors).toEqual([]);
    expect(rawRes.foundTimeWords).toHaveLength(22);
    expect(rawRes.foundCustomWords.map((w) => w.text)).toEqual(["MY", "HAPPY", "BDAY"]);
    expect(rawRes.layout).not.toBeNull();
    expect(validateLayoutSolution(rawRes.layout!).valid).toBe(true);

    // Exact mechanical/make_clock_body_characters.txt format with <BEGIN> .. <END> and 'K' filler in row 1
    const makeClockTxt = formatMakeClockBodyCharactersTxt(
      ["ITUISKAXMY", ...DESK_CLOCK_ROWS.slice(1)],
      "Default clock layout",
    );
    const txtRes = parseExistingGridLayout(makeClockTxt, {
      customWords: ["MY", "HAPPY", "BDAY"],
    });
    expect(txtRes.valid).toBe(true);
    expect(txtRes.width).toBe(10);
    expect(txtRes.height).toBe(10);
    expect(txtRes.foundTimeWords).toHaveLength(22);
    expect(txtRes.foundCustomWords.map((w) => w.text)).toEqual(["MY", "HAPPY", "BDAY"]);
    expect(validateLayoutSolution(txtRes.layout!).valid).toBe(true);
  });

  it("locates vertical & diagonal time words + OCLOCK + custom words on a 12x12 grid and flags missing words when corrupted", () => {
    const diagBatch = solveLayoutCandidates({
      width: 12,
      height: 12,
      customWords: ["ALICE", "BOB"],
      includeOclock: true,
      weights: {
        horizontal: 15,
        vertical: 120,
        diagDown: 95,
        diagUp: 80,
        overlapBonus: 30,
      },
      targetCandidateCount: 3,
    });
    expect(diagBatch.errorMessage).toBeNull();
    const sourceGrid = diagBatch.candidates[0];

    const parsed12 = parseExistingGridLayout(sourceGrid.rows.join("\n"), {
      customWords: ["ALICE", "BOB"],
    });
    expect(parsed12.valid).toBe(true);
    expect(parsed12.includeOclock).toBe(true);
    expect(parsed12.foundTimeWords).toHaveLength(23);
    expect(parsed12.foundCustomWords.map((w) => w.text)).toEqual(["ALICE", "BOB"]);

    // Corrupt QUARTER in row 4 of DESK_CLOCK_ROWS ("TENQUARTER" -> "TENZZZZZZZ")
    const corruptedRows = [...DESK_CLOCK_ROWS];
    corruptedRows[3] = "TENZZZZZZZ";
    const badRes = parseExistingGridLayout(corruptedRows.join("\n"), {
      customWords: ["MY", "HAPPY", "BDAY"],
    });
    expect(badRes.valid).toBe(false);
    expect(badRes.layout).toBeNull();
    expect(badRes.missingTimeWords.some((m) => m.id === "quarter")).toBe(true);
  });

  it("assigns time + custom words jointly so article 'A' never steals an 'A' cell from earlier HAPPY or ALICE", () => {
    // Move standalone 'A' from R1C7 ('X') to R3C6 (after HAPPY at R3C1..5, before QUARTER at R4C4..10):
    // R3C2 ('A' inside HAPPY, pos 21) precedes standalone R3C6 ('A', pos 25).
    const rowsHappyBeforeA = [
      "ITUISJXXMY",
      "TWENTYHALF",
      "HAPPYAFIVE",
      ...DESK_CLOCK_ROWS.slice(3),
    ];
    const resHappy = parseExistingGridLayout(rowsHappyBeforeA.join("\n"), {
      customWords: ["MY", "HAPPY", "BDAY"],
    });
    expect(resHappy.valid).toBe(true);
    expect(resHappy.missingCustomWords).toEqual([]);
    expect(resHappy.foundCustomWords.map((w) => w.text)).toEqual([
      "MY",
      "HAPPY",
      "BDAY",
    ]);
    const placedA = resHappy.foundTimeWords.find((w) => w.id === "a")!;
    expect(placedA.row).toBe(3);
    expect(placedA.col).toBe(6);

    // Also verify Row 2 ALICE (R2C1 = 'A') with standalone 'A' on Row 3 (R3C1 = 'A') on 12x10
    const rowsAliceRow2 = [
      "ITUISJXXXXMY",
      "ALICEJXXHALF",
      "ATWENTYHFIVE",
      "XXTENQUARTER",
      "XXTOPASTBDAY",
      "XXONEFOURTWO",
      "XXFIVESIXTEN",
      "XXTHREESEVEN",
      "XXTWELVEIGHT",
      "XXNINELEVENJ",
    ];
    const resAliceRow2 = parseExistingGridLayout(rowsAliceRow2.join("\n"), {
      customWords: ["MY", "ALICE", "BDAY"],
    });
    expect(resAliceRow2.valid).toBe(true);
    expect(resAliceRow2.missingCustomWords).toEqual([]);
    expect(resAliceRow2.foundCustomWords.map((w) => w.text)).toEqual([
      "MY",
      "ALICE",
      "BDAY",
    ]);
    expect(resAliceRow2.foundTimeWords.find((w) => w.id === "a")).toMatchObject({
      row: 3,
      col: 1,
    });

    const rowsAlice10x10 = [
      "ITUISJXXMY",
      "TWENTYHALF",
      "ALICEAFIVE",
      ...DESK_CLOCK_ROWS.slice(3),
    ];
    const resAlice = parseExistingGridLayout(rowsAlice10x10.join("\n"), {
      customWords: ["MY", "ALICE", "BDAY"],
    });
    expect(resAlice.valid).toBe(true);
    expect(resAlice.missingCustomWords).toEqual([]);
    expect(resAlice.foundCustomWords.map((w) => w.text)).toEqual([
      "MY",
      "ALICE",
      "BDAY",
    ]);
    expect(resAlice.foundTimeWords.find((w) => w.id === "a")).toMatchObject({
      row: 3,
      col: 6,
    });
  });
});

describe("@WC_LOG USB Framing & /ws/console WebSocket Client", () => {
  it("parses @WC_LOG lines alongside @WC_RES across fragmented USB chunks and sends SET_LOG_STREAM / GET_LOGS", async () => {
    expect(normalizeClockHost("http://word-clock.local/ws/console")).toBe(
      "word-clock.local",
    );

    const sampleLog = parseWcLogLine(
      'noise...@WC_LOG {"seq":7,"ts_ms":1520,"src":"luau","level":"warn","slot":"app_current","msg":"Low ambient"}',
    );
    expect(sampleLog).toEqual({
      seq: 7,
      ts_ms: 1520,
      src: "luau",
      level: "warn",
      slot: "app_current",
      msg: "Low ambient",
    });

    const structuredEntries: DeviceConsoleLogEntry[] = [];
    const rawLines: string[] = [];
    const client = new WebSerialClockClient({
      onConsoleEntry: (entry) => structuredEntries.push(entry),
      onLogLine: (line) => rawLines.push(line),
    });

    let pushRx!: (chunk: string | Uint8Array) => void;
    const feedSplit = (txt: string) => {
      const bytes = new TextEncoder().encode(txt);
      for (let i = 0; i < bytes.byteLength; i += 6) {
        pushRx(bytes.subarray(i, Math.min(bytes.byteLength, i + 6)));
      }
    };

    pushRx = client.attachTestAdapter({
      writeLine: async (line) => {
        const m = /^@WC_REQ\s+(\S+)\s+(\S+)\s+([\s\S]+)\n$/.exec(line);
        expect(m).not.toBeNull();
        const [, id, cmd] = m!;
        queueMicrotask(() => {
          if (cmd === "SET_LOG_STREAM") {
            feedSplit(
              `@WC_LOG {"seq":1,"ts_ms":420,"src":"luau","level":"info","slot":"app_current","msg":"Boot ok"}\r\n` +
                `@WC_RES ${id} 1 {"ok":true,"usb_logs":true,"engine_logs":true,"active_slot":"app_current"}\r\n`,
            );
          } else if (cmd === "GET_LOGS") {
            feedSplit(
              `@WC_RES ${id} 1 {"ok":true,"latest_seq":2,"usb_logs":true,"engine_logs":true,"active_slot":"app_current","logs":[{"seq":2,"ts_ms":510,"src":"engine","level":"info","slot":"app_current","msg":"Portal started"}]}\n`,
            );
          }
        });
      },
      close: async () => {},
    });

    try {
      const streamRes = await client.setLogStream({
        usb_logs: true,
        engine_logs: true,
      });
      expect(streamRes.engine_logs).toBe(true);
      expect(streamRes.active_slot).toBe("app_current");

      const logsRes = await client.getLogs(1);
      expect(logsRes.latest_seq).toBe(2);
      expect(structuredEntries).toHaveLength(2);
      expect(structuredEntries[0].msg).toBe("Boot ok");
      expect(structuredEntries[1].src).toBe("engine");
      expect(structuredEntries[1].msg).toBe("Portal started");
      expect(rawLines.length).toBeGreaterThan(0);

      // Verify a truncated @WC_LOG immediately followed by @WC_RES on the SAME line never swallows @WC_RES!
      const pingPromise = client.ping();
      // Grab the latest request id by inspecting the last outgoing raw log line `>> @WC_REQ <id> PING {}`
      const reqLog = [...rawLines].reverse().find((l) => l.includes("@WC_REQ ") && l.includes(" PING "));
      const reqId = /^>> @WC_REQ\s+(\S+)\s+PING/.exec(reqLog ?? "")?.[1] ?? "3";
      pushRx(
        `@WC_LOG {"seq":99,"ts_ms":880,"src":"luau","msg":"truncated_usb_fifo...@WC_RES ${reqId} 1 {"version":"1.0","git_tag":"v1.0.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"app_current","jp1_mode":"button"}\n`,
      );
      const recoveredPing = await pingPromise;
      expect(recoveredPing.git_tag).toBe("v1.0.0");
    } finally {
      await client.disconnect();
    }
  });

  it("parses /ws/console hello/log/state frames, deduplicates by seq, and forwards set_engine_logs & clear commands", () => {
    expect(
      parseWsConsoleMessage('{"type":"hello","engine_logs":true,"active_slot":"app_current"}'),
    ).toEqual({
      type: "hello",
      engineLogs: true,
      activeSlot: "app_current",
    });

    const dedup = new ConsoleSequenceDeduplicator();
    const e1: DeviceConsoleLogEntry = {
      seq: 10,
      ts_ms: 100,
      src: "luau",
      level: "info",
      slot: "app_current",
      msg: "first",
    };
    expect(dedup.accept(e1)).toBe(true);
    expect(dedup.accept(e1)).toBe(false); // Duplicate seq rejected!

    // Reboot reset (`seq === 1` after `maxSeq > 1`) resets deduplicator automatically
    expect(
      dedup.accept({ ...e1, seq: 1, msg: "after_reboot" }),
    ).toBe(true);

    // Full mock WebSocket lifecycle test
    const sentFrames: string[] = [];
    let activeMockSocket: WebSocketLike | null = null;
    const states: WsConsoleClientState[] = [];
    const receivedLogs: DeviceConsoleLogEntry[] = [];

    const wsClient = new WifiConsoleWebSocketClient({
      createWebSocket: (_url) => {
        const sock: WebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (data: string) => {
            sentFrames.push(data);
          },
          close: () => {},
        };
        activeMockSocket = sock;
        return sock;
      },
      onStateChange: (s) => states.push(s),
      onLog: (l) => receivedLogs.push(l),
    });

    wsClient.connect("http://word-clock.local/");
    expect(activeMockSocket).not.toBeNull();
    activeMockSocket!.onopen?.({});
    activeMockSocket!.onmessage?.({
      data: '{"type":"hello","engine_logs":false,"active_slot":"app_current"}',
    });
    activeMockSocket!.onmessage?.({
      data: '{"type":"log","seq":5,"ts_ms":2200,"src":"luau","level":"info","slot":"app_current","msg":"Hello WS"}',
    });
    // Replay identical seq=5 -> deduplicated!
    activeMockSocket!.onmessage?.({
      data: '{"type":"log","seq":5,"ts_ms":2200,"src":"luau","level":"info","slot":"app_current","msg":"Hello WS"}',
    });
    activeMockSocket!.onmessage?.({
      data: '{"type":"state","engine_logs":true}',
    });

    expect(receivedLogs).toHaveLength(1);
    expect(receivedLogs[0].msg).toBe("Hello WS");
    expect(wsClient.getState().status).toBe("connected");
    expect(wsClient.getState().engineLogs).toBe(true);
    expect(wsClient.getState().activeSlot).toBe("app_current");

    wsClient.setEngineLogs(false);
    wsClient.clearDeviceLogs();
    expect(sentFrames).toEqual([
      '{"cmd":"set_engine_logs","enabled":false}',
      '{"cmd":"clear"}',
    ]);

    wsClient.disconnect();
    expect(states[states.length - 1].status).toBe("disconnected");
  });
});
