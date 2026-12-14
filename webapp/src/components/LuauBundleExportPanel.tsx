import { useState } from "react";
import { MAX_LUAU_BUNDLE_BYTES } from "../codegen/luauCodegen";
import type { LuauBundle } from "../types/studio";
import {
  downloadStaggeredTextFiles,
  downloadTextAsFile,
} from "../utils/download";

export interface LuauBundleExportPanelProps {
  bundle: LuauBundle;
}

type BundleTab = "layout.luau" | "settings_schema.luau" | "clock.luau";

export function LuauBundleExportPanel({ bundle }: LuauBundleExportPanelProps) {
  const [activeTab, setActiveTab] = useState<BundleTab>("layout.luau");
  const [showSource, setShowSource] = useState(false);

  const pct = Math.min(100, (bundle.totalBytes / MAX_LUAU_BUNDLE_BYTES) * 100);

  const currentSource =
    activeTab === "layout.luau"
      ? bundle.layoutLuau
      : activeTab === "settings_schema.luau"
        ? bundle.settingsSchemaLuau
        : bundle.clockLuau;

  const handleDownloadAll = () => {
    downloadStaggeredTextFiles([
      { filename: "layout.luau", content: bundle.layoutLuau },
      { filename: "settings_schema.luau", content: bundle.settingsSchemaLuau },
      { filename: "clock.luau", content: bundle.clockLuau },
    ]);
  };

  return (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">Luau Bundle</span>
          <h2>Portable --!strict Luau Program Slot Export</h2>
        </div>
        <span
          className={`metric-chip ${bundle.withinLimit64KiB ? "chip-ok" : "chip-danger"}`}
        >
          {(bundle.totalBytes / 1024).toFixed(1)} / 64.0 KB ({pct.toFixed(0)}%)
        </span>
      </div>

      <div className="bundle-meter">
        <div
          className="bundle-meter-fill"
          style={{ width: `${pct.toFixed(1)}%` }}
        />
      </div>

      <div className="bundle-files-bar">
        <span>
          <code>layout.luau</code>: {(bundle.layoutBytes / 1024).toFixed(1)} KB
        </span>
        <span>
          <code>settings_schema.luau</code>: {(bundle.settingsSchemaBytes / 1024).toFixed(1)} KB
        </span>
        <span>
          <code>clock.luau</code>: {(bundle.clockBytes / 1024).toFixed(1)} KB
        </span>
      </div>

      <div className="builder-actions-row">
        <button
          type="button"
          className="btn-secondary btn-compact"
          onClick={() => downloadTextAsFile(bundle.layoutLuau, "layout.luau")}
        >
          Download layout.luau
        </button>
        <button
          type="button"
          className="btn-secondary btn-compact"
          onClick={handleDownloadAll}
        >
          Download Full 3-File Luau Bundle
        </button>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => setShowSource((v) => !v)}
        >
          {showSource ? "Hide Generated Luau Source" : "Inspect Generated Luau Source"}
        </button>
      </div>

      {showSource && (
        <div className="code-inspector">
          <div className="tab-row">
            {(["layout.luau", "settings_schema.luau", "clock.luau"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className={`tab-btn ${activeTab === tab ? "tab-btn-active" : ""}`}
                onClick={() => setActiveTab(tab)}
              >
                {tab}
              </button>
            ))}
          </div>
          <pre className="code-pre">{currentSource}</pre>
        </div>
      )}
    </section>
  );
}
