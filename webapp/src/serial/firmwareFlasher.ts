import { ESPLoader, Transport, type IEspLoaderTerminal } from "esptool-js";
import type { BundledFirmwareManifest } from "../types/clockHost";

export const ESP32_C3_FLASH_BAUD = 460800;

export const ESP32_C3_PARTITION_OFFSETS = {
  bootloader: 0x0,
  partitionTable: 0x8000,
  otaDataInitial: 0xe000,
  appOta0: 0x10000,
} as const;

export interface FlashImageSegment {
  name: string;
  address: number;
  data: Uint8Array;
}

export interface FlashFirmwareProgress {
  stage: "connecting" | "flashing" | "resetting" | "done";
  chipName?: string;
  fileIndex: number;
  fileCount: number;
  fileName: string;
  writtenBytes: number;
  totalBytes: number;
  overallPct: number;
}

export const DEFAULT_FIRMWARE_MANIFEST_URL = "./assets/firmware/firmware-manifest.json";

export async function fetchBundledFirmwareManifest(
  manifestUrl: string = DEFAULT_FIRMWARE_MANIFEST_URL,
): Promise<BundledFirmwareManifest> {
  try {
    const res = await fetch(manifestUrl, {
      cache: "no-store",
    });
    if (!res.ok) {
      return { available: false, files: [] };
    }
    const parsed = (await res.json()) as BundledFirmwareManifest;
    return {
      available: Boolean(parsed.available && Array.isArray(parsed.files) && parsed.files.length > 0),
      chip: parsed.chip ?? "ESP32-C3",
      flashMode: parsed.flashMode ?? "dio",
      flashFreq: parsed.flashFreq ?? "80m",
      flashSize: parsed.flashSize ?? "4MB",
      files: Array.isArray(parsed.files) ? parsed.files : [],
    };
  } catch {
    return { available: false, files: [] };
  }
}

export async function loadBundledFirmwareSegments(
  manifest: BundledFirmwareManifest,
): Promise<FlashImageSegment[]> {
  if (!manifest.available || manifest.files.length === 0) {
    throw new Error("Bundled ESP32-C3 shell firmware binaries are not present in this build");
  }
  const segments: FlashImageSegment[] = [];
  for (const entry of manifest.files) {
    const res = await fetch(entry.url, { cache: "no-store" });
    if (!res.ok) {
      throw new Error(`Failed to fetch ${entry.name} (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    segments.push({
      name: entry.name,
      address: entry.address,
      data: new Uint8Array(buf),
    });
  }
  return segments;
}

export interface FlashEsp32C3Options {
  segments: FlashImageSegment[];
  eraseAll?: boolean;
  existingPort?: SerialPort;
  onLog?: (line: string) => void;
  onProgress?: (progress: FlashFirmwareProgress) => void;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function setRtsKeepingDtrLow(targetPort: SerialPort, rts: boolean): Promise<void> {
  // Separate RTS then DTR IOCTLs flush cached RTS immediately on Windows usbser.sys.
  await targetPort.setSignals({ requestToSend: rts });
  await targetPort.setSignals({ dataTerminalReady: false });
}

/**
 * Pulses `RTS` (`0 -> 1 -> 0`) while keeping `DTR=0` (`GPIO9` high = normal SPI flash boot)
 * to hard-reset both CH9102 `UART0` auto-reset circuits and ESP32-C3 native USB-Serial-JTAG.
 */
export async function pulseHardwareResetOnPort(port?: SerialPort): Promise<void> {
  let targetPort = port;
  if (!targetPort) {
    if (typeof navigator === "undefined" || !("serial" in navigator)) {
      throw new Error("WebSerial API is required for USB-C hardware reset (use Chrome or Edge)");
    }
    targetPort = await navigator.serial.requestPort();
  }

  const wasAlreadyOpen = Boolean(targetPort.readable || targetPort.writable);
  let openedByHelper = false;
  if (!wasAlreadyOpen) {
    await targetPort.open({ baudRate: 115200 });
    openedByHelper = true;
  }

  try {
    await setRtsKeepingDtrLow(targetPort, false);
    await delayMs(50);
    await setRtsKeepingDtrLow(targetPort, true);
    await delayMs(120);
    await setRtsKeepingDtrLow(targetPort, false);
    await delayMs(80);
  } finally {
    if (openedByHelper) {
      try {
        await targetPort.close();
      } catch {
        // Ignore port close error after reset pulse
      }
    }
  }
}

/**
 * Flashes ESP32-C3 (`M5Stamp C3`, 4 MB DIO 80 MHz) over WebSerial using `esptool-js@0.7.1`.
 */
export async function flashEsp32C3Firmware({
  segments,
  eraseAll = false,
  existingPort,
  onLog,
  onProgress,
}: FlashEsp32C3Options): Promise<string> {
  if (segments.length === 0) {
    throw new Error("Select at least one .bin firmware image to flash");
  }
  if (typeof navigator === "undefined" || !("serial" in navigator)) {
    throw new Error("WebSerial API is required for USB-C flashing (use Chrome or Edge)");
  }

  const ordered = [...segments].sort((a, b) => a.address - b.address);
  const totalAllBytes = ordered.reduce((acc, s) => acc + s.data.byteLength, 0);

  let lineBuf = "";
  const terminal: IEspLoaderTerminal = {
    clean: () => {
      lineBuf = "";
    },
    writeLine: (data: string) => {
      if (lineBuf.length > 0) {
        onLog?.(lineBuf + data);
        lineBuf = "";
      } else {
        onLog?.(data);
      }
    },
    write: (data: string) => {
      lineBuf += data;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() ?? "";
      for (const p of parts) {
        if (p.trim().length > 0) {
          onLog?.(p);
        }
      }
    },
  };

  const port = existingPort ?? (await navigator.serial.requestPort());
  const transport = new Transport(port, false);
  let chipName = "ESP32-C3";
  let flashSucceeded = false;

  try {
    onProgress?.({
      stage: "connecting",
      fileIndex: 0,
      fileCount: ordered.length,
      fileName: ordered[0].name,
      writtenBytes: 0,
      totalBytes: totalAllBytes,
      overallPct: 2,
    });

    const loader = new ESPLoader({
      transport,
      baudrate: ESP32_C3_FLASH_BAUD,
      terminal,
    });

    chipName = await loader.main();
    onLog?.(`Connected to ${chipName} ROM/Stub loader at ${ESP32_C3_FLASH_BAUD} baud.`);

    const completedBeforeFile: number[] = [];
    let runningSum = 0;
    for (const seg of ordered) {
      completedBeforeFile.push(runningSum);
      runningSum += seg.data.byteLength;
    }

    await loader.writeFlash({
      fileArray: ordered.map((s) => ({
        data: s.data,
        address: s.address,
      })),
      flashMode: "dio",
      flashFreq: "80m",
      flashSize: "4MB",
      eraseAll,
      compress: true,
      reportProgress: (fileIndex: number, written: number, total: number) => {
        const seg = ordered[fileIndex] ?? ordered[0];
        const prior = completedBeforeFile[fileIndex] ?? 0;
        const fileFraction = total > 0 ? written / total : 1;
        const approxGlobalWritten = Math.round(prior + fileFraction * seg.data.byteLength);
        const pct =
          totalAllBytes > 0
            ? Math.min(99, Math.round((approxGlobalWritten / totalAllBytes) * 100))
            : 99;
        onProgress?.({
          stage: "flashing",
          chipName,
          fileIndex,
          fileCount: ordered.length,
          fileName: seg.name,
          writtenBytes: written,
          totalBytes: total,
          overallPct: pct,
        });
      },
    });

    onProgress?.({
      stage: "resetting",
      chipName,
      fileIndex: ordered.length - 1,
      fileCount: ordered.length,
      fileName: ordered[ordered.length - 1].name,
      writtenBytes: totalAllBytes,
      totalBytes: totalAllBytes,
      overallPct: 99,
    });

    await loader.after("custom_reset", false, "D0|R0|W50|D0|R1|W120|D0|R0|W80");
    flashSucceeded = true;
  } finally {
    try {
      await transport.disconnect();
    } catch {
      // Ensure port lock is released even on error
    }
  }

  if (flashSucceeded) {
    // Re-open released port and pulse DTR=0, RTS: false -> true (120ms) -> false via separate IOCTLs
    // so both native USB-Serial/JTAG and CH9102 UART0 reliably exit bootloader into SPI flash.
    await pulseHardwareResetOnPort(port);
    onLog?.("Hard reset complete — ESP32-C3 booting into Word Clock firmware.");

    onProgress?.({
      stage: "done",
      chipName,
      fileIndex: ordered.length - 1,
      fileCount: ordered.length,
      fileName: ordered[ordered.length - 1].name,
      writtenBytes: totalAllBytes,
      totalBytes: totalAllBytes,
      overallPct: 100,
    });
  }

  return chipName;
}
