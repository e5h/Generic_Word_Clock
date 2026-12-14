import { CustomReset, type Transport, validateCustomResetStringSequence } from "esptool-js";
import { describe, expect, it, vi } from "vitest";
import { buildLuauBundle } from "../codegen/luauCodegen";
import {
  fetchBundledFirmwareManifest,
  loadBundledFirmwareSegments,
  pulseHardwareResetOnPort,
} from "../serial/firmwareFlasher";
import {
  WC_SERIAL_MAX_LINE_BYTES,
  WebSerialClockClient,
  buildAppHttpCommandPayload,
  buildBundleUploadSteps,
  decodeBase64ToBytes,
  encodeBytesToBase64,
  encodeWcRequestLine,
} from "../serial/serialProtocol";
import {
  BUTTON_DEBOUNCE_MS,
  BUTTON_HOLD_THRESHOLD_MS,
  BUTTON_PRE_REPEAT_MS,
  BUTTON_REPEAT_INTERVAL_MS,
  VirtualButtonController,
  computeIndicatorIntensity,
} from "../simulator/buttonFsm";
import { solveLayoutCandidates } from "../solver/solver";
import { DEFAULT_SCORE_WEIGHTS } from "../solver/vocabulary";
import type { ButtonAction, ButtonId } from "../types/clockHost";
import { DESK_CLOCK_WIRING } from "../wiring/wiring";

describe("Virtual Hardware Button FSM & Indicator LED Timing", () => {
  it("emits 20ms-debounced short-press vs 500ms-hold + 500ms-preRepeat + 100ms-repeat transitions matching button.c", () => {
    vi.useFakeTimers();
    try {
      expect(BUTTON_DEBOUNCE_MS).toBe(20);
      expect(BUTTON_HOLD_THRESHOLD_MS).toBe(500);
      expect(BUTTON_PRE_REPEAT_MS).toBe(500);
      expect(BUTTON_REPEAT_INTERVAL_MS).toBe(100);

      const events: Array<[ButtonId, ButtonAction]> = [];
      const fsm = new VirtualButtonController((btn, action) => {
        events.push([btn, action]);
      });

      // Sub-20ms bounce (< 20 ms) returns to IDLE without emitting any event
      fsm.pointerDown("color");
      vi.advanceTimersByTime(15);
      fsm.pointerUp("color");
      expect(events).toEqual([]);

      // Short press (200 ms total -> pressed at 20 ms, press_released at 200 ms)
      fsm.pointerDown("color");
      vi.advanceTimersByTime(200);
      fsm.pointerUp("color");
      expect(events).toEqual([
        ["color", "pressed"],
        ["color", "press_released"],
      ]);

      events.length = 0;

      // Hold released during BTN_STATE_BEING_HELD (20ms debounce + 500ms hold + 250ms < 500ms pre-repeat -> no repeat)
      fsm.pointerDown("wifi");
      vi.advanceTimersByTime(770);
      fsm.pointerUp("wifi");
      expect(events).toEqual([
        ["wifi", "pressed"],
        ["wifi", "held"],
        ["wifi", "hold_released"],
      ]);

      events.length = 0;

      // Long hold into BTN_STATE_REPEATING (20ms pressed + 500ms held + 500ms repeat#1 + 100ms repeat#2 + 30ms -> 1150ms)
      fsm.pointerDown("wifi");
      vi.advanceTimersByTime(1150);
      fsm.pointerUp("wifi");
      expect(events).toEqual([
        ["wifi", "pressed"],
        ["wifi", "held"],
        ["wifi", "repeat"],
        ["wifi", "repeat"],
        ["wifi", "hold_released"],
      ]);

      events.length = 0;
      fsm.triggerTap("light");
      fsm.triggerHold("light");
      expect(events).toEqual([
        ["light", "pressed"],
        ["light", "press_released"],
        ["light", "pressed"],
        ["light", "held"],
        ["light", "hold_released"],
      ]);

      fsm.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps slow-blink indicators phase-locked and matches indicator.c breathe curve", () => {
    // Slow blink period is 1200 ms: [0..599] -> 1, [600..1199] -> 0
    expect(computeIndicatorIntensity("blink_slow", 150)).toBe(1);
    expect(computeIndicatorIntensity("blink_slow", 750)).toBe(0);
    expect(computeIndicatorIntensity("blink_slow", 1350)).toBe(1);

    // Breathe period is 3000 ms: trough at 0 ms (24/1023), peak at 1500 ms (1.0)
    expect(computeIndicatorIntensity("breathe", 0)).toBeCloseTo(24 / 1023, 4);
    expect(computeIndicatorIntensity("breathe", 1500)).toBeCloseTo(1.0, 4);
  });
});

describe("@WC_REQ / @WC_RES WebSerial Framing & Chunked Bundle Sequencer", () => {
  it("round-trips base64 across odd byte lengths and enforces < 4096 B line limit", () => {
    for (const len of [0, 1, 2, 3, 17, 2048]) {
      const sample = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        sample[i] = (i * 73 + 19) & 0xff;
      }
      const b64 = encodeBytesToBase64(sample);
      const decoded = decodeBase64ToBytes(b64);
      expect(Array.from(decoded)).toEqual(Array.from(sample));
    }

    const pingLine = encodeWcRequestLine(42, "PING", {});
    expect(pingLine).toBe("@WC_REQ 42 PING {}\n");

    expect(() =>
      encodeWcRequestLine(1, "APP_HTTP", { body: "x".repeat(WC_SERIAL_MAX_LINE_BYTES) }),
    ).toThrow(/SERIAL_MAX_LINE_BYTES/);
  });

  it("chunks a 16x16 Luau bundle under 4096 B per @WC_REQ line and reconstructs all 3 files byte-for-byte", () => {
    const solved16 = solveLayoutCandidates({
      width: 16,
      height: 16,
      customWords: ["HAPPY", "BIRTHDAY", "ALICE", "FAMILY"],
      includeOclock: true,
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 4,
    });
    expect(solved16.errorMessage).toBeNull();
    const bundle = buildLuauBundle(solved16.candidates[0], DESK_CLOCK_WIRING);

    const steps = buildBundleUploadSteps(bundle);
    expect(steps[0].cmd).toBe("BUNDLE_BEGIN");
    expect(steps[0].payload.total_bytes).toBe(bundle.totalBytes);
    expect(steps[steps.length - 1].cmd).toBe("BUNDLE_COMMIT");

    const stagedFiles = new Map<string, Uint8Array>();

    steps.forEach((step, idx) => {
      const wireLine = encodeWcRequestLine(idx + 1, step.cmd, step.payload);
      const wireBytes = new TextEncoder().encode(wireLine).byteLength;
      expect(wireBytes).toBeLessThan(WC_SERIAL_MAX_LINE_BYTES);

      if (step.cmd === "BUNDLE_CHUNK") {
        const fileName = String(step.payload.file);
        const offset = Number(step.payload.offset);
        const chunkBytes = decodeBase64ToBytes(String(step.payload.data_b64));
        const existing = stagedFiles.get(fileName) ?? new Uint8Array(0);
        const merged = new Uint8Array(Math.max(existing.byteLength, offset + chunkBytes.byteLength));
        merged.set(existing, 0);
        merged.set(chunkBytes, offset);
        stagedFiles.set(fileName, merged);
      }
    });

    const dec = new TextDecoder();
    expect(dec.decode(stagedFiles.get("layout.luau"))).toBe(bundle.layoutLuau);
    expect(dec.decode(stagedFiles.get("settings_schema.luau"))).toBe(bundle.settingsSchemaLuau);
    expect(dec.decode(stagedFiles.get("clock.luau"))).toBe(bundle.clockLuau);
  });

  it("parses @WC_RES responses reliably across split 7-byte USB chunks and interleaved ESP_LOG noise", async () => {
    const logs: string[] = [];
    const client = new WebSerialClockClient({
      onLogLine: (l) => logs.push(l),
    });

    const sentLines: string[] = [];
    let pushRx!: (chunk: string | Uint8Array) => void;

    const feedFragmentedBytes = (fullText: string) => {
      const bytes = new TextEncoder().encode(fullText);
      for (let i = 0; i < bytes.byteLength; i += 7) {
        pushRx(bytes.subarray(i, Math.min(bytes.byteLength, i + 7)));
      }
    };

    pushRx = client.attachTestAdapter({
      writeLine: async (line: string) => {
        sentLines.push(line);
        const m = /^@WC_REQ\s+(\S+)\s+(\S+)\s+([\s\S]+)\n$/.exec(line);
        expect(m).not.toBeNull();
        const [, id, cmd] = m!;

        queueMicrotask(() => {
          if (cmd === "PING") {
            feedFragmentedBytes(
              `I (1042) clock_engine: Tick ok\r\n` +
                `boot_noise_without_newline...@WC_RES ${id} 1 {"version":"1.0","git_tag":"v1.0.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"app_current","jp1_mode":"button"}\r\n` +
                `I (1045) serial_cmd: PING handled\r\n`,
            );
          } else if (cmd === "BUNDLE_ROLLBACK") {
            feedFragmentedBytes(`@WC_RES ${id} 0 {"error":"no_last_good_slot"}\n`);
          } else if (cmd === "APP_HTTP") {
            feedFragmentedBytes(
              `@WC_RES ${id} 1 {"status":200,"content_type":"application/json","body":"{\\"ok\\":true}"}\r\n`,
            );
          } else {
            feedFragmentedBytes(`@WC_RES ${id} 1 {"ok":true}\r\n`);
          }
        });
      },
      close: async () => {},
    });

    try {
      const ping = await client.ping();
      expect(ping.git_tag).toBe("v1.0.0");
      expect(ping.active_slot).toBe("app_current");
      expect(ping.flash_mb).toBe(4);

      // Verify device error response rejects cleanly with firmware error code
      await expect(client.rollbackBundle()).rejects.toThrow(/no_last_good_slot/);

      // Verify full bundle + settings upload sequence over the fragmented mock serial wire
      const smallBatch = solveLayoutCandidates({
        width: 10,
        height: 10,
        customWords: ["MY", "HAPPY", "BDAY"],
        includeOclock: false,
        weights: DEFAULT_SCORE_WEIGHTS,
        targetCandidateCount: 2,
      });
      const bundle = buildLuauBundle(smallBatch.candidates[0], DESK_CLOCK_WIRING);

      const progressMarks: number[] = [];
      await client.uploadBundleAndSettings(bundle, '{"version":1}', (frac) => {
        progressMarks.push(frac);
      });

      expect(progressMarks[progressMarks.length - 1]).toBe(1);
      expect(sentLines.some((l) => l.includes(" BUNDLE_BEGIN "))).toBe(true);
      expect(sentLines.some((l) => l.includes(" BUNDLE_CHUNK "))).toBe(true);
      expect(sentLines.some((l) => l.includes(" BUNDLE_COMMIT "))).toBe(true);
      expect(sentLines.some((l) => l.includes(" APP_HTTP "))).toBe(true);
      expect(logs.some((l) => l.includes("I (1042) clock_engine: Tick ok"))).toBe(true);
    } finally {
      await client.disconnect();
    }
  });

  it("keeps a full 16-birthday max-label SettingsData APP_HTTP @WC_REQ line strictly under 4096 bytes", async () => {
    const sixteenBirthdays = Array.from({ length: 16 }, (_, i) => ({
      month: (i % 12) + 1,
      day: (i % 28) + 1,
      label: `Occasion_${String(i + 1).padStart(2, "0")}_MaxLength32Chars!!`.slice(0, 32),
      words: ["MY", "HAPPY", "BDAY"],
      effect: (["rainbow", "snake", "pulse", "solid"] as const)[i % 4],
      primaryColor: { r: 255, g: 90, b: 180 },
      secondaryColor: { r: 60, g: 230, b: 255 },
    }));

    const fullSettings = {
      version: 1,
      prefixColor: { r: 0, g: 210, b: 255 },
      hourColor: { r: 255, g: 180, b: 90 },
      manualBrightnessPct: 100,
      nightDimEnabled: true,
      ambientMinPct: 10,
      ambientMaxPct: 100,
      scheduledSyncEnabled: true,
      scheduledSyncHour: 3,
      birthdays: sixteenBirthdays,
    };

    // Even when passed pretty-printed JSON (`JSON.stringify(..., null, 2)` from the UI),
    // `buildAppHttpCommandPayload` embeds `body` as a compact JSON object (`< 4096 B`)!
    const prettyJson = JSON.stringify(fullSettings, null, 2);
    const appHttpPayload = buildAppHttpCommandPayload("POST", "/settings", prettyJson);
    expect(typeof appHttpPayload.body).toBe("object");

    const wireLine = encodeWcRequestLine(77, "APP_HTTP", appHttpPayload);
    const wireByteLen = new TextEncoder().encode(wireLine).byteLength;
    expect(wireByteLen).toBeLessThan(WC_SERIAL_MAX_LINE_BYTES);

    // Also verify end-to-end through WebSerialClockClient.invokeAppHttp
    const client = new WebSerialClockClient();
    let capturedWire = "";
    let pushRx!: (chunk: string) => void;
    pushRx = client.attachTestAdapter({
      writeLine: async (line: string) => {
        capturedWire = line;
        const m = /^@WC_REQ\s+(\S+)\s+APP_HTTP\s+/.exec(line);
        expect(m).not.toBeNull();
        queueMicrotask(() => {
          pushRx(`@WC_RES ${m![1]} 1 {"status":200,"body":"{}"}\n`);
        });
      },
      close: async () => {},
    });

    try {
      const res = await client.invokeAppHttp("POST", "/settings", prettyJson);
      expect(res.status).toBe(200);
      expect(new TextEncoder().encode(capturedWire).byteLength).toBeLessThan(
        WC_SERIAL_MAX_LINE_BYTES,
      );
    } finally {
      await client.disconnect();
    }
  });

  it("pulses RTS 0 -> 1 -> 0 with DTR=0 in both esptool-js CustomReset and pulseHardwareResetOnPort", async () => {
    const seq = "D0|R0|W50|D0|R1|W120|D0|R0|W80";
    expect(validateCustomResetStringSequence(seq)).toBe(true);

    const transportSignals: string[] = [];
    const mockTransport = {
      setDTR: async (state: boolean) => {
        transportSignals.push(`D${state ? 1 : 0}`);
      },
      setRTS: async (state: boolean) => {
        transportSignals.push(`R${state ? 1 : 0}`);
      },
    } as unknown as Transport;

    await new CustomReset(mockTransport, seq).reset();
    expect(transportSignals).toEqual(["D0", "R0", "D0", "R1", "D0", "R0"]);

    const formatSignalCall = (sig: { dataTerminalReady?: boolean; requestToSend?: boolean }) => {
      const parts: string[] = [];
      if (sig.dataTerminalReady !== undefined) {
        parts.push(`D${sig.dataTerminalReady ? 1 : 0}`);
      }
      if (sig.requestToSend !== undefined) {
        parts.push(`R${sig.requestToSend ? 1 : 0}`);
      }
      return parts.join("");
    };

    // Closed port: opens at 115200, flushes R0->D0, R1->D0, R0->D0 (Windows usbser.sys safe), and closes
    const closedEvents: string[] = [];
    const closedPort = {
      readable: null,
      writable: null,
      open: async (opts: { baudRate: number }) => {
        closedEvents.push(`open:${opts.baudRate}`);
      },
      setSignals: async (sig: { dataTerminalReady?: boolean; requestToSend?: boolean }) => {
        closedEvents.push(formatSignalCall(sig));
      },
      close: async () => {
        closedEvents.push("close");
      },
    } as unknown as SerialPort;

    await pulseHardwareResetOnPort(closedPort);
    expect(closedEvents).toEqual([
      "open:115200",
      "R0",
      "D0",
      "R1",
      "D0",
      "R0",
      "D0",
      "close",
    ]);

    // Already-open port: flushes R0->D0, R1->D0, R0->D0 without reopening or closing
    const openEvents: string[] = [];
    const openPort = {
      readable: {} as ReadableStream<Uint8Array>,
      writable: {} as WritableStream<Uint8Array>,
      open: async () => {
        openEvents.push("open");
      },
      setSignals: async (sig: { dataTerminalReady?: boolean; requestToSend?: boolean }) => {
        openEvents.push(formatSignalCall(sig));
      },
      close: async () => {
        openEvents.push("close");
      },
    } as unknown as SerialPort;

    await pulseHardwareResetOnPort(openPort);
    expect(openEvents).toEqual(["R0", "D0", "R1", "D0", "R0", "D0"]);
  });

  it("fetches firmware manifest and binary segments with cache: 'no-store'", async () => {
    const fetchCalls: Array<{ url: string; cache?: RequestCache }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, cache: init?.cache });
      if (url.includes("firmware-manifest.json")) {
        return new Response(
          JSON.stringify({
            available: true,
            chip: "ESP32-C3",
            files: [
              {
                name: "esp32-c3-web.bin",
                address: 0x10000,
                addressHex: "0x10000",
                url: "./assets/firmware/esp32-c3-web.bin?v=12345-67890",
                size: 4,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(new Uint8Array([0xe9, 0x01, 0x02, 0x20]), { status: 200 });
    }) as typeof fetch;

    try {
      const manifest = await fetchBundledFirmwareManifest();
      expect(manifest.available).toBe(true);
      const segments = await loadBundledFirmwareSegments(manifest);
      expect(segments).toHaveLength(1);
      expect(Array.from(segments[0].data)).toEqual([0xe9, 0x01, 0x02, 0x20]);
      expect(fetchCalls).toEqual([
        { url: "./assets/firmware/firmware-manifest.json", cache: "no-store" },
        { url: "./assets/firmware/esp32-c3-web.bin?v=12345-67890", cache: "no-store" },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("deasserts RTS=false then DTR=false on connectBrowserPort and retries pingUntilReady across CH9102 reset & uninitialized slot", async () => {
    const portEvents: string[] = [];
    let pingAttempts = 0;
    let readResolve: ((r: ReadableStreamReadResult<Uint8Array>) => void) | null = null;
    const rxQueue: Uint8Array[] = [];

    const enqueueRx = (text: string) => {
      const encoded = new TextEncoder().encode(text);
      if (readResolve) {
        const r = readResolve;
        readResolve = null;
        r({ done: false, value: encoded });
      } else {
        rxQueue.push(encoded);
      }
    };

    const mockPort = {
      open: async (opts: { baudRate: number }) => {
        portEvents.push(`open:${opts.baudRate}`);
      },
      setSignals: async (sig: {
        dataTerminalReady?: boolean;
        requestToSend?: boolean;
      }) => {
        if (sig.requestToSend !== undefined) {
          portEvents.push(`R${sig.requestToSend ? 1 : 0}`);
        }
        if (sig.dataTerminalReady !== undefined) {
          portEvents.push(`D${sig.dataTerminalReady ? 1 : 0}`);
        }
      },
      close: async () => {
        portEvents.push("close");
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
            const m = /@WC_REQ\s+(\S+)\s+PING/.exec(text);
            if (!m) return;
            pingAttempts += 1;
            if (pingAttempts <= 2) {
              // Simulate CH9102 reset boot window where UART0 hasn't called uart_driver_install yet
              return;
            }
            const slot = pingAttempts === 3 ? "uninitialized" : "app_current";
            enqueueRx(
              `@WC_RES ${m[1]} 1 {"version":"1.0","git_tag":"v1.0.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"${slot}","jp1_mode":"button"}\n`,
            );
          },
          releaseLock: () => {},
        }),
      },
    } as unknown as SerialPort;

    const client = new WebSerialClockClient();
    try {
      await client.connectBrowserPort(mockPort);
      expect(portEvents).toEqual(["open:115200", "R0", "D0"]);

      const ping = await client.pingUntilReady(6, 25, 10);
      expect(pingAttempts).toBe(4);
      expect(ping.active_slot).toBe("app_current");
    } finally {
      await client.disconnect();
    }

    // Verify final timeout attempt returning "uninitialized" still gets full maxSettlePolls window,
    // and throws if active_slot remains "uninitialized" past maxSettlePolls!
    let stuckMode = false;
    let settlePingCalls = 0;
    const settleClient = new WebSerialClockClient();
    let pushSettleRx!: (chunk: string) => void;
    pushSettleRx = settleClient.attachTestAdapter({
      writeLine: async (line: string) => {
        const m = /^@WC_REQ\s+(\S+)\s+PING/.exec(line);
        if (!m) return;
        settlePingCalls += 1;
        if (!stuckMode && settlePingCalls < 3) {
          // Drop first 2 attempts so attempt 3 (=== maxAttempts) is the first response
          return;
        }
        const slot =
          !stuckMode && settlePingCalls >= 5 ? "rom_fallback" : "uninitialized";
        queueMicrotask(() => {
          pushSettleRx(
            `@WC_RES ${m[1]} 1 {"version":"1.0","git_tag":"v1.0","git_dirty":false,"build_time":"2026","flash_mb":4,"active_slot":"${slot}","jp1_mode":"button"}\n`,
          );
        });
      },
      close: async () => {},
    });

    try {
      const settledPing = await settleClient.pingUntilReady(3, 15, 5, 5);
      expect(settledPing.active_slot).toBe("rom_fallback");
      expect(settlePingCalls).toBe(5);

      stuckMode = true;
      settlePingCalls = 0;
      await expect(settleClient.pingUntilReady(2, 15, 5, 3)).rejects.toThrow(
        "Device Luau runtime remained uninitialized after boot settle window",
      );
      expect(settlePingCalls).toBe(4); // 1 initial PING + 3 settle polls
    } finally {
      await settleClient.disconnect();
    }
  });
});
