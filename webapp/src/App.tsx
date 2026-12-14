import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { buildLuauBundle } from "./codegen/luauCodegen";
import {
  ExistingFacePanel,
  type ExistingFaceDraftState,
} from "./components/ExistingFacePanel";
import { LayoutSolverPanel } from "./components/LayoutSolverPanel";
import { LiveConsolePanel } from "./components/LiveConsolePanel";
import { LuauBundleExportPanel } from "./components/LuauBundleExportPanel";
import {
  LuauLiveEditorPanel,
  reconcileLuauEditorStateOnBundleChange,
  type LuauEditorDraftState,
} from "./components/LuauLiveEditorPanel";
import { OpenScadBuilderPanel } from "./components/OpenScadBuilderPanel";
import {
  PhraseInspectorBar,
  computePhraseWordIds,
} from "./components/PhraseInspectorBar";
import { UnifiedBuild3DPreview } from "./components/Stencil2DPreviewCanvas";
import { WiringSelectorPanel } from "./components/WiringSelectorPanel";
import { HardwareShellConfigCard } from "./configurator/HardwareShellConfigCard";
import { SettingsConfiguratorPanel } from "./configurator/SettingsConfiguratorPanel";
import { buildCustomBodyStlInWorker } from "./openscad/openscadClient";
import {
  BUILTIN_STENCIL_FONTS,
  computeFaceGeometryMetrics,
  generateMakeClockBodyScad,
} from "./openscad/scadGenerator";
import { ClockConnectionProvider } from "./serial/ClockConnectionContext";
import { ProvisionerPanel } from "./serial/ProvisionerPanel";
import { LiveSimulatorPanel } from "./simulator/LiveSimulatorPanel";
import { StudioRuntimeProvider } from "./simulator/StudioRuntimeContext";
import { solveLayoutCandidates } from "./solver/solver";
import {
  DEFAULT_CUSTOM_WORDS,
  DEFAULT_SCORE_WEIGHTS,
  buildDeskClockPresetSolution,
  cloneDefaultSectionOrderRules,
  cloneDefaultWordListItems,
} from "./solver/vocabulary";
import type {
  ConfirmedClockDesign,
  DesignLayoutSourceMode,
  LayoutSolution,
  OpenScadBuildState,
  SectionOrderRule,
  SolutionScoreWeights,
  StencilFontChoice,
  StudioExtensionSlots,
  StudioTab,
  StudioWorkspaceContext,
  WiringConfig,
  WordListItem,
} from "./types/studio";
import { DESK_CLOCK_WIRING, buildGridWiringMap } from "./wiring/wiring";
import { WiringDiagramSvg } from "./wiring/WiringDiagramSvg";

export interface AppProps extends StudioExtensionSlots {
  initialTab?: StudioTab;
  initialLayoutSourceMode?: DesignLayoutSourceMode;
  onConfirmedDesignChange?: (design: ConfirmedClockDesign) => void;
}

export const STUDIO_TABS: ReadonlyArray<{
  id: StudioTab;
  step: string;
  label: string;
}> = [
  { id: "design_layout", step: "1", label: "Design Layout" },
  { id: "build_3d", step: "2", label: "Build 3D" },
  { id: "configure", step: "3", label: "Configure" },
  { id: "simulator", step: "4", label: "Simulator" },
  { id: "flash_download", step: "5", label: "Flash & Download" },
];

export function areStencilFontsEqual(
  a: StencilFontChoice,
  b: StencilFontChoice,
): boolean {
  return (
    a.id === b.id &&
    a.familyName === b.familyName &&
    a.fontSizeMm === b.fontSizeMm &&
    a.customFontBytes === b.customFontBytes
  );
}

export function reconcileOpenScadBuildOnDesignChange(options: {
  prevBuild: OpenScadBuildState;
  prevRowsKey: string;
  prevFont: StencilFontChoice;
  nextLayout: LayoutSolution;
  nextFont: StencilFontChoice;
  nextDraftScad: string;
}): OpenScadBuildState {
  const {
    prevBuild,
    prevRowsKey,
    prevFont,
    nextLayout,
    nextFont,
    nextDraftScad,
  } = options;
  const nextRowsKey = nextLayout.rows.join("|");
  if (
    prevRowsKey === nextRowsKey &&
    areStencilFontsEqual(prevFont, nextFont)
  ) {
    return prevBuild;
  }
  return {
    status: "idle",
    stlBytes: null,
    scadSource: nextDraftScad,
    triangleCount: 0,
    byteLength: 0,
    elapsedMs: 0,
    logs: [],
    errorMessage: null,
    usesParametricBody: nextLayout.width !== 10 || nextLayout.height !== 10,
  };
}

export function App({
  initialTab = "design_layout",
  initialLayoutSourceMode = "solver",
  renderLiveSimulatorPanel,
  renderSettingsConfiguratorPanel,
  renderProvisionerPanel,
  onConfirmedDesignChange,
}: AppProps = {}) {
  // --- Single 5-Tab Studio Navigation State ---
  const [activeTab, setActiveTab] = useState<StudioTab>(initialTab);
  const [layoutSourceMode, setLayoutSourceMode] =
    useState<DesignLayoutSourceMode>(initialLayoutSourceMode);
  const [dockSimulator, setDockSimulator] = useState(false);
  const [showConsoleDrawer, setShowConsoleDrawer] = useState(false);

  // --- Unified Flat Categorized Word List & Solver State ---
  const [width, setWidth] = useState(10);
  const [height, setHeight] = useState(10);
  const [wordList, setWordList] = useState<WordListItem[]>(() =>
    cloneDefaultWordListItems(),
  );
  const [sectionOrderRules, setSectionOrderRules] = useState<SectionOrderRule[]>(
    () => cloneDefaultSectionOrderRules(),
  );
  const [weights, setWeights] = useState<SolutionScoreWeights>({
    ...DEFAULT_SCORE_WEIGHTS,
  });
  const [baseSeed, setBaseSeed] = useState(1337);
  const [candidateSelection, setCandidateSelection] = useState<
    { mode: "prefer_preset" } | { mode: "index"; index: number }
  >({ mode: "prefer_preset" });

  // --- Existing Clock Stencil Face State (persisted across mode/tab switches) ---
  const fallbackLayout = useMemo(() => buildDeskClockPresetSolution(), []);
  const [existingLayout, setExistingLayout] =
    useState<LayoutSolution>(fallbackLayout);
  const [existingDraftState, setExistingDraftState] =
    useState<ExistingFaceDraftState>(() => ({
      sourceMode: "desk_default",
      rawGridText: fallbackLayout.rows.join("\n"),
      customWordsInput: DEFAULT_CUSTOM_WORDS.join(", "),
    }));

  // --- Shared Wiring, Font & 2D Inspector State ---
  const [wiring, setWiring] = useState<WiringConfig>({ ...DESK_CLOCK_WIRING });
  const [showWiringOverlay, setShowWiringOverlay] = useState(true);
  const [font, setFont] = useState<StencilFontChoice>({
    ...BUILTIN_STENCIL_FONTS[0],
  });

  const [inspectHour, setInspectHour] = useState(9);
  const [inspectMin, setInspectMin] = useState(25);
  const [inspectCustomOverlay, setInspectCustomOverlay] = useState(true);
  const [hoveredWordId, setHoveredWordId] = useState<string | null>(null);

  const solverBatch = useMemo(
    () =>
      solveLayoutCandidates({
        width,
        height,
        wordList,
        sectionOrderRules,
        weights,
        baseSeed,
      }),
    [width, height, wordList, sectionOrderRules, weights, baseSeed],
  );

  const presetCandidateIdx = useMemo(
    () => solverBatch.candidates.findIndex((c) => c.isPreset),
    [solverBatch.candidates],
  );

  const safeSelectedIndex =
    solverBatch.candidates.length === 0
      ? 0
      : candidateSelection.mode === "prefer_preset"
        ? presetCandidateIdx >= 0
          ? presetCandidateIdx
          : 0
        : Math.min(candidateSelection.index, solverBatch.candidates.length - 1);

  const solvedActiveLayout =
    solverBatch.candidates[safeSelectedIndex] ?? fallbackLayout;

  const activeLayout =
    layoutSourceMode === "solver" ? solvedActiveLayout : existingLayout;

  const draftWiringMap = useMemo(
    () => buildGridWiringMap(wiring, activeLayout.width, activeLayout.height),
    [wiring, activeLayout.width, activeLayout.height],
  );

  const draftBundle = useMemo(
    () => buildLuauBundle(activeLayout, wiring),
    [activeLayout, wiring],
  );

  const draftScad = useMemo(
    () =>
      generateMakeClockBodyScad(activeLayout, font, {
        embedFontUseDirective: false,
      }),
    [activeLayout, font],
  );

  const [openScadBuild, setOpenScadBuild] = useState<OpenScadBuildState>(() => ({
    status: "idle",
    stlBytes: null,
    scadSource: draftScad,
    triangleCount: 0,
    byteLength: 0,
    elapsedMs: 0,
    logs: [],
    errorMessage: null,
    usesParametricBody: false,
  }));

  const [confirmedDesign, setConfirmedDesign] = useState<ConfirmedClockDesign>(
    () => {
      const initialLayout = solvedActiveLayout;
      const initialMap = buildGridWiringMap(
        DESK_CLOCK_WIRING,
        initialLayout.width,
        initialLayout.height,
      );
      const initialBundle = buildLuauBundle(initialLayout, DESK_CLOCK_WIRING);
      const initialFont = { ...BUILTIN_STENCIL_FONTS[0] };
      return {
        revision: 1,
        layout: initialLayout,
        wiring: { ...DESK_CLOCK_WIRING },
        pixelMap: initialMap,
        bundle: initialBundle,
        font: initialFont,
        geometry: computeFaceGeometryMetrics(
          initialLayout.width,
          initialLayout.height,
        ),
        customBodyStlBytes: null,
        makeClockBodyScad: generateMakeClockBodyScad(initialLayout, initialFont),
      };
    },
  );

  // Auto-sync confirmedDesign whenever activeLayout, wiring, or font changes so Configure,
  // Simulator, and Flash & Download ALWAYS reflect the latest layout/wiring without stale data!
  useEffect(() => {
    setConfirmedDesign((prev) => {
      const sameLayout =
        prev.layout.id === activeLayout.id &&
        prev.bundle.layoutLuau === draftBundle.layoutLuau;
      const sameWiring =
        prev.wiring.topology === wiring.topology &&
        prev.wiring.axis === wiring.axis &&
        prev.wiring.origin === wiring.origin;
      const sameFont = areStencilFontsEqual(prev.font, font);

      if (sameLayout && sameWiring && sameFont) {
        return prev;
      }

      const keepStl =
        prev.layout.rows.join("|") === activeLayout.rows.join("|") && sameFont
          ? prev.customBodyStlBytes
          : null;

      const next: ConfirmedClockDesign = {
        revision: prev.revision + 1,
        layout: activeLayout,
        wiring: { ...wiring },
        pixelMap: draftWiringMap,
        bundle: draftBundle,
        font: { ...font },
        geometry: computeFaceGeometryMetrics(
          activeLayout.width,
          activeLayout.height,
        ),
        customBodyStlBytes: keepStl,
        makeClockBodyScad: draftScad,
      };
      onConfirmedDesignChange?.(next);
      return next;
    });
  }, [
    activeLayout,
    draftBundle,
    draftScad,
    draftWiringMap,
    font,
    onConfirmedDesignChange,
    wiring,
  ]);

  // Invalidate any built OpenSCAD STL / SCAD snapshot whenever layout rows or stencil font change
  const activeRowsKey = activeLayout.rows.join("|");
  const prevScadRowsRef = useRef<string>(activeRowsKey);
  const prevScadFontRef = useRef<StencilFontChoice>(font);
  const stlBuildSeqRef = useRef<number>(0);

  useEffect(() => {
    const prevRowsKey = prevScadRowsRef.current;
    const prevFont = prevScadFontRef.current;
    prevScadRowsRef.current = activeRowsKey;
    prevScadFontRef.current = font;
    if (
      prevRowsKey !== activeRowsKey ||
      !areStencilFontsEqual(prevFont, font)
    ) {
      stlBuildSeqRef.current += 1;
      setOpenScadBuild((prev) =>
        reconcileOpenScadBuildOnDesignChange({
          prevBuild: prev,
          prevRowsKey,
          prevFont,
          nextLayout: activeLayout,
          nextFont: font,
          nextDraftScad: draftScad,
        }),
      );
    }
  }, [activeLayout, activeRowsKey, draftScad, font]);

  // --- Persisted Live Luau Editor Draft State (survives tab switches) ---
  const [luauEditorState, setLuauEditorState] = useState<LuauEditorDraftState>(
    () => ({
      activeFile: "clock.luau",
      clockSource: confirmedDesign.bundle.clockLuau,
      schemaSource: confirmedDesign.bundle.settingsSchemaLuau,
      layoutSource: confirmedDesign.bundle.layoutLuau,
      hasUserEdits: false,
      hasEditedClock: false,
      hasEditedSchema: false,
    }),
  );

  const prevEditorBundleRef = useRef(confirmedDesign.bundle);
  useEffect(() => {
    const prevBundle = prevEditorBundleRef.current;
    prevEditorBundleRef.current = confirmedDesign.bundle;
    setLuauEditorState((prev) =>
      reconcileLuauEditorStateOnBundleChange(
        prev,
        prevBundle,
        confirmedDesign.bundle,
      ),
    );
  }, [confirmedDesign.bundle]);

  const publishConfirmedDesign = useCallback(
    (stlBytes: Uint8Array | null, scadCode: string) => {
      setConfirmedDesign((prev) => {
        const next: ConfirmedClockDesign = {
          revision: prev.revision + 1,
          layout: activeLayout,
          wiring: { ...wiring },
          pixelMap: draftWiringMap,
          bundle: draftBundle,
          font: { ...font },
          geometry: computeFaceGeometryMetrics(
            activeLayout.width,
            activeLayout.height,
          ),
          customBodyStlBytes: stlBytes,
          makeClockBodyScad: scadCode,
        };
        onConfirmedDesignChange?.(next);
        return next;
      });
    },
    [
      activeLayout,
      wiring,
      draftWiringMap,
      draftBundle,
      font,
      onConfirmedDesignChange,
    ],
  );

  const confirmCurrentDesignAndBuildStl = useCallback(async () => {
    const buildSeq = ++stlBuildSeqRef.current;
    setOpenScadBuild({
      status: "building",
      stlBytes: null,
      scadSource: draftScad,
      triangleCount: 0,
      byteLength: 0,
      elapsedMs: 0,
      logs: [],
      errorMessage: null,
      usesParametricBody:
        activeLayout.width !== 10 || activeLayout.height !== 10,
    });

    try {
      const output = await buildCustomBodyStlInWorker({
        layout: activeLayout,
        font,
        onLog: (line) => {
          if (stlBuildSeqRef.current !== buildSeq) return;
          setOpenScadBuild((prev) => ({
            ...prev,
            logs: [...prev.logs, line],
          }));
        },
      });

      if (stlBuildSeqRef.current !== buildSeq) {
        return;
      }

      setOpenScadBuild((prev) => ({
        ...prev,
        status: "ready",
        stlBytes: output.stlBytes,
        scadSource: output.downloadableScad,
        triangleCount: output.triangleCount,
        byteLength: output.stlBytes.byteLength,
        elapsedMs: output.elapsedMs,
        errorMessage: null,
        usesParametricBody: output.usesParametricBody,
      }));

      publishConfirmedDesign(output.stlBytes, output.downloadableScad);
    } catch (err) {
      if (stlBuildSeqRef.current !== buildSeq) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setOpenScadBuild((prev) => ({
        ...prev,
        status: "error",
        errorMessage: msg,
      }));
    }
  }, [activeLayout, draftScad, font, publishConfirmedDesign]);

  const activePhraseSet = useMemo(() => {
    const words = computePhraseWordIds(
      activeLayout,
      inspectHour,
      inspectMin,
      inspectCustomOverlay,
    );
    return new Set(words.map((w) => w.id));
  }, [activeLayout, inspectHour, inspectMin, inspectCustomOverlay]);

  const effectiveOpenScadBuild: OpenScadBuildState =
    prevScadRowsRef.current !== activeRowsKey ||
    !areStencilFontsEqual(prevScadFontRef.current, font)
      ? reconcileOpenScadBuildOnDesignChange({
          prevBuild: openScadBuild,
          prevRowsKey: prevScadRowsRef.current,
          prevFont: prevScadFontRef.current,
          nextLayout: activeLayout,
          nextFont: font,
          nextDraftScad: draftScad,
        })
      : {
          ...openScadBuild,
          scadSource:
            openScadBuild.status === "ready"
              ? openScadBuild.scadSource
              : draftScad,
        };

  const workspaceContext: StudioWorkspaceContext = useMemo(
    () => ({
      activeTab,
      layoutSourceMode,
      confirmedDesign,
      draftLayout: activeLayout,
      draftWiring: wiring,
      draftBundle,
      draftFont: font,
      openScadBuild: effectiveOpenScadBuild,
      confirmCurrentDesignAndBuildStl,
    }),
    [
      activeTab,
      layoutSourceMode,
      confirmedDesign,
      activeLayout,
      wiring,
      draftBundle,
      font,
      effectiveOpenScadBuild,
      confirmCurrentDesignAndBuildStl,
    ],
  );

  const handleApplyExistingLayout = useCallback(
    (nextLayout: LayoutSolution, maybeWiring?: WiringConfig) => {
      setExistingLayout(nextLayout);
      if (maybeWiring) {
        setWiring(maybeWiring);
      }
    },
    [],
  );

  const handleChangeExistingDraftState = useCallback(
    (patch: Partial<ExistingFaceDraftState>) => {
      setExistingDraftState((prev) => ({ ...prev, ...patch }));
    },
    [],
  );

  const handleChangeLuauEditorState = useCallback(
    (patch: Partial<LuauEditorDraftState>) => {
      setLuauEditorState((prev) => ({ ...prev, ...patch }));
    },
    [],
  );

  // Never duplicate WebGL canvases when user is already on full `Build 3D` or `Simulator` tab
  const isOnFull3DTab = activeTab === "simulator" || activeTab === "build_3d";
  const isSimulatorDockVisible = dockSimulator && !isOnFull3DTab;

  const render2DStencilBlueprintCard = () => (
    <section className="studio-card">
      <div className="card-header">
        <div>
          <span className="step-badge">2D Stencil &amp; Numbered LED Legend</span>
          <h2>
            {activeLayout.label} ({activeLayout.width}×{activeLayout.height})
          </h2>
        </div>
        <span className="metric-chip">
          {wiring.topology} • {wiring.axis} • {wiring.origin}
        </span>
      </div>

      <WiringDiagramSvg
        layout={activeLayout}
        wiringMap={draftWiringMap}
        highlightedWordId={hoveredWordId}
        activePhraseWordIds={activePhraseSet}
        showWiringOverlay={showWiringOverlay}
        onHoverWordId={setHoveredWordId}
      />

      <PhraseInspectorBar
        layout={activeLayout}
        wiringMap={draftWiringMap}
        hour24={inspectHour}
        minute5={inspectMin}
        overlayCustomWords={inspectCustomOverlay}
        highlightedWordId={hoveredWordId}
        onChangeTime={(h, m) => {
          setInspectHour(h);
          setInspectMin(m);
        }}
        onToggleOverlayCustomWords={setInspectCustomOverlay}
        onSelectWordId={setHoveredWordId}
      />
    </section>
  );

  return (
    <StudioRuntimeProvider workspace={workspaceContext}>
      <ClockConnectionProvider>
        <div className="studio-shell">
          {/* Top Header */}
          <header className="studio-topbar">
            <div className="brand-block">
              <h1>Generic Word Clock Studio</h1>
              <p>
                2D Layout &amp; LED Wiring • OpenSCAD 3D Face • Wi-Fi &amp;
                Birthday Configurator • Live 3D Simulator • USB-C &amp; Wi-Fi
                Updater
              </p>
            </div>

            <div className="topbar-badges">
              <span className="status-pill">
                {activeLayout.width}×{activeLayout.height} •{" "}
                {draftWiringMap.ledCount} LEDs • {activeLayout.label}
              </span>
              <span
                className={`status-pill ${
                  draftBundle.withinLimit64KiB ? "chip-ok" : "chip-danger"
                }`}
              >
                Bundle: {(draftBundle.totalBytes / 1024).toFixed(1)} / 64.0 KB
              </span>

              <button
                type="button"
                className={`btn-secondary btn-compact ${
                  dockSimulator ? "btn-active" : ""
                }`}
                onClick={() => setDockSimulator((v) => !v)}
                title="Pin a live side-by-side 3D Simulator column while editing layouts or settings"
              >
                📌 {dockSimulator ? "3D Simulator Docked" : "Dock 3D Simulator"}
              </button>

              <button
                type="button"
                className={`btn-secondary btn-compact ${
                  showConsoleDrawer ? "btn-active" : ""
                }`}
                onClick={() => setShowConsoleDrawer((v) => !v)}
                title="Open real-time physical clock (/ws/console & @WC_LOG) and simulator debug log drawer"
              >
                📟 {showConsoleDrawer ? "Hide Live Console" : "Live Console"}
              </button>
            </div>
          </header>

          {/* Single 5-Tab Studio Bar */}
          <nav
            className="studio-step-tabbar"
            role="tablist"
            aria-label="Word Clock Studio Tabs"
          >
            {STUDIO_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`studio-step-tab ${
                  activeTab === tab.id ? "studio-step-tab-active" : ""
                }`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span className="step-num-pill">{tab.step}</span>
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>

          {/* Active Workspace Area + Optional Side-by-Side Docked 3D Simulator */}
          <div
            className={`studio-workspace-layout ${
              isSimulatorDockVisible ? "studio-with-sim-dock" : ""
            }`}
          >
            <main className="studio-active-tab-pane">
              {/* === TAB 1: DESIGN LAYOUT === */}
              {activeTab === "design_layout" && (
                <div className="studio-two-col-grid">
                  <div className="studio-col">
                    {/* Layout Source Toggle: Solve from Word List vs Use / Import Existing Stencil Grid */}
                    <section className="studio-card design-source-mode-card">
                      <div className="design-source-mode-header">
                        <div>
                          <span className="step-badge">Layout Source</span>
                          <strong>
                            {layoutSourceMode === "solver"
                              ? "Solve a New 2D Layout from Word List"
                              : "Use or Import an Existing Stencil Grid"}
                          </strong>
                        </div>
                        <div
                          className="segmented-pill-toggle"
                          role="tablist"
                          aria-label="Layout Design Mode"
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={layoutSourceMode === "solver"}
                            className={`seg-pill-btn ${
                              layoutSourceMode === "solver"
                                ? "seg-pill-active"
                                : ""
                            }`}
                            onClick={() => setLayoutSourceMode("solver")}
                          >
                            Solve Layout from Word List
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={layoutSourceMode === "existing_grid"}
                            className={`seg-pill-btn ${
                              layoutSourceMode === "existing_grid"
                                ? "seg-pill-active"
                                : ""
                            }`}
                            onClick={() => setLayoutSourceMode("existing_grid")}
                          >
                            Use / Import Existing Stencil Grid
                          </button>
                        </div>
                      </div>
                    </section>

                    {layoutSourceMode === "solver" ? (
                      <LayoutSolverPanel
                        width={width}
                        height={height}
                        wordList={wordList}
                        sectionOrderRules={sectionOrderRules}
                        weights={weights}
                        candidates={solverBatch.candidates}
                        selectedIndex={safeSelectedIndex}
                        solveElapsedMs={solverBatch.elapsedMs}
                        solverError={solverBatch.errorMessage}
                        onChangeDimensions={(nextW, nextH) => {
                          setWidth(nextW);
                          setHeight(nextH);
                          setCandidateSelection({ mode: "prefer_preset" });
                        }}
                        onChangeWordList={(nextList) => {
                          setWordList(nextList);
                          setCandidateSelection({ mode: "prefer_preset" });
                        }}
                        onChangeSectionOrderRules={(nextRules) => {
                          setSectionOrderRules(nextRules);
                          setCandidateSelection({ mode: "prefer_preset" });
                        }}
                        onChangeWeights={(nextWeights) => {
                          setWeights(nextWeights);
                          setCandidateSelection({ mode: "prefer_preset" });
                        }}
                        onSelectCandidateIndex={(idx) =>
                          setCandidateSelection({ mode: "index", index: idx })
                        }
                        onShuffleSeed={() => {
                          setBaseSeed((prev) => (prev + 104729) >>> 0);
                          setCandidateSelection({ mode: "index", index: 0 });
                        }}
                      />
                    ) : (
                      <ExistingFacePanel
                        activeExistingLayout={existingLayout}
                        draftState={existingDraftState}
                        onChangeDraftState={handleChangeExistingDraftState}
                        onApplyExistingLayout={handleApplyExistingLayout}
                        onHighlightWordId={setHoveredWordId}
                      />
                    )}

                    <WiringSelectorPanel
                      wiring={wiring}
                      wiringMap={draftWiringMap}
                      showWiringOverlay={showWiringOverlay}
                      onChangeWiring={setWiring}
                      onToggleWiringOverlay={setShowWiringOverlay}
                    />
                  </div>

                  <div className="studio-col">
                    {render2DStencilBlueprintCard()}
                  </div>
                </div>
              )}

              {/* === TAB 2: BUILD 3D === */}
              {activeTab === "build_3d" && (
                <div className="studio-two-col-grid">
                  <div className="studio-col">
                    <OpenScadBuilderPanel
                      layout={activeLayout}
                      font={font}
                      buildState={workspaceContext.openScadBuild}
                      onChangeFont={setFont}
                      onConfirmAndBuildStl={confirmCurrentDesignAndBuildStl}
                    />

                    <LuauBundleExportPanel bundle={draftBundle} />
                  </div>

                  <div className="studio-col">
                    <UnifiedBuild3DPreview
                      draftLayout={activeLayout}
                      draftFont={font}
                      confirmedDesign={confirmedDesign}
                      buildState={workspaceContext.openScadBuild}
                    />
                  </div>
                </div>
              )}

              {/* === TAB 3: CONFIGURE === */}
              {activeTab === "configure" && (
                <div className="studio-col">
                  {renderSettingsConfiguratorPanel ? (
                    renderSettingsConfiguratorPanel(workspaceContext)
                  ) : (
                    <SettingsConfiguratorPanel
                      ctx={workspaceContext}
                      showClockPushButtons
                    />
                  )}
                  <HardwareShellConfigCard />
                </div>
              )}

              {/* === TAB 4: SIMULATOR === */}
              {activeTab === "simulator" && (
                <div className="studio-col">
                  {renderLiveSimulatorPanel ? (
                    renderLiveSimulatorPanel(workspaceContext)
                  ) : (
                    <LiveSimulatorPanel ctx={workspaceContext} />
                  )}
                </div>
              )}

              {/* === TAB 5: FLASH & DOWNLOAD === */}
              {activeTab === "flash_download" && (
                <div className="studio-col">
                  {renderProvisionerPanel ? (
                    renderProvisionerPanel(workspaceContext)
                  ) : (
                    <ProvisionerPanel ctx={workspaceContext} />
                  )}

                  <details className="studio-card advanced-luau-details">
                    <summary className="advanced-luau-summary">
                      Advanced: Inspect / Edit Generated Luau Scripts (
                      layout.luau, settings_schema.luau, clock.luau)
                    </summary>
                    <div style={{ marginTop: 14 }}>
                      <LuauLiveEditorPanel
                        ctx={workspaceContext}
                        editorState={luauEditorState}
                        onChangeEditorState={handleChangeLuauEditorState}
                      />
                    </div>
                  </details>
                </div>
              )}
            </main>

            {/* Optional Pinned Right-Column 3D Simulator Dock */}
            {isSimulatorDockVisible && (
              <aside className="studio-sim-dock-aside">
                <LiveSimulatorPanel
                  ctx={workspaceContext}
                  compactDock
                  onUndock={() => setDockSimulator(false)}
                />
              </aside>
            )}
          </div>

          {/* Collapsible Live Console Drawer */}
          {showConsoleDrawer && (
            <div className="studio-console-drawer-wrap">
              <LiveConsolePanel
                isDrawer
                onCloseDrawer={() => setShowConsoleDrawer(false)}
              />
            </div>
          )}
        </div>
      </ClockConnectionProvider>
    </StudioRuntimeProvider>
  );
}

export default App;
