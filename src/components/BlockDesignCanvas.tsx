import React, { useRef, useState } from 'react';
import {
  Activity,
  GitBranch,
  MousePointer2,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { EXTRA_LIBRARY_ITEMS } from '../../shared/componentLibrary.ts';
import { routeBlockDesignWires } from '../../shared/canvasRouter.ts';
import type {
  BusType,
  CanvasTool,
  CompiledIR,
  EdgePosition,
  ModuleCategory,
  ModuleLibraryDef,
} from '../../shared/types.ts';

interface BlockDesignCanvasProps {
  compiled: CompiledIR;
  selectedBlockId: string | null;
  highlightedBus: BusType | null;
  onSelectBlock: (id: string | null) => void;
  onMoveBlockCommit: (id: string, x: number, y: number) => void;
  onAddModule: (def: ModuleLibraryDef) => void;
  onRemoveModule: (id: string) => void;
  onToggleConnectionBus: (fromMod: string, toMod: string, bus: BusType) => void;
  onConnectPorts?: (fromMod: string, fromPort: string, toMod: string, toPort: string) => void;
  onQuickWireModule?: (moduleId: string) => void;
  onHighlightBus: (bus: BusType | null) => void;
  onUpdateModuleConstraint: (
    moduleId: string,
    patch: { edgePosition?: EdgePosition; isolationGapMm?: number; hseMaxDistanceMm?: number }
  ) => void;
}

const CATEGORY_STYLE: Record<
  ModuleCategory,
  { headerBg: string; border: string; titleColor: string }
> = {
  core: { headerBg: '#DBEAFE', border: '#2563EB', titleColor: '#1E3A8A' },
  comms: { headerBg: '#D1FAE5', border: '#059669', titleColor: '#065F46' },
  transceiver: { headerBg: '#FEF3C7', border: '#D97706', titleColor: '#92400E' },
  relay: { headerBg: '#EDE9FE', border: '#7C3AED', titleColor: '#5B21B6' },
  power: { headerBg: '#DCFCE7', border: '#16A34A', titleColor: '#166534' },
  sensor: { headerBg: '#E0F2FE', border: '#0284C7', titleColor: '#075985' },
  debug: { headerBg: '#F1F5F9', border: '#475569', titleColor: '#1E293B' },
};

const BUS_COLOR: Record<BusType, string> = {
  spi: '#2563EB',
  uart: '#059669',
  relay: '#7C3AED',
  power: '#DC2626',
  gnd: '#1E293B',
  clock: '#475569',
  usb: '#0284C7',
  i2c: '#0284C7',
  can: '#B45309',
  swd: '#475569',
};

const snap16 = (val: number) => Math.round(val / 16) * 16;

function renderSymbol(typeKey: string) {
  if (typeKey === 'stm32f103.BluePillCore') {
    return (
      <g>
        <g transform="translate(56, 152)">
          <rect x="0" y="0" width="20" height="16" fill="#F1F5F9" stroke="#334155" strokeWidth="1.2" />
          <line x1="5" y1="3" x2="5" y2="13" stroke="#334155" strokeWidth="1.2" />
          <line x1="15" y1="3" x2="15" y2="13" stroke="#334155" strokeWidth="1.2" />
          <rect x="7.5" y="4" width="5" height="8" fill="none" stroke="#2563EB" strokeWidth="1.2" />
          <line x1="20" y1="5" x2="32" y2="5" stroke="#475569" strokeWidth="1" />
          <line x1="20" y1="11" x2="32" y2="11" stroke="#475569" strokeWidth="1" />
          <text x="10" y="26" fontSize="8" textAnchor="middle" fill="#334155" fontFamily="JetBrains Mono, monospace">8MHz</text>
        </g>
        <g transform="translate(88, 136)">
          {[8, 16, 24, 32, 40].map((p) => (
            <React.Fragment key={p}>
              <line x1={p} y1="-6" x2={p} y2="0" stroke="#475569" strokeWidth="1.3" />
              <line x1={p} y1="48" x2={p} y2="54" stroke="#475569" strokeWidth="1.3" />
              <line x1="-6" y1={p} x2="0" y2={p} stroke="#475569" strokeWidth="1.3" />
              <line x1="48" y1={p} x2="54" y2={p} stroke="#475569" strokeWidth="1.3" />
            </React.Fragment>
          ))}
          <rect x="0" y="0" width="48" height="48" fill="#64748B" stroke="#1E293B" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="2" fill="#E2E8F0" />
          <text x="24" y="27" fontSize="7" textAnchor="middle" fill="#FFFFFF" fontWeight="600" fontFamily="JetBrains Mono, monospace">LQFP48</text>
        </g>
      </g>
    );
  }
  if (typeKey === 'w5500.EthernetModule') {
    return (
      <g transform="translate(56, 52)">
        <path d="M12 10c4 0 4 6 0 6s4 6 0 6 4 6 0 6 M12 28c4 0 4 6 0 6s4 6 0 6 4 6 0 6" fill="none" stroke="#0F766E" strokeWidth="1.2" />
        <line x1="20" y1="6" x2="20" y2="52" stroke="#059669" strokeWidth="1.2" />
        <line x1="24" y1="6" x2="24" y2="52" stroke="#059669" strokeWidth="1.2" />
        <path d="M32 10c-4 0 -4 6 0 6s-4 6 0 6 -4 6 0 6 M32 28c-4 0 -4 6 0 6s-4 6 0 6 -4 6 0 6" fill="none" stroke="#0F766E" strokeWidth="1.2" />
        <g transform="translate(52, 4)">
          <rect x="0" y="0" width="54" height="50" fill="#E2E8F0" stroke="#334155" strokeWidth="1.4" />
          <path d="M10 10h34v24h-8v8h-18v-8h-8z" fill="#64748B" stroke="#1E293B" strokeWidth="1.2" />
          {[16, 22, 28, 34].map((tx) => <line key={tx} x1={tx} y1="10" x2={tx} y2="18" stroke="#FBBF24" strokeWidth="1.5" />)}
        </g>
      </g>
    );
  }
  if (typeKey === 'max485.Transceiver') {
    return (
      <g transform="translate(52, 42)">
        <polygon points="20,10 62,34 20,58" fill="#FEF3C7" stroke="#B45309" strokeWidth="1.5" />
        <circle cx="42" cy="22" r="2.5" fill="#FEF3C7" stroke="#B45309" strokeWidth="1.2" />
        <g transform="translate(90, 12)">
          <rect x="0" y="0" width="22" height="54" fill="#BBF7D0" stroke="#15803D" strokeWidth="1.3" />
          {[10, 27, 44].map((cy) => (
            <circle key={cy} cx="11" cy={cy} r="5.5" fill="#DCFCE7" stroke="#166534" strokeWidth="1.1" />
          ))}
        </g>
      </g>
    );
  }
  if (typeKey === 'relay_4ch.QuadRelayModule') {
    return (
      <g transform="translate(48, 44)">
        <polygon points="6,16 18,16 12,28" fill="#EDE9FE" stroke="#6D28D9" strokeWidth="1.2" />
        <line x1="6" y1="28" x2="18" y2="28" stroke="#6D28D9" strokeWidth="1.2" />
        <line x1="30" y1="10" x2="30" y2="38" stroke="#5B21B6" strokeWidth="1.6" />
        <line x1="48" y1="0" x2="48" y2="62" stroke="#7C3AED" strokeWidth="1" strokeDasharray="3 3" />
        <path d="M58 8c6 0 6 8 0 8s6 8 0 8 6 8 0 8 6 8 0 8" fill="none" stroke="#4C1D95" strokeWidth="1.3" />
        <line x1="76" y1="8" x2="90" y2="8" stroke="#334155" strokeWidth="1.3" />
        <line x1="76" y1="26" x2="90" y2="26" stroke="#334155" strokeWidth="1.3" />
        <line x1="76" y1="8" x2="68" y2="22" stroke="#334155" strokeWidth="1.3" />
      </g>
    );
  }
  if (typeKey === 'PowerSupply_24V_3V3') {
    return (
      <g transform="translate(22, 48)">
        <circle cx="14" cy="20" r="10" fill="#F1F5F9" stroke="#334155" strokeWidth="1.4" />
        <circle cx="14" cy="20" r="3" fill="#334155" />
        <path d="M36 20c0-7 8-7 8 0 0-7 8-7 8 0 0-7 8-7 8 0" fill="none" stroke="#15803D" strokeWidth="1.4" />
        <rect x="68" y="8" width="28" height="24" fill="#DCFCE7" stroke="#15803D" strokeWidth="1.2" />
        <text x="82" y="23" textAnchor="middle" fontSize="7" fill="#166534" fontFamily="JetBrains Mono, monospace">LDO</text>
      </g>
    );
  }
  return (
    <g transform="translate(70, 48)">
      <rect x="0" y="0" width="46" height="36" fill="#F8FAFC" stroke="#475569" strokeWidth="1.2" />
      <text x="23" y="21" textAnchor="middle" fontSize="7.5" fill="#334155" fontFamily="JetBrains Mono, monospace">
        {typeKey.split('.')[0].toUpperCase()}
      </text>
    </g>
  );
}

export const BlockDesignCanvas: React.FC<BlockDesignCanvasProps> = ({
  compiled,
  selectedBlockId,
  highlightedBus,
  onSelectBlock,
  onMoveBlockCommit,
  onAddModule,
  onRemoveModule,
  onToggleConnectionBus,
  onConnectPorts,
  onQuickWireModule,
  onHighlightBus,
  onUpdateModuleConstraint,
}) => {
  const [tool, setTool] = useState<CanvasTool>('select');
  const [zoom, setZoom] = useState(100);
  const [searchQuery, setSearchQuery] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [pendingWire, setPendingWire] = useState<{
    modId: string;
    portId: string;
    bus: BusType;
    x: number;
    y: number;
  } | null>(null);
  const [cursorSvg, setCursorSvg] = useState<{ x: number; y: number } | null>(null);
  const [dragPos, setDragPos] = useState<{ id: string; x: number; y: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragOriginRef = useRef<{
    id: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  React.useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setPendingWire(null);
        setCursorSvg(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const modules = compiled.modules.map((m) =>
    dragPos && dragPos.id === m.id ? { ...m, x: dragPos.x, y: dragPos.y } : m
  );
  const selectedMod = modules.find((m) => m.id === selectedBlockId) ?? null;

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (pendingWire && svgRef.current) {
      const pt = svgRef.current.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const ctm = svgRef.current.getScreenCTM();
      if (ctm) {
        const local = pt.matrixTransform(ctm.inverse());
        setCursorSvg({ x: snap16(local.x), y: snap16(local.y) });
      }
    }
    const o = dragOriginRef.current;
    if (!o) return;
    const scale = zoom / 100;
    const nx = snap16(Math.max(16, Math.min(720, o.origX + (e.clientX - o.startClientX) / scale)));
    const ny = snap16(Math.max(16, Math.min(560, o.origY + (e.clientY - o.startClientY) / scale)));
    setDragPos({ id: o.id, x: nx, y: ny });
  };

  const handlePointerUp = () => {
    if (dragOriginRef.current && dragPos) {
      const changed =
        dragPos.x !== dragOriginRef.current.origX || dragPos.y !== dragOriginRef.current.origY;
      if (changed) {
        onMoveBlockCommit(dragPos.id, dragPos.x, dragPos.y);
      }
    }
    dragOriginRef.current = null;
    setDragPos(null);
  };

  const getPortInfo = (modId: string, portId: string) => {
    const mod = modules.find((m) => m.id === modId);
    if (!mod) return { x: 0, y: 0, side: 'right' as const };
    const p = mod.def.ports.find((pt) => pt.id === portId);
    if (!p) return { x: mod.x + mod.def.canvasWidth, y: mod.y + 48, side: 'right' as const };
    return {
      x: p.side === 'left' ? mod.x : mod.x + mod.def.canvasWidth,
      y: mod.y + p.offsetY,
      side: p.side,
    };
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();

  // Deduplicate visual wires per (fromModule, fromPort, toModule, toPort)
  const visibleConnections = compiled.connections.filter(
    (c, idx, arr) =>
      arr.findIndex(
        (x) =>
          x.fromModule === c.fromModule &&
          x.fromPort === c.fromPort &&
          x.toModule === c.toModule &&
          x.toPort === c.toPort
      ) === idx
  );

  // Route every wire strictly around all module block bounding boxes on the 16px grid
  const obstacles = modules.map((m) => ({
    id: m.id,
    x: m.x,
    y: m.y,
    width: m.def.canvasWidth,
    height: m.def.canvasHeight,
  }));

  const wireInputs = visibleConnections.map((conn) => {
    const a = getPortInfo(conn.fromModule, conn.fromPort);
    const b = getPortInfo(conn.toModule, conn.toPort);
    return {
      id: conn.id,
      netName: conn.netName,
      bus: conn.bus,
      fromModule: conn.fromModule,
      fromSide: a.side,
      fromPort: conn.fromPort,
      ax: a.x,
      ay: a.y,
      toModule: conn.toModule,
      toSide: b.side,
      toPort: conn.toPort,
      bx: b.x,
      by: b.y,
      critical: conn.critical,
    };
  });

  const routed = routeBlockDesignWires(obstacles, wireInputs);
  const wirePaths = routed.wires;
  const junctionDots = routed.junctions;
  const viewX = routed.bounds.minX;
  const viewY = routed.bounds.minY;
  const viewW = snap16(routed.bounds.maxX - routed.bounds.minX);
  const viewH = snap16(routed.bounds.maxY - routed.bounds.minY);

  return (
    <div className="flex flex-col h-full w-full overflow-hidden bg-white">
      {/* Toolbar */}
      <div className="h-10 shrink-0 px-3 bg-white border-b border-slate-200 flex items-center justify-between gap-2 select-none">
        <div className="flex items-center gap-1.5">
          <div className="flex items-center border border-slate-200 bg-slate-50 p-0.5">
            <button
              type="button"
              onClick={() => {
                setTool('select');
                setPendingWire(null);
              }}
              className={`h-6 px-2 flex items-center gap-1 text-[11px] font-medium ${
                tool === 'select' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <MousePointer2 className="w-3 h-3" />
              <span>Select</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTool('wire');
                setPendingWire(null);
              }}
              className={`h-6 px-2 flex items-center gap-1 text-[11px] font-medium ${
                tool === 'wire' ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Click two module ports to connect them, or click an existing wire to disconnect"
            >
              <GitBranch className="w-3 h-3" />
              <span>Wire</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTool('probe');
                setPendingWire(null);
              }}
              className={`h-6 px-2 flex items-center gap-1 text-[11px] font-medium ${
                tool === 'probe' ? 'bg-white text-emerald-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Activity className="w-3 h-3" />
              <span>Probe</span>
            </button>
          </div>

          <select
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            className="h-7 px-1.5 border border-slate-200 bg-white text-[11px] font-medium text-slate-700 tabular-nums"
          >
            <option value={75}>75%</option>
            <option value={90}>90%</option>
            <option value={100}>100%</option>
            <option value={115}>115%</option>
          </select>

          {/* Add REAL module from library */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setAddOpen((v) => !v)}
              className="h-7 px-2 border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-800 flex items-center gap-1"
            >
              <Plus className="w-3 h-3" />
              <span>Add Module</span>
            </button>
            {addOpen && (
              <div className="absolute left-0 top-8 w-60 bg-white border border-slate-300 shadow-lg py-1 z-40">
                <div className="px-2.5 py-1 text-[10.5px] font-semibold text-slate-400 border-b border-slate-100">
                  Hardware Library (Inserts into DSL)
                </div>
                {EXTRA_LIBRARY_ITEMS.map((item) => (
                  <button
                    key={item.typeKey}
                    type="button"
                    onClick={() => {
                      onAddModule(item);
                      setAddOpen(false);
                    }}
                    className="w-full text-left px-2.5 py-1.5 hover:bg-slate-50 flex flex-col"
                  >
                    <span className="text-[11.5px] font-semibold text-slate-900">{item.title}</span>
                    <span className="text-[10px] font-mono text-slate-500">{item.dslCall}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="relative flex-1 max-w-[170px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter blocks..."
            className="w-full h-7 pl-7 pr-5 border border-slate-200 bg-slate-50 focus:bg-white focus:border-blue-500 focus:outline-none text-[11px]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Exact 16px SVG-space Dot-Grid Canvas */}
      <div className="relative flex-1 overflow-auto bg-[#F8FAFC] eda-scroll">
        {modules.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-slate-500 text-[13px] gap-2 p-6 text-center">
            <p>No valid modules declared in the DSL script yet.</p>
            <p className="text-[11.5px] font-mono text-slate-400">
              Use &ldquo;Add Module&rdquo; above or declare `mcu = stm32f103.BluePillCore()` in code.
            </p>
          </div>
        ) : (
          <svg
            ref={svgRef}
            viewBox={`${viewX} ${viewY} ${viewW} ${viewH}`}
            className="w-full h-full min-w-[600px] min-h-[540px] block"
            style={{ transform: `scale(${zoom / 100})`, transformOrigin: 'top left' }}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={handlePointerUp}
            onClick={() => {
              onSelectBlock(null);
              if (pendingWire) {
                setPendingWire(null);
                setCursorSvg(null);
              }
              if (tool === 'probe') onHighlightBus(null);
            }}
          >
            <defs>
              <pattern id="blockGrid16" width="16" height="16" patternUnits="userSpaceOnUse">
                <circle cx="0" cy="0" r="0.95" fill="#CBD5E1" />
                <circle cx="16" cy="0" r="0.95" fill="#CBD5E1" />
                <circle cx="0" cy="16" r="0.95" fill="#CBD5E1" />
                <circle cx="16" cy="16" r="0.95" fill="#CBD5E1" />
              </pattern>
            </defs>

            {/* Grid locked strictly to SVG user coordinates so every port sits dead-center on a dot */}
            <rect x={viewX} y={viewY} width={viewW} height={viewH} fill="url(#blockGrid16)" />

            {/* Orthogonal Trunked Wires derived strictly from compiled.connections */}
            <g strokeLinecap="square" strokeLinejoin="miter">
              {wirePaths.map((w) => {
                const color = BUS_COLOR[w.bus] || '#334155';
                const isHl = highlightedBus === w.bus;
                const isDim = highlightedBus !== null && highlightedBus !== w.bus;
                return (
                  <g
                    key={w.id}
                    className="cursor-pointer"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (tool === 'wire') {
                        onToggleConnectionBus(w.fromModule, w.toModule, w.bus);
                      } else {
                        onHighlightBus(isHl ? null : w.bus);
                      }
                    }}
                  >
                    <path d={w.d} fill="none" stroke="transparent" strokeWidth="10" />
                    <path
                      d={w.d}
                      fill="none"
                      stroke={color}
                      strokeWidth={isHl ? 2.6 : w.critical ? 1.65 : 1.45}
                      opacity={isDim ? 0.2 : 0.96}
                    />
                  </g>
                );
              })}

              {/* Exact grid-snapped junction dots where shared bus trunks branch */}
              {junctionDots.map((jd, idx) => {
                const color = BUS_COLOR[jd.bus] || '#334155';
                const isDim = highlightedBus !== null && highlightedBus !== jd.bus;
                return (
                  <circle
                    key={`j-${idx}`}
                    cx={jd.x}
                    cy={jd.y}
                    r="2.6"
                    fill={color}
                    opacity={isDim ? 0.2 : 1}
                  />
                );
              })}

              {/* Live preview wire while interactively connecting port A -> port B */}
              {pendingWire && cursorSvg && (
                <path
                  d={`M ${pendingWire.x} ${pendingWire.y} L ${cursorSvg.x} ${pendingWire.y} L ${cursorSvg.x} ${cursorSvg.y}`}
                  fill="none"
                  stroke={BUS_COLOR[pendingWire.bus] || '#2563EB'}
                  strokeWidth="2"
                  strokeDasharray="5 3"
                  pointerEvents="none"
                />
              )}
            </g>

            {/* Module Blocks */}
            <g>
              {modules.map((mod) => {
                const st = CATEGORY_STYLE[mod.def.category];
                const isSel = selectedBlockId === mod.id;
                const matches =
                  !normalizedQuery ||
                  mod.dslName.toLowerCase().includes(normalizedQuery) ||
                  mod.def.title.toLowerCase().includes(normalizedQuery) ||
                  mod.tags.some((t) => t.toLowerCase().includes(normalizedQuery));

                return (
                  <g
                    key={mod.id}
                    transform={`translate(${mod.x}, ${mod.y})`}
                    opacity={matches ? 1 : 0.25}
                    className={tool === 'select' ? 'cursor-move' : 'cursor-pointer'}
                    onPointerDown={(e) => {
                      if (tool !== 'select') return;
                      e.stopPropagation();
                      onSelectBlock(mod.id);
                      dragOriginRef.current = {
                        id: mod.id,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        origX: mod.x,
                        origY: mod.y,
                      };
                      setDragPos({ id: mod.id, x: mod.x, y: mod.y });
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectBlock(mod.id);
                    }}
                  >
                    {isSel && (
                      <rect
                        x={-3}
                        y={-3}
                        width={mod.def.canvasWidth + 6}
                        height={mod.def.canvasHeight + 6}
                        fill="none"
                        stroke="#0F172A"
                        strokeWidth="1"
                        strokeDasharray="3 2"
                      />
                    )}
                    <rect
                      x={0}
                      y={0}
                      width={mod.def.canvasWidth}
                      height={mod.def.canvasHeight}
                      fill="#FFFFFF"
                      stroke={st.border}
                      strokeWidth="1.5"
                    />
                    <rect
                      x={0.75}
                      y={0.75}
                      width={mod.def.canvasWidth - 1.5}
                      height={26}
                      fill={st.headerBg}
                    />
                    <line x1={0} y1={27} x2={mod.def.canvasWidth} y2={27} stroke={st.border} strokeWidth="1" />
                    <text
                      x={mod.def.canvasWidth / 2}
                      y={17.5}
                      fontSize="11"
                      fontWeight="600"
                      textAnchor="middle"
                      fill={st.titleColor}
                      fontFamily="Plus Jakarta Sans, sans-serif"
                    >
                      {mod.def.title}
                    </text>

                    {renderSymbol(mod.typeKey)}

                    {/* Ports */}
                    {mod.def.ports.map((port) => {
                      const isLeft = port.side === 'left';
                      const px = isLeft ? 0 : mod.def.canvasWidth;
                      const pc = BUS_COLOR[port.bus] || '#475569';
                      const isPendingStart =
                        pendingWire?.modId === mod.id && pendingWire?.portId === port.id;
                      const isCompatibleTarget =
                        tool === 'wire' &&
                        pendingWire !== null &&
                        pendingWire.modId !== mod.id &&
                        port.bus === pendingWire.bus &&
                        port.bus !== 'power' &&
                        port.bus !== 'gnd';
                      const absPortX = mod.x + px;
                      const absPortY = mod.y + port.offsetY;
                      return (
                        <g
                          key={port.id}
                          className={tool === 'wire' ? 'cursor-crosshair' : undefined}
                          onClick={(e) => {
                            if (tool !== 'wire') return;
                            e.stopPropagation();
                            if (!pendingWire) {
                              setPendingWire({
                                modId: mod.id,
                                portId: port.id,
                                bus: port.bus,
                                x: absPortX,
                                y: absPortY,
                              });
                              setCursorSvg({ x: absPortX, y: absPortY });
                            } else if (
                              pendingWire.modId === mod.id &&
                              pendingWire.portId === port.id
                            ) {
                              setPendingWire(null);
                              setCursorSvg(null);
                            } else if (pendingWire.modId !== mod.id) {
                              onConnectPorts?.(
                                pendingWire.modId,
                                pendingWire.portId,
                                mod.id,
                                port.id
                              );
                              setPendingWire(null);
                              setCursorSvg(null);
                            }
                          }}
                        >
                          {/* Larger transparent hit target for easier clicking in Wire mode */}
                          {tool === 'wire' && (
                            <circle cx={px} cy={port.offsetY} r="9" fill="transparent" />
                          )}
                          {(isPendingStart || isCompatibleTarget) && (
                            <circle
                              cx={px}
                              cy={port.offsetY}
                              r="6.5"
                              fill="none"
                              stroke={isPendingStart ? '#0F172A' : pc}
                              strokeWidth="1.5"
                              strokeDasharray={isCompatibleTarget ? '2 2' : undefined}
                            />
                          )}
                          <rect
                            x={isLeft ? -3.5 : px - 3.5}
                            y={port.offsetY - 3.5}
                            width={7}
                            height={7}
                            fill={isPendingStart ? pc : isCompatibleTarget ? '#DBEAFE' : '#FFFFFF'}
                            stroke={pc}
                            strokeWidth="1.2"
                          />
                          <text
                            x={isLeft ? 8 : mod.def.canvasWidth - 8}
                            y={port.offsetY + 3}
                            fontSize="8.3"
                            textAnchor={isLeft ? 'start' : 'end'}
                            fill="#1E293B"
                            fontFamily="JetBrains Mono, monospace"
                          >
                            {port.label}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </g>
          </svg>
        )}

        {/* Semantic Module Inspector */}
        {selectedMod && (
          <div className="absolute bottom-3 left-3 w-72 bg-white border border-slate-300 shadow-md z-20">
            <div
              className="px-3 py-1.5 flex items-center justify-between border-b"
              style={{
                backgroundColor: CATEGORY_STYLE[selectedMod.def.category].headerBg,
                borderColor: CATEGORY_STYLE[selectedMod.def.category].border,
              }}
            >
              <div className="min-w-0">
                <div className="text-[12px] font-semibold text-slate-900 truncate">{selectedMod.def.title}</div>
                <div className="text-[10px] font-mono text-slate-700 truncate">
                  {selectedMod.dslName} = {selectedMod.def.dslCall}
                </div>
              </div>
              <button
                type="button"
                onClick={() => onSelectBlock(null)}
                className="text-slate-600 hover:text-slate-900 p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="p-2.5 space-y-2 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Footprint</span>
                <span className="font-mono text-slate-800 truncate">{selectedMod.def.kicadFootprint.split(':')[1]}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Tags</span>
                <span className="font-mono font-medium text-slate-800 text-right">{selectedMod.tags.join(' · ')}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Canvas Pos</span>
                <span className="font-mono text-slate-700 tabular-nums">({selectedMod.x}, {selectedMod.y})</span>
              </div>

              {(selectedMod.typeKey === 'w5500.EthernetModule' || selectedMod.typeKey === 'max485.Transceiver') && (
                <div className="flex items-center justify-between pt-1 border-t border-slate-100">
                  <span className="text-slate-600">Edge Anchor</span>
                  <select
                    value={selectedMod.edgePosition || 'top_right'}
                    onChange={(e) =>
                      onUpdateModuleConstraint(selectedMod.id, {
                        edgePosition: e.target.value as EdgePosition,
                      })
                    }
                    className="h-6 px-1.5 border border-slate-200 bg-slate-50 font-mono text-[11px]"
                  >
                    <option value="top_right">top_right</option>
                    <option value="top_center">top_center</option>
                    <option value="top_left">top_left</option>
                    <option value="bottom_left">bottom_left</option>
                    <option value="bottom_center">bottom_center</option>
                    <option value="bottom_right">bottom_right</option>
                    <option value="right">right</option>
                  </select>
                </div>
              )}

              {selectedMod.typeKey === 'relay_4ch.QuadRelayModule' && (
                <div className="pt-1 border-t border-slate-100 space-y-1">
                  <div className="flex justify-between">
                    <span className="text-slate-600">Isolation Slot</span>
                    <span className="font-mono font-semibold text-purple-800 tabular-nums">
                      {(selectedMod.isolationGapMm ?? compiled.board.isolationGapMm).toFixed(1)}mm
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1.5}
                    max={8.0}
                    step={0.5}
                    value={selectedMod.isolationGapMm ?? compiled.board.isolationGapMm}
                    onChange={(e) =>
                      onUpdateModuleConstraint(selectedMod.id, {
                        isolationGapMm: Number(e.target.value),
                      })
                    }
                    className="w-full accent-purple-700"
                  />
                </div>
              )}

              {selectedMod.typeKey === 'stm32f103.BluePillCore' && (
                <div className="pt-1 border-t border-slate-100 space-y-1">
                  <div className="flex justify-between">
                    <span className="text-slate-600">HSE Max Dist</span>
                    <span className="font-mono font-semibold text-blue-800 tabular-nums">
                      {compiled.board.hseMaxDistanceMm.toFixed(1)}mm
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1.0}
                    max={6.0}
                    step={0.2}
                    value={compiled.board.hseMaxDistanceMm}
                    onChange={(e) =>
                      onUpdateModuleConstraint(selectedMod.id, {
                        hseMaxDistanceMm: Number(e.target.value),
                      })
                    }
                    className="w-full accent-blue-700"
                  />
                </div>
              )}

              <div className="pt-1.5 border-t border-slate-100 flex items-center justify-between gap-2">
                {onQuickWireModule &&
                selectedMod.typeKey !== 'stm32f103.BluePillCore' &&
                selectedMod.typeKey !== 'PowerSupply_24V_3V3' ? (
                  <button
                    type="button"
                    onClick={() => onQuickWireModule(selectedMod.id)}
                    className="h-6 px-2 text-[11px] text-blue-700 hover:bg-blue-50 border border-blue-200 flex items-center gap-1"
                    title="Auto-connect this module's standard bus to the MCU"
                  >
                    <GitBranch className="w-3 h-3" />
                    <span>Auto-wire MCU</span>
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  onClick={() => onRemoveModule(selectedMod.id)}
                  className="h-6 px-2 text-[11px] text-red-700 hover:bg-red-50 border border-red-200 flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Remove</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
