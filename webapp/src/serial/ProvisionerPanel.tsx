import { useEffect, useState, type ChangeEvent } from "react";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import type { BundledFirmwareManifest } from "../types/clockHost";
import type { StudioWorkspaceContext } from "../types/studio";
import {
  downloadBytesAsFile,
  downloadStaggeredTextFiles,
  downloadTextAsFile,
} from "../utils/download";
import { useClockConnection } from "./ClockConnectionContext";
import {
  ESP32_C3_PARTITION_OFFSETS,
  fetchBundledFirmwareManifest,
  flashEsp32C3Firmware,
  loadBundledFirmwareSegments,
  type FlashFirmwareProgress,
  type FlashImageSegment,
} from "./firmwareFlasher";

export type ProvisionTransportMode = "usb" | "wifi";
export type CustomBinOverrideLayout = "app_ota" | "merged" | "idf4";

export interface ProvisionerPanelProps {
  ctx: StudioWorkspaceContext;
}

export async function resolveWifiOtaFirmwareBytes(options: {
  useCustomFirmwareOverride: boolean;
  customBinLayout: CustomBinOverrideLayout;
  singleBinFile: { name: string; data: Uint8Array } | null;
  idf4AppFile: FlashImageSegment | null;
  manifest: BundledFirmwareManifest;
  fetchImpl?: typeof fetch;
}): Promise<Uint8Array> {
  if (options.useCustomFirmwareOverride) {
    if (options.customBinLayout === "merged") {
      throw new Error(
        "Merged 0x0 flash images include the bootloader and partition table and can only be flashed over USB-C. Switch transport to USB-C or select an App OTA esp32-c3-web.bin image.",
      );
    }
    if (options.customBinLayout === "idf4") {
      if (!options.idf4AppFile) {
        throw new Error(
          "Select 0x10000 — esp32-c3-web.bin in the 4-File ESP-IDF override for Wi-Fi OTA, or uncheck the custom .bin override.",
        );
      }
      return options.idf4AppFile.data;
    }
    if (!options.singleBinFile) {
      throw new Error(
        "Select an esp32-c3-web.bin OTA app image in Advanced: Custom .bin override, or uncheck the override.",
      );
    }
    return options.singleBinFile.data;
  }

  const appEntry = options.manifest.files.find(
    (f) => f.name === "esp32-c3-web.bin",
  );
  if (!appEntry) {
    throw new Error(
      "Bundled esp32-c3-web.bin is not available in this build. Load a custom .bin override below.",
    );
  }
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(appEntry.url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${appEntry.name} (${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function ProvisionerPanel({ ctx }: ProvisionerPanelProps) {
  const runtime = useStudioRuntime();
  const conn = useClockConnection();
  const { confirmedDesign, openScadBuild, confirmCurrentDesignAndBuildStl } = ctx;
  const activeExportBundle = runtime.customSimBundle ?? confirmedDesign.bundle;

  const [transportMode, setTransportMode] = useState<ProvisionTransportMode>("usb");
  const [manifest, setManifest] = useState<BundledFirmwareManifest>({
    available: false,
    files: [],
  });

  // Advanced Custom .bin Override State
  const [useCustomBinOverride, setUseCustomBinOverride] = useState(false);
  const [customBinLayout, setCustomBinLayout] =
    useState<CustomBinOverrideLayout>("app_ota");
  const [singleBinFile, setSingleBinFile] = useState<{
    name: string;
    data: Uint8Array;
  } | null>(null);
  const [idf4Files, setIdf4Files] = useState<{
    bootloader: FlashImageSegment | null;
    partitionTable: FlashImageSegment | null;
    otaData: FlashImageSegment | null;
    app: FlashImageSegment | null;
  }>({
    bootloader: null,
    partitionTable: null,
    otaData: null,
    app: null,
  });
  const [eraseAllFlash, setEraseAllFlash] = useState(false);

  const [flashProgress, setFlashProgress] =
    useState<FlashFirmwareProgress | null>(null);
  const [flashLogs, setFlashLogs] = useState<string[]>([]);
  const [flashError, setFlashError] = useState<string | null>(null);
  const [isFlashing, setIsFlashing] = useState(false);

  useEffect(() => {
    void fetchBundledFirmwareManifest().then(setManifest);
  }, []);

  const readBinFileSegment = async (
    e: ChangeEvent<HTMLInputElement>,
    address: number,
  ): Promise<FlashImageSegment | null> => {
    const file = e.target.files?.[0];
    if (!file) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      name: file.name,
      address,
      data: bytes,
    };
  };

  const resolveUsbFirmwareSegments = async (): Promise<FlashImageSegment[]> => {
    if (!useCustomBinOverride) {
      return loadBundledFirmwareSegments(manifest);
    }

    if (customBinLayout === "merged") {
      if (!singleBinFile) {
        throw new Error(
          "Select a merged .bin firmware image (offset 0x0) in Advanced: Custom .bin override, or uncheck the override.",
        );
      }
      return [{ name: singleBinFile.name, address: 0x0, data: singleBinFile.data }];
    }

    if (customBinLayout === "app_ota") {
      if (!singleBinFile) {
        throw new Error(
          "Select an app .bin firmware image (offset 0x10000) in Advanced: Custom .bin override, or uncheck the override.",
        );
      }
      return [
        {
          name: singleBinFile.name,
          address: ESP32_C3_PARTITION_OFFSETS.appOta0,
          data: singleBinFile.data,
        },
      ];
    }

    const list = [
      idf4Files.bootloader,
      idf4Files.partitionTable,
      idf4Files.otaData,
      idf4Files.app,
    ].filter((x): x is FlashImageSegment => x !== null);
    if (list.length === 0) {
      throw new Error(
        "Select at least esp32-c3-web.bin (or all 4 ESP-IDF binaries) in Advanced: Custom .bin override.",
      );
    }
    return list;
  };

  const clearCustomFirmwareOverride = () => {
    setUseCustomBinOverride(false);
    setCustomBinLayout("app_ota");
    setSingleBinFile(null);
    setIdf4Files({
      bootloader: null,
      partitionTable: null,
      otaData: null,
      app: null,
    });
  };

  const resolveWifiOtaBytes = (): Promise<Uint8Array> =>
    resolveWifiOtaFirmwareBytes({
      useCustomFirmwareOverride: useCustomBinOverride,
      customBinLayout,
      singleBinFile,
      idf4AppFile: idf4Files.app,
      manifest,
    });

  const handleUpdateDeviceFirmware = async () => {
    setFlashError(null);
    conn.clearFeedback();

    if (transportMode === "wifi") {
      try {
        setIsFlashing(true);
        const otaBytes = await resolveWifiOtaBytes();
        await conn.uploadOtaOverLan(otaBytes);
      } catch (err) {
        setFlashError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsFlashing(false);
      }
      return;
    }

    setFlashLogs([]);
    setIsFlashing(true);
    try {
      const segments = await resolveUsbFirmwareSegments();
      // Release any active @WC_REQ serial session before esptool-js opens the ROM bootloader
      if (conn.usbConnected || conn.usbClient.isConnected()) {
        await conn.disconnectUsb();
      }
      await flashEsp32C3Firmware({
        segments,
        eraseAll: eraseAllFlash,
        onLog: (line) => {
          setFlashLogs((prev) => [...prev, line]);
        },
        onProgress: (prog) => {
          setFlashProgress(prog);
        },
      });
    } catch (err) {
      setFlashError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsFlashing(false);
    }
  };

  const handleUpdateClockProgram = async () => {
    setFlashError(null);
    if (transportMode === "wifi") {
      await conn.updateClockProgramOverLan(activeExportBundle);
    } else {
      await conn.updateClockProgramOverUsb(activeExportBundle);
    }
  };

  const handleDownloadCompletePack = async () => {
    const latestSettingsJson = await runtime.flushLatestSettingsJson();
    downloadStaggeredTextFiles([
      {
        filename: "make_clock_body.scad",
        content: confirmedDesign.makeClockBodyScad,
      },
      { filename: "layout.luau", content: activeExportBundle.layoutLuau },
      {
        filename: "settings_schema.luau",
        content: activeExportBundle.settingsSchemaLuau,
      },
      { filename: "clock.luau", content: activeExportBundle.clockLuau },
      {
        filename: "settings_data.json",
        content: latestSettingsJson,
        mimeType: "application/json;charset=utf-8",
      },
    ]);
    if (confirmedDesign.customBodyStlBytes) {
      setTimeout(() => {
        downloadBytesAsFile(
          confirmedDesign.customBodyStlBytes!,
          "Custom_Body.stl",
          "model/stl",
        );
      }, 950);
    }
  };

  const handleDownloadStl = async () => {
    if (confirmedDesign.customBodyStlBytes) {
      downloadBytesAsFile(
        confirmedDesign.customBodyStlBytes,
        "Custom_Body.stl",
        "model/stl",
      );
      return;
    }
    await confirmCurrentDesignAndBuildStl();
  };

  const isBusy = isFlashing || Boolean(conn.busyMessage);
  const usbRequiredButUnavailable =
    transportMode === "usb" && !conn.serialSupported;

  return (
    <div className="provisioner-stack" data-slot="webserial-provisioner">
      {/* 1. Concise 3-Step Quick-Start Guide */}
      <section className="studio-card quick-start-guide-card">
        <div className="card-header" style={{ marginBottom: 10 }}>
          <div>
            <span className="step-badge">Quick-Start Guide</span>
            <h2>How to Flash &amp; Update Your Word Clock</h2>
          </div>
          <span
            className={`metric-chip ${
              activeExportBundle.withinLimit64KiB ? "chip-ok" : "chip-danger"
            }`}
          >
            Clock Program: {(activeExportBundle.totalBytes / 1024).toFixed(1)} /{" "}
            64.0 KB
          </span>
        </div>

        <div className="quick-start-steps-grid">
          <div className="quick-start-step-tile">
            <span className="step-num-pill">1</span>
            <div>
              <strong>Once per new ESP32-C3</strong>
              <p className="muted-note">
                Plug into USB-C and click <strong>Update Device Firmware</strong>{" "}
                (automatically hard-resets the board when done).
              </p>
            </div>
          </div>

          <div className="quick-start-step-tile">
            <span className="step-num-pill">2</span>
            <div>
              <strong>Anytime you edit layout, Wi-Fi, birthdays, or colors</strong>
              <p className="muted-note">
                Click <strong>Update Clock Program</strong> — syncs layout, Luau
                scripts, settings &amp; RTC time over USB-C or Wi-Fi{" "}
                <code>http://word-clock.local</code>.
              </p>
            </div>
          </div>

          <div className="quick-start-step-tile">
            <span className="step-num-pill">3</span>
            <div>
              <strong>3D printing / offline backups</strong>
              <p className="muted-note">
                Download your 3D printable <code>.stl</code> / <code>.scad</code>{" "}
                stencil enclosure and <code>.luau</code> files below.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* 2. Two-Button Hardware Update Card */}
      <section className="studio-card" data-testid="hardware-update-card">
        <div className="card-header">
          <div>
            <span className="step-badge">Hardware Update</span>
            <h2>Flash Firmware or Update Clock Program</h2>
          </div>

          {/* Connection Transport Radio Toggle (zero extra <button> elements) */}
          <div
            className="segmented-pill-toggle"
            role="radiogroup"
            aria-label="Connection Transport"
          >
            <label
              className={`seg-pill-btn ${
                transportMode === "usb" ? "seg-pill-active" : ""
              }`}
            >
              <input
                type="radio"
                name="clock-transport-mode"
                value="usb"
                checked={transportMode === "usb"}
                onChange={() => setTransportMode("usb")}
                className="sr-only-radio"
              />
              <span>⚡ USB-C (WebSerial)</span>
            </label>

            <label
              className={`seg-pill-btn ${
                transportMode === "wifi" ? "seg-pill-active" : ""
              }`}
            >
              <input
                type="radio"
                name="clock-transport-mode"
                value="wifi"
                checked={transportMode === "wifi"}
                onChange={() => setTransportMode("wifi")}
                className="sr-only-radio"
              />
              <span>🌐 Wi-Fi LAN</span>
            </label>
          </div>
        </div>

        {transportMode === "wifi" && (
          <div className="subpanel" style={{ marginBottom: 12 }}>
            <label className="field-block">
              <span className="field-label">Clock Wi-Fi Hostname or IP</span>
              <input
                type="text"
                value={conn.lanHost}
                placeholder="word-clock.local or 192.168.1.42"
                onChange={(e) => conn.setLanHost(e.target.value)}
              />
              <span className="field-hint">
                Hold the physical <code>WIFI</code> button for 0.5s on your clock
                so its web portal is active on LAN (<code>http://word-clock.local</code>).
              </span>
            </label>
          </div>
        )}

        {usbRequiredButUnavailable && (
          <div className="alert-banner alert-info">
            <strong>WebSerial Requires Chrome / Edge / Opera:</strong> Open Studio
            in a Chromium desktop browser for USB-C flashing, or switch to{" "}
            <strong>Wi-Fi LAN</strong> above.
          </div>
        )}

        {flashError && <div className="alert-banner alert-error">{flashError}</div>}
        {conn.connError && (
          <div className="alert-banner alert-error">{conn.connError}</div>
        )}
        {conn.connSuccess && (
          <div className="alert-banner alert-ok">{conn.connSuccess}</div>
        )}

        {/* ONLY TWO Hardware Action Buttons */}
        <div className="two-hw-buttons-grid">
          <div className="hw-action-card">
            <div className="hw-action-meta">
              <strong>1. Base ESP32-C3 C Shell Firmware</strong>
              <span className="field-hint">
                {transportMode === "usb"
                  ? useCustomBinOverride
                    ? "Flashes your custom .bin override over USB-C & auto hard-resets"
                    : manifest.available
                      ? "Flashes bundled ESP32-C3 firmware over USB-C & auto hard-resets"
                      : "Select a custom .bin below (or run firmware build)"
                  : useCustomBinOverride
                    ? `Streams custom OTA .bin to http://${conn.lanHost}/api/ota`
                    : `Streams bundled esp32-c3-web.bin to http://${conn.lanHost}/api/ota`}
              </span>
            </div>
            <button
              type="button"
              className="btn-secondary hw-primary-action-btn"
              disabled={
                isBusy ||
                usbRequiredButUnavailable ||
                (!useCustomBinOverride && !manifest.available)
              }
              onClick={() => void handleUpdateDeviceFirmware()}
            >
              {isFlashing ? "Updating Firmware..." : "Update Device Firmware"}
            </button>
          </div>

          <div className="hw-action-card hw-action-card-featured">
            <div className="hw-action-meta">
              <strong>
                2. Clock Program, Layout, Settings &amp; Time (
                {confirmedDesign.layout.width}×{confirmedDesign.layout.height})
              </strong>
              <span className="field-hint">
                {transportMode === "usb"
                  ? "Saves Wi-Fi/Timezone config, syncs RTC clock, and hot-reloads Luau + birthdays over USB-C"
                  : `Saves Wi-Fi/Timezone config, syncs RTC clock, and hot-reloads Luau + birthdays to ${conn.lanHost}`}
              </span>
            </div>
            <button
              type="button"
              className="btn-primary hw-primary-action-btn"
              disabled={
                isBusy ||
                usbRequiredButUnavailable ||
                !activeExportBundle.withinLimit64KiB
              }
              onClick={() => void handleUpdateClockProgram()}
            >
              {conn.busyMessage
                ? "Updating Clock Program..."
                : "Update Clock Program"}
            </button>
          </div>
        </div>

        {(conn.busyMessage || conn.uploadPct !== null) && (
          <div className="progress-box" style={{ marginTop: 12 }}>
            <div className="progress-meta">
              <span>{conn.busyMessage ?? "Complete"}</span>
              {conn.uploadPct !== null && <strong>{conn.uploadPct}%</strong>}
            </div>
            {conn.uploadPct !== null && (
              <div className="bundle-meter">
                <div
                  className="bundle-meter-fill"
                  style={{ width: `${conn.uploadPct}%` }}
                />
              </div>
            )}
          </div>
        )}

        {flashProgress && (
          <div className="progress-box" style={{ marginTop: 12 }}>
            <div className="progress-meta">
              <span>
                {flashProgress.stage === "connecting"
                  ? "Syncing with ESP32-C3 ROM bootloader..."
                  : flashProgress.stage === "flashing"
                    ? `Writing ${flashProgress.fileName} (${
                        flashProgress.fileIndex + 1
                      }/${flashProgress.fileCount})`
                    : flashProgress.stage === "resetting"
                      ? "Pulsing hardware reset into SPI flash..."
                      : `Firmware flash & hardware reset complete (${
                          flashProgress.chipName ?? "ESP32-C3"
                        })!`}
              </span>
              <strong>{flashProgress.overallPct}%</strong>
            </div>
            <div className="bundle-meter">
              <div
                className="bundle-meter-fill"
                style={{ width: `${flashProgress.overallPct}%` }}
              />
            </div>
          </div>
        )}

        {flashLogs.length > 0 && (
          <details
            className="console-details"
            open={isFlashing || Boolean(flashError)}
          >
            <summary>esptool-js Terminal ({flashLogs.length} lines)</summary>
            <pre className="console-pre">{flashLogs.join("\n")}</pre>
          </details>
        )}

        {/* Collapsed Advanced Custom .bin Override */}
        <details className="console-details" style={{ marginTop: 12 }}>
          <summary>Advanced: Custom .bin override &amp; flash options</summary>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="form-grid-2" style={{ marginBottom: 0 }}>
              <label className="inline-checkbox">
                <input
                  type="checkbox"
                  checked={useCustomBinOverride}
                  onChange={(e) => setUseCustomBinOverride(e.target.checked)}
                />
                <span>Use custom .bin override instead of bundled firmware</span>
              </label>

              {transportMode === "usb" && (
                <label className="inline-checkbox">
                  <input
                    type="checkbox"
                    checked={eraseAllFlash}
                    onChange={(e) => setEraseAllFlash(e.target.checked)}
                  />
                  <span>Full Chip Erase on USB flash (wipes NVS &amp; LittleFS)</span>
                </label>
              )}
            </div>

            {useCustomBinOverride && (
              <>
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    justifyContent: "space-between",
                    alignItems: "flex-end",
                    gap: 8,
                  }}
                >
                  <label className="field-block" style={{ flex: 1 }}>
                    <span className="field-label">Custom Binary Format</span>
                    <select
                      value={customBinLayout}
                      onChange={(e) => {
                        const nextLayout =
                          e.target.value as CustomBinOverrideLayout;
                        setCustomBinLayout(nextLayout);
                        setSingleBinFile(null);
                        setFlashError(null);
                      }}
                    >
                      <option value="app_ota">
                        App / OTA Image — esp32-c3-web.bin (0x10000 / Wi-Fi OTA)
                      </option>
                      <option value="merged">
                        Merged Flash Image (0x0, USB-C only)
                      </option>
                      <option value="idf4">
                        4-File ESP-IDF Build (0x0 / 0x8000 / 0xe000 / 0x10000)
                      </option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={clearCustomFirmwareOverride}
                  >
                    Clear Custom Override
                  </button>
                </div>

                {transportMode === "wifi" && customBinLayout === "merged" && (
                  <div className="alert-banner alert-error" style={{ marginBottom: 0 }}>
                    Merged 0x0 flash images include the bootloader and partition
                    table and can only be flashed over USB-C. Switch transport to
                    USB-C or select an App OTA <code>esp32-c3-web.bin</code> image.
                  </div>
                )}

                {customBinLayout !== "idf4" ? (
                  <label className="field-block">
                    <span className="field-label">
                      {customBinLayout === "merged"
                        ? "Merged .bin Image (offset 0x0)"
                        : "App .bin Image (offset 0x10000 / /api/ota)"}
                    </span>
                    <input
                      type="file"
                      accept=".bin,application/octet-stream"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const data = new Uint8Array(await f.arrayBuffer());
                        setSingleBinFile({ name: f.name, data });
                      }}
                    />
                  </label>
                ) : (
                  <div className="form-grid-2" style={{ marginBottom: 0 }}>
                    <label className="field-block">
                      <span className="field-label">0x0 — bootloader.bin</span>
                      <input
                        type="file"
                        accept=".bin"
                        onChange={(e) => {
                          void readBinFileSegment(
                            e,
                            ESP32_C3_PARTITION_OFFSETS.bootloader,
                          ).then((seg) =>
                            setIdf4Files((prev) => ({ ...prev, bootloader: seg })),
                          );
                        }}
                      />
                    </label>
                    <label className="field-block">
                      <span className="field-label">0x8000 — partition-table.bin</span>
                      <input
                        type="file"
                        accept=".bin"
                        onChange={(e) => {
                          void readBinFileSegment(
                            e,
                            ESP32_C3_PARTITION_OFFSETS.partitionTable,
                          ).then((seg) =>
                            setIdf4Files((prev) => ({
                              ...prev,
                              partitionTable: seg,
                            })),
                          );
                        }}
                      />
                    </label>
                    <label className="field-block">
                      <span className="field-label">0xe000 — ota_data_initial.bin</span>
                      <input
                        type="file"
                        accept=".bin"
                        onChange={(e) => {
                          void readBinFileSegment(
                            e,
                            ESP32_C3_PARTITION_OFFSETS.otaDataInitial,
                          ).then((seg) =>
                            setIdf4Files((prev) => ({ ...prev, otaData: seg })),
                          );
                        }}
                      />
                    </label>
                    <label className="field-block">
                      <span className="field-label">0x10000 — esp32-c3-web.bin</span>
                      <input
                        type="file"
                        accept=".bin"
                        onChange={(e) => {
                          void readBinFileSegment(
                            e,
                            ESP32_C3_PARTITION_OFFSETS.appOta0,
                          ).then((seg) =>
                            setIdf4Files((prev) => ({ ...prev, app: seg })),
                          );
                        }}
                      />
                    </label>
                  </div>
                )}
              </>
            )}
          </div>
        </details>
      </section>

      {/* 3. Offline File Downloads Card */}
      <section className="studio-card">
        <div className="card-header">
          <div>
            <span className="step-badge">Offline File Downloads</span>
            <h2>3D Printable STL, OpenSCAD Source, Luau Scripts &amp; Settings</h2>
          </div>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleDownloadCompletePack()}
          >
            ⬇ Download Complete Pack
          </button>
        </div>

        <div className="download-pack-grid">
          <div className="subpanel download-pack-card">
            <strong>3D Printable Clock Face &amp; Enclosure</strong>
            <span className="field-hint">
              {confirmedDesign.geometry.bodyWidthXMm} ×{" "}
              {confirmedDesign.geometry.bodyHeightZMm} ×{" "}
              {confirmedDesign.geometry.bodyThicknessYMm} mm (
              {confirmedDesign.font.familyName}, {confirmedDesign.font.fontSizeMm}{" "}
              mm)
            </span>
            <div className="builder-actions-row">
              <button
                type="button"
                className="btn-primary btn-compact"
                disabled={openScadBuild.status === "building"}
                onClick={() => void handleDownloadStl()}
              >
                {openScadBuild.status === "building"
                  ? "Building Custom_Body.stl..."
                  : confirmedDesign.customBodyStlBytes
                    ? `Custom_Body.stl (${(
                        confirmedDesign.customBodyStlBytes.byteLength / 1024
                      ).toFixed(0)} KB)`
                    : "Build & Download Custom_Body.stl"}
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={() =>
                  downloadTextAsFile(
                    confirmedDesign.makeClockBodyScad,
                    "make_clock_body.scad",
                  )
                }
              >
                make_clock_body.scad
              </button>
            </div>
          </div>

          <div className="subpanel download-pack-card">
            <strong>Portable --!strict Luau Program &amp; Settings</strong>
            <span className="field-hint">
              Total {(activeExportBundle.totalBytes / 1024).toFixed(1)} / 64.0 KB
              • Shared 1:1 between browser simulator &amp; ESP32-C3
            </span>
            <div className="builder-actions-row">
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={() =>
                  downloadTextAsFile(activeExportBundle.layoutLuau, "layout.luau")
                }
              >
                layout.luau
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={() =>
                  downloadTextAsFile(
                    activeExportBundle.settingsSchemaLuau,
                    "settings_schema.luau",
                  )
                }
              >
                settings_schema.luau
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={() =>
                  downloadTextAsFile(activeExportBundle.clockLuau, "clock.luau")
                }
              >
                clock.luau
              </button>
              <button
                type="button"
                className="btn-secondary btn-compact"
                onClick={async () => {
                  const latestJson = await runtime.flushLatestSettingsJson();
                  downloadTextAsFile(
                    latestJson,
                    "settings_data.json",
                    "application/json;charset=utf-8",
                  );
                }}
              >
                settings_data.json
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
