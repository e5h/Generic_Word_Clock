import { useMemo, useState, type KeyboardEvent } from "react";
import { MAX_LUAU_BUNDLE_BYTES } from "../codegen/luauCodegen";
import { useClockConnection } from "../serial/ClockConnectionContext";
import { useStudioRuntime } from "../simulator/StudioRuntimeContext";
import type { LuauBundle, StudioWorkspaceContext } from "../types/studio";
import { downloadStaggeredTextFiles, downloadTextAsFile } from "../utils/download";

export type EditableLuauFile = "clock.luau" | "settings_schema.luau" | "layout.luau";

export interface LuauEditorDraftState {
  activeFile: EditableLuauFile;
  clockSource: string;
  schemaSource: string;
  layoutSource: string;
  hasUserEdits: boolean;
  hasEditedClock?: boolean;
  hasEditedSchema?: boolean;
}

export function reconcileLuauEditorStateOnBundleChange(
  prevState: LuauEditorDraftState,
  prevGeneratedBundle: LuauBundle,
  nextGeneratedBundle: LuauBundle,
): LuauEditorDraftState {
  const layoutChanged =
    prevGeneratedBundle.layoutLuau !== nextGeneratedBundle.layoutLuau;
  if (!prevState.hasUserEdits) {
    if (
      prevState.layoutSource === nextGeneratedBundle.layoutLuau &&
      prevState.clockSource === nextGeneratedBundle.clockLuau &&
      prevState.schemaSource === nextGeneratedBundle.settingsSchemaLuau
    ) {
      return prevState;
    }
    return {
      ...prevState,
      layoutSource: nextGeneratedBundle.layoutLuau,
      clockSource: nextGeneratedBundle.clockLuau,
      schemaSource: nextGeneratedBundle.settingsSchemaLuau,
    };
  }

  if (!layoutChanged) {
    return prevState;
  }

  const keepClock =
    Boolean(prevState.hasEditedClock) ||
    (prevState.clockSource !== prevGeneratedBundle.clockLuau &&
      prevState.clockSource !== nextGeneratedBundle.clockLuau);
  const keepSchema =
    Boolean(prevState.hasEditedSchema) ||
    (prevState.schemaSource !== prevGeneratedBundle.settingsSchemaLuau &&
      prevState.schemaSource !== nextGeneratedBundle.settingsSchemaLuau);

  return {
    ...prevState,
    layoutSource: nextGeneratedBundle.layoutLuau,
    clockSource: keepClock ? prevState.clockSource : nextGeneratedBundle.clockLuau,
    schemaSource: keepSchema
      ? prevState.schemaSource
      : nextGeneratedBundle.settingsSchemaLuau,
    hasUserEdits: keepClock || keepSchema,
    hasEditedClock: keepClock,
    hasEditedSchema: keepSchema,
  };
}

export interface LuauLiveEditorPanelProps {
  ctx: StudioWorkspaceContext;
  editorState: LuauEditorDraftState;
  onChangeEditorState: (patch: Partial<LuauEditorDraftState>) => void;
}

export function LuauLiveEditorPanel({
  ctx,
  editorState,
  onChangeEditorState,
}: LuauLiveEditorPanelProps) {
  const runtime = useStudioRuntime();
  const conn = useClockConnection();
  const generatedBundle = ctx.confirmedDesign.bundle;

  const { activeFile, clockSource, schemaSource, layoutSource } = editorState;
  const [editorNotice, setEditorNotice] = useState<string | null>(null);

  const editedBundle = useMemo<LuauBundle>(() => {
    const enc = new TextEncoder();
    const layoutBytes = enc.encode(layoutSource).byteLength;
    const settingsSchemaBytes = enc.encode(schemaSource).byteLength;
    const clockBytes = enc.encode(clockSource).byteLength;
    const totalBytes = layoutBytes + settingsSchemaBytes + clockBytes;
    return {
      layoutLuau: layoutSource,
      settingsSchemaLuau: schemaSource,
      clockLuau: clockSource,
      layoutBytes,
      settingsSchemaBytes,
      clockBytes,
      totalBytes,
      withinLimit64KiB: totalBytes <= MAX_LUAU_BUNDLE_BYTES,
    };
  }, [clockSource, layoutSource, schemaSource]);

  const pct = Math.min(100, (editedBundle.totalBytes / MAX_LUAU_BUNDLE_BYTES) * 100);

  const currentText =
    activeFile === "clock.luau"
      ? clockSource
      : activeFile === "settings_schema.luau"
        ? schemaSource
        : layoutSource;

  const updateCurrentText = (val: string) => {
    if (activeFile === "clock.luau") {
      onChangeEditorState({
        hasUserEdits: true,
        hasEditedClock: true,
        clockSource: val,
      });
    } else if (activeFile === "settings_schema.luau") {
      onChangeEditorState({
        hasUserEdits: true,
        hasEditedSchema: true,
        schemaSource: val,
      });
    } else {
      onChangeEditorState({ hasUserEdits: true, layoutSource: val });
    }
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const nextVal = `${currentText.slice(0, start)}\t${currentText.slice(end)}`;
      updateCurrentText(nextVal);
      requestAnimationFrame(() => {
        target.selectionStart = start + 1;
        target.selectionEnd = start + 1;
      });
    }
  };

  const handleRunInSimulator = async () => {
    setEditorNotice(null);
    await runtime.runCustomBundleInSimulator(editedBundle);
    setEditorNotice(
      "Hot-reloaded edited Luau bundle into Web Simulator! Check Simulator / Console output.",
    );
  };

  const handleResetToGenerated = () => {
    onChangeEditorState({
      layoutSource: generatedBundle.layoutLuau,
      schemaSource: generatedBundle.settingsSchemaLuau,
      clockSource: generatedBundle.clockLuau,
      hasUserEdits: false,
      hasEditedClock: false,
      hasEditedSchema: false,
    });
    runtime.clearCustomBundleOverride();
    setEditorNotice("Reset all 3 files to Studio-generated Luau bundle.");
  };

  const handlePullFromClockWifi = async () => {
    setEditorNotice(null);
    const pulled = await conn.pullActiveBundleOverLan();
    if (!pulled) return;
    const patch: Partial<LuauEditorDraftState> = {
      hasUserEdits: !pulled.fallback,
      hasEditedClock: !pulled.fallback && Boolean(pulled.files["clock.luau"]),
      hasEditedSchema:
        !pulled.fallback && Boolean(pulled.files["settings_schema.luau"]),
    };
    if (pulled.files["layout.luau"]) patch.layoutSource = pulled.files["layout.luau"];
    if (pulled.files["settings_schema.luau"]) {
      patch.schemaSource = pulled.files["settings_schema.luau"];
    }
    if (pulled.files["clock.luau"]) patch.clockSource = pulled.files["clock.luau"];
    onChangeEditorState(patch);
    if (!pulled.fallback) {
      setEditorNotice(
        `Loaded active .luau files from ${conn.lanHost} (${pulled.activeSlot}).`,
      );
    }
  };

  const handleHotReloadUsb = async () => {
    setEditorNotice(null);
    if (!conn.usbConnected) {
      const ok = await conn.connectUsb();
      if (!ok) return;
    }
    await conn.uploadBundleOverUsb(editedBundle, true);
  };

  const handleHotReloadWifi = async () => {
    setEditorNotice(null);
    await conn.uploadBundleOverLan(editedBundle, true);
  };

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">Live --!strict Luau Bundle Editor</span>
          <h2>Edit, Simulate &amp; Hot-Reload onto Clock</h2>
        </div>
        <span
          className={`metric-chip ${
            editedBundle.withinLimit64KiB ? "chip-ok" : "chip-danger"
          }`}
        >
          {(editedBundle.totalBytes / 1024).toFixed(1)} / 64.0 KB ({pct.toFixed(0)}%)
        </span>
      </div>

      <div className="bundle-meter">
        <div className="bundle-meter-fill" style={{ width: `${pct.toFixed(1)}%` }} />
      </div>

      <div className="bundle-files-bar" style={{ marginBottom: 10 }}>
        <span>
          <code>clock.luau</code>: {(editedBundle.clockBytes / 1024).toFixed(1)} KB
        </span>
        <span>
          <code>settings_schema.luau</code>:{" "}
          {(editedBundle.settingsSchemaBytes / 1024).toFixed(1)} KB
        </span>
        <span>
          <code>layout.luau</code>: {(editedBundle.layoutBytes / 1024).toFixed(1)} KB
        </span>
      </div>

      {/* Primary Hot-Reload Toolbar */}
      <div className="builder-actions-row" style={{ marginBottom: 10 }}>
        <button
          type="button"
          className="btn-primary btn-compact"
          disabled={!editedBundle.withinLimit64KiB}
          onClick={() => void handleRunInSimulator()}
        >
          ▶ Run in Web Simulator
        </button>
        <button
          type="button"
          className="btn-secondary btn-compact"
          disabled={
            !conn.serialSupported ||
            Boolean(conn.busyMessage) ||
            !editedBundle.withinLimit64KiB
          }
          onClick={() => void handleHotReloadUsb()}
        >
          ⚡ Hot-Reload onto Clock (USB-C)
        </button>
        <button
          type="button"
          className="btn-secondary btn-compact"
          disabled={Boolean(conn.busyMessage) || !editedBundle.withinLimit64KiB}
          onClick={() => void handleHotReloadWifi()}
        >
          🌐 Hot-Reload onto Clock (Wi-Fi)
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={Boolean(conn.busyMessage)}
          onClick={() => void handlePullFromClockWifi()}
        >
          📥 Pull from Clock (Wi-Fi)
        </button>
        <button
          type="button"
          className="btn-ghost"
          onClick={handleResetToGenerated}
        >
          ↩ Reset to Generated
        </button>
      </div>

      {runtime.vmError && (
        <div className="alert-banner alert-error">
          <strong>Simulator Luau VM Error:</strong> {runtime.vmError}
        </div>
      )}
      {conn.connError && <div className="alert-banner alert-error">{conn.connError}</div>}
      {conn.connSuccess && <div className="alert-banner alert-ok">{conn.connSuccess}</div>}
      {editorNotice && <div className="alert-banner alert-info">{editorNotice}</div>}

      {(conn.busyMessage || conn.uploadPct !== null) && (
        <div className="progress-box" style={{ marginBottom: 10 }}>
          <div className="progress-meta">
            <span>{conn.busyMessage ?? "Done"}</span>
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

      {/* File Tabs & Code Editor */}
      <div className="code-inspector" style={{ marginTop: 0 }}>
        <div className="tab-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 6 }}>
            {(["clock.luau", "settings_schema.luau", "layout.luau"] as const).map(
              (tab) => (
                <button
                  key={tab}
                  type="button"
                  className={`tab-btn ${activeFile === tab ? "tab-btn-active" : ""}`}
                  onClick={() => onChangeEditorState({ activeFile: tab })}
                >
                  {tab}
                </button>
              ),
            )}
          </div>
          <div className="inline-btn-group">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => downloadTextAsFile(currentText, activeFile)}
            >
              Download {activeFile}
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() =>
                downloadStaggeredTextFiles([
                  { filename: "layout.luau", content: editedBundle.layoutLuau },
                  {
                    filename: "settings_schema.luau",
                    content: editedBundle.settingsSchemaLuau,
                  },
                  { filename: "clock.luau", content: editedBundle.clockLuau },
                ])
              }
            >
              Download All 3
            </button>
          </div>
        </div>

        <textarea
          className="luau-code-editor"
          rows={22}
          spellCheck={false}
          aria-label={`Luau Source Editor (${activeFile})`}
          value={currentText}
          onChange={(e) => updateCurrentText(e.target.value)}
          onKeyDown={handleTextareaKeyDown}
        />
      </div>

      {/* A/B Rollback Safety Footer */}
      <div className="builder-actions-row" style={{ marginTop: 10 }}>
        <span className="field-hint">
          A/B Safety Net (<code>app_last_good</code> + 50 ms VM watchdog):
        </span>
        <button
          type="button"
          className="btn-ghost"
          disabled={!conn.usbConnected || Boolean(conn.busyMessage)}
          onClick={() => void conn.rollbackSlotOverUsb()}
        >
          ⏪ Rollback (USB-C)
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={Boolean(conn.busyMessage)}
          onClick={() => void conn.rollbackSlotOverLan()}
        >
          ⏪ Rollback (Wi-Fi LAN)
        </button>
      </div>
    </section>
  );
}
