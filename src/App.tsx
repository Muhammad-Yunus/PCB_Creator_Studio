import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Boxes, Code2, Cpu, LayoutGrid, Loader2, RefreshCw } from 'lucide-react';
import { compileDslToIR, serializeIRToDsl } from '../shared/dslCompiler.ts';
import { generateKiCadArtifacts } from '../shared/kicadExporter.ts';
import { solvePcbFromIR } from '../shared/pcbSolver.ts';
import type {
  BackendCapabilities,
  BottomPanelTab,
  BusType,
  EdgePosition,
  LeftPaneTab,
  ModuleLibraryDef,
  ProjectFullState,
  ProjectSummary,
  RightPaneTab,
  TopViewMode,
} from '../shared/types.ts';
import { edaApi } from './api/client.ts';
import { TopNavBar } from './components/TopNavBar.tsx';
import { BlockDesignCanvas } from './components/BlockDesignCanvas.tsx';
import { DeclarativeCodeEditor } from './components/DeclarativeCodeEditor.tsx';
import { SchematicViewer } from './components/SchematicViewer.tsx';
import { LivePcbViewer } from './components/LivePcbViewer.tsx';
import { PinPlannerView } from './components/PinPlannerView.tsx';
import { BottomConsole } from './components/BottomConsole.tsx';
import { ExportModal } from './components/ExportModal.tsx';
import { NewProjectModal } from './components/NewProjectModal.tsx';

export default function App() {
  const [capabilities, setCapabilities] = useState<BackendCapabilities | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeState, setActiveState] = useState<ProjectFullState | null>(null);
  const [draftDsl, setDraftDsl] = useState<string>('');
  const [bootError, setBootError] = useState<string>('');
  const [apiBanner, setApiBanner] = useState<string>('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isBuilding, setIsBuilding] = useState(false);

  const [viewMode, setViewMode] = useState<TopViewMode>('design');
  const [leftTab, setLeftTab] = useState<LeftPaneTab>('block');
  const [rightTab, setRightTab] = useState<RightPaneTab>('schematic');
  const [codeExpanded, setCodeExpanded] = useState(false);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [highlightedBus, setHighlightedBus] = useState<BusType | null>(null);
  const [bottomTab, setBottomTab] = useState<BottomPanelTab>('terminal');
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [statusLine, setStatusLine] = useState('Connecting to Express + SQLite backend…');
  const [optimizerFeedback, setOptimizerFeedback] = useState(
    'Enter a placement, clearance, or module command to update DSL on disk.'
  );

  const [splitPct, setSplitPct] = useState(50);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const resizingRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyLoadedState = useCallback((state: ProjectFullState) => {
    setActiveState(state);
    setDraftDsl(state.dslCode);
    setProjects((prev) => {
      const exists = prev.some((p) => p.slug === state.project.slug);
      if (!exists) return [state.project, ...prev];
      return prev.map((p) => (p.slug === state.project.slug ? state.project : p));
    });
  }, []);

  const boot = useCallback(async () => {
    setIsLoading(true);
    setBootError('');
    try {
      const [health, list] = await Promise.all([edaApi.health(), edaApi.listProjects()]);
      setCapabilities(health.capabilities);
      setProjects(list.projects);
      if (list.projects.length === 0) {
        throw new Error('No project folders found in backend database.');
      }
      const first = await edaApi.getProject(list.projects[0].slug);
      applyLoadedState(first);
      setStatusLine(`Loaded projects/${first.project.slug}/`);
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'Unable to reach Express backend.');
    } finally {
      setIsLoading(false);
    }
  }, [applyLoadedState]);

  useEffect(() => {
    void boot();
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [boot]);

  // Live instant client-side IR compilation from the current draft DSL
  // while debounced PUT /api/projects/:slug/dsl persists to disk & SQLite
  const compiled = useMemo(() => {
    if (!activeState) return null;
    return compileDslToIR(
      draftDsl,
      activeState.project.slug,
      activeState.project.targetMcu,
      activeState.pinLocks
    );
  }, [draftDsl, activeState]);

  const pcbLayout = useMemo(() => {
    if (!compiled) return null;
    return solvePcbFromIR(compiled);
  }, [compiled]);

  const kicadArtifacts = useMemo(() => {
    if (!compiled || !pcbLayout) return null;
    return generateKiCadArtifacts(compiled, pcbLayout);
  }, [compiled, pcbLayout]);

  const persistDslImmediate = async (slug: string, code: string, note?: string, targetMcu?: string) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setIsSaving(true);
    setApiBanner('');
    try {
      const fresh = await edaApi.saveDsl(slug, code, targetMcu, note);
      applyLoadedState(fresh);
      if (note) setStatusLine(note);
    } catch (err) {
      setApiBanner(err instanceof Error ? err.message : 'Failed to save DSL to server disk.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDslEdit = (nextCode: string) => {
    setDraftDsl(nextCode);
    if (!activeState) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    const slug = activeState.project.slug;
    saveTimerRef.current = setTimeout(() => {
      void persistDslImmediate(slug, nextCode);
    }, 450);
  };

  const handleSelectProject = async (slug: string) => {
    setApiBanner('');
    setSelectedBlockId(null);
    setHighlightedBus(null);
    try {
      const fresh = await edaApi.getProject(slug);
      applyLoadedState(fresh);
      setStatusLine(`Opened projects/${slug}/`);
    } catch (err) {
      setApiBanner(err instanceof Error ? err.message : 'Failed to open project.');
    }
  };

  const handleCreateProject = async (payload: {
    slug: string;
    name: string;
    description: string;
    template: 'industrial' | 'gateway' | 'blank';
  }) => {
    const created = await edaApi.createProject(payload);
    const list = await edaApi.listProjects();
    setProjects(list.projects);
    applyLoadedState(created);
    setSelectedBlockId(null);
    setHighlightedBus(null);
    setStatusLine(`Created folder projects/${created.project.slug}/`);
  };

  const handleDeleteProject = async (slug: string) => {
    setApiBanner('');
    try {
      const res = await edaApi.deleteProject(slug);
      setProjects(res.projects);
      if (res.projects.length > 0 && activeState?.project.slug === slug) {
        const next = await edaApi.getProject(res.projects[0].slug);
        applyLoadedState(next);
        setStatusLine(`Deleted projects/${slug}/`);
      }
    } catch (err) {
      setApiBanner(err instanceof Error ? err.message : 'Failed to delete project.');
    }
  };

  const handleMoveBlockCommit = (id: string, x: number, y: number) => {
    if (!activeState || !compiled) return;
    const nextCompiled = {
      ...compiled,
      modules: compiled.modules.map((m) => (m.id === id ? { ...m, x, y } : m)),
    };
    const nextDsl = serializeIRToDsl(nextCompiled);
    setDraftDsl(nextDsl);
    void persistDslImmediate(
      activeState.project.slug,
      nextDsl,
      `Moved ${id} to canvas (${x}, ${y})`
    );
  };

  const handleAddModule = (def: ModuleLibraryDef) => {
    if (!activeState || !compiled) return;
    let name = def.defaultDslName;
    let suffix = 2;
    while (compiled.modules.some((m) => m.dslName === name)) {
      name = `${def.defaultDslName}_${suffix++}`;
    }
    const idx = compiled.modules.length;
    const nextX = idx % 2 === 0 ? 48 : 416;
    const nextY = Math.min(480, 48 + Math.floor(idx / 2) * 160);

    const nextModules = [
      ...compiled.modules,
      {
        id: name,
        dslName: name,
        typeKey: def.typeKey,
        x: nextX,
        y: nextY,
        tags: [...def.defaultTags],
        edgePosition: def.defaultEdge,
        isolationGapMm: def.defaultIsolationGapMm,
        enabled: true,
        def,
      },
    ];
    const nextAliases = [...compiled.busAliases];
    const mcu = compiled.modules.find((m) => m.typeKey === 'stm32f103.BluePillCore');
    if (mcu) {
      if (def.typeKey === 'bme280.EnvSensor') nextAliases.push({ alias: 'i2c->i2c1', from: `${name}.i2c`, to: `${mcu.dslName}.i2c1` });
      if (def.typeKey === 'tja1050.CanTransceiver') nextAliases.push({ alias: 'can_bus->can1', from: `${name}.can_bus`, to: `${mcu.dslName}.can1` });
      if (def.typeKey === 'debug.SwdHeader') nextAliases.push({ alias: 'port->swd', from: `${name}.port`, to: `${mcu.dslName}.swd` });
      if (def.typeKey === 'w5500.EthernetModule') nextAliases.push({ alias: 'spi_bus->spi1', from: `${name}.spi_bus`, to: `${mcu.dslName}.spi1` });
      if (def.typeKey === 'max485.Transceiver') nextAliases.push({ alias: 'uart->usart2', from: `${name}.uart`, to: `${mcu.dslName}.usart2` });
      if (def.typeKey === 'relay_4ch.QuadRelayModule') nextAliases.push({ alias: 'inputs->gpio_b[0..3]', from: `${name}.inputs`, to: `${mcu.dslName}.gpio_b[0..3]` });
    }
    const nextDsl = serializeIRToDsl({ ...compiled, modules: nextModules, busAliases: nextAliases });
    setDraftDsl(nextDsl);
    setSelectedBlockId(name);
    void persistDslImmediate(
      activeState.project.slug,
      nextDsl,
      `Added ${def.title} (${name}) to ${activeState.project.slug}.py`
    );
  };

  const handleRemoveModule = (id: string) => {
    if (!activeState || !compiled) return;
    const nextModules = compiled.modules.filter((m) => m.id !== id);
    const nextAliases = compiled.busAliases.filter(
      (a) => !a.from.startsWith(`${id}.`) && !a.to.startsWith(`${id}.`)
    );
    const nextConnections = compiled.connections.filter(
      (c) => c.fromModule !== id && c.toModule !== id
    );
    const nextDsl = serializeIRToDsl({
      ...compiled,
      modules: nextModules,
      busAliases: nextAliases,
      connections: nextConnections,
    });
    setDraftDsl(nextDsl);
    setSelectedBlockId(null);
    void persistDslImmediate(
      activeState.project.slug,
      nextDsl,
      `Removed module "${id}" from ${activeState.project.slug}.py`
    );
  };

  const handleToggleConnectionBus = (fromMod: string, toMod: string, bus: BusType) => {
    if (!activeState || !compiled) return;
    if (bus === 'power' || bus === 'gnd') {
      setStatusLine('Power/GND rails are automatically derived from PowerSupply_24V_3V3.');
      return;
    }
    const nextAliases = compiled.busAliases.filter(
      (a) => !(a.from.startsWith(`${fromMod}.`) && a.to.startsWith(`${toMod}.`))
    );
    const nextConnections = compiled.connections.filter(
      (c) => !(c.fromModule === fromMod && c.toModule === toMod && c.bus === bus)
    );
    const nextDsl = serializeIRToDsl({
      ...compiled,
      busAliases: nextAliases,
      connections: nextConnections,
    });
    setDraftDsl(nextDsl);
    void persistDslImmediate(
      activeState.project.slug,
      nextDsl,
      `Disconnected ${bus.toUpperCase()} between ${fromMod} and ${toMod}`
    );
  };

  const handleUpdateModuleConstraint = (
    moduleId: string,
    patch: { edgePosition?: EdgePosition; isolationGapMm?: number; hseMaxDistanceMm?: number }
  ) => {
    if (!activeState || !compiled) return;
    const nextBoard = { ...compiled.board };
    if (patch.hseMaxDistanceMm !== undefined) nextBoard.hseMaxDistanceMm = patch.hseMaxDistanceMm;
    if (patch.isolationGapMm !== undefined) nextBoard.isolationGapMm = patch.isolationGapMm;

    const nextModules = compiled.modules.map((m) => {
      if (m.id !== moduleId) return m;
      const updated = { ...m };
      if (patch.edgePosition) {
        updated.edgePosition = patch.edgePosition;
        if (m.typeKey === 'w5500.EthernetModule') nextBoard.rj45Edge = patch.edgePosition;
        if (m.typeKey === 'max485.Transceiver') nextBoard.rs485Edge = patch.edgePosition;
      }
      if (patch.isolationGapMm !== undefined) updated.isolationGapMm = patch.isolationGapMm;
      return updated;
    });

    const nextDsl = serializeIRToDsl({ ...compiled, board: nextBoard, modules: nextModules });
    setDraftDsl(nextDsl);
    void persistDslImmediate(
      activeState.project.slug,
      nextDsl,
      `Updated constraint on ${moduleId}`
    );
  };

  const handleApplyOptimizer = async (prompt: string) => {
    if (!activeState) return { summary: 'No active project.', matched: false };
    try {
      // Ensure latest unsaved draft DSL is saved before server optimizer runs
      if (draftDsl !== activeState.dslCode) {
        await edaApi.saveDsl(activeState.project.slug, draftDsl);
      }
      const res = await edaApi.optimize(activeState.project.slug, prompt);
      applyLoadedState(res.state);
      setOptimizerFeedback(res.summary);
      if (res.matched) {
        setRightTab('pcb');
        setStatusLine(`Optimizer updated ${activeState.project.slug}.py`);
      }
      return { summary: res.summary, matched: res.matched };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Optimizer request failed.';
      setApiBanner(msg);
      return { summary: msg, matched: false };
    }
  };

  const handleGenerateCode = () => {
    if (!activeState || !compiled) return;
    const canonical = serializeIRToDsl(compiled);
    setDraftDsl(canonical);
    setViewMode('design');
    setLeftTab('code');
    void persistDslImmediate(
      activeState.project.slug,
      canonical,
      `Synced ${activeState.project.slug}.py from canvas IR`
    );
  };

  const handleBuildPcb = async () => {
    if (!activeState || isBuilding) return;
    setIsBuilding(true);
    setApiBanner('');
    setBottomCollapsed(false);
    setBottomTab('terminal');
    setViewMode('design');
    setRightTab('pcb');
    setStatusLine('Running 4-stage compile, router & writing KiCad artifacts…');
    try {
      if (draftDsl !== activeState.dslCode) {
        await edaApi.saveDsl(activeState.project.slug, draftDsl);
      }
      const built = await edaApi.buildProject(activeState.project.slug);
      applyLoadedState(built);
      const errCount = built.pcbLayout.metrics.drcErrors + built.pcbLayout.metrics.ercErrors + built.pcbLayout.metrics.dslErrors;
      setStatusLine(
        errCount > 0
          ? `Build finished with ${errCount} error(s) — saved to projects/${built.project.slug}/build/`
          : `Build PASSED — wrote projects/${built.project.slug}/build/*`
      );
    } catch (err) {
      setApiBanner(err instanceof Error ? err.message : 'Build failed.');
      setStatusLine('Build failed');
    } finally {
      setIsBuilding(false);
    }
  };

  const handleTogglePinLock = async (pinNum: number, nextLocked: boolean) => {
    if (!activeState) return;
    try {
      const updated = await edaApi.setPinLock(activeState.project.slug, pinNum, nextLocked);
      applyLoadedState(updated);
    } catch (err) {
      setApiBanner(err instanceof Error ? err.message : 'Failed to persist pin lock.');
    }
  };

  const handleChangeViewMode = (mode: TopViewMode) => {
    setViewMode(mode);
    if (mode === 'code') {
      setLeftTab('code');
      setCodeExpanded(false);
    } else if (mode === 'design') {
      setLeftTab('block');
      setCodeExpanded(false);
    }
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizingRef.current = true;
    const onMove = (me: MouseEvent) => {
      if (!resizingRef.current || !workspaceRef.current) return;
      const rect = workspaceRef.current.getBoundingClientRect();
      setSplitPct(Math.max(28, Math.min(72, ((me.clientX - rect.left) / rect.width) * 100)));
    };
    const onUp = () => {
      resizingRef.current = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  if (isLoading) {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center gap-3 bg-white text-slate-700">
        <Loader2 className="w-6 h-6 animate-spin text-slate-800" />
        <span className="text-[13px] font-medium">Loading SQLite projects & IR compiler…</span>
      </div>
    );
  }

  if (bootError || !activeState || !compiled || !pcbLayout || !kicadArtifacts) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md w-full bg-white border border-slate-300 p-6 space-y-3 shadow-sm">
          <div className="flex items-center gap-2 text-red-700 font-semibold text-[14px]">
            <AlertCircle className="w-5 h-5" />
            <span>Backend Connection Error</span>
          </div>
          <p className="text-[12.5px] text-slate-600">{bootError || 'Workspace state could not be loaded.'}</p>
          <button
            type="button"
            onClick={() => void boot()}
            className="h-8 px-3 bg-slate-900 hover:bg-slate-800 text-white text-[12px] font-medium flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry Connection</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-white text-slate-900">
      <TopNavBar
        projects={projects}
        activeSlug={activeState.project.slug}
        onSelectProject={(slug) => void handleSelectProject(slug)}
        onOpenNewProject={() => setNewProjectOpen(true)}
        onDeleteProject={(slug) => void handleDeleteProject(slug)}
        targetMcu={activeState.project.targetMcu}
        onSelectTarget={(t) => {
          void persistDslImmediate(
            activeState.project.slug,
            draftDsl,
            `Updated target MCU to ${t}`,
            t
          );
        }}
        viewMode={viewMode}
        onChangeViewMode={handleChangeViewMode}
        onGenerateCode={handleGenerateCode}
        onBuildPcb={() => void handleBuildPcb()}
        isBuilding={isBuilding}
        isSaving={isSaving}
        onOpenExport={() => setExportOpen(true)}
      />

      {apiBanner && (
        <div className="px-3 py-1.5 bg-red-50 border-b border-red-200 text-red-800 text-[12px] flex items-center justify-between gap-2 shrink-0">
          <span>{apiBanner}</span>
          <button
            type="button"
            onClick={() => setApiBanner('')}
            className="text-red-700 font-semibold hover:underline"
          >
            Dismiss
          </button>
        </div>
      )}

      <main className="flex-1 min-h-0 flex overflow-hidden">
        {viewMode === 'pin_planner' ? (
          <PinPlannerView
            pins={compiled.pinAssignments}
            targetMcu={activeState.project.targetMcu}
            onTogglePinLock={(pin, locked) => void handleTogglePinLock(pin, locked)}
          />
        ) : (
          <div ref={workspaceRef} className="flex-1 min-w-0 flex overflow-hidden relative">
            {/* LEFT PANE */}
            <section
              className="flex flex-col min-w-0 h-full overflow-hidden border-r border-slate-200 bg-white"
              style={{ width: codeExpanded ? '100%' : `${splitPct}%` }}
            >
              <div className="h-10 shrink-0 px-3 bg-white border-b border-slate-200 flex items-center justify-between select-none">
                <div className="flex items-center h-full gap-1">
                  <button
                    type="button"
                    onClick={() => setLeftTab('block')}
                    className={`h-full px-3 flex items-center gap-1.5 text-[12px] font-semibold border-b-2 whitespace-nowrap shrink-0 ${
                      leftTab === 'block' ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Boxes className="w-3.5 h-3.5" />
                    <span>Block Design</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setLeftTab('code')}
                    className={`h-full px-3 flex items-center gap-1.5 text-[12px] font-semibold border-b-2 whitespace-nowrap shrink-0 ${
                      leftTab === 'code' ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>Declarative Code</span>
                  </button>
                </div>

                <span className="text-[11px] font-mono text-slate-400 hidden sm:inline truncate">
                  projects/{activeState.project.slug}/{activeState.project.slug}.py
                </span>
              </div>

              <div className="flex-1 min-h-0 overflow-hidden">
                {leftTab === 'block' ? (
                  <BlockDesignCanvas
                    compiled={compiled}
                    selectedBlockId={selectedBlockId}
                    highlightedBus={highlightedBus}
                    onSelectBlock={setSelectedBlockId}
                    onMoveBlockCommit={handleMoveBlockCommit}
                    onAddModule={handleAddModule}
                    onRemoveModule={handleRemoveModule}
                    onToggleConnectionBus={handleToggleConnectionBus}
                    onHighlightBus={setHighlightedBus}
                    onUpdateModuleConstraint={handleUpdateModuleConstraint}
                  />
                ) : (
                  <DeclarativeCodeEditor
                    code={draftDsl}
                    filename={`${activeState.project.slug}.py`}
                    onChangeCode={handleDslEdit}
                    onApplyOptimizer={handleApplyOptimizer}
                    onResetCode={handleGenerateCode}
                    expanded={codeExpanded}
                    onToggleExpand={() => setCodeExpanded((v) => !v)}
                    optimizerFeedback={optimizerFeedback}
                  />
                )}
              </div>
            </section>

            {!codeExpanded && (
              <div
                onMouseDown={startResize}
                className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-blue-400/60 transition-colors -ml-0.5 z-20"
                title="Drag to resize panes"
              />
            )}

            {/* RIGHT PANE */}
            {!codeExpanded && (
              <section className="flex-1 min-w-0 flex flex-col h-full overflow-hidden bg-white">
                <div className="h-10 shrink-0 px-3 bg-white border-b border-slate-200 flex items-center justify-between select-none">
                  <div className="flex items-center h-full gap-1">
                    <button
                      type="button"
                      onClick={() => setRightTab('schematic')}
                      className={`h-full px-3 flex items-center gap-1.5 text-[12px] font-semibold border-b-2 whitespace-nowrap shrink-0 ${
                        rightTab === 'schematic' ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <LayoutGrid className="w-3.5 h-3.5" />
                      <span>Schematic</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRightTab('pcb')}
                      className={`h-full px-3 flex items-center gap-1.5 text-[12px] font-semibold border-b-2 whitespace-nowrap shrink-0 ${
                        rightTab === 'pcb' ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      <span>KiCad PCB</span>
                    </button>
                  </div>

                  {highlightedBus && (
                    <button
                      type="button"
                      onClick={() => setHighlightedBus(null)}
                      className="text-[11px] font-mono text-blue-700 hover:underline whitespace-nowrap"
                    >
                      Net Probe: {highlightedBus.toUpperCase()} ×
                    </button>
                  )}
                </div>

                <div className="flex-1 min-h-0 overflow-hidden">
                  {rightTab === 'schematic' ? (
                    <SchematicViewer
                      projectSlug={activeState.project.slug}
                      schContent={kicadArtifacts.schContent}
                      nativeSvgAvailable={Boolean(capabilities?.kicadCli)}
                      renderVersion={activeState.buildRuns[0]?.id ?? activeState.project.updatedAt}
                      onOpenExport={() => setExportOpen(true)}
                    />
                  ) : (
                    <LivePcbViewer
                      projectSlug={activeState.project.slug}
                      pcbContent={kicadArtifacts.pcbContent}
                      nativeSvgAvailable={Boolean(capabilities?.kicadCli)}
                      renderVersion={activeState.buildRuns[0]?.id ?? activeState.project.updatedAt}
                      onOpenExport={() => setExportOpen(true)}
                    />
                  )}
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      <BottomConsole
        projectSlug={activeState.project.slug}
        activeTab={bottomTab}
        onChangeTab={setBottomTab}
        collapsed={bottomCollapsed}
        onToggleCollapse={() => setBottomCollapsed((v) => !v)}
        logs={activeState.logs}
        layout={pcbLayout}
        files={activeState.files}
        capabilities={capabilities}
        statusLine={statusLine}
      />

      {exportOpen && (
        <ExportModal
          projectSlug={activeState.project.slug}
          files={activeState.files}
          onClose={() => setExportOpen(false)}
          onExported={(msg) => setStatusLine(msg)}
        />
      )}

      {newProjectOpen && (
        <NewProjectModal
          onClose={() => setNewProjectOpen(false)}
          onCreate={handleCreateProject}
        />
      )}
    </div>
  );
}
