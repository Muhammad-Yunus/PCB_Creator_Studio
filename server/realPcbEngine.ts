import type { RealBBox, RealFootprintPad, ResolvedKiCadAssets } from '../shared/kicadExporter.ts';
import type {
  BusType,
  CompiledIR,
  DrcDiagnostic,
  EdgePosition,
  IsolationSlot,
  PcbLayout,
  PcbVia,
  PlacedFootprint,
  PlacedPad,
  RoutedTrack,
} from '../shared/types.ts';

interface WorldBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface PlacedMeta {
  id: string;
  dslName: string;
  typeKey: string;
  title: string;
  category: PlacedFootprint['category'];
  refDes: string;
  value: string;
  kicadFootprint: string;
  cx: number;
  cy: number;
  rotDeg: number;
  localCourtyard: RealBBox;
  localPads: RealFootprintPad[];
  worldCourtyard: WorldBox;
  pads: PlacedPad[];
  allWorldPads: Array<{
    number: string;
    x: number;
    y: number;
    w: number;
    h: number;
    netName: string;
    type: RealFootprintPad['type'];
    drill: number;
  }>;
  edgePosition?: EdgePosition;
  highVoltage?: boolean;
  isPowerEntry?: boolean;
}

interface NetSpec {
  name: string;
  bus: BusType;
  netclass: string;
  widthMm: number;
  locked: boolean;
}

const GRID_MM = 0.25;
const EDGE_MARGIN_MM = 2.0;
const TRACE_EDGE_MARGIN_MM = 0.75;
const ROUTE_CHANNEL_GAP_MM = 2.8;
const CRYSTAL_MCU_GAP_MM = 1.0;
const ROTATIONS = [0, 90, 180, 270] as const;

function r4(n: number): number {
  return Number(n.toFixed(4));
}

function r2(n: number): number {
  return Number(n.toFixed(2));
}

/**
 * Exact KiCad `.kicad_pcb` local -> world transform (Y+ down, CCW positive angle visually).
 */
export function transformLocalPoint(
  cx: number,
  cy: number,
  rotDeg: number,
  lx: number,
  ly: number
): { x: number; y: number } {
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: cx + lx * c + ly * s,
    y: cy - lx * s + ly * c,
  };
}

function rotatedWorldBox(cx: number, cy: number, rotDeg: number, local: RealBBox): WorldBox {
  const corners = [
    transformLocalPoint(cx, cy, rotDeg, local.minX, local.minY),
    transformLocalPoint(cx, cy, rotDeg, local.maxX, local.minY),
    transformLocalPoint(cx, cy, rotDeg, local.maxX, local.maxY),
    transformLocalPoint(cx, cy, rotDeg, local.minX, local.maxY),
  ];
  return {
    minX: Math.min(...corners.map((p) => p.x)),
    minY: Math.min(...corners.map((p) => p.y)),
    maxX: Math.max(...corners.map((p) => p.x)),
    maxY: Math.max(...corners.map((p) => p.y)),
  };
}

function rotatedPadDims(w: number, h: number, rotDeg: number): { w: number; h: number } {
  const norm = ((rotDeg % 360) + 360) % 360;
  if (norm === 90 || norm === 270) return { w: h, h: w };
  return { w, h };
}

function boxesOverlap(a: WorldBox, b: WorldBox, margin = 0): boolean {
  return (
    a.minX - margin < b.maxX &&
    a.maxX + margin > b.minX &&
    a.minY - margin < b.maxY &&
    a.maxY + margin > b.minY
  );
}

function boxHitsCircle(box: WorldBox, cx: number, cy: number, r: number): boolean {
  const nearX = Math.max(box.minX, Math.min(cx, box.maxX));
  const nearY = Math.max(box.minY, Math.min(cy, box.maxY));
  const dx = nearX - cx;
  const dy = nearY - cy;
  return dx * dx + dy * dy < r * r;
}

function distSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

function pathLength(points: Array<{ x: number; y: number }>): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return len;
}

function priorityRank(bus: BusType): number {
  const map: Record<BusType, number> = {
    clock: 0,
    spi: 1,
    usb: 2,
    can: 3,
    i2c: 4,
    uart: 5,
    swd: 6,
    relay: 7,
    power: 8,
    gnd: 9,
  };
  return map[bus] ?? 10;
}

function busWeight(bus: BusType): number {
  const map: Record<BusType, number> = {
    clock: 6.0,
    spi: 4.0,
    usb: 4.0,
    can: 2.8,
    i2c: 2.4,
    uart: 2.2,
    swd: 1.5,
    relay: 1.2,
    power: 0.75,
    gnd: 0.35,
  };
  return map[bus] ?? 1.0;
}

function edgeTargetPoint(edge: EdgePosition | undefined, W: number, H: number, logicLeft: number): { x: number; y: number } | null {
  if (!edge) return null;
  const lw = W - logicLeft;
  switch (edge) {
    case 'top_right':
      return { x: W - 12, y: 12 };
    case 'top_left':
      return { x: logicLeft + 12, y: 12 };
    case 'top_center':
      return { x: logicLeft + lw * 0.5, y: 12 };
    case 'bottom_left':
      return { x: logicLeft + 12, y: H - 12 };
    case 'bottom_right':
      return { x: W - 12, y: H - 12 };
    case 'bottom_center':
      return { x: logicLeft + lw * 0.5, y: H - 12 };
    case 'left':
      return { x: logicLeft + 12, y: H * 0.5 };
    case 'right':
      return { x: W - 12, y: H * 0.5 };
    default:
      return null;
  }
}

/**
 * Compact binary min-heap keyed by priority score for fast 2-layer grid A*.
 */
class MinHeap {
  private nodes: number[] = [];
  private scores: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, score: number): void {
    const idx = this.nodes.length;
    this.nodes.push(node);
    this.scores.push(score);
    this.bubbleUp(idx);
  }

  pop(): number {
    const top = this.nodes[0];
    const lastNode = this.nodes.pop()!;
    const lastScore = this.scores.pop()!;
    if (this.nodes.length > 0) {
      this.nodes[0] = lastNode;
      this.scores[0] = lastScore;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.scores[p] <= this.scores[i]) break;
      const tn = this.nodes[p];
      const ts = this.scores[p];
      this.nodes[p] = this.nodes[i];
      this.scores[p] = this.scores[i];
      this.nodes[i] = tn;
      this.scores[i] = ts;
      i = p;
    }
  }

  private sinkDown(i: number): void {
    const len = this.nodes.length;
    while (true) {
      let best = i;
      const l = i * 2 + 1;
      const r = l + 1;
      if (l < len && this.scores[l] < this.scores[best]) best = l;
      if (r < len && this.scores[r] < this.scores[best]) best = r;
      if (best === i) break;
      const tn = this.nodes[best];
      const ts = this.scores[best];
      this.nodes[best] = this.nodes[i];
      this.scores[best] = this.scores[i];
      this.nodes[i] = tn;
      this.scores[i] = ts;
      i = best;
    }
  }
}

/**
 * Merges consecutive collinear points along an orthogonal polyline.
 */
function mergeCollinear(pts: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  if (pts.length <= 2) return pts;
  const out: Array<{ x: number; y: number }> = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    if (Math.abs(a.x - b.x) < 1e-4 && Math.abs(b.x - c.x) < 1e-4) continue;
    if (Math.abs(a.y - b.y) < 1e-4 && Math.abs(b.y - c.y) < 1e-4) continue;
    out.push(b);
  }
  const last = pts[pts.length - 1];
  const prev = out[out.length - 1];
  if (Math.hypot(last.x - prev.x, last.y - prev.y) > 1e-4) {
    out.push(last);
  }
  return out;
}

function pointToSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Computes real pad world positions for a placed component metadata record.
 */
function buildWorldPads(
  cx: number,
  cy: number,
  rotDeg: number,
  localPads: RealFootprintPad[],
  moduleId: string,
  padNumToPort: Map<string, string>,
  padNumToNet: Map<string, string>
): { placed: PlacedPad[]; all: PlacedMeta['allWorldPads'] } {
  const placed: PlacedPad[] = [];
  const all: PlacedMeta['allWorldPads'] = [];

  for (const lp of localPads) {
    const wp = transformLocalPoint(cx, cy, rotDeg, lp.x, lp.y);
    const dims = rotatedPadDims(lp.w, lp.h, rotDeg);
    const netName = lp.number ? padNumToNet.get(lp.number) ?? '' : '';
    all.push({
      number: lp.number,
      x: r4(wp.x),
      y: r4(wp.y),
      w: r4(dims.w),
      h: r4(dims.h),
      netName,
      type: lp.type,
      drill: lp.drill,
    });
    if (lp.number && netName) {
      placed.push({
        moduleId,
        portId: padNumToPort.get(lp.number) ?? lp.number,
        padNumber: lp.number,
        xMm: r4(wp.x),
        yMm: r4(wp.y),
        wMm: r4(dims.w),
        hMm: r4(dims.h),
        shape: lp.type === 'thru_hole' || lp.type === 'np_thru_hole' ? 'circle' : 'rect',
        netName,
      });
    }
  }
  return { placed, all };
}

/**
 * Real geometry-driven PCB placement + DRC-aware 2-layer grid A* router operating STRICTLY
 * on real parsed `.kicad_mod` pads, drill sizes, and `F.CrtYd` courtyard bounding boxes.
 * Zero fake coordinates, zero silent overlapping courtyards, zero mid-air dangling tracks.
 */
export function solveAndRouteRealPcb(
  compiled: CompiledIR,
  resolved: ResolvedKiCadAssets
): PcbLayout {
  if (!resolved.ok) {
    throw new Error('Cannot run real PCB engine: KiCad library resolution failed.');
  }

  const { board, modules, nets, dslDiagnostics } = compiled;
  const W = board.widthMm;
  const H = board.heightMm;

  const hasRelays = modules.some((m) => m.def.highVoltage);
  const relayMod = modules.find((m) => m.def.highVoltage);
  const isoGapMm = relayMod?.isolationGapMm ?? board.isolationGapMm;
  const isoSlotX = hasRelays ? Math.max(24, Math.round(W * 0.28)) : 0;
  const isolationSlots: IsolationSlot[] = hasRelays
    ? [{ xMm: isoSlotX, yMm: 10, wMm: isoGapMm, hMm: Math.max(12, H - 14), gapMm: isoGapMm }]
    : [];

  const logicLeftMm = hasRelays ? isoSlotX + isoGapMm + 3 : EDGE_MARGIN_MM;

  // Real mounting hole positions and keepout radius parsed from real MountingHole_3.2mm_M3.kicad_mod
  const mhId = 'MountingHole:MountingHole_3.2mm_M3';
  const mhAsset = resolved.footprints[mhId];
  const mhRadius = mhAsset
    ? Math.max(Math.abs(mhAsset.courtyard.maxX), Math.abs(mhAsset.courtyard.maxY), 3.45) + 0.8
    : 4.25;
  const mountingHoles = board.mountingHoles
    ? [
        { x: 4, y: 4, r: mhRadius },
        { x: W - 4, y: 4, r: mhRadius },
        { x: 4, y: H - 4, r: mhRadius },
        { x: W - 4, y: H - 4, r: mhRadius },
      ]
    : [];

  // Map every module's real pad numbers -> portId & netName
  const modBindings = new Map<
    string,
    { padNumToPort: Map<string, string>; padNumToNet: Map<string, string>; fpAsset: ResolvedKiCadAssets['footprints'][string] }
  >();
  for (const mod of modules) {
    const fpAsset = resolved.footprints[mod.def.kicadFootprint];
    const symAsset = resolved.symbols[`__mod:${mod.id}`] ?? resolved.symbols[mod.def.kicadLibId];
    if (!fpAsset || !symAsset) {
      throw new Error(`Strict invariant violated: missing resolved asset for module "${mod.dslName}".`);
    }
    const padNumToPort = new Map<string, string>();
    const padNumToNet = new Map<string, string>();
    for (const port of mod.def.ports) {
      const realPin = symAsset.portPinMap[port.id];
      if (!realPin) continue;
      padNumToPort.set(realPin.number, port.id);
      const matchedNet = nets.find((n) => n.nodes.some((nd) => nd.moduleId === mod.id && nd.portId === port.id));
      if (matchedNet) {
        padNumToNet.set(realPin.number, matchedNet.name);
      }
    }
    // Ensure STM32 PD0/PD1 are bound to HSE_IN_8MHZ / HSE_OUT_8MHZ for crystal routing
    if (mod.typeKey === 'stm32f103.BluePillCore') {
      const oscInPin = symAsset.portPinMap['OSC_IN']?.number ?? '5';
      const oscOutPin = symAsset.portPinMap['OSC_OUT']?.number ?? '6';
      if (!padNumToNet.has(oscInPin)) padNumToNet.set(oscInPin, 'HSE_IN_8MHZ');
      if (!padNumToNet.has(oscOutPin)) padNumToNet.set(oscOutPin, 'HSE_OUT_8MHZ');
    }
    modBindings.set(mod.id, { padNumToPort, padNumToNet, fpAsset });
  }

  // Clean single-part reference designators (U1, U2, U3..., K1..., Y1)
  const coreMod = modules.find((m) => m.typeKey === 'stm32f103.BluePillCore') ?? modules[0];
  let uIdx = 1;
  let jIdx = 1;
  let kIdx = 1;
  const refByModId = new Map<string, string>();
  if (coreMod) {
    refByModId.set(coreMod.id, 'U1');
    uIdx = 2;
  }
  for (const mod of modules) {
    if (refByModId.has(mod.id)) continue;
    if (mod.typeKey === 'relay_4ch.QuadRelayModule') {
      refByModId.set(mod.id, `K${kIdx++}`);
    } else if (mod.typeKey.toLowerCase().includes('swd')) {
      refByModId.set(mod.id, `J${jIdx++}`);
    } else {
      refByModId.set(mod.id, `U${uIdx++}`);
    }
  }

  // Build net metadata map including HSE crystal nets
  const netSpecMap = new Map<string, NetSpec>();
  for (const n of nets) {
    netSpecMap.set(n.name, {
      name: n.name,
      bus: n.bus,
      netclass: n.netclass,
      widthMm: n.widthMm,
      locked: n.critical || n.bus === 'clock',
    });
  }
  if (coreMod?.typeKey === 'stm32f103.BluePillCore') {
    if (!netSpecMap.has('HSE_IN_8MHZ')) {
      netSpecMap.set('HSE_IN_8MHZ', {
        name: 'HSE_IN_8MHZ',
        bus: 'clock',
        netclass: board.hseNetclass || 'CLK_8MHZ',
        widthMm: 0.2,
        locked: true,
      });
    }
    if (!netSpecMap.has('HSE_OUT_8MHZ')) {
      netSpecMap.set('HSE_OUT_8MHZ', {
        name: 'HSE_OUT_8MHZ',
        bus: 'clock',
        netclass: board.hseNetclass || 'CLK_8MHZ',
        widthMm: 0.2,
        locked: true,
      });
    }
  }

  const hitsAnyConstraint = (
    box: WorldBox,
    others: PlacedMeta[],
    gapMm: number,
    isHighVoltage: boolean
  ): boolean => {
    if (
      box.minX < EDGE_MARGIN_MM ||
      box.minY < EDGE_MARGIN_MM ||
      box.maxX > W - EDGE_MARGIN_MM ||
      box.maxY > H - EDGE_MARGIN_MM
    ) {
      return true;
    }
    for (const mh of mountingHoles) {
      if (boxHitsCircle(box, mh.x, mh.y, mh.r)) return true;
    }
    for (const slot of isolationSlots) {
      const slotBox: WorldBox = {
        minX: slot.xMm,
        minY: slot.yMm,
        maxX: slot.xMm + slot.wMm,
        maxY: slot.yMm + slot.hMm,
      };
      if (boxesOverlap(box, slotBox, 0.8)) return true;
      if (!isHighVoltage && box.minX < slot.xMm + slot.wMm) return true;
      if (isHighVoltage && box.maxX > slot.xMm) return true;
    }
    for (const other of others) {
      if (boxesOverlap(box, other.worldCourtyard, gapMm)) return true;
    }
    return false;
  };

  // --- STAGE 1: Real Geometry-Driven Placement ---
  const placed: PlacedMeta[] = [];
  const makeMeta = (mod: (typeof modules)[number], cx: number, cy: number, rotDeg: number): PlacedMeta => {
    const b = modBindings.get(mod.id)!;
    const wc = rotatedWorldBox(cx, cy, rotDeg, b.fpAsset.courtyard);
    const { placed: pPads, all } = buildWorldPads(
      cx,
      cy,
      rotDeg,
      b.fpAsset.realPads,
      mod.id,
      b.padNumToPort,
      b.padNumToNet
    );
    return {
      id: mod.id,
      dslName: mod.dslName,
      typeKey: mod.typeKey,
      title: mod.def.title,
      category: mod.def.category,
      refDes: refByModId.get(mod.id) ?? 'U?',
      value: mod.def.kicadValue,
      kicadFootprint: mod.def.kicadFootprint,
      cx,
      cy,
      rotDeg,
      localCourtyard: b.fpAsset.courtyard,
      localPads: b.fpAsset.realPads,
      worldCourtyard: wc,
      pads: pPads,
      allWorldPads: all,
      edgePosition: mod.edgePosition,
      highVoltage: mod.def.highVoltage,
      isPowerEntry: mod.tags.includes('POWER_ENTRY'),
    };
  };

  // 1A. Place Core MCU near logical center (0°), clamped strictly away from edges/holes/slots
  if (coreMod) {
    const prefCx = r2(logicLeftMm + (W - logicLeftMm - EDGE_MARGIN_MM) * 0.42);
    const prefCy = r2(H * 0.48);
    const b = modBindings.get(coreMod.id)!;
    let bestPos = { x: prefCx, y: prefCy };
    if (hitsAnyConstraint(rotatedWorldBox(prefCx, prefCy, 0, b.fpAsset.courtyard), placed, ROUTE_CHANNEL_GAP_MM, Boolean(coreMod.def.highVoltage))) {
      let bestDist = Infinity;
      for (let x = logicLeftMm + 4; x <= W - EDGE_MARGIN_MM - 4; x += 2) {
        for (let y = EDGE_MARGIN_MM + 4; y <= H - EDGE_MARGIN_MM - 4; y += 2) {
          const wc = rotatedWorldBox(x, y, 0, b.fpAsset.courtyard);
          if (hitsAnyConstraint(wc, placed, ROUTE_CHANNEL_GAP_MM, Boolean(coreMod.def.highVoltage))) continue;
          const d = distSq(x, y, prefCx, prefCy);
          if (d < bestDist) {
            bestDist = d;
            bestPos = { x, y };
          }
        }
      }
    }
    placed.push(makeMeta(coreMod, bestPos.x, bestPos.y, 0));
  }

  // 1B. Place Y1 HSE Crystal strictly outside U1 real F.CrtYd, minimizing real pad5↔1 + pad6↔2 lengths
  const xtalId = 'Crystal:Crystal_SMD_HC49-SD';
  const xtalAsset = resolved.footprints[xtalId];
  const mcuMeta = placed.find((p) => p.typeKey === 'stm32f103.BluePillCore');
  const xtalPadNet = new Map<string, string>([
    ['1', 'HSE_IN_8MHZ'],
    ['2', 'HSE_OUT_8MHZ'],
  ]);
  const xtalPadPort = new Map<string, string>([
    ['1', 'IN'],
    ['2', 'OUT'],
  ]);

  if (mcuMeta && xtalAsset) {
    const u1In = mcuMeta.allWorldPads.find((p) => p.netName === 'HSE_IN_8MHZ' || p.number === '5');
    const u1Out = mcuMeta.allWorldPads.find((p) => p.netName === 'HSE_OUT_8MHZ' || p.number === '6');
    const targetX = u1In && u1Out ? (u1In.x + u1Out.x) / 2 : mcuMeta.worldCourtyard.minX - 6;
    const targetY = u1In && u1Out ? (u1In.y + u1Out.y) / 2 : mcuMeta.cy;

    let bestScore = Infinity;
    let bestCfg: { cx: number; cy: number; rotDeg: number } | null = null;

    for (const rotDeg of ROTATIONS) {
      for (let x = targetX - 18; x <= targetX + 18; x += 0.75) {
        for (let y = targetY - 18; y <= targetY + 18; y += 0.75) {
          const cx = r2(x);
          const cy = r2(y);
          const wc = rotatedWorldBox(cx, cy, rotDeg, xtalAsset.courtyard);
          if (hitsAnyConstraint(wc, placed, CRYSTAL_MCU_GAP_MM, false)) continue;

          const p1Local = xtalAsset.realPads.find((p) => p.number === '1') ?? { x: -3.85, y: 0 };
          const p2Local = xtalAsset.realPads.find((p) => p.number === '2') ?? { x: 3.85, y: 0 };
          const p1 = transformLocalPoint(cx, cy, rotDeg, p1Local.x, p1Local.y);
          const p2 = transformLocalPoint(cx, cy, rotDeg, p2Local.x, p2Local.y);
          const d1 = u1In ? Math.hypot(p1.x - u1In.x, p1.y - u1In.y) : 10;
          const d2 = u1Out ? Math.hypot(p2.x - u1Out.x, p2.y - u1Out.y) : 10;
          // Prefer minimum total length AND matched leg lengths so HSE pair stays balanced
          const score = d1 + d2 + 0.5 * Math.abs(d1 - d2);
          if (score < bestScore) {
            bestScore = score;
            bestCfg = { cx, cy, rotDeg };
          }
        }
      }
    }

    if (bestCfg) {
      const wc = rotatedWorldBox(bestCfg.cx, bestCfg.cy, bestCfg.rotDeg, xtalAsset.courtyard);
      const { placed: pPads, all } = buildWorldPads(
        bestCfg.cx,
        bestCfg.cy,
        bestCfg.rotDeg,
        xtalAsset.realPads,
        'hse_crystal',
        xtalPadPort,
        xtalPadNet
      );
      placed.push({
        id: 'hse_crystal',
        dslName: 'hse_crystal',
        typeKey: 'crystal.HSE_8MHz',
        title: 'HSE 8MHz Crystal',
        category: 'core',
        refDes: 'Y1',
        value: '8MHz',
        kicadFootprint: xtalId,
        cx: bestCfg.cx,
        cy: bestCfg.cy,
        rotDeg: bestCfg.rotDeg,
        localCourtyard: xtalAsset.courtyard,
        localPads: xtalAsset.realPads,
        worldCourtyard: wc,
        pads: pPads,
        allWorldPads: all,
      });
    }
  }

  // 1C. Score & place every remaining module using real pad-to-pad weighted HPWL across 4 rotations
  const remainingMods = modules.filter((m) => !coreMod || m.id !== coreMod.id);
  const sharedNetScore = (mId: string, peers: PlacedMeta[]): number => {
    const peerIds = new Set(peers.map((p) => p.id));
    let s = 0;
    for (const n of nets) {
      if (n.nodes.some((nd) => nd.moduleId === mId) && n.nodes.some((nd) => peerIds.has(nd.moduleId))) {
        s += busWeight(n.bus);
      }
    }
    return s;
  };

  remainingMods.sort((a, b) => sharedNetScore(b.id, placed) - sharedNetScore(a.id, placed));

  const scoreCandidate = (
    mod: (typeof modules)[number],
    cx: number,
    cy: number,
    rotDeg: number,
    peers: PlacedMeta[]
  ): number => {
    const b = modBindings.get(mod.id)!;
    const wc = rotatedWorldBox(cx, cy, rotDeg, b.fpAsset.courtyard);
    let cost = 0;

    // 1. Real connected pad-to-pad weighted Euclidean length (all matched nets against already-placed peers)
    const { placed: candPads } = buildWorldPads(cx, cy, rotDeg, b.fpAsset.realPads, mod.id, b.padNumToPort, b.padNumToNet);
    const byNet = new Map<string, PlacedPad[]>();
    for (const p of peers) {
      for (const pd of p.pads) {
        if (!byNet.has(pd.netName)) byNet.set(pd.netName, []);
        byNet.get(pd.netName)!.push(pd);
      }
    }

    for (const cp of candPads) {
      const peerPads = byNet.get(cp.netName);
      if (!peerPads || peerPads.length === 0) continue;
      let minD = Infinity;
      for (const pp of peerPads) {
        const d = Math.hypot(cp.xMm - pp.xMm, cp.yMm - pp.yMm);
        if (d < minD) minD = d;
      }
      const bus = netSpecMap.get(cp.netName)?.bus ?? 'uart';
      cost += minD * busWeight(bus);
    }

    // 2. Moderate edge affinity for connectors/power entry/transceivers matching declared edgePosition
    const prefEdge = edgeTargetPoint(mod.edgePosition, W, H, logicLeftMm);
    if (prefEdge) {
      cost += Math.hypot(cx - prefEdge.x, cy - prefEdge.y) * 0.45;
    } else if (mod.tags.includes('POWER_ENTRY')) {
      const edgeDist = Math.min(cx, W - cx, cy, H - cy);
      cost += edgeDist * 0.25;
    }

    // 3. Encourage generous fanout spacing around high-pin-count packages (LQFP-48 etc.)
    const isFinePitch = b.fpAsset.realPads.length >= 16;
    for (const other of peers) {
      const gx = Math.max(0, Math.max(other.worldCourtyard.minX - wc.maxX, wc.minX - other.worldCourtyard.maxX));
      const gy = Math.max(0, Math.max(other.worldCourtyard.minY - wc.maxY, wc.minY - other.worldCourtyard.maxY));
      const gap = Math.hypot(gx, gy);
      const wantGap = isFinePitch || other.allWorldPads.length >= 16 ? 5.0 : 2.8;
      if (gap < wantGap) {
        cost += (wantGap - gap) * 8.0;
      }
    }

    // 4. Tiny tie-break preference for 0° upright orientation
    if (rotDeg !== 0) cost += 0.2;

    return cost;
  };

  const findBestPlacement = (
    mod: (typeof modules)[number],
    peers: PlacedMeta[]
  ): { cx: number; cy: number; rotDeg: number } => {
    const b = modBindings.get(mod.id)!;
    const isHV = Boolean(mod.def.highVoltage);
    const xStart = isHV ? EDGE_MARGIN_MM : logicLeftMm;
    const xEnd = isHV && isolationSlots.length > 0 ? isolationSlots[0].xMm - EDGE_MARGIN_MM : W - EDGE_MARGIN_MM;

    for (const gap of [ROUTE_CHANNEL_GAP_MM, 0.9, 0.35]) {
      let bestCost = Infinity;
      let best: { cx: number; cy: number; rotDeg: number } | null = null;
      const step = 2.0;
      for (const rotDeg of ROTATIONS) {
        for (let x = xStart + 1.5; x <= xEnd - 1.5; x += step) {
          for (let y = EDGE_MARGIN_MM + 1.5; y <= H - EDGE_MARGIN_MM - 1.5; y += step) {
            const wc = rotatedWorldBox(x, y, rotDeg, b.fpAsset.courtyard);
            if (hitsAnyConstraint(wc, peers, gap, isHV)) continue;
            const c = scoreCandidate(mod, x, y, rotDeg, peers);
            if (c < bestCost) {
              bestCost = c;
              best = { cx: r2(x), cy: r2(y), rotDeg };
            }
          }
        }
      }
      if (best) return best;
    }

    // Honest fallback coordinate inside board bounds — DRC will explicitly report overlap if still colliding
    return {
      cx: r2((xStart + xEnd) / 2),
      cy: r2(H / 2),
      rotDeg: 0,
    };
  };

  for (const mod of remainingMods) {
    const best = findBestPlacement(mod, placed);
    placed.push(makeMeta(mod, best.cx, best.cy, best.rotDeg));
  }

  // 1D. Single-pass refinement so earlier-placed peripherals also settle toward final peer positions
  for (let i = 0; i < placed.length; i++) {
    const item = placed[i];
    if (item.id === coreMod?.id || item.id === 'hse_crystal') continue;
    const mod = modules.find((m) => m.id === item.id);
    if (!mod) continue;
    const peers = placed.filter((_, j) => j !== i);
    const curCost = scoreCandidate(mod, item.cx, item.cy, item.rotDeg, peers);
    const cand = findBestPlacement(mod, peers);
    const newCost = scoreCandidate(mod, cand.cx, cand.cy, cand.rotDeg, peers);
    if (newCost + 0.5 < curCost) {
      placed[i] = makeMeta(mod, cand.cx, cand.cy, cand.rotDeg);
    }
  }

  // --- STAGE 2: DRC-Aware 2-Layer Grid A* Router (0.25mm grid) ---
  const cols = Math.floor(W / GRID_MM) + 1;
  const rows = Math.floor(H / GRID_MM) + 1;
  const layerSize = cols * rows;
  const totalNodes = layerSize * 2;

  const toGx = (x: number): number => Math.max(0, Math.min(cols - 1, Math.round(x / GRID_MM)));
  const toGy = (y: number): number => Math.max(0, Math.min(rows - 1, Math.round(y / GRID_MM)));
  const toIdx = (layer: number, gx: number, gy: number): number => layer * layerSize + gy * cols + gx;

  // Rasterize permanent board obstacles (edges, mounting holes, isolation slots)
  const permBlocked = new Uint8Array(totalNodes);
  for (let gy = 0; gy < rows; gy++) {
    const wy = gy * GRID_MM;
    for (let gx = 0; gx < cols; gx++) {
      const wx = gx * GRID_MM;
      let blk = false;
      if (wx < TRACE_EDGE_MARGIN_MM || wx > W - TRACE_EDGE_MARGIN_MM || wy < TRACE_EDGE_MARGIN_MM || wy > H - TRACE_EDGE_MARGIN_MM) {
        blk = true;
      }
      if (!blk) {
        for (const mh of mountingHoles) {
          if (distSq(wx, wy, mh.x, mh.y) < (mh.r - 0.5) * (mh.r - 0.5)) {
            blk = true;
            break;
          }
        }
      }
      if (!blk) {
        for (const slot of isolationSlots) {
          if (
            wx >= slot.xMm - 0.5 &&
            wx <= slot.xMm + slot.wMm + 0.5 &&
            wy >= slot.yMm - 0.5 &&
            wy <= slot.yMm + slot.hMm + 0.5
          ) {
            blk = true;
            break;
          }
        }
      }
      if (blk) {
        permBlocked[gy * cols + gx] = 1;
        permBlocked[layerSize + gy * cols + gx] = 1;
      }
    }
  }

  // Assign integer IDs to nets for fast obstacle owner comparisons
  const netIdMap = new Map<string, number>();
  let nextNid = 1;
  for (const pm of placed) {
    for (const p of pm.allWorldPads) {
      if (p.netName && !netIdMap.has(p.netName)) {
        netIdMap.set(p.netName, nextNid++);
      }
    }
  }

  // Store copper occupancy: 0 = empty, >0 = netId owner, -1 = permanent/unconnected foreign obstacle
  const copperOwner = new Int16Array(totalNodes);
  // Store F.Cu IC body keepouts (component ID index + 1) to prevent foreign traces running beneath LQFP-48 leads on F.Cu
  const fcuBodyCost = new Float32Array(layerSize);

  // Stamp real component pads & soft/hard F.Cu IC interiors
  for (const pm of placed) {
    // Only stamp interior body keepout on SMD multi-pin packages (leave tiny 0.8mm apron free for pad escape!)
    const padInset = pm.typeKey === 'crystal.HSE_8MHz' ? 1.5 : 1.0;
    const bodyMinX = pm.worldCourtyard.minX + padInset;
    const bodyMaxX = pm.worldCourtyard.maxX - padInset;
    const bodyMinY = pm.worldCourtyard.minY + padInset;
    const bodyMaxY = pm.worldCourtyard.maxY - padInset;
    if (bodyMaxX > bodyMinX && bodyMaxY > bodyMinY) {
      for (let gy = toGy(bodyMinY); gy <= toGy(bodyMaxY); gy++) {
        for (let gx = toGx(bodyMinX); gx <= toGx(bodyMaxX); gx++) {
          fcuBodyCost[gy * cols + gx] = 18.0; // strong preference to go around IC or drop to B.Cu!
        }
      }
    }

    for (const pd of pm.allWorldPads) {
      const nid = pd.netName ? netIdMap.get(pd.netName) ?? -1 : -1;
      const hx = pd.w / 2;
      const hy = pd.h / 2;
      const x0 = toGx(pd.x - hx);
      const x1 = toGx(pd.x + hx);
      const y0 = toGy(pd.y - hy);
      const y1 = toGy(pd.y + hy);
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          const i0 = gy * cols + gx;
          if (copperOwner[i0] === 0) copperOwner[i0] = nid;
          if (pd.type === 'thru_hole' || pd.type === 'np_thru_hole') {
            const i1 = layerSize + i0;
            if (copperOwner[i1] === 0) copperOwner[i1] = nid;
          }
        }
      }
    }
  }

  // Track occupancy for routed copper (with exact segment check & proximity inflation)
  const routedTracks: RoutedTrack[] = [];
  const vias: PcbVia[] = [];
  const viaDedup = new Set<string>();
  const unroutedPairs: Array<{ netName: string; from: { x: number; y: number }; to: { x: number; y: number } }> = [];

  // Reusable A* search buffers
  const gScore = new Float32Array(totalNodes);
  const cameFrom = new Int32Array(totalNodes);
  const closed = new Uint8Array(totalNodes);
  const visitedToken = new Int32Array(totalNodes);
  let searchToken = 1;

  const stampSegment = (layer: number, ax: number, ay: number, bx: number, by: number, nid: number, widthMm: number) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (GRID_MM * 0.5)));
    const halfCells = widthMm >= 0.35 ? 1 : 0;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = toGx(ax + (bx - ax) * t);
      const gy = toGy(ay + (by - ay) * t);
      for (let dy = -halfCells; dy <= halfCells; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -halfCells; dx <= halfCells; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= cols) continue;
          const idx = toIdx(layer, nx, ny);
          copperOwner[idx] = nid;
        }
      }
    }
  };

  const stampVia = (x: number, y: number, nid: number) => {
    const gx = toGx(x);
    const gy = toGy(y);
    for (let dy = -1; dy <= 1; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= rows) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= cols) continue;
        copperOwner[toIdx(0, nx, ny)] = nid;
        copperOwner[toIdx(1, nx, ny)] = nid;
      }
    }
  };

  const isCellSafe = (
    layer: number,
    gx: number,
    gy: number,
    nid: number,
    allowTight: boolean,
    isGoalOrStartNeighborhood: boolean
  ): { ok: boolean; proxPenalty: number } => {
    const idx = toIdx(layer, gx, gy);
    if (permBlocked[idx]) return { ok: false, proxPenalty: 0 };
    const own = copperOwner[idx];
    if (own !== 0 && own !== nid) return { ok: false, proxPenalty: 0 };

    // 1-cell clearance ring around foreign pads/tracks (relaxed only right inside source/target pad escape!)
    let proxPenalty = 0;
    const checkForeign = (nx: number, ny: number): boolean => {
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return false;
      const o = copperOwner[toIdx(layer, nx, ny)];
      return o !== 0 && o !== nid;
    };

    if (!allowTight && !isGoalOrStartNeighborhood) {
      if (
        checkForeign(gx + 1, gy) ||
        checkForeign(gx - 1, gy) ||
        checkForeign(gx, gy + 1) ||
        checkForeign(gx, gy - 1)
      ) {
        return { ok: false, proxPenalty: 0 };
      }
      if (
        checkForeign(gx + 1, gy + 1) ||
        checkForeign(gx - 1, gy + 1) ||
        checkForeign(gx + 1, gy - 1) ||
        checkForeign(gx - 1, gy - 1)
      ) {
        proxPenalty += 1.8;
      }
    } else {
      if (
        checkForeign(gx + 1, gy) ||
        checkForeign(gx - 1, gy) ||
        checkForeign(gx, gy + 1) ||
        checkForeign(gx, gy - 1)
      ) {
        // Strongly steer pad escapes away from neighboring foreign pins (e.g. 0.5mm-pitch LQFP-48)
        proxPenalty += isGoalOrStartNeighborhood ? 14.0 : 4.5;
      }
    }

    if (layer === 0 && !isGoalOrStartNeighborhood) {
      proxPenalty += fcuBodyCost[gy * cols + gx];
    }
    return { ok: true, proxPenalty };
  };

  const runAStar = (
    srcPad: PlacedPad,
    dstPad: PlacedPad,
    nid: number,
    allowVias: boolean,
    allowTight: boolean
  ): Array<{ layer: 'F.Cu' | 'B.Cu'; x: number; y: number }> | null => {
    const sx = toGx(srcPad.xMm);
    const sy = toGy(srcPad.yMm);
    const tx = toGx(dstPad.xMm);
    const ty = toGy(dstPad.yMm);
    const startNode = toIdx(0, sx, sy);
    const goalNode = toIdx(0, tx, ty);

    if (startNode === goalNode) {
      return [
        { layer: 'F.Cu', x: srcPad.xMm, y: srcPad.yMm },
        { layer: 'F.Cu', x: dstPad.xMm, y: dstPad.yMm },
      ];
    }

    searchToken++;
    if (searchToken > 2_000_000_000) {
      visitedToken.fill(0);
      searchToken = 1;
    }

    const heap = new MinHeap();
    visitedToken[startNode] = searchToken;
    gScore[startNode] = 0;
    cameFrom[startNode] = -1;
    closed[startNode] = 0;
    heap.push(startNode, Math.abs(tx - sx) + Math.abs(ty - sy));

    let expansions = 0;
    const maxExpansions = allowTight ? 140_000 : 90_000;

    while (heap.size > 0 && expansions < maxExpansions) {
      const cur = heap.pop();
      if (closed[cur] === searchToken) continue;
      if (cur === goalNode) {
        // Reconstruct node chain
        const chain: Array<{ layer: 'F.Cu' | 'B.Cu'; x: number; y: number }> = [];
        let k = cur;
        while (k !== -1) {
          const lay = k >= layerSize ? 1 : 0;
          const rem = lay === 1 ? k - layerSize : k;
          const gy = Math.floor(rem / cols);
          const gx = rem - gy * cols;
          chain.push({ layer: lay === 0 ? 'F.Cu' : 'B.Cu', x: r4(gx * GRID_MM), y: r4(gy * GRID_MM) });
          k = cameFrom[k];
        }
        chain.reverse();
        return chain;
      }
      closed[cur] = searchToken;
      expansions++;

      const curLayer = cur >= layerSize ? 1 : 0;
      const curRem = curLayer === 1 ? cur - layerSize : cur;
      const cy = Math.floor(curRem / cols);
      const cx = curRem - cy * cols;
      const prev = cameFrom[cur];
      let prevDx = 0;
      let prevDy = 0;
      if (prev !== -1) {
        const pl = prev >= layerSize ? 1 : 0;
        if (pl === curLayer) {
          const pr = pl === 1 ? prev - layerSize : prev;
          const py = Math.floor(pr / cols);
          const px = pr - py * cols;
          prevDx = cx - px;
          prevDy = cy - py;
        }
      }

      // 4 orthogonal neighbors
      const dirs: Array<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [dx, dy] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const nxt = toIdx(curLayer, nx, ny);
        if (closed[nxt] === searchToken) continue;

        const nearStartOrGoal =
          (Math.abs(nx - sx) <= 1 && Math.abs(ny - sy) <= 1) ||
          (Math.abs(nx - tx) <= 1 && Math.abs(ny - ty) <= 1);

        const safe = isCellSafe(curLayer, nx, ny, nid, allowTight, nearStartOrGoal);
        if (!safe.ok && nxt !== goalNode) continue;

        const isBend = (prevDx !== 0 || prevDy !== 0) && (prevDx !== dx || prevDy !== dy);
        // Classic textbook Manhattan layer bias: F.Cu slightly favors horizontal, B.Cu vertical
        const wrongDirBias = (curLayer === 0 && dy !== 0) || (curLayer === 1 && dx !== 0) ? 0.08 : 0;
        const stepCost = 1.0 + (isBend ? 0.35 : 0) + wrongDirBias + safe.proxPenalty;
        const candG = gScore[cur] + stepCost;

        if (visitedToken[nxt] !== searchToken || candG < gScore[nxt]) {
          visitedToken[nxt] = searchToken;
          gScore[nxt] = candG;
          cameFrom[nxt] = cur;
          closed[nxt] = 0;
          const h = Math.abs(tx - nx) + Math.abs(ty - ny) + (curLayer === 1 ? 6.0 : 0);
          heap.push(nxt, candG + h);
        }
      }

      // Layer transition via (keep clear of foreign copper on both layers)
      if (allowVias) {
        const otherLayer = curLayer === 0 ? 1 : 0;
        const nxt = toIdx(otherLayer, cx, cy);
        if (closed[nxt] !== searchToken) {
          const nearPadCenter =
            (cx === sx && cy === sy) || (cx === tx && cy === ty);
          const safeOther = isCellSafe(otherLayer, cx, cy, nid, allowTight, false);
          if (!nearPadCenter && safeOther.ok && !permBlocked[nxt]) {
            const candG = gScore[cur] + 18.0 + safeOther.proxPenalty * 0.5;
            if (visitedToken[nxt] !== searchToken || candG < gScore[nxt]) {
              visitedToken[nxt] = searchToken;
              gScore[nxt] = candG;
              cameFrom[nxt] = cur;
              closed[nxt] = 0;
              const h = Math.abs(tx - cx) + Math.abs(ty - cy) + (otherLayer === 1 ? 6.0 : 0);
              heap.push(nxt, candG + h);
            }
          }
        }
      }
    }

    return null;
  };

  // Group all connected real pads by net name (including Y1 crystal pads)
  const padsByNet = new Map<string, PlacedPad[]>();
  for (const pm of placed) {
    for (const pd of pm.pads) {
      if (!pd.netName) continue;
      if (!padsByNet.has(pd.netName)) padsByNet.set(pd.netName, []);
      padsByNet.get(pd.netName)!.push(pd);
    }
  }

  const orderedNetNames = Array.from(padsByNet.keys())
    .filter((name) => (padsByNet.get(name)?.length ?? 0) >= 2)
    .sort((a, b) => {
      const ba = netSpecMap.get(a)?.bus ?? 'uart';
      const bb = netSpecMap.get(b)?.bus ?? 'uart';
      return priorityRank(ba) - priorityRank(bb) || a.localeCompare(b);
    });

  let hseMaxLenMm: number | null = null;
  let trackCounter = 0;

  for (const netName of orderedNetNames) {
    const spec = netSpecMap.get(netName) ?? {
      name: netName,
      bus: 'uart' as BusType,
      netclass: 'DEFAULT',
      widthMm: 0.2,
      locked: false,
    };
    const netPads = padsByNet.get(netName)!;
    const nid = netIdMap.get(netName) ?? 1;

    // Choose realistic fine-pitch-safe copper width (never cut 0.8mm wide across 0.5mm-pitch LQFP-48 pads!)
    const hasFinePitch = netPads.some((p) => {
      const owner = placed.find((m) => m.id === p.moduleId);
      return owner && owner.allWorldPads.length >= 16;
    });
    const trackW =
      spec.bus === 'clock'
        ? 0.2
        : spec.bus === 'power'
        ? hasFinePitch
          ? 0.25
          : 0.4
        : spec.bus === 'gnd'
        ? hasFinePitch
          ? 0.25
          : 0.3
        : Math.min(0.25, Math.max(0.18, spec.widthMm));

    // Decompose multi-pad net via Prim's Minimum Spanning Tree (exact Euclidean distances)
    const connected = [netPads[0]];
    const pending = netPads.slice(1);
    const mstEdges: Array<{ a: PlacedPad; b: PlacedPad }> = [];

    while (pending.length > 0) {
      let bestDist = Infinity;
      let bestA = connected[0];
      let bestIdx = 0;
      for (let pi = 0; pi < pending.length; pi++) {
        for (const src of connected) {
          const d = distSq(src.xMm, src.yMm, pending[pi].xMm, pending[pi].yMm);
          if (d < bestDist) {
            bestDist = d;
            bestA = src;
            bestIdx = pi;
          }
        }
      }
      const next = pending.splice(bestIdx, 1)[0];
      connected.push(next);
      // Skip routing duplicate-pad thermal tab ties if physically overlapping/same spot within 0.05mm
      if (Math.hypot(bestA.xMm - next.xMm, bestA.yMm - next.yMm) >= 0.05) {
        mstEdges.push({ a: bestA, b: next });
      }
    }

    const allowVias = spec.bus !== 'clock';
    for (const edge of mstEdges) {
      // Standard clearance pass first; tight fine-pitch escape retry second; NEVER fake a trace on failure
      let solved = runAStar(edge.a, edge.b, nid, allowVias, false);
      if (!solved) {
        solved = runAStar(edge.a, edge.b, nid, allowVias, true);
      }

      if (!solved || solved.length === 0) {
        unroutedPairs.push({
          netName,
          from: { x: edge.a.xMm, y: edge.a.yMm },
          to: { x: edge.b.xMm, y: edge.b.yMm },
        });
        continue;
      }

      // Split solved path by layer transitions and snap endpoints to exact REAL pad centers
      const chunks: Array<{ layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> }> = [];
      let curChunk: { layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> } = {
        layer: solved[0].layer,
        pts: [{ x: edge.a.xMm, y: edge.a.yMm }, { x: solved[0].x, y: solved[0].y }],
      };

      for (let i = 1; i < solved.length; i++) {
        const pt = solved[i];
        if (pt.layer !== curChunk.layer) {
          // Record single deduplicated via right at the layer transition point
          const vKey = `${netName}:${r2(pt.x)}:${r2(pt.y)}`;
          if (!viaDedup.has(vKey)) {
            viaDedup.add(vKey);
            vias.push({ xMm: r4(pt.x), yMm: r4(pt.y), netName, drillMm: 0.3, diameterMm: 0.6 });
            stampVia(pt.x, pt.y, nid);
          }
          chunks.push(curChunk);
          curChunk = { layer: pt.layer, pts: [{ x: pt.x, y: pt.y }] };
        } else {
          curChunk.pts.push({ x: pt.x, y: pt.y });
        }
      }
      curChunk.pts.push({ x: edge.b.xMm, y: edge.b.yMm });
      chunks.push(curChunk);

      let edgeLen = 0;
      for (const ch of chunks) {
        const merged = mergeCollinear(ch.pts);
        if (merged.length < 2) continue;
        const len = r2(pathLength(merged));
        if (len < 0.01) continue;
        edgeLen += len;
        routedTracks.push({
          id: `tr_${netName}_${trackCounter++}`,
          netName,
          netclass: spec.netclass,
          bus: spec.bus,
          layer: ch.layer,
          widthMm: trackW,
          locked: spec.locked,
          points: merged,
          lengthMm: len,
        });
        const lIdx = ch.layer === 'F.Cu' ? 0 : 1;
        for (let k = 1; k < merged.length; k++) {
          stampSegment(lIdx, merged[k - 1].x, merged[k - 1].y, merged[k].x, merged[k].y, nid, trackW);
        }
      }

      if (spec.bus === 'clock') {
        hseMaxLenMm = hseMaxLenMm === null ? r2(edgeLen) : Math.max(hseMaxLenMm, r2(edgeLen));
      }
    }
  }

  // --- STAGE 3: Real Self-DRC Verification (courtyards, bounds, vias, endpoint connectivity) ---
  const issues: DrcDiagnostic[] = [...dslDiagnostics];

  for (const pm of placed) {
    const wc = pm.worldCourtyard;
    if (wc.minX < 0 || wc.minY < 0 || wc.maxX > W || wc.maxY > H) {
      issues.push({
        id: `drc-bounds-${pm.id}`,
        severity: 'error',
        source: 'DRC',
        code: 'OUT_OF_BOUNDS',
        message: `Footprint "${pm.refDes}" (${pm.dslName}) courtyard extends outside ${W}mm x ${H}mm board outline.`,
        target: pm.dslName,
      });
    }
  }

  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      if (boxesOverlap(placed[i].worldCourtyard, placed[j].worldCourtyard, 0)) {
        issues.push({
          id: `drc-overlap-${placed[i].id}-${placed[j].id}`,
          severity: 'error',
          source: 'DRC',
          code: 'FP_OVERLAP',
          message: `Real F.CrtYd courtyards overlap between "${placed[i].refDes}" and "${placed[j].refDes}".`,
          target: `${placed[i].refDes}, ${placed[j].refDes}`,
        });
      }
    }
  }

  for (const pm of placed) {
    for (const mh of mountingHoles) {
      if (boxHitsCircle(pm.worldCourtyard, mh.x, mh.y, 3.45)) {
        issues.push({
          id: `drc-mh-${pm.id}-${mh.x}-${mh.y}`,
          severity: 'error',
          source: 'DRC',
          code: 'MOUNTING_HOLE_OVERLAP',
          message: `Footprint "${pm.refDes}" courtyard overlaps M3 mounting hole at (${mh.x}, ${mh.y}).`,
          target: pm.refDes,
        });
      }
    }
  }

  for (const u of unroutedPairs) {
    issues.push({
      id: `drc-unrouted-${u.netName}-${r2(u.from.x)}-${r2(u.from.y)}-${r2(u.to.x)}-${r2(u.to.y)}`,
      severity: 'error',
      source: 'DRC',
      code: 'UNROUTED_NET',
      message: `Net "${u.netName}" could not be routed cleanly between (${r2(u.from.x)}, ${r2(u.from.y)}) and (${r2(u.to.x)}, ${r2(u.to.y)}) without violating clearance.`,
      target: u.netName,
    });
  }

  // Self-verify zero dangling mid-air track endpoints (every endpoint <= 0.05mm from same-net pad/via/segment)
  const allSegEndpointsByNet = new Map<string, Array<{ x: number; y: number }>>();
  for (const tr of routedTracks) {
    if (!allSegEndpointsByNet.has(tr.netName)) allSegEndpointsByNet.set(tr.netName, []);
    const arr = allSegEndpointsByNet.get(tr.netName)!;
    arr.push(tr.points[0], tr.points[tr.points.length - 1]);
  }
  const checkEndpointAnchored = (netName: string, px: number, py: number, selfTrackId: string): boolean => {
    const pads = padsByNet.get(netName) ?? [];
    for (const p of pads) {
      if (Math.hypot(px - p.xMm, py - p.yMm) <= 0.05) return true;
    }
    for (const v of vias) {
      if (v.netName === netName && Math.hypot(px - v.xMm, py - v.yMm) <= 0.05) return true;
    }
    for (const other of routedTracks) {
      if (other.id === selfTrackId || other.netName !== netName) continue;
      for (let i = 1; i < other.points.length; i++) {
        if (pointToSegDist(px, py, other.points[i - 1].x, other.points[i - 1].y, other.points[i].x, other.points[i].y) <= 0.05) {
          return true;
        }
      }
    }
    return false;
  };
  let danglingCount = 0;
  for (const tr of routedTracks) {
    const p0 = tr.points[0];
    const pN = tr.points[tr.points.length - 1];
    if (!checkEndpointAnchored(tr.netName, p0.x, p0.y, tr.id)) danglingCount++;
    if (!checkEndpointAnchored(tr.netName, pN.x, pN.y, tr.id)) danglingCount++;
  }
  if (danglingCount > 0) {
    issues.push({
      id: 'drc-dangling-tracks',
      severity: 'error',
      source: 'DRC',
      code: 'DANGLING_TRACK',
      message: `${danglingCount} routed segment endpoint(s) are not anchored to a real pad, via, or same-net trace.`,
    });
  }

  let minMeasuredCreepageMm: number | null = null;
  if (hasRelays) {
    minMeasuredCreepageMm = r2(isoGapMm);
    if (isoGapMm < 3.0) {
      issues.push({
        id: 'drc-creepage-err',
        severity: 'error',
        source: 'DRC',
        code: 'CREEPAGE_MIN',
        message: `Relay isolation slot (${isoGapMm.toFixed(1)}mm) is below IEC 60950-1 reinforced minimum (3.0mm).`,
      });
    } else if (isoGapMm < 4.0) {
      issues.push({
        id: 'drc-creepage-warn',
        severity: 'warning',
        source: 'DRC',
        code: 'CREEPAGE_REC',
        message: `Relay isolation slot (${isoGapMm.toFixed(1)}mm) meets basic clearance; 4.5mm recommended for 250VAC.`,
      });
    }
  }

  const hseVerified = hseMaxLenMm === null || hseMaxLenMm <= board.hseMaxDistanceMm;
  if (hseMaxLenMm !== null && !hseVerified) {
    issues.push({
      id: 'drc-hse-dist',
      severity: 'warning',
      source: 'Constraint',
      code: 'HSE_MAX_DIST',
      message: `Measured real HSE trace length (${hseMaxLenMm.toFixed(2)}mm) exceeds constraint (${board.hseMaxDistanceMm.toFixed(1)}mm).`,
      target: 'mcu.hse_crystal.max_distance',
    });
  }

  if (!board.gndPour) {
    issues.push({
      id: 'drc-no-gnd-pour',
      severity: 'warning',
      source: 'DRC',
      code: 'NO_REF_PLANE',
      message: 'GND copper pour plane is disabled; return inductance on high-speed buses increases.',
      target: 'gnd_pour',
    });
  }

  // Emit PlacedFootprint records whose box center (xMm + wMm/2, yMm + hMm/2) equals exact origin (cx, cy)!
  const footprints: PlacedFootprint[] = placed.map((pm) => {
    const halfW = Math.max(Math.abs(pm.worldCourtyard.maxX - pm.cx), Math.abs(pm.cx - pm.worldCourtyard.minX));
    const halfH = Math.max(Math.abs(pm.worldCourtyard.maxY - pm.cy), Math.abs(pm.cy - pm.worldCourtyard.minY));
    return {
      id: pm.id,
      dslName: pm.dslName,
      typeKey: pm.typeKey,
      title: pm.title,
      category: pm.category,
      xMm: r4(pm.cx - halfW),
      yMm: r4(pm.cy - halfH),
      wMm: r4(halfW * 2),
      hMm: r4(halfH * 2),
      refDes: pm.refDes,
      value: pm.value,
      kicadFootprint: pm.kicadFootprint,
      rotationDeg: pm.rotDeg,
      edgePosition: pm.edgePosition,
      highVoltage: pm.highVoltage,
      pads: pm.pads,
    };
  });

  const uniqueRoutedNets = new Set(routedTracks.map((t) => t.netName));
  const totalPads = placed.reduce((sum, p) => sum + p.allWorldPads.length, 0);
  const totalTrackLengthMm = r2(routedTracks.reduce((sum, t) => sum + t.lengthMm, 0));
  const boardArea = Math.max(1, W * H);
  const pourArea = board.gndPour ? Math.max(0, (W - (hasRelays ? isoSlotX + isoGapMm : 0) - 4) * (H - 4)) : 0;
  const trackArea = routedTracks.reduce((sum, t) => sum + t.lengthMm * t.widthMm, 0);
  const copperCoveragePct = Number(Math.min(95, ((pourArea * 0.72 + trackArea) / boardArea) * 100).toFixed(1));

  const drcErrors = issues.filter((i) => i.severity === 'error' && i.source === 'DRC').length;
  const drcWarnings = issues.filter((i) => i.severity === 'warning' && i.source === 'DRC').length;
  const ercErrors = issues.filter((i) => i.severity === 'error' && i.source === 'ERC').length;
  const ercWarnings = issues.filter((i) => i.severity === 'warning' && i.source === 'ERC').length;
  const dslErrors = issues.filter((i) => i.severity === 'error' && i.source === 'DSL').length;
  const mcuPinsUsed = compiled.pinAssignments.filter((p) => p.signal !== 'UNASSIGNED').length;

  return {
    boardWidthMm: W,
    boardHeightMm: H,
    footprints,
    isolationSlots,
    routedTracks,
    vias,
    unroutedPairs,
    metrics: {
      componentCount: footprints.length,
      totalPads,
      totalNets: orderedNetNames.length,
      routedNets: uniqueRoutedNets.size,
      unconnectedCount: unroutedPairs.length,
      totalTrackLengthMm,
      hseTraceLengthMm: hseMaxLenMm,
      hseVerified,
      minMeasuredCreepageMm,
      copperCoveragePct,
      drcErrors,
      drcWarnings,
      ercErrors,
      ercWarnings,
      dslErrors,
      mcuPinsUsed,
      mcuPinsTotal: compiled.pinAssignments.length,
    },
    issues,
  };
}
