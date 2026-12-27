import {
  buildSchematicRefPlan,
  type RealBBox,
  type RealFootprintPad,
  type ResolvedKiCadAssets,
  type ResolvedSupportPartAsset,
} from '../shared/kicadExporter.ts';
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
  parentId?: string;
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
  isSupport?: boolean;
  supportGroup?: ResolvedSupportPartAsset['group'];
  matingDirLocal?: { dx: -1 | 0 | 1; dy: -1 | 0 | 1; source: string } | null;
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
const SUPPORT_GAP_MM = 1.5;
const CRYSTAL_MCU_GAP_MM = 2.1;
const MIN_TRACK_CLEAR_MM = 0.2;
const MIN_PAD_CLEAR_MM = 0.16;
const MIN_VIA_DIAM_MM = 0.6;
const MIN_VIA_DRILL_MM = 0.3;
const MIN_VIA_CLEAR_MM = 0.2;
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

/**
 * Returns the exact footprint origin (ox, oy) whose rotated F.CrtYd center lands at (worldCx, worldCy).
 * Critical for asymmetric KiCad thru-hole footprints where Pin 1 is at (0, 0) instead of body center!
 */
function originForWorldCrtCenter(
  worldCx: number,
  worldCy: number,
  rotDeg: number,
  localCrt: RealBBox
): { ox: number; oy: number } {
  const lx = (localCrt.minX + localCrt.maxX) / 2;
  const ly = (localCrt.minY + localCrt.maxY) / 2;
  const off = transformLocalPoint(0, 0, rotDeg, lx, ly);
  return { ox: worldCx - off.x, oy: worldCy - off.y };
}

/**
 * Returns the exact KiCad rotationDeg (0/90/180/270) that aligns a footprint's real local mating/cable-entry
 * direction with the desired board-edge outward normal (e.g. top=(0,-1), bottom=(0,+1), left=(-1,0), right=(+1,0)).
 */
function rotationForOutwardDir(
  localDir: { dx: -1 | 0 | 1; dy: -1 | 0 | 1 },
  targetDir: { dx: -1 | 0 | 1; dy: -1 | 0 | 1 }
): number {
  for (const rotDeg of ROTATIONS) {
    const r = transformLocalPoint(0, 0, rotDeg, localDir.dx, localDir.dy);
    if (Math.round(r.x) === targetDir.dx && Math.round(r.y) === targetDir.dy) {
      return rotDeg;
    }
  }
  return 0;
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

function classifyNetBus(netName: string, fallback: BusType = 'uart'): BusType {
  const u = netName.toUpperCase();
  if (u === 'GND' || u === 'AGND' || u === 'VSS' || u === 'VSSA') return 'gnd';
  if (u === 'VDD_3V3' || u === '+5V' || u.startsWith('VIN_')) return 'power';
  if (u.startsWith('HSE_') || u === 'W5500_XI' || u === 'W5500_XO') return 'clock';
  if (u.startsWith('SPI')) return 'spi';
  if (u.startsWith('ETH_')) return 'spi'; // high-speed Ethernet differential/PHY priority
  if (u.startsWith('USB')) return 'usb';
  if (u.startsWith('CAN')) return 'can';
  if (u.startsWith('I2C')) return 'i2c';
  if (u.startsWith('USART') || u.startsWith('RS485_')) return 'uart';
  if (u.startsWith('SWD')) return 'swd';
  if (u.startsWith('RELAY_')) return 'relay';
  return fallback;
}

function priorityRank(bus: BusType, netName = ''): number {
  const u = netName.toUpperCase();
  if (u.startsWith('HSE_') || u === 'W5500_XI' || u === 'W5500_XO') return 0;
  if (u.startsWith('ETH_')) return 1;
  const map: Record<BusType, number> = {
    clock: 0,
    spi: 2,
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
    clock: 7.0,
    spi: 4.5,
    usb: 4.0,
    can: 2.8,
    i2c: 2.4,
    uart: 2.2,
    swd: 1.6,
    relay: 1.2,
    power: 0.9,
    gnd: 0.25,
  };
  return map[bus] ?? 1.0;
}

function edgeTargetPoint(edge: EdgePosition | undefined, W: number, H: number, logicLeft: number): { x: number; y: number } | null {
  if (!edge) return null;
  const lw = W - logicLeft;
  switch (edge) {
    case 'top_right':
      return { x: W - 18, y: 12 };
    case 'top_left':
      return { x: logicLeft + 18, y: 12 };
    case 'top_center':
      return { x: logicLeft + lw * 0.56, y: 12 };
    case 'bottom_left':
      return { x: logicLeft + 16, y: H - 9 };
    case 'bottom_right':
      return { x: W - 16, y: H - 9 };
    case 'bottom_center':
      return { x: logicLeft + lw * 0.5, y: H - 9 };
    case 'left':
      return { x: logicLeft + 5, y: H * 0.5 };
    case 'right':
      return { x: W - 5, y: H * 0.5 };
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

function pointToRectDist(px: number, py: number, rx: number, ry: number, hw: number, hh: number): number {
  const dx = Math.max(Math.abs(px - rx) - hw, 0);
  const dy = Math.max(Math.abs(py - ry) - hh, 0);
  return Math.hypot(dx, dy);
}

function segToRectDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rx: number,
  ry: number,
  hw: number,
  hh: number
): number {
  // Exact for axis-aligned segments and conservative high-resolution check for any short diagonal stub
  const dx = Math.abs(bx - ax);
  const dy = Math.abs(by - ay);
  if (dx < 1e-6) {
    const xDist = Math.max(Math.abs(ax - rx) - hw, 0);
    const yMin = Math.min(ay, by);
    const yMax = Math.max(ay, by);
    const yDist = yMax < ry - hh ? ry - hh - yMax : yMin > ry + hh ? yMin - (ry + hh) : 0;
    return Math.hypot(xDist, yDist);
  }
  if (dy < 1e-6) {
    const yDist = Math.max(Math.abs(ay - ry) - hh, 0);
    const xMin = Math.min(ax, bx);
    const xMax = Math.max(ax, bx);
    const xDist = xMax < rx - hw ? rx - hw - xMax : xMin > rx + hw ? xMin - (rx + hw) : 0;
    return Math.hypot(xDist, yDist);
  }
  const len = Math.hypot(dx, dy);
  const steps = Math.max(4, Math.ceil(len / 0.05));
  let best = Infinity;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const d = pointToRectDist(ax + (bx - ax) * t, ay + (by - ay) * t, rx, ry, hw, hh);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

function segToSegDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): number {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return 0;
  return Math.min(
    pointToSegDist(cx, cy, ax, ay, bx, by),
    pointToSegDist(dx, dy, ax, ay, bx, by),
    pointToSegDist(ax, ay, cx, cy, dx, dy),
    pointToSegDist(bx, by, cx, cy, dx, dy)
  );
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
 * on ALL real parsed `.kicad_mod` pads, drill sizes, and `F.CrtYd` courtyard bounding boxes
 * matching the expanded modular schematic 1-to-1 (ICs, crystals, passives, diodes, connectors).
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

  const { moduleRefMap, supportRefMap } = buildSchematicRefPlan(compiled, resolved);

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
    ? Math.max(Math.abs(mhAsset.courtyard.maxX), Math.abs(mhAsset.courtyard.maxY), 3.45) + 0.5
    : 3.95;
  const mountingHoles = board.mountingHoles
    ? [
        { x: 4, y: 4, r: mhRadius },
        { x: W - 4, y: 4, r: mhRadius },
        { x: 4, y: H - 4, r: mhRadius },
        { x: W - 4, y: H - 4, r: mhRadius },
      ]
    : [];

  // Map every main IC module's real pad numbers -> portId & netName (DSL ports + extraIcPins!)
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
    const circuit = resolved.resolvedModules?.[mod.id];
    if (circuit) {
      for (const ep of circuit.extraIcPins) {
        if (!padNumToNet.has(ep.pin.number)) {
          padNumToNet.set(ep.pin.number, ep.net);
          padNumToPort.set(ep.pin.number, ep.pin.name || ep.pin.number);
        }
      }
    }
    modBindings.set(mod.id, { padNumToPort, padNumToNet, fpAsset });
  }

  // Collect ALL expanded support components (matching .kicad_sch 1-to-1!)
  interface SupportSpec {
    id: string;
    parentMod: (typeof modules)[number];
    sp: ResolvedSupportPartAsset;
    refDes: string;
    padNumToPort: Map<string, string>;
    padNumToNet: Map<string, string>;
  }
  const allSupports: SupportSpec[] = [];
  for (const mod of modules) {
    const circuit = resolved.resolvedModules?.[mod.id];
    if (!circuit) continue;
    for (const sp of circuit.supportParts) {
      const padNumToPort = new Map<string, string>();
      const padNumToNet = new Map<string, string>();
      for (const pb of sp.pinBindings) {
        padNumToPort.set(pb.pin.number, pb.pin.name || pb.pin.number);
        padNumToNet.set(pb.pin.number, pb.net);
      }
      const id = `${mod.id}__${sp.key}`;
      const refDes = supportRefMap.get(`${mod.id}:${sp.key}`) ?? `${sp.refPrefix}?`;
      allSupports.push({ id, parentMod: mod, sp, refDes, padNumToPort, padNumToNet });
    }
  }

  // Build net metadata map including all expanded sub-circuit nets
  const netSpecMap = new Map<string, NetSpec>();
  for (const n of nets) {
    netSpecMap.set(n.name, {
      name: n.name,
      bus: classifyNetBus(n.name, n.bus),
      netclass: n.netclass,
      widthMm: n.widthMm,
      locked: n.critical || n.bus === 'clock',
    });
  }
  const ensureNetSpec = (netName: string) => {
    if (netSpecMap.has(netName)) return;
    const bus = classifyNetBus(netName, 'uart');
    netSpecMap.set(netName, {
      name: netName,
      bus,
      netclass:
        bus === 'clock'
          ? board.hseNetclass || 'CLK_8MHZ'
          : bus === 'power'
          ? 'PWR'
          : bus === 'gnd'
          ? 'PWR_GND'
          : 'SIGNAL',
      widthMm: bus === 'power' ? board.powerTrackMm : board.signalTrackMm,
      locked: bus === 'clock',
    });
  };
  for (const b of modBindings.values()) {
    for (const net of b.padNumToNet.values()) ensureNetSpec(net);
  }
  for (const sup of allSupports) {
    for (const net of sup.padNumToNet.values()) ensureNetSpec(net);
  }

  const hitsAnyConstraint = (
    box: WorldBox,
    others: PlacedMeta[],
    gapMm: number,
    isHighVoltage: boolean,
    edgeAllowanceMm = EDGE_MARGIN_MM
  ): boolean => {
    if (
      box.minX < edgeAllowanceMm ||
      box.minY < edgeAllowanceMm ||
      box.maxX > W - edgeAllowanceMm ||
      box.maxY > H - edgeAllowanceMm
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

  const placed: PlacedMeta[] = [];

  const makeModMeta = (mod: (typeof modules)[number], cx: number, cy: number, rotDeg: number): PlacedMeta => {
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
      refDes: moduleRefMap.get(mod.id) ?? 'U?',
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

  const makeSupportMeta = (sup: SupportSpec, cx: number, cy: number, rotDeg: number): PlacedMeta => {
    const wc = rotatedWorldBox(cx, cy, rotDeg, sup.sp.footprint.courtyard);
    const { placed: pPads, all } = buildWorldPads(
      cx,
      cy,
      rotDeg,
      sup.sp.footprint.realPads,
      sup.id,
      sup.padNumToPort,
      sup.padNumToNet
    );
    return {
      id: sup.id,
      parentId: sup.parentMod.id,
      dslName: `${sup.parentMod.dslName}.${sup.sp.key}`,
      typeKey: `support.${sup.sp.refPrefix}`,
      title: `${sup.parentMod.dslName} ${sup.sp.value}`,
      category: sup.parentMod.def.category,
      refDes: sup.refDes,
      value: sup.sp.value,
      kicadFootprint: sup.sp.kicadFootprint,
      cx,
      cy,
      rotDeg,
      localCourtyard: sup.sp.footprint.courtyard,
      localPads: sup.sp.footprint.realPads,
      worldCourtyard: wc,
      pads: pPads,
      allWorldPads: all,
      isSupport: true,
      supportGroup: sup.sp.group,
      matingDirLocal: sup.sp.footprint.matingDirLocal ?? null,
    };
  };

  /**
   * Finds the closest non-colliding placement whose **world F.CrtYd center** sits closest to `(targetX, targetY)`.
   * Internally converts each candidate world courtyard center `(wx, wy)` back to the exact footprint origin `(ox, oy)`
   * so asymmetric footprints (Pin 1 at `(0,0)`, e.g. RJ45 MagJack & Phoenix MKDS) never shift or flip 180°.
   * Returns exact footprint origin `{ cx: ox, cy: oy, rotDeg }` ready for `makeModMeta` / `makeSupportMeta`.
   */
  const placeNearTarget = (
    courtyard: RealBBox,
    targetX: number,
    targetY: number,
    rotOrder: readonly number[],
    isHV: boolean,
    opts?: {
      minGapList?: number[];
      radius?: number;
      step?: number;
      edgeAllowance?: number;
      scoreExtra?: (ox: number, oy: number, rotDeg: number) => number;
    }
  ): { cx: number; cy: number; rotDeg: number } => {
    const gaps = opts?.minGapList ?? [SUPPORT_GAP_MM, 0.95, 0.65, 0.35];
    const radius = opts?.radius ?? Math.max(W, H);
    const step = opts?.step ?? 1.5;
    const edgeAllow = opts?.edgeAllowance ?? EDGE_MARGIN_MM;
    const xMin = Math.max(isHV ? edgeAllow : logicLeftMm, targetX - radius);
    const xMax = Math.min(isHV && isolationSlots.length > 0 ? isolationSlots[0].xMm - edgeAllow : W - edgeAllow, targetX + radius);
    const yMin = Math.max(edgeAllow, targetY - radius);
    const yMax = Math.min(H - edgeAllow, targetY + radius);

    for (const gap of gaps) {
      let bestCost = Infinity;
      let best: { cx: number; cy: number; rotDeg: number } | null = null;
      for (let ri = 0; ri < rotOrder.length; ri++) {
        const rotDeg = rotOrder[ri];
        for (let wx = xMin; wx <= xMax; wx += step) {
          for (let wy = yMin; wy <= yMax; wy += step) {
            const { ox, oy } = originForWorldCrtCenter(wx, wy, rotDeg, courtyard);
            const wc = rotatedWorldBox(ox, oy, rotDeg, courtyard);
            if (hitsAnyConstraint(wc, placed, gap, isHV, edgeAllow)) continue;
            const dCost = Math.hypot(wx - targetX, wy - targetY);
            const extra = opts?.scoreExtra ? opts.scoreExtra(ox, oy, rotDeg) : 0;
            const c = dCost + extra + ri * 0.08;
            if (c < bestCost) {
              bestCost = c;
              best = { cx: r2(ox), cy: r2(oy), rotDeg };
            }
          }
        }
      }
      if (best) return best;
    }

    // Fallback global scan with minimal clearance before ever returning colliding position
    if (radius < Math.max(W, H)) {
      return placeNearTarget(courtyard, targetX, targetY, rotOrder, isHV, {
        minGapList: [0.35, 0.1, 0.02],
        radius: Math.max(W, H),
        step: 2.0,
        edgeAllowance: 0.9,
        scoreExtra: opts?.scoreExtra,
      });
    }

    const fbRot = rotOrder[0] ?? 0;
    const { ox, oy } = originForWorldCrtCenter(
      Math.max(6, Math.min(W - 6, targetX)),
      Math.max(6, Math.min(H - 6, targetY)),
      fbRot,
      courtyard
    );
    return { cx: r2(ox), cy: r2(oy), rotDeg: fbRot };
  };

  // --- STAGE 1: Real-World Zoned Component Placement (ALL 45 Parts!) ---
  const coreMod = modules.find((m) => m.typeKey === 'stm32f103.BluePillCore') ?? modules[0];

  // TIER 1: Lock board-edge connectors FIRST along real board perimeter, strictly oriented OUTWARD
  // using matingDirLocal inferred directly from each real `.kicad_mod` file!
  const edgeConnectors = allSupports.filter((s) => s.sp.refPrefix === 'J');
  for (const jc of edgeConnectors) {
    const cyB = jc.sp.footprint.courtyard;
    const mating = jc.sp.footprint.matingDirLocal ?? null;
    const rawW = cyB.maxX - cyB.minX;
    const rawH = cyB.maxY - cyB.minY;
    let tx = W * 0.5;
    let ty = H * 0.5;
    let rots: readonly number[] = [0];
    let edgeAllowance = 0.8;

    const lockOutward = (targetDir: { dx: -1 | 0 | 1; dy: -1 | 0 | 1 }, fallbackRot: number): number => {
      if (mating) return rotationForOutwardDir(mating, targetDir);
      return fallbackRot;
    };

    const placedDims = (rotDeg: number): { hw: number; hh: number } => {
      const box = rotatedWorldBox(0, 0, rotDeg, cyB);
      return { hw: (box.maxX - box.minX) / 2, hh: (box.maxY - box.minY) / 2 };
    };

    if (jc.sp.key === 'j_rj45') {
      const edge = jc.parentMod.edgePosition ?? board.rj45Edge ?? 'top_center';
      let targetDir: { dx: -1 | 0 | 1; dy: -1 | 0 | 1 } = { dx: 0, dy: -1 };
      if (edge === 'bottom_left' || edge === 'bottom_right' || edge === 'bottom_center') targetDir = { dx: 0, dy: 1 };
      else if (edge === 'left') targetDir = { dx: -1, dy: 0 };
      else if (edge === 'right') targetDir = { dx: 1, dy: 0 };
      const reqRot = lockOutward(targetDir, 180);
      rots = [reqRot]; // HARD LOCK outward toward cable plug!
      const { hw, hh } = placedDims(reqRot);
      const edgePt = edgeTargetPoint(edge, W, H, logicLeftMm);
      if (targetDir.dy === -1) {
        // Flush to TOP edge, cleanly right of STM32 & left of H2 mounting hole
        tx = Math.min(W - hw - 10, Math.max(logicLeftMm + hw + 28, edgePt ? edgePt.x + 8 : W * 0.62));
        ty = hh + edgeAllowance;
      } else if (targetDir.dy === 1) {
        tx = Math.min(W - hw - 10, Math.max(logicLeftMm + hw + 10, edgePt ? edgePt.x : W * 0.62));
        ty = H - hh - edgeAllowance;
      } else if (targetDir.dx === 1) {
        tx = W - hw - edgeAllowance;
        ty = Math.max(hh + 10, Math.min(H - hh - 10, edgePt ? edgePt.y : H * 0.4));
      } else {
        tx = logicLeftMm + hw + edgeAllowance;
        ty = Math.max(hh + 10, Math.min(H - hh - 10, edgePt ? edgePt.y : H * 0.4));
      }
    } else if (jc.sp.key === 'j_rs485') {
      const edge = jc.parentMod.edgePosition ?? board.rs485Edge ?? 'bottom_right';
      let targetDir: { dx: -1 | 0 | 1; dy: -1 | 0 | 1 } = { dx: 0, dy: 1 };
      if (edge === 'top_left' || edge === 'top_right' || edge === 'top_center') targetDir = { dx: 0, dy: -1 };
      else if (edge === 'right') targetDir = { dx: 1, dy: 0 };
      else if (edge === 'left') targetDir = { dx: -1, dy: 0 };
      const reqRot = lockOutward(targetDir, 0);
      rots = [reqRot]; // HARD LOCK outward wire entry!
      const { hw, hh } = placedDims(reqRot);
      const edgePt = edgeTargetPoint(edge, W, H, logicLeftMm);
      if (targetDir.dy === 1) {
        tx = Math.min(W - hw - 10, Math.max(logicLeftMm + hw + 10, edgePt ? edgePt.x : W - hw - 11));
        ty = H - hh - edgeAllowance;
      } else if (targetDir.dy === -1) {
        tx = Math.min(W - hw - 10, Math.max(logicLeftMm + hw + 10, edgePt ? edgePt.x : W - hw - 11));
        ty = hh + edgeAllowance;
      } else if (targetDir.dx === 1) {
        tx = W - hw - edgeAllowance;
        ty = Math.max(hh + 10, Math.min(H - hh - 10, edgePt ? edgePt.y : H * 0.65));
      } else {
        tx = logicLeftMm + hw + edgeAllowance;
        ty = Math.max(hh + 10, Math.min(H - hh - 10, edgePt ? edgePt.y : H * 0.65));
      }
    } else if (jc.sp.key === 'j_pwr') {
      const reqRot = lockOutward({ dx: 0, dy: 1 }, 0);
      rots = [reqRot]; // HARD LOCK outward wire entry toward bottom edge!
      const { hw, hh } = placedDims(reqRot);
      tx = Math.max(logicLeftMm + hw + 10, 20);
      ty = H - hh - edgeAllowance;
    } else if (jc.sp.key === 'j_swd') {
      // Vertical 1x4 programming header sits cleanly along the left board edge beside U1
      rots = rawH >= rawW ? [0] : [90];
      const { hw } = placedDims(rots[0]);
      tx = logicLeftMm + hw + 1.4;
      ty = H * 0.48;
      edgeAllowance = 1.2;
    } else if (jc.sp.key === 'j_can') {
      const reqRot = lockOutward({ dx: 1, dy: 0 }, 90);
      rots = [reqRot];
      const { hw } = placedDims(reqRot);
      tx = W - hw - edgeAllowance;
      ty = H * 0.5;
    }

    const pos = placeNearTarget(cyB, tx, ty, rots, false, {
      minGapList: [1.5, 0.8, 0.3],
      radius: 18,
      step: 1.0,
      edgeAllowance,
    });
    placed.push(makeSupportMeta(jc, pos.cx, pos.cy, pos.rotDeg));
  }

  // TIER 2: Place primary ICs in clean functional zones aligned to their real outward connectors
  const worldCenterOf = (pm: PlacedMeta): { x: number; y: number } => ({
    x: (pm.worldCourtyard.minX + pm.worldCourtyard.maxX) / 2,
    y: (pm.worldCourtyard.minY + pm.worldCourtyard.maxY) / 2,
  });

  const zoneTargetForModule = (mod: (typeof modules)[number]): { x: number; y: number } => {
    const ownConn = placed.find((p) => p.isSupport && p.parentId === mod.id && p.typeKey === 'support.J');
    if (mod.typeKey === 'stm32f103.BluePillCore') {
      return { x: r2(logicLeftMm + (W - logicLeftMm) * 0.33), y: r2(H * 0.46) };
    }
    if (mod.typeKey === 'w5500.EthernetModule') {
      if (ownConn) {
        const cc = worldCenterOf(ownConn);
        // Align W5500 beneath J2's rear pins with clean channel for 49.9Ω resistors AND clear of J3 at bottom
        return {
          x: r2(Math.max(logicLeftMm + 18, Math.min(W - 22, cc.x - 5))),
          y: r2(Math.max(20, Math.min(H - 18, ownConn.worldCourtyard.maxY + 12))),
        };
      }
      return { x: r2(W * 0.6), y: r2(H * 0.56) };
    }
    if (mod.typeKey === 'max485.Transceiver') {
      if (ownConn) {
        const cc = worldCenterOf(ownConn);
        return { x: r2(Math.min(W - 9, cc.x)), y: r2(Math.max(18, ownConn.worldCourtyard.minY - 12)) };
      }
      return { x: r2(W * 0.8), y: r2(H * 0.62) };
    }
    if (mod.typeKey === 'bme280.EnvSensor') {
      return { x: r2(logicLeftMm + (W - logicLeftMm) * 0.3), y: r2(Math.max(10.5, H * 0.19)) };
    }
    if (mod.typeKey === 'PowerSupply_24V_3V3') {
      if (ownConn) {
        const cc = worldCenterOf(ownConn);
        return { x: r2(Math.max(logicLeftMm + 12, cc.x - 1)), y: r2(Math.max(18, ownConn.worldCourtyard.minY - 12)) };
      }
      return { x: r2(logicLeftMm + 18), y: r2(H * 0.68) };
    }
    return { x: r2(W * 0.5), y: r2(H * 0.5) };
  };

  const orderedIcs = [...modules].sort((a, b) => {
    if (coreMod && a.id === coreMod.id) return -1;
    if (coreMod && b.id === coreMod.id) return 1;
    const rank = (tk: string) =>
      tk === 'w5500.EthernetModule'
        ? 1
        : tk === 'PowerSupply_24V_3V3'
        ? 2
        : tk === 'max485.Transceiver'
        ? 3
        : tk === 'bme280.EnvSensor'
        ? 4
        : 5;
    return rank(a.typeKey) - rank(b.typeKey);
  });

  for (const mod of orderedIcs) {
    const b = modBindings.get(mod.id)!;
    const zt = zoneTargetForModule(mod);
    const isFine = b.fpAsset.realPads.length >= 16;
    const isCore = coreMod && mod.id === coreMod.id;
    // Keep MCU upright at 0° as the anchor, and let every other IC (including W5500!) auto-orient
    // to minimize real pin-to-pin wirelength to already-placed connectors and parent MCUs.
    const rots = isCore ? ([0] as const) : ROTATIONS;
    const pos = placeNearTarget(b.fpAsset.courtyard, zt.x, zt.y, rots, Boolean(mod.def.highVoltage), {
      minGapList: isFine ? [6.2, 4.8, 3.4, 2.2] : [4.2, 3.0, 2.0, 1.2],
      radius: 22,
      step: 1.5,
      edgeAllowance: EDGE_MARGIN_MM + 0.6,
      scoreExtra: isCore
        ? undefined
        : (cx, cy, rotDeg) => {
            let hpwl = 0;
            for (const lp of b.fpAsset.realPads) {
              const net = b.padNumToNet.get(lp.number);
              if (!net || net === 'GND' || net === 'VDD_3V3' || net === '+5V' || net === 'VIN_5V') continue;
              const wp = transformLocalPoint(cx, cy, rotDeg, lp.x, lp.y);
              let best = Infinity;
              for (const other of placed) {
                for (const op of other.allWorldPads) {
                  if (op.netName === net) {
                    const d = Math.hypot(wp.x - op.x, wp.y - op.y);
                    if (d < best) best = d;
                  }
                }
              }
              if (best < Infinity) hpwl += best;
            }
            return hpwl * 0.45;
          },
    });
    placed.push(makeModMeta(mod, pos.cx, pos.cy, pos.rotDeg));
  }

  // Helper: compute centroid of target pads belonging ONLY to the parent IC / paired connector / paired crystal
  const parentPadCentroid = (
    sup: SupportSpec,
    matchNets: Set<string>,
    preferRefPrefix?: string
  ): { x: number; y: number } | null => {
    const pts: Array<{ x: number; y: number }> = [];
    for (const pm of placed) {
      if (pm.id !== sup.parentMod.id && pm.parentId !== sup.parentMod.id) continue;
      if (preferRefPrefix && !pm.refDes.startsWith(preferRefPrefix)) continue;
      for (const pd of pm.allWorldPads) {
        if (pd.netName && matchNets.has(pd.netName)) {
          pts.push({ x: pd.x, y: pd.y });
        }
      }
    }
    if (pts.length === 0) return null;
    return {
      x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
      y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
    };
  };

  // TIER 3: Place crystals (Y1 8MHz, Y2 25MHz) tightly beside their parent IC's real oscillator pads!
  const remainingSupports = allSupports.filter((s) => s.sp.refPrefix !== 'J');
  const supportPriority = (s: SupportSpec): number => {
    if (s.sp.refPrefix === 'Y') return 0;
    if (s.sp.refPrefix === 'D') return 1;
    if (s.sp.group === 'termination') return 2;
    if (s.sp.group === 'power_in' || s.sp.group === 'power_out') return 3;
    if (s.sp.group === 'config_left' || s.sp.group === 'config_right') return 4;
    if (s.sp.group === 'crystal') return 5; // load caps right beside placed crystal!
    return 6; // decoupling caps
  };
  remainingSupports.sort((a, b) => supportPriority(a) - supportPriority(b));

  for (const sup of remainingSupports) {
    const parentMeta = placed.find((p) => p.id === sup.parentMod.id);
    if (!parentMeta) continue;
    const netSet = new Set(sup.padNumToNet.values());
    const sigNets = new Set([...netSet].filter((n) => n !== 'GND' && n !== 'VDD_3V3' && n !== '+5V'));

    // Find best local anchor point near parent IC's relevant signal pins (or midpoint to connector for terminations/diodes)
    let anchor: { x: number; y: number } | null = null;
    if (sup.sp.group === 'crystal' && sup.sp.refPrefix === 'C') {
      anchor = parentPadCentroid(sup, sigNets, 'Y') ?? parentPadCentroid(sup, sigNets);
    } else if (sup.sp.group === 'termination' || sup.sp.refPrefix === 'D') {
      const pIc = parentPadCentroid(sup, sigNets.size > 0 ? sigNets : netSet, 'U');
      const pConn = parentPadCentroid(sup, sigNets.size > 0 ? sigNets : netSet, 'J');
      if (pIc && pConn) {
        anchor = { x: (pIc.x + pConn.x) / 2, y: (pIc.y + pConn.y) / 2 };
      } else {
        anchor = pIc ?? pConn;
      }
    } else if (sigNets.size > 0) {
      anchor = parentPadCentroid(sup, sigNets, 'U');
    } else {
      // Decoupling cap: hug the parent IC's VDD/GND pins directly!
      anchor = parentPadCentroid(sup, new Set(['VDD_3V3', '+5V', 'VIN_5V']), 'U');
    }
    const targetX = anchor ? anchor.x : parentMeta.cx;
    const targetY = anchor ? anchor.y : parentMeta.cy;

    const isCrystal = sup.sp.refPrefix === 'Y';
    const gapList = isCrystal ? [CRYSTAL_MCU_GAP_MM, 1.4, 0.9] : [SUPPORT_GAP_MM, 1.15, 0.85, 0.5];
    const scoreExtra = (cx: number, cy: number, rotDeg: number): number => {
      // Minimize REAL pad-to-pad distance to matching nets on parent IC / crystal / connector
      let sum = 0;
      const { all: candPads } = buildWorldPads(cx, cy, rotDeg, sup.sp.footprint.realPads, sup.id, sup.padNumToPort, sup.padNumToNet);
      for (const cp of candPads) {
        if (!cp.netName) continue;
        let minD = Infinity;
        for (const pm of placed) {
          if (pm.id !== sup.parentMod.id && pm.parentId !== sup.parentMod.id) continue;
          for (const pp of pm.allWorldPads) {
            if (pp.netName !== cp.netName) continue;
            const d = Math.hypot(cp.x - pp.x, cp.y - pp.y);
            if (d < minD) minD = d;
          }
        }
        if (Number.isFinite(minD)) {
          const w = cp.netName === 'GND' ? 0.15 : cp.netName === 'VDD_3V3' ? 0.4 : 1.0;
          sum += minD * w;
        }
      }
      return sum;
    };

    const pos = placeNearTarget(sup.sp.footprint.courtyard, targetX, targetY, ROTATIONS, false, {
      minGapList: gapList,
      radius: isCrystal ? 16 : 14,
      step: isCrystal ? 0.75 : 1.0,
      edgeAllowance: EDGE_MARGIN_MM,
      scoreExtra,
    });
    placed.push(makeSupportMeta(sup, pos.cx, pos.cy, pos.rotDeg));
  }

  // --- STAGE 2: Strict Clearance-Enforced 2-Layer Grid A* Router (0.25mm grid + exact continuous verification) ---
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
          if (distSq(wx, wy, mh.x, mh.y) < (mh.r - 0.25) * (mh.r - 0.25)) {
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

  // Flatten all real pads (including NPTH holes!) for exact continuous clearance checks
  const allRealWorldPads: Array<{
    refDes: string;
    number: string;
    netName: string;
    nid: number;
    x: number;
    y: number;
    hw: number;
    hh: number;
    isTht: boolean;
    isNp: boolean;
    ownerId: string;
  }> = [];
  const ownerById = new Map<string, PlacedMeta>();
  for (const pm of placed) {
    ownerById.set(pm.id, pm);
    for (const pd of pm.allWorldPads) {
      allRealWorldPads.push({
        refDes: pm.refDes,
        number: pd.number,
        netName: pd.netName,
        nid: pd.netName ? netIdMap.get(pd.netName) ?? -1 : -1,
        x: pd.x,
        y: pd.y,
        hw: pd.w / 2,
        hh: pd.h / 2,
        isTht: pd.type === 'thru_hole',
        isNp: pd.type === 'np_thru_hole',
        ownerId: pm.id,
      });
    }
  }

  const copperOwner = new Int16Array(totalNodes);
  const fcuBodyCost = new Float32Array(layerSize);
  const viaCourtyardCost = new Float32Array(layerSize);
  const viaHardBlocked = new Uint8Array(layerSize); // Strict real-geometry no-via zone around every pad & NPTH hole!

  // Stamp real component pads, soft F.Cu IC interior body keepouts, and courtyard via penalties
  for (const pm of placed) {
    const isThtPart = pm.allWorldPads.some((p) => p.type === 'thru_hole' || p.type === 'np_thru_hole');
    // Soft penalty keeps vias out of component courtyards whenever open board space exists
    const cMinX = Math.max(0, pm.worldCourtyard.minX - 0.15);
    const cMaxX = Math.min(W, pm.worldCourtyard.maxX + 0.15);
    const cMinY = Math.max(0, pm.worldCourtyard.minY - 0.15);
    const cMaxY = Math.min(H, pm.worldCourtyard.maxY + 0.15);
    const viaPenalty = isThtPart ? 75.0 : 190.0;
    for (let gy = toGy(cMinY); gy <= toGy(cMaxY); gy++) {
      for (let gx = toGx(cMinX); gx <= toGx(cMaxX); gx++) {
        const idx = gy * cols + gx;
        if (viaPenalty > viaCourtyardCost[idx]) viaCourtyardCost[idx] = viaPenalty;
      }
    }

    if (!pm.isSupport || pm.allWorldPads.length >= 6) {
      const padInset = pm.typeKey.includes('Y') ? 1.4 : 0.9;
      const bodyMinX = pm.worldCourtyard.minX + padInset;
      const bodyMaxX = pm.worldCourtyard.maxX - padInset;
      const bodyMinY = pm.worldCourtyard.minY + padInset;
      const bodyMaxY = pm.worldCourtyard.maxY - padInset;
      if (bodyMaxX > bodyMinX && bodyMaxY > bodyMinY) {
        for (let gy = toGy(bodyMinY); gy <= toGy(bodyMaxY); gy++) {
          for (let gx = toGx(bodyMinX); gx <= toGx(bodyMaxX); gx++) {
            fcuBodyCost[gy * cols + gx] = 28.0;
          }
        }
      }
      // Pin-row escape collar (1.35mm trace collar + 2.0mm via-free collar around multi-pin ICs like LQFP-48 / LGA-8 / SOIC-8):
      // Strongly discourages foreign traces & 0.6mm vias from blocking neighboring pins' straight front-door exits!
      if (!pm.isSupport && pm.allWorldPads.length >= 8) {
        const collar = 1.35;
        const cMinX = Math.max(0, pm.worldCourtyard.minX - collar);
        const cMaxX = Math.min(W, pm.worldCourtyard.maxX + collar);
        const cMinY = Math.max(0, pm.worldCourtyard.minY - collar);
        const cMaxY = Math.min(H, pm.worldCourtyard.maxY + collar);
        for (let gy = toGy(cMinY); gy <= toGy(cMaxY); gy++) {
          for (let gx = toGx(cMinX); gx <= toGx(cMaxX); gx++) {
            const idx = gy * cols + gx;
            if (fcuBodyCost[idx] < 18.0) fcuBodyCost[idx] = 18.0;
          }
        }
        if (pm.allWorldPads.length >= 16) {
          const vCollar = 1.6;
          const vMinX = Math.max(0, pm.worldCourtyard.minX - vCollar);
          const vMaxX = Math.min(W, pm.worldCourtyard.maxX + vCollar);
          const vMinY = Math.max(0, pm.worldCourtyard.minY - vCollar);
          const vMaxY = Math.min(H, pm.worldCourtyard.maxY + vCollar);
          for (let gy = toGy(vMinY); gy <= toGy(vMaxY); gy++) {
            for (let gx = toGx(vMinX); gx <= toGx(vMaxX); gx++) {
              const idx = gy * cols + gx;
              if (viaCourtyardCost[idx] < 55.0) viaCourtyardCost[idx] = 55.0;
            }
          }
        }
      }
    }

    for (const pd of pm.allWorldPads) {
      const nid = pd.netName ? netIdMap.get(pd.netName) ?? -1 : -1;
      const hx = pd.w / 2;
      const hy = pd.h / 2;
      // Rasterize pad copper onto grid (tiny 0.05mm inset on fine-pitch pads prevents adjacent 0.5mm-pitch
      // LQFP pads from blooming together into an impassable wall; exact continuous checks use FULL pad sizes!)
      const gridHx = hx < 0.25 ? Math.max(0.05, hx - 0.06) : Math.max(0.08, hx - 0.02);
      const gridHy = hy < 0.25 ? Math.max(0.05, hy - 0.06) : Math.max(0.08, hy - 0.02);
      const x0 = toGx(pd.x - gridHx);
      const x1 = toGx(pd.x + gridHx);
      const y0 = toGy(pd.y - gridHy);
      const y1 = toGy(pd.y + gridHy);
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
      // Never drop a via on top of or within real copper clearance of ANY pad (prevents via-in-pad & via-to-pad violations!)
      const vr = MIN_VIA_DIAM_MM / 2 + MIN_VIA_CLEAR_MM + 0.02;
      for (let gy = toGy(pd.y - hy - vr); gy <= toGy(pd.y + hy + vr); gy++) {
        const wy = gy * GRID_MM;
        for (let gx = toGx(pd.x - hx - vr); gx <= toGx(pd.x + hx + vr); gx++) {
          const wx = gx * GRID_MM;
          if (pointToRectDist(wx, wy, pd.x, pd.y, hx, hy) < vr) {
            viaHardBlocked[gy * cols + gx] = 1;
          }
        }
      }
    }
  }

  const baseCopperOwner = copperOwner.slice();
  const baseViaHardBlocked = viaHardBlocked.slice();
  let activeRrAttempt = 0;

  const routedTracks: RoutedTrack[] = [];
  const vias: PcbVia[] = [];
  const viaDedup = new Set<string>();
  const unroutedPairs: Array<{ netName: string; from: { x: number; y: number }; to: { x: number; y: number } }> = [];

  // Active segments indexed by layer for fast exact continuous clearance queries during routing
  type ActiveSeg = { layer: 0 | 1; netName: string; nid: number; w: number; ax: number; ay: number; bx: number; by: number };
  const activeSegs: ActiveSeg[] = [];

  // 4mm spatial grid index so exact continuous clearance checks run in O(local) instead of O(all items)
  const SP_CELL = 4.0;
  const spCols = Math.max(1, Math.ceil(W / SP_CELL) + 1);
  const spRows = Math.max(1, Math.ceil(H / SP_CELL) + 1);
  const spSize = spCols * spRows;
  const toSpX = (x: number) => Math.max(0, Math.min(spCols - 1, Math.floor(x / SP_CELL)));
  const toSpY = (y: number) => Math.max(0, Math.min(spRows - 1, Math.floor(y / SP_CELL)));

  const padBuckets: number[][] = Array.from({ length: spSize }, () => []);
  const viaBuckets: number[][] = Array.from({ length: spSize }, () => []);
  const segBuckets: [number[][], number[][]] = [
    Array.from({ length: spSize }, () => []),
    Array.from({ length: spSize }, () => []),
  ];

  const insertPadBucket = (idx: number) => {
    const p = allRealWorldPads[idx];
    const x0 = toSpX(p.x - p.hw - 0.5);
    const x1 = toSpX(p.x + p.hw + 0.5);
    const y0 = toSpY(p.y - p.hh - 0.5);
    const y1 = toSpY(p.y + p.hh + 0.5);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) padBuckets[gy * spCols + gx].push(idx);
    }
  };
  for (let i = 0; i < allRealWorldPads.length; i++) insertPadBucket(i);

  const insertViaBucket = (idx: number) => {
    const v = vias[idx];
    const r = v.diameterMm / 2 + 0.5;
    const x0 = toSpX(v.xMm - r);
    const x1 = toSpX(v.xMm + r);
    const y0 = toSpY(v.yMm - r);
    const y1 = toSpY(v.yMm + r);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) viaBuckets[gy * spCols + gx].push(idx);
    }
  };

  const insertSegBucket = (idx: number) => {
    const s = activeSegs[idx];
    const pad = s.w / 2 + 0.5;
    const x0 = toSpX(Math.min(s.ax, s.bx) - pad);
    const x1 = toSpX(Math.max(s.ax, s.bx) + pad);
    const y0 = toSpY(Math.min(s.ay, s.by) - pad);
    const y1 = toSpY(Math.max(s.ay, s.by) + pad);
    const grid = segBuckets[s.layer];
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) grid[gy * spCols + gx].push(idx);
    }
  };

  let padStamp = 1;
  const padSeen = new Int32Array(Math.max(1, allRealWorldPads.length));
  let viaStamp = 1;
  let viaSeen = new Int32Array(256);
  let segStamp = 1;
  let segSeen = new Int32Array(1024);

  const gScore = new Float32Array(totalNodes);
  const cameFrom = new Int32Array(totalNodes);
  const closed = new Int32Array(totalNodes); // FIXED: Int32Array (previously Uint8Array wrapped at 255!)
  const visitedToken = new Int32Array(totalNodes);
  const viaCacheToken = new Int32Array(layerSize);
  const viaCacheOk = new Uint8Array(layerSize);
  let searchToken = 1;

  const isViaInsideAnySmdCourtyard = (x: number, y: number): boolean => {
    for (const pm of placed) {
      if (pm.allWorldPads.some((p) => p.type === 'thru_hole' || p.type === 'np_thru_hole')) continue;
      if (
        x >= pm.worldCourtyard.minX &&
        x <= pm.worldCourtyard.maxX &&
        y >= pm.worldCourtyard.minY &&
        y <= pm.worldCourtyard.maxY
      ) {
        return true;
      }
    }
    return false;
  };

  /**
   * Exact continuous clearance check for a via against ALL real foreign pads (incl. NPTH),
   * ALL existing vias, ALL existing tracks on BOTH layers, board edges, mounting holes, and slots.
   */
  const isViaSafeExact = (
    vx: number,
    vy: number,
    nid: number,
    minClearMm = MIN_VIA_CLEAR_MM,
    viaDiamMm = MIN_VIA_DIAM_MM
  ): boolean => {
    const r = viaDiamMm / 2;
    if (vx < TRACE_EDGE_MARGIN_MM + r || vx > W - TRACE_EDGE_MARGIN_MM - r) return false;
    if (vy < TRACE_EDGE_MARGIN_MM + r || vy > H - TRACE_EDGE_MARGIN_MM - r) return false;
    for (const mh of mountingHoles) {
      if (Math.hypot(vx - mh.x, vy - mh.y) < mh.r + r - 0.1) return false;
    }
    for (const slot of isolationSlots) {
      if (pointToRectDist(vx, vy, slot.xMm + slot.wMm / 2, slot.yMm + slot.hMm / 2, slot.wMm / 2, slot.hMm / 2) < r + 0.5) {
        return false;
      }
    }
    const reach = r + Math.max(minClearMm, MIN_VIA_CLEAR_MM) + 0.2;
    const x0 = toSpX(vx - reach);
    const x1 = toSpX(vx + reach);
    const y0 = toSpY(vy - reach);
    const y1 = toSpY(vy + reach);

    const ps = ++padStamp;
    if (ps > 2_000_000_000) { padSeen.fill(0); padStamp = 1; }
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const b = padBuckets[gy * spCols + gx];
        for (let i = 0; i < b.length; i++) {
          const pi = b[i];
          if (padSeen[pi] === ps) continue;
          padSeen[pi] = ps;
          const p = allRealWorldPads[pi];
          if (p.nid === nid && !p.isNp) continue;
          if (pointToRectDist(vx, vy, p.x, p.y, p.hw, p.hh) - r < minClearMm) return false;
        }
      }
    }

    const viaViaClr = Math.max(minClearMm, MIN_VIA_CLEAR_MM);
    if (viaSeen.length < vias.length + 1) viaSeen = new Int32Array(Math.max(viaSeen.length * 2, vias.length + 16));
    const vs = ++viaStamp;
    if (vs > 2_000_000_000) { viaSeen.fill(0); viaStamp = 1; }
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const b = viaBuckets[gy * spCols + gx];
        for (let i = 0; i < b.length; i++) {
          const vi = b[i];
          if (viaSeen[vi] === vs) continue;
          viaSeen[vi] = vs;
          const v = vias[vi];
          const vn = netIdMap.get(v.netName) ?? -1;
          if (vn === nid) continue;
          if (Math.hypot(vx - v.xMm, vy - v.yMm) - r - v.diameterMm / 2 < viaViaClr) return false;
        }
      }
    }

    if (segSeen.length < activeSegs.length + 1) segSeen = new Int32Array(Math.max(segSeen.length * 2, activeSegs.length + 64));
    const ss = ++segStamp;
    if (ss > 2_000_000_000) { segSeen.fill(0); segStamp = 1; }
    for (let lay = 0; lay < 2; lay++) {
      const grid = segBuckets[lay];
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          const b = grid[gy * spCols + gx];
          for (let i = 0; i < b.length; i++) {
            const si = b[i];
            if (segSeen[si] === ss) continue;
            segSeen[si] = ss;
            const s = activeSegs[si];
            if (s.nid === nid) continue;
            if (pointToSegDist(vx, vy, s.ax, s.ay, s.bx, s.by) - r - s.w / 2 < minClearMm) return false;
          }
        }
      }
    }
    return true;
  };

  /**
   * Exact continuous clearance check for a copper segment against ALL real foreign pads on that layer,
   * ALL foreign vias on both layers, and ALL foreign segments on the same layer.
   */
  const isSegmentClearExact = (
    layerIdx: 0 | 1,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    widthMm: number,
    nid: number,
    minPadClearMm = MIN_PAD_CLEAR_MM,
    minTrackClearMm = MIN_TRACK_CLEAR_MM
  ): boolean => {
    const hw = widthMm / 2;
    const margin = hw + Math.max(minPadClearMm, minTrackClearMm) + 0.1;
    const minX = Math.min(ax, bx) - margin;
    const maxX = Math.max(ax, bx) + margin;
    const minY = Math.min(ay, by) - margin;
    const maxY = Math.max(ay, by) + margin;

    if (
      Math.min(ax, bx) < TRACE_EDGE_MARGIN_MM ||
      Math.max(ax, bx) > W - TRACE_EDGE_MARGIN_MM ||
      Math.min(ay, by) < TRACE_EDGE_MARGIN_MM ||
      Math.max(ay, by) > H - TRACE_EDGE_MARGIN_MM
    ) {
      return false;
    }
    for (const mh of mountingHoles) {
      if (pointToSegDist(mh.x, mh.y, ax, ay, bx, by) < mh.r + hw - 0.15) return false;
    }
    for (const slot of isolationSlots) {
      if (segToRectDist(ax, ay, bx, by, slot.xMm + slot.wMm / 2, slot.yMm + slot.hMm / 2, slot.wMm / 2, slot.hMm / 2) < hw + 0.45) {
        return false;
      }
    }

    const x0 = toSpX(minX);
    const x1 = toSpX(maxX);
    const y0 = toSpY(minY);
    const y1 = toSpY(maxY);

    const ps = ++padStamp;
    if (ps > 2_000_000_000) { padSeen.fill(0); padStamp = 1; }
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const b = padBuckets[gy * spCols + gx];
        for (let i = 0; i < b.length; i++) {
          const pi = b[i];
          if (padSeen[pi] === ps) continue;
          padSeen[pi] = ps;
          const p = allRealWorldPads[pi];
          if (p.nid === nid && !p.isNp) continue;
          if (layerIdx === 1 && !p.isTht && !p.isNp) continue;
          if (p.x + p.hw < minX || p.x - p.hw > maxX || p.y + p.hh < minY || p.y - p.hh > maxY) continue;
          if (segToRectDist(ax, ay, bx, by, p.x, p.y, p.hw, p.hh) - hw < minPadClearMm) return false;
        }
      }
    }

    if (viaSeen.length < vias.length + 1) viaSeen = new Int32Array(Math.max(viaSeen.length * 2, vias.length + 16));
    const vs = ++viaStamp;
    if (vs > 2_000_000_000) { viaSeen.fill(0); viaStamp = 1; }
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const b = viaBuckets[gy * spCols + gx];
        for (let i = 0; i < b.length; i++) {
          const vi = b[i];
          if (viaSeen[vi] === vs) continue;
          viaSeen[vi] = vs;
          const v = vias[vi];
          const vn = netIdMap.get(v.netName) ?? -1;
          if (vn === nid) continue;
          const vr = v.diameterMm / 2;
          if (v.xMm + vr < minX || v.xMm - vr > maxX || v.yMm + vr < minY || v.yMm - vr > maxY) continue;
          if (pointToSegDist(v.xMm, v.yMm, ax, ay, bx, by) - hw - vr < minTrackClearMm) return false;
        }
      }
    }

    if (segSeen.length < activeSegs.length + 1) segSeen = new Int32Array(Math.max(segSeen.length * 2, activeSegs.length + 64));
    const ss = ++segStamp;
    if (ss > 2_000_000_000) { segSeen.fill(0); segStamp = 1; }
    const grid = segBuckets[layerIdx];
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const b = grid[gy * spCols + gx];
        for (let i = 0; i < b.length; i++) {
          const si = b[i];
          if (segSeen[si] === ss) continue;
          segSeen[si] = ss;
          const s = activeSegs[si];
          if (s.nid === nid) continue;
          if (
            Math.max(s.ax, s.bx) + s.w / 2 < minX ||
            Math.min(s.ax, s.bx) - s.w / 2 > maxX ||
            Math.max(s.ay, s.by) + s.w / 2 < minY ||
            Math.min(s.ay, s.by) - s.w / 2 > maxY
          ) {
            continue;
          }
          if (segToSegDist(ax, ay, bx, by, s.ax, s.ay, s.bx, s.by) - hw - s.w / 2 < minTrackClearMm) return false;
        }
      }
    }
    return true;
  };

  /**
   * Builds a strictly orthogonal polyline connecting off-grid exact pad coordinates to the A* grid chain,
   * eliminating slanted micro-stubs wherever the orthogonal corner is clear.
   */
  const connectOrthogonal = (
    layerIdx: 0 | 1,
    pts: Array<{ x: number; y: number }>,
    nid: number,
    widthMm: number,
    padClr = MIN_PAD_CLEAR_MM,
    trkClr = MIN_TRACK_CLEAR_MM
  ): Array<{ x: number; y: number }> => {
    if (pts.length < 2) return pts;
    const out: Array<{ x: number; y: number }> = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const prev = out[out.length - 1];
      const cur = pts[i];
      const dx = Math.abs(cur.x - prev.x);
      const dy = Math.abs(cur.y - prev.y);
      if (dx > 0.015 && dy > 0.015) {
        const c1 = { x: cur.x, y: prev.y };
        const c2 = { x: prev.x, y: cur.y };
        if (
          isSegmentClearExact(layerIdx, prev.x, prev.y, c1.x, c1.y, widthMm, nid, padClr, trkClr) &&
          isSegmentClearExact(layerIdx, c1.x, c1.y, cur.x, cur.y, widthMm, nid, padClr, trkClr)
        ) {
          out.push(c1);
        } else if (
          isSegmentClearExact(layerIdx, prev.x, prev.y, c2.x, c2.y, widthMm, nid, padClr, trkClr) &&
          isSegmentClearExact(layerIdx, c2.x, c2.y, cur.x, cur.y, widthMm, nid, padClr, trkClr)
        ) {
          out.push(c2);
        }
      }
      out.push(cur);
    }
    return mergeCollinear(out);
  };

  const stampSegment = (
    layer: number,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    nid: number,
    widthMm: number,
    onlyEmpty = false
  ) => {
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
          if (!onlyEmpty || copperOwner[idx] === 0) {
            copperOwner[idx] = nid;
          }
        }
      }
    }
  };

  const stampVia = (x: number, y: number, nid: number, onlyEmpty = false) => {
    const gx = toGx(x);
    const gy = toGy(y);
    for (let dy = -2; dy <= 2; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= rows) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= cols) continue;
        if (Math.hypot(nx * GRID_MM - x, ny * GRID_MM - y) > MIN_VIA_DIAM_MM / 2 + 0.08) continue;
        const i0 = toIdx(0, nx, ny);
        const i1 = toIdx(1, nx, ny);
        if (!onlyEmpty || copperOwner[i0] === 0) copperOwner[i0] = nid;
        if (!onlyEmpty || copperOwner[i1] === 0) copperOwner[i1] = nid;
      }
    }
    // Block adjacent cells from receiving a different-net via within real clearance
    const vr = MIN_VIA_DIAM_MM + MIN_VIA_CLEAR_MM;
    for (let dy = -3; dy <= 3; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= rows) continue;
      for (let dx = -3; dx <= 3; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= cols) continue;
        if (Math.hypot(nx * GRID_MM - x, ny * GRID_MM - y) < vr) {
          viaHardBlocked[ny * cols + nx] = 1;
        }
      }
    }
  };

  const isCellSafe = (
    layer: number,
    gx: number,
    gy: number,
    nid: number,
    allowTight: boolean,
    isPadEscapeCell: boolean,
    lowBodyCost = false
  ): { ok: boolean; proxPenalty: number } => {
    const idx = toIdx(layer, gx, gy);
    if (permBlocked[idx]) return { ok: false, proxPenalty: 0 };
    const own = copperOwner[idx];
    if (own !== 0 && own !== nid) return { ok: false, proxPenalty: 0 };

    const checkForeign = (nx: number, ny: number): boolean => {
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) return false;
      const o = copperOwner[toIdx(layer, nx, ny)];
      return o !== 0 && o !== nid;
    };

    // Always forbid stepping right next to foreign copper (1-cell = 0.25mm center distance -> >=0.20mm edge clearance!)
    // Exception ONLY on immediate fine-pitch pad exit cells, which are further verified by exact continuous geometry.
    if (!isPadEscapeCell) {
      if (
        checkForeign(gx + 1, gy) ||
        checkForeign(gx - 1, gy) ||
        checkForeign(gx, gy + 1) ||
        checkForeign(gx, gy - 1)
      ) {
        return { ok: false, proxPenalty: 0 };
      }
      if (!allowTight) {
        if (
          checkForeign(gx + 1, gy + 1) ||
          checkForeign(gx - 1, gy + 1) ||
          checkForeign(gx + 1, gy - 1) ||
          checkForeign(gx - 1, gy - 1)
        ) {
          return { ok: false, proxPenalty: 0 };
        }
      }
    } else if (
      checkForeign(gx + 1, gy) ||
      checkForeign(gx - 1, gy) ||
      checkForeign(gx, gy + 1) ||
      checkForeign(gx, gy - 1)
    ) {
      return { ok: true, proxPenalty: 16.0 };
    }

    let proxPenalty = 0;
    if (layer === 0 && !isPadEscapeCell) {
      const mult = lowBodyCost ? 0.12 : allowTight ? 0.5 : 1.0;
      proxPenalty += fcuBodyCost[gy * cols + gx] * mult;
    }
    return { ok: true, proxPenalty };
  };

  /**
   * Computes a clean short perpendicular pad-escape direction away from the parent IC/component center
   * so fine-pitch LQFP/LGA pads escape straight out without hugging adjacent pins.
   */
  const padEscapeDir = (pad: PlacedPad): { dx: number; dy: number } => {
    const pm = ownerById.get(pad.moduleId);
    if (!pm) return { dx: 0, dy: 0 };
    const rx = pad.xMm - pm.cx;
    const ry = pad.yMm - pm.cy;
    if (Math.abs(rx) >= Math.abs(ry)) return { dx: rx >= 0 ? 1 : -1, dy: 0 };
    return { dx: 0, dy: ry >= 0 ? 1 : -1 };
  };

  /**
   * For multi-pin SMD ICs (LQFP-48, LGA-8, SOIC-8), computes a straight perpendicular fanout point
   * directly past the pad tip so traces exit DEAD-CENTER between 0.5mm-pitch pins without side-jogging!
   */
  const computeFanoutPoint = (
    pad: PlacedPad,
    nid: number,
    trackW: number,
    allowTight = false,
    forceInward = false
  ): { x: number; y: number } => {
    const pm = ownerById.get(pad.moduleId);
    if (!pm || pad.shape === 'circle' || pm.allWorldPads.length < 6) {
      return { x: pad.xMm, y: pad.yMm };
    }
    const esc = padEscapeDir(pad);
    if (esc.dx === 0 && esc.dy === 0) return { x: pad.xMm, y: pad.yMm };
    const halfLen = esc.dx !== 0 ? pad.wMm / 2 : pad.hMm / 2;
    const padClr = allowTight ? 0.145 : 0.16;
    const trkClr = allowTight ? 0.18 : 0.19;

    // When forceInward is requested for a boxed-in multi-pin SMD IC pad, escape straight INTO the empty IC belly
    if (forceInward && !pm.isSupport && pm.allWorldPads.length >= 16) {
      for (const extra of [0.85, 1.35, 1.85, 2.35, 2.85]) {
        const fx = r4(pad.xMm - esc.dx * (halfLen + extra));
        const fy = r4(pad.yMm - esc.dy * (halfLen + extra));
        const gx = toGx(fx);
        const gy = toGy(fy);
        if (!isSegmentClearExact(0, pad.xMm, pad.yMm, fx, fy, trackW, nid, padClr, trkClr)) continue;
        if (isCellSafe(0, gx, gy, nid, true, false, true).ok) {
          return { x: fx, y: fy };
        }
      }
    }

    // Prefer straight-out distance that lands on an OPEN unblocked routing grid cell!
    for (const extra of [0.55, 0.9, 1.3, 1.75, 2.25, 0.35, 2.8, 3.4]) {
      const fx = r4(pad.xMm + esc.dx * (halfLen + extra));
      const fy = r4(pad.yMm + esc.dy * (halfLen + extra));
      const gx = toGx(fx);
      const gy = toGy(fy);
      if (!isSegmentClearExact(0, pad.xMm, pad.yMm, fx, fy, trackW, nid, padClr, trkClr)) continue;
      if (isCellSafe(0, gx, gy, nid, allowTight, false).ok) {
        return { x: fx, y: fy };
      }
    }
    // Second pass: allow immediate pad-escape cell (still verified strictly clear continuously)
    for (const extra of [0.55, 0.9, 1.3, 0.35, 1.8]) {
      const fx = r4(pad.xMm + esc.dx * (halfLen + extra));
      const fy = r4(pad.yMm + esc.dy * (halfLen + extra));
      const gx = toGx(fx);
      const gy = toGy(fy);
      if (!isSegmentClearExact(0, pad.xMm, pad.yMm, fx, fy, trackW, nid, padClr, trkClr)) continue;
      if (isCellSafe(0, gx, gy, nid, true, true).ok) {
        return { x: fx, y: fy };
      }
    }
    return { x: pad.xMm, y: pad.yMm };
  };

  const runAStar = (
    srcPt: { x: number; y: number },
    dstPt: { x: number; y: number },
    srcPad: PlacedPad,
    dstPad: PlacedPad,
    nid: number,
    allowVias: boolean,
    allowTight: boolean,
    _trackW: number,
    allowViaInCourtyard: boolean,
    lowBodyCost = false,
    anySameNetTarget = false
  ): Array<{ layer: 'F.Cu' | 'B.Cu'; x: number; y: number }> | null => {
    const sx = toGx(srcPt.x);
    const sy = toGy(srcPt.y);
    const tx = toGx(dstPt.x);
    const ty = toGy(dstPt.y);
    const startNode = toIdx(0, sx, sy);
    const goalNode = toIdx(0, tx, ty);
    const srcIsTht = srcPad.shape === 'circle';
    const dstIsTht = dstPad.shape === 'circle';
    const startNodeB = toIdx(1, sx, sy);
    const goalNodeB = toIdx(1, tx, ty);

    if (startNode === goalNode) {
      return [
        { layer: 'F.Cu', x: srcPt.x, y: srcPt.y },
        { layer: 'F.Cu', x: dstPt.x, y: dstPt.y },
      ];
    }

    const sEsc = padEscapeDir(srcPad);
    const tEsc = padEscapeDir(dstPad);

    searchToken++;
    if (searchToken > 2_000_000_000) {
      visitedToken.fill(0);
      closed.fill(0);
      viaCacheToken.fill(0);
      searchToken = 1;
    }

    const heap = new MinHeap();
    visitedToken[startNode] = searchToken;
    gScore[startNode] = 0;
    cameFrom[startNode] = -1;
    closed[startNode] = 0;
    const initH = Math.abs(tx - sx) + Math.abs(ty - sy);
    heap.push(startNode, initH);
    // Through-hole pads connect directly on both F.Cu and B.Cu — avoid pointless vias beside THT pins!
    if (srcIsTht) {
      visitedToken[startNodeB] = searchToken;
      gScore[startNodeB] = 0.2;
      cameFrom[startNodeB] = -1;
      closed[startNodeB] = 0;
      heap.push(startNodeB, initH + 0.2);
    }

    let expansions = 0;
    const expScale = activeRrAttempt >= 1 ? 1.45 : 1.0;
    const maxExpansions = Math.round((lowBodyCost ? 28_000 : allowTight ? 22_000 : 14_000) * expScale);
    const viaBaseCost = activeRrAttempt >= 2 ? (allowTight ? 20.0 : 32.0) : allowTight ? 28.0 : 44.0;
    const bcuHeuristicBias = activeRrAttempt >= 2 ? (allowTight ? 1.5 : 3.5) : allowTight ? 3.0 : 7.5;

    while (heap.size > 0 && expansions < maxExpansions) {
      const cur = heap.pop();
      if (closed[cur] === searchToken) continue;
      const isStart = cur === startNode || (srcIsTht && cur === startNodeB);
      const hitGoal = cur === goalNode || (dstIsTht && cur === goalNodeB);
      const hitSameNetTrunk =
        anySameNetTarget &&
        !isStart &&
        copperOwner[cur] === nid &&
        Math.hypot((cur % cols) * GRID_MM - srcPt.x, Math.floor((cur >= layerSize ? cur - layerSize : cur) / cols) * GRID_MM - srcPt.y) > 0.6;
      if (hitGoal || hitSameNetTrunk) {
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

        const isNearStart = Math.abs(nx - sx) <= 2 && Math.abs(ny - sy) <= 2;
        const isNearGoal = Math.abs(nx - tx) <= 2 && Math.abs(ny - ty) <= 2;
        const isPadEscapeCell = isNearStart || isNearGoal;

        const safe = isCellSafe(curLayer, nx, ny, nid, allowTight, isPadEscapeCell, lowBodyCost);
        if (!safe.ok && nxt !== goalNode && !(dstIsTht && nxt === goalNodeB)) continue;

        // Discourage sliding sideways across adjacent fine-pitch IC pins right at start/goal escape corridor (1.5mm)
        let escapePenalty = 0;
        if (curLayer === 0 && (sEsc.dx !== 0 || sEsc.dy !== 0)) {
          const distS = Math.abs(cx - sx) + Math.abs(cy - sy);
          if (distS <= 6) {
            const onStartRay =
              (sEsc.dx !== 0 && cy === sy && (cx - sx) * sEsc.dx >= 0) ||
              (sEsc.dy !== 0 && cx === sx && (cy - sy) * sEsc.dy >= 0);
            if (onStartRay && (dx !== sEsc.dx || dy !== sEsc.dy)) {
              escapePenalty += distS === 0 ? 20.0 : 12.0;
            }
          }
        }
        if (curLayer === 0 && (tEsc.dx !== 0 || tEsc.dy !== 0)) {
          const distT = Math.abs(nx - tx) + Math.abs(ny - ty);
          if (distT <= 6) {
            const onGoalRay =
              (tEsc.dx !== 0 && ny === ty && (nx - tx) * tEsc.dx >= 0) ||
              (tEsc.dy !== 0 && nx === tx && (ny - ty) * tEsc.dy >= 0);
            if (onGoalRay && (dx !== -tEsc.dx || dy !== -tEsc.dy)) {
              escapePenalty += distT === 0 ? 20.0 : 12.0;
            }
          }
        }

        const isBend = (prevDx !== 0 || prevDy !== 0) && (prevDx !== dx || prevDy !== dy);
        const layerBias = curLayer === 1 ? 0.35 : 0;
        const stepCost = 1.0 + layerBias + (isBend ? 0.55 : 0) + safe.proxPenalty + escapePenalty;
        const candG = gScore[cur] + stepCost;

        if (visitedToken[nxt] !== searchToken || candG < gScore[nxt]) {
          visitedToken[nxt] = searchToken;
          gScore[nxt] = candG;
          cameFrom[nxt] = cur;
          closed[nxt] = 0;
          const h = Math.abs(tx - nx) + Math.abs(ty - ny) + (curLayer === 1 ? bcuHeuristicBias : 0);
          heap.push(nxt, candG + h);
        }
      }

      if (allowVias) {
        const otherLayer = curLayer === 0 ? 1 : 0;
        const nxt = toIdx(otherLayer, cx, cy);
        if (closed[nxt] !== searchToken) {
          const flatIdx = cy * cols + cx;
          const nearPadCenter = (cx === sx && cy === sy) || (cx === tx && cy === ty);
          const inCrtPenalty = viaCourtyardCost[flatIdx];
          if (
            !nearPadCenter &&
            !viaHardBlocked[flatIdx] &&
            (allowViaInCourtyard || inCrtPenalty < 150) &&
            isCellSafe(otherLayer, cx, cy, nid, allowTight, false).ok
          ) {
            let vOk: boolean;
            if (viaCacheToken[flatIdx] === searchToken) {
              vOk = viaCacheOk[flatIdx] === 1;
            } else {
              vOk = isViaSafeExact(cx * GRID_MM, cy * GRID_MM, nid, allowTight ? 0.185 : MIN_VIA_CLEAR_MM, MIN_VIA_DIAM_MM);
              viaCacheToken[flatIdx] = searchToken;
              viaCacheOk[flatIdx] = vOk ? 1 : 0;
            }
            if (vOk) {
              const viaPen = lowBodyCost ? inCrtPenalty * 0.15 : inCrtPenalty;
              const candG = gScore[cur] + viaBaseCost + viaPen;
              if (visitedToken[nxt] !== searchToken || candG < gScore[nxt]) {
                visitedToken[nxt] = searchToken;
                gScore[nxt] = candG;
                cameFrom[nxt] = cur;
                closed[nxt] = 0;
                const h = Math.abs(tx - cx) + Math.abs(ty - cy) + (otherLayer === 1 ? bcuHeuristicBias : 0);
                heap.push(nxt, candG + h);
              }
            }
          }
        }
      }
    }

    return null;
  };

  /**
   * Builds and strictly verifies track chunks + vias for a solved A* path against exact continuous clearances.
   */
  const materializeSolvedPath = (
    solved: Array<{ layer: 'F.Cu' | 'B.Cu'; x: number; y: number }>,
    edgeA: PlacedPad,
    edgeB: PlacedPad,
    fanA: { x: number; y: number },
    fanB: { x: number; y: number },
    _netName: string,
    nid: number,
    trackW: number,
    padClearMm: number,
    trackClearMm: number
  ): {
    chunks: Array<{ layer: 'F.Cu' | 'B.Cu'; merged: Array<{ x: number; y: number }>; len: number }>;
    newVias: Array<{ x: number; y: number }>;
  } | null => {
    const rawChunks: Array<{ layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> }> = [];
    const newVias: Array<{ x: number; y: number }> = [];
    const startPts: Array<{ x: number; y: number }> = [{ x: edgeA.xMm, y: edgeA.yMm }];
    if (Math.hypot(fanA.x - edgeA.xMm, fanA.y - edgeA.yMm) > 0.02) {
      startPts.push(fanA);
    }
    startPts.push({ x: solved[0].x, y: solved[0].y });
    let curChunk: { layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> } = {
      layer: solved[0].layer,
      pts: startPts,
    };

    for (let i = 1; i < solved.length; i++) {
      const pt = solved[i];
      if (pt.layer !== curChunk.layer) {
        if (!isViaSafeExact(pt.x, pt.y, nid, trackClearMm, MIN_VIA_DIAM_MM)) return null;
        newVias.push({ x: pt.x, y: pt.y });
        rawChunks.push(curChunk);
        curChunk = { layer: pt.layer, pts: [{ x: pt.x, y: pt.y }] };
      } else {
        curChunk.pts.push({ x: pt.x, y: pt.y });
      }
    }
    if (Math.hypot(fanB.x - edgeB.xMm, fanB.y - edgeB.yMm) > 0.02) {
      curChunk.pts.push(fanB);
    }
    curChunk.pts.push({ x: edgeB.xMm, y: edgeB.yMm });
    rawChunks.push(curChunk);

    const outChunks: Array<{ layer: 'F.Cu' | 'B.Cu'; merged: Array<{ x: number; y: number }>; len: number }> = [];
    for (const ch of rawChunks) {
      const lIdx: 0 | 1 = ch.layer === 'F.Cu' ? 0 : 1;
      const merged = connectOrthogonal(lIdx, ch.pts, nid, trackW, padClearMm, trackClearMm);
      if (merged.length < 2) continue;
      for (let k = 1; k < merged.length; k++) {
        if (!isSegmentClearExact(lIdx, merged[k - 1].x, merged[k - 1].y, merged[k].x, merged[k].y, trackW, nid, padClearMm, trackClearMm)) {
          return null;
        }
      }
      const len = r2(pathLength(merged));
      if (len >= 0.01) {
        outChunks.push({ layer: ch.layer, merged, len });
      }
    }
    return { chunks: outChunks, newVias };
  };

  // Group ALL connected real pads across ALL placed footprints by net name
  const padsByNet = new Map<string, PlacedPad[]>();
  for (const pm of placed) {
    for (const pd of pm.pads) {
      if (!pd.netName) continue;
      if (!padsByNet.has(pd.netName)) padsByNet.set(pd.netName, []);
      padsByNet.get(pd.netName)!.push(pd);
    }
  }

  const orderedNetNames = Array.from(padsByNet.keys())
    .filter((name) => {
      if (board.gndPour && name === 'GND') return false;
      return (padsByNet.get(name)?.length ?? 0) >= 2;
    })
    .sort((a, b) => {
      const ba = netSpecMap.get(a)?.bus ?? 'uart';
      const bb = netSpecMap.get(b)?.bus ?? 'uart';
      return priorityRank(ba, a) - priorityRank(bb, b) || a.localeCompare(b);
    });

  let trackCounter = 0;
  let hseMaxLenMm: number | null = null;

  const commitAcceptedEdge = (
    accepted: NonNullable<ReturnType<typeof materializeSolvedPath>>,
    netName: string,
    nid: number,
    spec: NetSpec,
    widthMm: number
  ) => {
    for (const nv of accepted.newVias) {
      const vKey = `${netName}:${r2(nv.x)}:${r2(nv.y)}`;
      if (!viaDedup.has(vKey)) {
        viaDedup.add(vKey);
        vias.push({ xMm: r4(nv.x), yMm: r4(nv.y), netName, drillMm: MIN_VIA_DRILL_MM, diameterMm: MIN_VIA_DIAM_MM });
        insertViaBucket(vias.length - 1);
        stampVia(nv.x, nv.y, nid);
      }
    }

    let edgeLen = 0;
    for (const ch of accepted.chunks) {
      edgeLen += ch.len;
      routedTracks.push({
        id: `tr_${netName}_${trackCounter++}`,
        netName,
        netclass: spec.netclass,
        bus: spec.bus,
        layer: ch.layer,
        widthMm,
        locked: spec.locked,
        points: ch.merged,
        lengthMm: ch.len,
      });
      const lIdx: 0 | 1 = ch.layer === 'F.Cu' ? 0 : 1;
      for (let k = 1; k < ch.merged.length; k++) {
        const ax = ch.merged[k - 1].x;
        const ay = ch.merged[k - 1].y;
        const bx = ch.merged[k].x;
        const by = ch.merged[k].y;
        stampSegment(lIdx, ax, ay, bx, by, nid, widthMm);
        activeSegs.push({ layer: lIdx, netName, nid, w: widthMm, ax, ay, bx, by });
        insertSegBucket(activeSegs.length - 1);
      }
    }

    if (netName.startsWith('HSE_')) {
      hseMaxLenMm = hseMaxLenMm === null ? r2(edgeLen) : Math.max(hseMaxLenMm, r2(edgeLen));
    }
  };

  interface DeferredEdge {
    netName: string;
    nid: number;
    spec: NetSpec;
    trackW: number;
    allowVias: boolean;
    a: PlacedPad;
    b: PlacedPad;
  }
  const deferredEdges: DeferredEdge[] = [];

  // Split nets into clocks first (keep HSE crystal tight & uninterrupted), then signal nets, then GND stitch, then power rails
  const isClockNet = (n: string) => n.startsWith('HSE_') || n === 'W5500_XI' || n === 'W5500_XO';
  const isPowerNet = (n: string) => (netSpecMap.get(n)?.bus ?? classifyNetBus(n)) === 'power';
  const clockNetNames = orderedNetNames.filter((n) => isClockNet(n));
  const signalNetNames = orderedNetNames.filter((n) => !isClockNet(n) && !isPowerNet(n));
  const powerNetNames = orderedNetNames.filter((n) => !isClockNet(n) && isPowerNet(n));

  const stitchGndPads = () => {
    if (!board.gndPour) return;
    const gndPads = padsByNet.get('GND') ?? [];
    const gndNid = netIdMap.get('GND') ?? 0;
    const gndViasCreated: Array<{ x: number; y: number }> = [];

    const tryOrthogonalGndStub = (
      ax: number,
      ay: number,
      bx: number,
      by: number,
      w: number,
      padClr: number,
      trkClr: number
    ): Array<{ x: number; y: number }> | null => {
      if (Math.abs(ax - bx) < 0.02 || Math.abs(ay - by) < 0.02) {
        return isSegmentClearExact(0, ax, ay, bx, by, w, gndNid, padClr, trkClr)
          ? [{ x: ax, y: ay }, { x: bx, y: by }]
          : null;
      }
      const c1 = { x: bx, y: ay };
      if (
        isSegmentClearExact(0, ax, ay, c1.x, c1.y, w, gndNid, padClr, trkClr) &&
        isSegmentClearExact(0, c1.x, c1.y, bx, by, w, gndNid, padClr, trkClr)
      ) {
        return [{ x: ax, y: ay }, c1, { x: bx, y: by }];
      }
      const c2 = { x: ax, y: by };
      if (
        isSegmentClearExact(0, ax, ay, c2.x, c2.y, w, gndNid, padClr, trkClr) &&
        isSegmentClearExact(0, c2.x, c2.y, bx, by, w, gndNid, padClr, trkClr)
      ) {
        return [{ x: ax, y: ay }, c2, { x: bx, y: by }];
      }
      return null;
    };

    const commitGndTrack = (pts: Array<{ x: number; y: number }>, layer: 'F.Cu' | 'B.Cu', widthMm: number) => {
      const merged = mergeCollinear(pts);
      if (merged.length < 2) return;
      const len = r2(pathLength(merged));
      if (len < 0.01) return;
      routedTracks.push({
        id: `tr_GND_stitch_${trackCounter++}`,
        netName: 'GND',
        netclass: 'PWR_GND',
        bus: 'gnd',
        layer,
        widthMm,
        locked: false,
        points: merged,
        lengthMm: len,
      });
      const lIdx: 0 | 1 = layer === 'F.Cu' ? 0 : 1;
      for (let k = 1; k < merged.length; k++) {
        const ax = merged[k - 1].x;
        const ay = merged[k - 1].y;
        const bx = merged[k].x;
        const by = merged[k].y;
        stampSegment(lIdx, ax, ay, bx, by, gndNid, widthMm, true);
        activeSegs.push({ layer: lIdx, netName: 'GND', nid: gndNid, w: widthMm, ax, ay, bx, by });
        insertSegBucket(activeSegs.length - 1);
      }
    };

    const smdGndPads = gndPads.filter((gp) => gp.shape !== 'circle');
    for (const gp of smdGndPads) {
      // 1) Try sharing an existing nearby GND via (<= 4.5mm) via clean orthogonal F.Cu trace (0.22mm or 0.18mm)
      let sharedPts: Array<{ x: number; y: number }> | null = null;
      let sharedW = 0.22;
      const nearVias = gndViasCreated
        .map((v) => ({ v, d: Math.hypot(v.x - gp.xMm, v.y - gp.yMm) }))
        .filter((item) => item.d <= 4.5)
        .sort((a, b) => a.d - b.d);
      for (const nv of nearVias) {
        for (const w of [0.22, 0.18, 0.15]) {
          const pts = tryOrthogonalGndStub(gp.xMm, gp.yMm, nv.v.x, nv.v.y, w, 0.15, 0.18);
          if (pts) {
            sharedPts = pts;
            sharedW = w;
            break;
          }
        }
        if (sharedPts) break;
      }
      if (sharedPts) {
        commitGndTrack(sharedPts, 'F.Cu', sharedW);
        continue;
      }

      // 2) Place a new GND via using strictly orthogonal outward escape (outside courtyards preferred!)
      const pm = ownerById.get(gp.moduleId);
      const esc = padEscapeDir(gp);
      const ox = esc.dx || 1;
      const oy = esc.dy;
      const px = -oy;
      const py = ox;

      const candidateOffsets: Array<[number, number]> = [];
      for (const d of [1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 3.5]) {
        candidateOffsets.push([ox * d, oy * d]);
      }
      for (const d of [1.0, 1.5, 2.0, 2.5, 3.0]) {
        for (const lat of [0.75, -0.75, 1.25, -1.25, 1.75, -1.75]) {
          candidateOffsets.push([ox * d + px * lat, oy * d + py * lat]);
        }
      }
      for (const d of [1.5, 2.0, 2.75]) {
        candidateOffsets.push([px * d, py * d]);
        candidateOffsets.push([-px * d, -py * d]);
      }
      // Last resort for multi-pin ICs: empty center under IC (still orthogonal & strictly clear!)
      if (pm && (!pm.isSupport || pm.allWorldPads.length >= 8)) {
        for (const d of [2.5, 3.0, 3.5]) {
          candidateOffsets.push([-ox * d, -oy * d]);
          candidateOffsets.push([-ox * d + px * 1.0, -oy * d + py * 1.0]);
          candidateOffsets.push([-ox * d - px * 1.0, -oy * d - py * 1.0]);
        }
      }

      let placedVia: { x: number; y: number; w: number; pts: Array<{ x: number; y: number }> } | null = null;
      for (const allowCrt of [false, true]) {
        for (const w of [0.22, 0.18, 0.15]) {
          for (const [dx, dy] of candidateOffsets) {
            const vx = r4(gp.xMm + dx);
            const vy = r4(gp.yMm + dy);
            if (!allowCrt && isViaInsideAnySmdCourtyard(vx, vy)) continue;
            if (!isViaSafeExact(vx, vy, gndNid, MIN_VIA_CLEAR_MM, MIN_VIA_DIAM_MM)) continue;
            const pts = tryOrthogonalGndStub(gp.xMm, gp.yMm, vx, vy, w, 0.15, 0.18);
            if (!pts) continue;
            placedVia = { x: vx, y: vy, w, pts };
            break;
          }
          if (placedVia) break;
        }
        if (placedVia) break;
      }

      if (placedVia) {
        const vKey = `GND:${r2(placedVia.x)}:${r2(placedVia.y)}`;
        if (!viaDedup.has(vKey)) {
          viaDedup.add(vKey);
          vias.push({ xMm: placedVia.x, yMm: placedVia.y, netName: 'GND', drillMm: MIN_VIA_DRILL_MM, diameterMm: MIN_VIA_DIAM_MM });
          insertViaBucket(vias.length - 1);
          stampVia(placedVia.x, placedVia.y, gndNid, true);
          gndViasCreated.push({ x: placedVia.x, y: placedVia.y });
        }
        commitGndTrack(placedVia.pts, 'F.Cu', placedVia.w);
      } else {
        // 3) Fallback: Expand outward (then inward into empty IC belly!) on F.Cu via BFS to find the FIRST safe GND via
        const bfsSearch = (allowCrt: boolean, forceInward: boolean): { pts: Array<{ x: number; y: number }>; vx: number; vy: number } | null => {
          const fanG = computeFanoutPoint(gp, gndNid, 0.18, true, forceInward);
          const startGx = toGx(fanG.x);
          const startGy = toGy(fanG.y);
          searchToken++;
          if (searchToken > 2_000_000_000) {
            visitedToken.fill(0);
            searchToken = 1;
          }
          const q: number[] = [startGy * cols + startGx];
          visitedToken[q[0]] = searchToken;
          cameFrom[q[0]] = -1;
          let head = 0;
          const dirs: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
          while (head < q.length && head < 2800) {
            const cur = q[head++];
            const cy = Math.floor(cur / cols);
            const cx = cur - cy * cols;
            const wx = cx * GRID_MM;
            const wy = cy * GRID_MM;
            if (
              cur !== q[0] &&
              !viaHardBlocked[cur] &&
              (allowCrt || viaCourtyardCost[cur] < 150) &&
              isViaSafeExact(wx, wy, gndNid, 0.185, MIN_VIA_DIAM_MM)
            ) {
              const raw: Array<{ x: number; y: number }> = [];
              let k = cur;
              while (k !== -1) {
                const ky = Math.floor(k / cols);
                const kx = k - ky * cols;
                raw.push({ x: r4(kx * GRID_MM), y: r4(ky * GRID_MM) });
                k = cameFrom[k];
              }
              raw.reverse();
              const full = [{ x: gp.xMm, y: gp.yMm }];
              if (Math.hypot(fanG.x - gp.xMm, fanG.y - gp.yMm) > 0.02) full.push(fanG);
              full.push(...raw);
              const merged = connectOrthogonal(0, full, gndNid, 0.18, 0.145, 0.18);
              let ok = merged.length >= 2;
              for (let s = 1; s < merged.length && ok; s++) {
                if (!isSegmentClearExact(0, merged[s - 1].x, merged[s - 1].y, merged[s].x, merged[s].y, 0.18, gndNid, 0.145, 0.18)) {
                  ok = false;
                }
              }
              if (ok) return { pts: merged, vx: r4(wx), vy: r4(wy) };
            }
            for (const [dx, dy] of dirs) {
              const nx = cx + dx;
              const ny = cy + dy;
              if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
              const nIdx = ny * cols + nx;
              if (visitedToken[nIdx] === searchToken) continue;
              const nearStart = Math.abs(nx - startGx) <= 2 && Math.abs(ny - startGy) <= 2;
              if (!isCellSafe(0, nx, ny, gndNid, true, nearStart, allowCrt).ok) continue;
              visitedToken[nIdx] = searchToken;
              cameFrom[nIdx] = cur;
              q.push(nIdx);
            }
          }
          return null;
        };

        const bfsHit = bfsSearch(false, false) || bfsSearch(true, false) || bfsSearch(true, true);
        if (bfsHit) {
          const vKey = `GND:${r2(bfsHit.vx)}:${r2(bfsHit.vy)}`;
          if (!viaDedup.has(vKey)) {
            viaDedup.add(vKey);
            vias.push({ xMm: bfsHit.vx, yMm: bfsHit.vy, netName: 'GND', drillMm: MIN_VIA_DRILL_MM, diameterMm: MIN_VIA_DIAM_MM });
            insertViaBucket(vias.length - 1);
            stampVia(bfsHit.vx, bfsHit.vy, gndNid, true);
            gndViasCreated.push({ x: bfsHit.vx, y: bfsHit.vy });
          }
          commitGndTrack(bfsHit.pts, 'F.Cu', 0.18);
        } else {
          // 4) Final 2-layer A* escape directly to nearest existing GND via or THT GND pad
          let bestTarget: PlacedPad | null = null;
          let bestDist = Infinity;
          for (const v of vias) {
            if (v.netName !== 'GND') continue;
            const d = distSq(gp.xMm, gp.yMm, v.xMm, v.yMm);
            if (d < bestDist) {
              bestDist = d;
              bestTarget = { ...gp, xMm: v.xMm, yMm: v.yMm, shape: 'circle' };
            }
          }
          for (const other of gndPads) {
            if (other === gp || other.shape !== 'circle') continue;
            const d = distSq(gp.xMm, gp.yMm, other.xMm, other.yMm);
            if (d < bestDist) {
              bestDist = d;
              bestTarget = other;
            }
          }
          if (!bestTarget) {
            for (const other of gndPads) {
              if (other === gp) continue;
              const d = distSq(gp.xMm, gp.yMm, other.xMm, other.yMm);
              if (d < bestDist) {
                bestDist = d;
                bestTarget = other;
              }
            }
          }
          let gndRecovered = false;
          if (bestTarget) {
            const gndSpec: NetSpec = netSpecMap.get('GND') ?? {
              name: 'GND',
              bus: 'gnd',
              netclass: 'PWR_GND',
              widthMm: 0.18,
              locked: false,
            };
            for (const tryW of [0.18, 0.15]) {
              if (gndRecovered) break;
              for (const forceIn of [false, true]) {
                const fanG = computeFanoutPoint(gp, gndNid, tryW, true, forceIn);
                const solved = runAStar(fanG, { x: bestTarget.xMm, y: bestTarget.yMm }, gp, bestTarget, gndNid, true, true, tryW, true, true, true);
                if (!solved || solved.length === 0) continue;
                const hit = solved[solved.length - 1];
                const endLayer: 0 | 1 = hit.layer === 'F.Cu' ? 0 : 1;
                let snapPt: { x: number; y: number } | null = null;
                let bestSnapDist = 0.28;
                for (const s of activeSegs) {
                  if (s.nid !== gndNid || s.layer !== endLayer) continue;
                  const dx = s.bx - s.ax;
                  const dy = s.by - s.ay;
                  const l2 = dx * dx + dy * dy;
                  const t = l2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((hit.x - s.ax) * dx + (hit.y - s.ay) * dy) / l2));
                  const qx = s.ax + t * dx;
                  const qy = s.ay + t * dy;
                  const d = Math.hypot(hit.x - qx, hit.y - qy);
                  if (d < bestSnapDist) {
                    bestSnapDist = d;
                    snapPt = { x: r4(qx), y: r4(qy) };
                  }
                }
                for (const v of vias) {
                  if (v.netName !== 'GND') continue;
                  const d = Math.hypot(hit.x - v.xMm, hit.y - v.yMm);
                  if (d < bestSnapDist) {
                    bestSnapDist = d;
                    snapPt = { x: v.xMm, y: v.yMm };
                  }
                }
                for (const pd of gndPads) {
                  if (pd === gp) continue;
                  const d = Math.hypot(hit.x - pd.xMm, hit.y - pd.yMm);
                  if (d < bestSnapDist) {
                    bestSnapDist = d;
                    snapPt = { x: pd.xMm, y: pd.yMm };
                  }
                }
                if (!snapPt) continue;
                const fakeTarget: PlacedPad = { ...bestTarget, xMm: snapPt.x, yMm: snapPt.y, shape: 'circle' };
                const mat = materializeSolvedPath(solved, gp, fakeTarget, fanG, snapPt, 'GND', gndNid, tryW, 0.15, 0.18);
                if (mat) {
                  commitAcceptedEdge(mat, 'GND', gndNid, gndSpec, tryW);
                  gndRecovered = true;
                  break;
                }
              }
            }
          }
          if (!gndRecovered && bestTarget) {
            unroutedPairs.push({
              netName: 'GND',
              from: { x: gp.xMm, y: gp.yMm },
              to: { x: bestTarget.xMm, y: bestTarget.yMm },
            });
          }
        }
      }
    }
  };

  const routeNetList = (netNames: string[]) => {
    for (const netName of netNames) {
      const spec = netSpecMap.get(netName) ?? {
        name: netName,
        bus: classifyNetBus(netName, 'uart'),
        netclass: 'DEFAULT',
        widthMm: 0.2,
        locked: false,
      };
      const netPads = padsByNet.get(netName)!;
      const nid = netIdMap.get(netName) ?? 1;

      const hasFinePitch = netPads.some((p) => {
        const owner = ownerById.get(p.moduleId);
        return owner && owner.allWorldPads.length >= 16;
      });
      const trackW =
        spec.bus === 'clock'
          ? 0.2
          : spec.bus === 'power'
          ? hasFinePitch
            ? 0.2
            : 0.3
          : spec.bus === 'gnd'
          ? hasFinePitch
            ? 0.2
            : 0.28
          : Math.min(0.2, Math.max(0.18, spec.widthMm));

      // Prim's MST decomposition across all real pads on this net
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
        if (Math.hypot(bestA.xMm - next.xMm, bestA.yMm - next.yMm) >= 0.05) {
          mstEdges.push({ a: bestA, b: next });
        }
      }

      const allowVias = !netName.startsWith('HSE_');
      for (const edge of mstEdges) {
        const attempts: Array<{ tight: boolean; allowCrtVia: boolean; padClr: number; trkClr: number }> = [
          { tight: false, allowCrtVia: false, padClr: 0.18, trkClr: MIN_TRACK_CLEAR_MM },
          { tight: true, allowCrtVia: false, padClr: MIN_PAD_CLEAR_MM, trkClr: 0.19 },
          { tight: true, allowCrtVia: true, padClr: 0.15, trkClr: 0.18 },
        ];

        let accepted: ReturnType<typeof materializeSolvedPath> = null;
        for (const att of attempts) {
          const fanA = computeFanoutPoint(edge.a, nid, trackW, att.tight, false);
          const fanB = computeFanoutPoint(edge.b, nid, trackW, att.tight, false);
          const solved = runAStar(fanA, fanB, edge.a, edge.b, nid, allowVias, att.tight, trackW, att.allowCrtVia, false);
          if (solved && solved.length > 0) {
            const mat = materializeSolvedPath(solved, edge.a, edge.b, fanA, fanB, netName, nid, trackW, att.padClr, att.trkClr);
            if (mat) {
              accepted = mat;
              break;
            }
          }
        }

        if (accepted) {
          commitAcceptedEdge(accepted, netName, nid, spec, trackW);
        } else {
          deferredEdges.push({ netName, nid, spec, trackW, allowVias, a: edge.a, b: edge.b });
        }
      }
    }
  };

  // Direct continuous-geometry L-shape / straight probe (bypasses 0.25mm grid quantization on tight short gaps)
  const tryDirectContinuousL = (
    a: PlacedPad,
    b: PlacedPad,
    nid: number,
    widthMm: number,
    allowVias: boolean
  ): { layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }>; len: number } | null => {
    const canB = allowVias && a.shape === 'circle' && b.shape === 'circle';
    const layers: Array<'F.Cu' | 'B.Cu'> = canB ? ['F.Cu', 'B.Cu'] : ['F.Cu'];
    for (const lay of layers) {
      const lIdx: 0 | 1 = lay === 'F.Cu' ? 0 : 1;
      const cands: Array<Array<{ x: number; y: number }>> = [
        [{ x: a.xMm, y: a.yMm }, { x: b.xMm, y: a.yMm }, { x: b.xMm, y: b.yMm }],
        [{ x: a.xMm, y: a.yMm }, { x: a.xMm, y: b.yMm }, { x: b.xMm, y: b.yMm }],
        [{ x: a.xMm, y: a.yMm }, { x: b.xMm, y: b.yMm }],
      ];
      for (const rawPts of cands) {
        const merged = mergeCollinear(rawPts);
        if (merged.length < 2) continue;
        let ok = true;
        for (let k = 1; k < merged.length; k++) {
          if (!isSegmentClearExact(lIdx, merged[k - 1].x, merged[k - 1].y, merged[k].x, merged[k].y, widthMm, nid, 0.15, 0.18)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          return { layer: lay, pts: merged, len: r2(pathLength(merged)) };
        }
      }
    }
    return null;
  };

  interface RoutingSnapshot {
    routedTracks: RoutedTrack[];
    vias: PcbVia[];
    unroutedPairs: typeof unroutedPairs;
    activeSegs: ActiveSeg[];
    hseMaxLenMm: number | null;
    totalLen: number;
  }

  let bestSnapshot: RoutingSnapshot | null = null;
  const boostedNets = new Set<string>();
  const MAX_RR_ATTEMPTS = 4;

  const isBetterSnapshot = (cand: RoutingSnapshot, prev: RoutingSnapshot | null): boolean => {
    if (!prev) return true;
    if (cand.unroutedPairs.length !== prev.unroutedPairs.length) {
      return cand.unroutedPairs.length < prev.unroutedPairs.length;
    }
    if (cand.vias.length !== prev.vias.length) {
      return cand.vias.length < prev.vias.length;
    }
    return cand.totalLen < prev.totalLen;
  };

  for (let rr = 0; rr < MAX_RR_ATTEMPTS; rr++) {
    activeRrAttempt = rr;

    // Reset mutable routing state cleanly from immutable base component occupancy
    copperOwner.set(baseCopperOwner);
    viaHardBlocked.set(baseViaHardBlocked);
    routedTracks.length = 0;
    vias.length = 0;
    viaDedup.clear();
    unroutedPairs.length = 0;
    activeSegs.length = 0;
    deferredEdges.length = 0;
    trackCounter = 0;
    hseMaxLenMm = null;
    for (let i = 0; i < viaBuckets.length; i++) viaBuckets[i].length = 0;
    for (let i = 0; i < segBuckets[0].length; i++) segBuckets[0][i].length = 0;
    for (let i = 0; i < segBuckets[1].length; i++) segBuckets[1][i].length = 0;

    // Pass 1 ordering across retries:
    // - rr=0: clocks -> signals -> power -> GND stitch (GND vias can drop anywhere to B.Cu pour; keeps LQFP signal & VDD pins open!)
    // - rr=1: clocks -> boosted signals -> remaining signals -> GND stitch -> power (classic alternate ordering)
    // - rr=2: clocks -> boosted signals -> remaining signals (reverse tie-break) -> power -> GND stitch (lower B.Cu bias)
    // - rr=3: clocks -> boosted power -> boosted signals -> remaining signals -> remaining power -> GND stitch
    const revTie = rr === 2;
    const sortWithBoost = (list: string[]) => {
      if (rr === 0) return list;
      return [...list].sort((a, b) => {
        const ba = boostedNets.has(a) ? 0 : 1;
        const bb = boostedNets.has(b) ? 0 : 1;
        if (ba !== bb) return ba - bb;
        return revTie ? b.localeCompare(a) : 0;
      });
    };

    const boostedPowerNets = rr === 3 ? powerNetNames.filter((n) => boostedNets.has(n)) : [];
    const restPowerNets = rr === 3 ? powerNetNames.filter((n) => !boostedNets.has(n)) : powerNetNames;

    // Pass 1a: Route critical crystal clocks first (HSE_*, W5500_XI/XO)
    routeNetList(clockNetNames);
    if (boostedPowerNets.length > 0) routeNetList(boostedPowerNets);
    // Pass 1b: Route signal buses (SPI/ETH/USB/CAN/I2C/UART/SWD) with LQFP fanout corridors completely open
    routeNetList(sortWithBoost(signalNetNames));
    if (rr === 1) {
      // Alternate attempt: GND stitch before power
      stitchGndPads();
      routeNetList(sortWithBoost(restPowerNets));
    } else {
      // Primary & high-priority attempts: route power rails before GND stitching so GND stubs cannot wall off LQFP VDD pins
      routeNetList(sortWithBoost(restPowerNets));
      stitchGndPads();
    }

    // Pass 2 (incremental cleanup for boxed-in edges):
    // Try direct continuous L-shape, forced inward IC-belly fanout, direct pad center, 0.18mm then 0.15mm width,
    // and multi-pad trunk attachment — keeping 100% strict continuous copper clearances!
    for (const de of deferredEdges) {
      let resolvedEdge = false;
      const widths = [Math.min(de.trackW, 0.18), 0.15];

      for (const tryW of widths) {
        if (resolvedEdge) break;

        // 2a) Direct continuous-geometry straight / L-shape probe (zero grid quantization error)
        if (Math.hypot(de.a.xMm - de.b.xMm, de.a.yMm - de.b.yMm) <= 14.0) {
          const directL = tryDirectContinuousL(de.a, de.b, de.nid, tryW, de.allowVias);
          if (directL && directL.len >= 0.01) {
            commitAcceptedEdge(
              { chunks: [{ layer: directL.layer, merged: directL.pts, len: directL.len }], newVias: [] },
              de.netName,
              de.nid,
              de.spec,
              tryW
            );
            resolvedEdge = true;
            break;
          }
        }

        // 2b) Forced inward IC-belly fanout + A* with scaled penalties
        const fanModes: Array<[boolean, boolean]> = [
          [true, false],
          [false, true],
          [true, true],
          [false, false],
        ];
        const triedFanPairs = new Set<string>();
        for (const [inA, inB] of fanModes) {
          const fanA = computeFanoutPoint(de.a, de.nid, tryW, true, inA);
          const fanB = computeFanoutPoint(de.b, de.nid, tryW, true, inB);
          const pairKey = `${r2(fanA.x)},${r2(fanA.y)}->${r2(fanB.x)},${r2(fanB.y)}`;
          if (triedFanPairs.has(pairKey)) continue;
          triedFanPairs.add(pairKey);
          const solved = runAStar(fanA, fanB, de.a, de.b, de.nid, de.allowVias, true, tryW, true, true);
          if (solved && solved.length > 0) {
            const mat = materializeSolvedPath(solved, de.a, de.b, fanA, fanB, de.netName, de.nid, tryW, 0.15, 0.18);
            if (mat) {
              commitAcceptedEdge(mat, de.netName, de.nid, de.spec, tryW);
              resolvedEdge = true;
              break;
            }
          }
        }
        if (resolvedEdge) break;

        // 2c) Direct exact pad-center A* if perpendicular fanout overshot a tight gap
        const directSolved = runAStar(
          { x: de.a.xMm, y: de.a.yMm },
          { x: de.b.xMm, y: de.b.yMm },
          de.a,
          de.b,
          de.nid,
          de.allowVias,
          true,
          tryW,
          true,
          true
        );
        if (directSolved && directSolved.length > 0) {
          const directMat = materializeSolvedPath(
            directSolved,
            de.a,
            de.b,
            { x: de.a.xMm, y: de.a.yMm },
            { x: de.b.xMm, y: de.b.yMm },
            de.netName,
            de.nid,
            tryW,
            0.15,
            0.18
          );
          if (directMat) {
            commitAcceptedEdge(directMat, de.netName, de.nid, de.spec, tryW);
            resolvedEdge = true;
            break;
          }
        }

        // 2d) Multi-pad trunk attachment fallback: connect isolated pad to ANY existing same-net copper
        const netPadsAll = padsByNet.get(de.netName) ?? [];
        if (netPadsAll.length >= 3) {
          const hasTouchingTrack = (pt: { x: number; y: number }) =>
            activeSegs.some(
              (s) => s.nid === de.nid && pointToSegDist(pt.x, pt.y, s.ax, s.ay, s.bx, s.by) <= 0.15
            );
          const aHas = hasTouchingTrack({ x: de.a.xMm, y: de.a.yMm });
          const bHas = hasTouchingTrack({ x: de.b.xMm, y: de.b.yMm });
          // Only allow stopping at arbitrary same-net copper when at least one endpoint is genuinely isolated;
          // otherwise two already-started islands would self-loop onto their own track and stay disconnected!
          const allowSameNetTrunk = !aHas || !bHas;
          const candidates: Array<[PlacedPad, PlacedPad]> = allowSameNetTrunk
            ? !bHas && aHas
              ? [[de.b, de.a]]
              : [[de.a, de.b]]
            : [];
          for (const [isolatedPad, anchorPad] of candidates) {
            if (resolvedEdge) break;
            for (const forceIn of [false, true]) {
              const fanIso = computeFanoutPoint(isolatedPad, de.nid, tryW, true, forceIn);
              const fanAnc = computeFanoutPoint(anchorPad, de.nid, tryW, true, false);
              const solved = runAStar(fanIso, fanAnc, isolatedPad, anchorPad, de.nid, de.allowVias, true, tryW, true, true, true);
              if (!solved || solved.length === 0) continue;
              const hit = solved[solved.length - 1];
              const endLayer: 0 | 1 = hit.layer === 'F.Cu' ? 0 : 1;
              let snapPt: { x: number; y: number } | null = null;
              let bestSnapDist = 0.28;
              for (const s of activeSegs) {
                if (s.nid !== de.nid || s.layer !== endLayer) continue;
                const dx = s.bx - s.ax;
                const dy = s.by - s.ay;
                const l2 = dx * dx + dy * dy;
                const t = l2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((hit.x - s.ax) * dx + (hit.y - s.ay) * dy) / l2));
                const qx = s.ax + t * dx;
                const qy = s.ay + t * dy;
                const d = Math.hypot(hit.x - qx, hit.y - qy);
                if (d < bestSnapDist) {
                  bestSnapDist = d;
                  snapPt = { x: r4(qx), y: r4(qy) };
                }
              }
              for (const v of vias) {
                if (v.netName !== de.netName) continue;
                const d = Math.hypot(hit.x - v.xMm, hit.y - v.yMm);
                if (d < bestSnapDist) {
                  bestSnapDist = d;
                  snapPt = { x: v.xMm, y: v.yMm };
                }
              }
              for (const pd of netPadsAll) {
                if (pd === isolatedPad) continue;
                const d = Math.hypot(hit.x - pd.xMm, hit.y - pd.yMm);
                if (d < bestSnapDist) {
                  bestSnapDist = d;
                  snapPt = { x: pd.xMm, y: pd.yMm };
                }
              }
              if (!snapPt) continue;
              const fakeEndPad: PlacedPad = { ...anchorPad, xMm: snapPt.x, yMm: snapPt.y, shape: 'circle' };
              const mat = materializeSolvedPath(solved, isolatedPad, fakeEndPad, fanIso, snapPt, de.netName, de.nid, tryW, 0.15, 0.18);
              if (mat) {
                commitAcceptedEdge(mat, de.netName, de.nid, de.spec, tryW);
                resolvedEdge = true;
                break;
              }
            }
          }
        }
      }

      if (!resolvedEdge) {
        unroutedPairs.push({
          netName: de.netName,
          from: { x: de.a.xMm, y: de.a.yMm },
          to: { x: de.b.xMm, y: de.b.yMm },
        });
      }
    }

    const totalLen = routedTracks.reduce((sum, t) => sum + t.lengthMm, 0);
    const snap: RoutingSnapshot = {
      routedTracks: routedTracks.map((t) => ({ ...t, points: t.points.map((p) => ({ ...p })) })),
      vias: vias.map((v) => ({ ...v })),
      unroutedPairs: unroutedPairs.map((u) => ({ netName: u.netName, from: { ...u.from }, to: { ...u.to } })),
      activeSegs: activeSegs.map((s) => ({ ...s })),
      hseMaxLenMm,
      totalLen,
    };

    if (isBetterSnapshot(snap, bestSnapshot)) {
      bestSnapshot = snap;
    }
    if (unroutedPairs.length === 0) {
      break;
    }
    for (const u of unroutedPairs) {
      boostedNets.add(u.netName);
    }
  }

  // Restore exact winning snapshot before targeted rip-up or Stage 3 DRC
  if (bestSnapshot) {
    routedTracks.length = 0;
    routedTracks.push(...bestSnapshot.routedTracks);
    vias.length = 0;
    vias.push(...bestSnapshot.vias);
    unroutedPairs.length = 0;
    unroutedPairs.push(...bestSnapshot.unroutedPairs);
    activeSegs.length = 0;
    activeSegs.push(...bestSnapshot.activeSegs);
    hseMaxLenMm = bestSnapshot.hseMaxLenMm;
  }

  // --- PASS 3: Targeted Single-Edge Rip-Up & Reroute (only runs when 1+ unrouted pairs remain) ---
  // Identifies the exact non-clock foreign net(s) blocking a stuck edge, rips up only those culprit net(s),
  // routes the stuck edge first, and reroutes the culprits around it under strict continuous clearances.
  if (unroutedPairs.length > 0) {
    const rebuildOccupancyFromActive = () => {
      copperOwner.set(baseCopperOwner);
      viaHardBlocked.set(baseViaHardBlocked);
      viaDedup.clear();
      activeSegs.length = 0;
      for (let i = 0; i < viaBuckets.length; i++) viaBuckets[i].length = 0;
      for (let i = 0; i < segBuckets[0].length; i++) segBuckets[0][i].length = 0;
      for (let i = 0; i < segBuckets[1].length; i++) segBuckets[1][i].length = 0;

      for (let vi = 0; vi < vias.length; vi++) {
        const v = vias[vi];
        const vn = netIdMap.get(v.netName) ?? 0;
        viaDedup.add(`${v.netName}:${r2(v.xMm)}:${r2(v.yMm)}`);
        insertViaBucket(vi);
        stampVia(v.xMm, v.yMm, vn, v.netName === 'GND');
      }
      for (const tr of routedTracks) {
        const lIdx: 0 | 1 = tr.layer === 'F.Cu' ? 0 : 1;
        const tn = netIdMap.get(tr.netName) ?? 0;
        const isGnd = tr.netName === 'GND';
        for (let k = 1; k < tr.points.length; k++) {
          const ax = tr.points[k - 1].x;
          const ay = tr.points[k - 1].y;
          const bx = tr.points[k].x;
          const by = tr.points[k].y;
          stampSegment(lIdx, ax, ay, bx, by, tn, tr.widthMm, isGnd);
          activeSegs.push({ layer: lIdx, netName: tr.netName, nid: tn, w: tr.widthMm, ax, ay, bx, by });
          insertSegBucket(activeSegs.length - 1);
        }
      }
    };

    const routeSingleEdgeStrict = (
      padA: PlacedPad,
      padB: PlacedPad,
      netName: string,
      nid: number,
      spec: NetSpec,
      allowVias: boolean,
      widths: number[]
    ): boolean => {
      for (const tryW of widths) {
        if (Math.hypot(padA.xMm - padB.xMm, padA.yMm - padB.yMm) <= 18.0) {
          const directL = tryDirectContinuousL(padA, padB, nid, tryW, allowVias);
          if (directL && directL.len >= 0.01) {
            commitAcceptedEdge(
              { chunks: [{ layer: directL.layer, merged: directL.pts, len: directL.len }], newVias: [] },
              netName,
              nid,
              spec,
              tryW
            );
            return true;
          }
        }
        const fanModes: Array<[boolean, boolean]> = [
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ];
        const seenFans = new Set<string>();
        for (const [inA, inB] of fanModes) {
          const fanA = computeFanoutPoint(padA, nid, tryW, true, inA);
          const fanB = computeFanoutPoint(padB, nid, tryW, true, inB);
          const pk = `${r2(fanA.x)},${r2(fanA.y)}->${r2(fanB.x)},${r2(fanB.y)}`;
          if (seenFans.has(pk)) continue;
          seenFans.add(pk);
          const solved = runAStar(fanA, fanB, padA, padB, nid, allowVias, true, tryW, true, true);
          if (solved && solved.length > 0) {
            const mat = materializeSolvedPath(solved, padA, padB, fanA, fanB, netName, nid, tryW, 0.15, 0.18);
            if (mat) {
              commitAcceptedEdge(mat, netName, nid, spec, tryW);
              return true;
            }
          }
        }
        const directSolved = runAStar(
          { x: padA.xMm, y: padA.yMm },
          { x: padB.xMm, y: padB.yMm },
          padA,
          padB,
          nid,
          allowVias,
          true,
          tryW,
          true,
          true
        );
        if (directSolved && directSolved.length > 0) {
          const mat = materializeSolvedPath(
            directSolved,
            padA,
            padB,
            { x: padA.xMm, y: padA.yMm },
            { x: padB.xMm, y: padB.yMm },
            netName,
            nid,
            tryW,
            0.15,
            0.18
          );
          if (mat) {
            commitAcceptedEdge(mat, netName, nid, spec, tryW);
            return true;
          }
        }
      }
      return false;
    };

    const findNearestPad = (netName: string, pt: { x: number; y: number }): PlacedPad | null => {
      const pads = padsByNet.get(netName) ?? [];
      let best: PlacedPad | null = null;
      let bestD = Infinity;
      for (const p of pads) {
        const d = Math.hypot(p.xMm - pt.x, p.yMm - pt.y);
        if (d < bestD) {
          bestD = d;
          best = p;
        }
      }
      return best && bestD <= 0.6 ? best : null;
    };

    const snapshotCurrent = (): RoutingSnapshot => ({
      routedTracks: routedTracks.map((t) => ({ ...t, points: t.points.map((p) => ({ ...p })) })),
      vias: vias.map((v) => ({ ...v })),
      unroutedPairs: unroutedPairs.map((u) => ({ netName: u.netName, from: { ...u.from }, to: { ...u.to } })),
      activeSegs: activeSegs.map((s) => ({ ...s })),
      hseMaxLenMm,
      totalLen: routedTracks.reduce((sum, t) => sum + t.lengthMm, 0),
    });

    const restoreSnapshot = (s: RoutingSnapshot) => {
      routedTracks.length = 0;
      routedTracks.push(...s.routedTracks.map((t) => ({ ...t, points: t.points.map((p) => ({ ...p })) })));
      vias.length = 0;
      vias.push(...s.vias.map((v) => ({ ...v })));
      unroutedPairs.length = 0;
      unroutedPairs.push(...s.unroutedPairs.map((u) => ({ netName: u.netName, from: { ...u.from }, to: { ...u.to } })));
      hseMaxLenMm = s.hseMaxLenMm;
      rebuildOccupancyFromActive();
    };

    activeRrAttempt = 3; // allow slightly lower B.Cu bias & expanded search budget during swap reroutes
    const MAX_SWAPS = 8;
    let swapsDone = 0;
    const stillUnrouted = [...unroutedPairs];
    const remainingFailed: typeof unroutedPairs = [];

    for (const u of stillUnrouted) {
      if (swapsDone >= MAX_SWAPS) {
        remainingFailed.push(u);
        continue;
      }
      const isGndRepair = u.netName === 'GND';
      const padA = findNearestPad(u.netName, u.from);
      const padB = findNearestPad(u.netName, u.to);
      if (!padA || (!isGndRepair && !padB)) {
        remainingFailed.push(u);
        continue;
      }
      const targetPadB = padB ?? padA;
      const targetNid = netIdMap.get(u.netName) ?? (isGndRepair ? 0 : 1);
      const targetSpec = netSpecMap.get(u.netName) ?? {
        name: u.netName,
        bus: isGndRepair ? 'gnd' : classifyNetBus(u.netName, 'uart'),
        netclass: isGndRepair ? 'PWR_GND' : 'DEFAULT',
        widthMm: 0.18,
        locked: false,
      };
      const allowVias = !u.netName.startsWith('HSE_');

      // Rank foreign non-clock, non-GND nets crossing straight/L probes or sitting directly beside padA / padB
      const probeSegs: Array<[number, number, number, number]> = isGndRepair
        ? []
        : [
            [padA.xMm, padA.yMm, targetPadB.xMm, targetPadB.yMm],
            [padA.xMm, padA.yMm, targetPadB.xMm, padA.yMm],
            [targetPadB.xMm, padA.yMm, targetPadB.xMm, targetPadB.yMm],
            [padA.xMm, padA.yMm, padA.xMm, targetPadB.yMm],
            [padA.xMm, targetPadB.yMm, targetPadB.xMm, targetPadB.yMm],
          ];
      const culpritScore = new Map<string, number>();
      const bump = (netName: string, w: number) => {
        if (!netName || netName === u.netName || netName === 'GND' || isClockNet(netName)) return;
        culpritScore.set(netName, (culpritScore.get(netName) ?? 0) + w);
      };
      for (const s of activeSegs) {
        if (s.netName === u.netName || s.netName === 'GND' || isClockNet(s.netName)) continue;
        let hitProbe = false;
        for (const [px1, py1, px2, py2] of probeSegs) {
          if (segToSegDist(px1, py1, px2, py2, s.ax, s.ay, s.bx, s.by) <= 0.65) {
            hitProbe = true;
            break;
          }
        }
        if (hitProbe) bump(s.netName, 2);
        if (s.layer === 0) {
          if (pointToSegDist(padA.xMm, padA.yMm, s.ax, s.ay, s.bx, s.by) <= 2.8) bump(s.netName, 5);
          if (!isGndRepair && pointToSegDist(targetPadB.xMm, targetPadB.yMm, s.ax, s.ay, s.bx, s.by) <= 2.8) bump(s.netName, 5);
        }
      }
      for (const v of vias) {
        if (v.netName === u.netName || v.netName === 'GND' || isClockNet(v.netName)) continue;
        if (Math.hypot(v.xMm - padA.xMm, v.yMm - padA.yMm) <= 2.8) bump(v.netName, 6);
        if (!isGndRepair && Math.hypot(v.xMm - targetPadB.xMm, v.yMm - targetPadB.yMm) <= 2.8) bump(v.netName, 6);
      }

      const rankedCulprits = Array.from(culpritScore.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([n]) => n)
        .slice(0, 6);

      const candidateSets: string[][] = [];
      for (const c of rankedCulprits) candidateSets.push([c]);
      for (let i = 0; i < Math.min(3, rankedCulprits.length); i++) {
        for (let j = i + 1; j < Math.min(4, rankedCulprits.length); j++) {
          candidateSets.push([rankedCulprits[i], rankedCulprits[j]]);
        }
      }

      const tryPlaceGndFanoutVia = (gp: PlacedPad, skipFirst = 0): boolean => {
        const esc = padEscapeDir(gp);
        const ox = esc.dx || 1;
        const oy = esc.dy;
        const px = -oy;
        const py = ox;
        const offsets: Array<[number, number]> = [];
        for (const d of [0.95, 1.35, 1.85, 2.5, 3.25]) offsets.push([ox * d, oy * d]);
        for (const d of [1.1, 1.65, 2.25, 2.9]) {
          for (const lat of [0.85, -0.85, 1.5, -1.5]) offsets.push([ox * d + px * lat, oy * d + py * lat]);
        }
        for (const d of [1.2, 1.75, 2.4]) {
          offsets.push([px * d, py * d], [-px * d, -py * d], [-ox * d, -oy * d]);
        }
        let found = 0;
        for (const tryW of [0.18, 0.15]) {
          for (const [dx, dy] of offsets) {
            const vx = r4(gp.xMm + dx);
            const vy = r4(gp.yMm + dy);
            if (!isViaSafeExact(vx, vy, targetNid, 0.185, MIN_VIA_DIAM_MM)) continue;
            const cands: Array<Array<{ x: number; y: number }>> = [
              [{ x: gp.xMm, y: gp.yMm }, { x: vx, y: gp.yMm }, { x: vx, y: vy }],
              [{ x: gp.xMm, y: gp.yMm }, { x: gp.xMm, y: vy }, { x: vx, y: vy }],
              [{ x: gp.xMm, y: gp.yMm }, { x: vx, y: vy }],
            ];
            for (const raw of cands) {
              const merged = mergeCollinear(raw);
              if (merged.length < 2) continue;
              let ok = true;
              for (let k = 1; k < merged.length; k++) {
                if (!isSegmentClearExact(0, merged[k - 1].x, merged[k - 1].y, merged[k].x, merged[k].y, tryW, targetNid, 0.15, 0.18)) {
                  ok = false;
                  break;
                }
              }
              if (ok) {
                if (found < skipFirst) {
                  found++;
                  continue;
                }
                const vKey = `GND:${r2(vx)}:${r2(vy)}`;
                if (!viaDedup.has(vKey)) {
                  viaDedup.add(vKey);
                  vias.push({ xMm: vx, yMm: vy, netName: 'GND', drillMm: MIN_VIA_DRILL_MM, diameterMm: MIN_VIA_DIAM_MM });
                  insertViaBucket(vias.length - 1);
                  stampVia(vx, vy, targetNid, true);
                }
                const len = r2(pathLength(merged));
                routedTracks.push({
                  id: `tr_GND_rr_${trackCounter++}`,
                  netName: 'GND',
                  netclass: 'PWR_GND',
                  bus: 'gnd',
                  layer: 'F.Cu',
                  widthMm: tryW,
                  locked: false,
                  points: merged,
                  lengthMm: len,
                });
                for (let k = 1; k < merged.length; k++) {
                  const ax = merged[k - 1].x;
                  const ay = merged[k - 1].y;
                  const bx = merged[k].x;
                  const by = merged[k].y;
                  stampSegment(0, ax, ay, bx, by, targetNid, tryW, true);
                  activeSegs.push({ layer: 0, netName: 'GND', nid: targetNid, w: tryW, ax, ay, bx, by });
                  insertSegBucket(activeSegs.length - 1);
                }
                return true;
              }
            }
          }
        }
        return false;
      };

      let fixed = false;
      for (const ripList of candidateSets) {
        const gndTries = isGndRepair ? [0, 2, 5, 9] : [0];
        for (const gSkip of gndTries) {
          const saved = snapshotCurrent();
          const ripSet = new Set(ripList);
          const keptTracks = routedTracks.filter((t) => !ripSet.has(t.netName));
          const keptVias = vias.filter((v) => !ripSet.has(v.netName));
          routedTracks.length = 0;
          routedTracks.push(...keptTracks);
          vias.length = 0;
          vias.push(...keptVias);
          deferredEdges.length = 0;
          rebuildOccupancyFromActive();

          const edgeOk = isGndRepair
            ? tryPlaceGndFanoutVia(padA, gSkip)
            : routeSingleEdgeStrict(padA, targetPadB, u.netName, targetNid, targetSpec, allowVias, [0.18, 0.15]);
          if (!edgeOk) {
            restoreSnapshot(saved);
            continue;
          }

          // Reroute ripped culprit net(s) around the newly secured target edge
          routeNetList(ripList);
          let culpritsOk = true;
          for (const de of deferredEdges) {
            const ok = routeSingleEdgeStrict(de.a, de.b, de.netName, de.nid, de.spec, de.allowVias, [
              Math.min(de.trackW, 0.18),
              0.15,
            ]);
            if (!ok) {
              culpritsOk = false;
              break;
            }
          }
          deferredEdges.length = 0;

          if (culpritsOk) {
            fixed = true;
            swapsDone++;
            break;
          } else {
            restoreSnapshot(saved);
          }
        }
        if (fixed) break;
      }

      if (!fixed) {
        remainingFailed.push(u);
      }
    }

    unroutedPairs.length = 0;
    unroutedPairs.push(...remainingFailed);
  }

  // --- STAGE 3: Brutal Continuous-Geometry Self-DRC Verification ---
  // Checks REAL edge-to-edge clearances across ALL pads, ALL tracks, ALL vias, courtyards, bounds, & connector orientations!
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

  // Self-verify EVERY edge connector with a known real `.kicad_mod` matingDirLocal faces OUTWARD toward its nearest board edge
  for (const pm of placed) {
    if (!pm.isSupport || !pm.refDes.startsWith('J') || !pm.matingDirLocal) continue;
    const out = transformLocalPoint(0, 0, pm.rotDeg, pm.matingDirLocal.dx, pm.matingDirLocal.dy);
    const ox = Math.round(out.x);
    const oy = Math.round(out.y);
    const dTop = pm.worldCourtyard.minY;
    const dBot = H - pm.worldCourtyard.maxY;
    const dLeft = pm.worldCourtyard.minX;
    const dRight = W - pm.worldCourtyard.maxX;
    const distInFacingDir =
      oy === -1 ? dTop : oy === 1 ? dBot : ox === -1 ? dLeft : ox === 1 ? dRight : Infinity;
    const nearestEdgeDist = Math.min(dTop, dBot, dLeft, dRight);
    if (distInFacingDir > nearestEdgeDist + 2.5 || distInFacingDir > 8.0) {
      issues.push({
        id: `drc-conn-dir-${pm.id}`,
        severity: 'error',
        source: 'DRC',
        code: 'CONNECTOR_FACING_INWARD',
        message: `Connector "${pm.refDes}" (${pm.value}) cable/wire entry faces inward (rot=${pm.rotDeg}°, clearance to faced edge=${distInFacingDir.toFixed(1)}mm vs nearest=${nearestEdgeDist.toFixed(1)}mm).`,
        target: pm.refDes,
      });
    }
  }

  // Real continuous clearance DRC: track-pad, track-track, via-pad, via-via, via-track!
  let trackPadViol = 0;
  let trackTrackViol = 0;
  let viaPadViol = 0;
  let viaViaViol = 0;
  let viaTrackViol = 0;
  let viaInSmdCrt = 0;

  for (const s of activeSegs) {
    for (const p of allRealWorldPads) {
      if (p.netName === s.netName && !p.isNp) continue;
      if (s.layer === 1 && !p.isTht && !p.isNp) continue;
      const d = segToRectDist(s.ax, s.ay, s.bx, s.by, p.x, p.y, p.hw, p.hh) - s.w / 2;
      if (d < 0.145) trackPadViol++;
    }
  }
  for (let i = 0; i < activeSegs.length; i++) {
    for (let j = i + 1; j < activeSegs.length; j++) {
      const a = activeSegs[i];
      const b = activeSegs[j];
      if (a.layer !== b.layer || a.netName === b.netName) continue;
      const d = segToSegDist(a.ax, a.ay, a.bx, a.by, b.ax, b.ay, b.bx, b.by) - (a.w + b.w) / 2;
      if (d < 0.175) trackTrackViol++;
    }
  }
  for (const v of vias) {
    const r = v.diameterMm / 2;
    for (const p of allRealWorldPads) {
      if (p.netName === v.netName && !p.isNp) continue;
      const d = pointToRectDist(v.xMm, v.yMm, p.x, p.y, p.hw, p.hh) - r;
      if (d < 0.175) viaPadViol++;
    }
    for (const s of activeSegs) {
      if (s.netName === v.netName) continue;
      const d = pointToSegDist(v.xMm, v.yMm, s.ax, s.ay, s.bx, s.by) - r - s.w / 2;
      if (d < 0.175) viaTrackViol++;
    }
    if (isViaInsideAnySmdCourtyard(v.xMm, v.yMm)) viaInSmdCrt++;
  }
  for (let i = 0; i < vias.length; i++) {
    for (let j = i + 1; j < vias.length; j++) {
      const a = vias[i];
      const b = vias[j];
      if (a.netName === b.netName) continue;
      const d = Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) - (a.diameterMm + b.diameterMm) / 2;
      if (d < 0.195) viaViaViol++;
    }
  }

  if (trackPadViol > 0) {
    issues.push({
      id: 'drc-track-pad-clr',
      severity: 'error',
      source: 'DRC',
      code: 'TRACK_PAD_CLEARANCE',
      message: `${trackPadViol} routed track segment(s) violate minimum 0.15mm clearance to a foreign pad.`,
    });
  }
  if (trackTrackViol > 0) {
    issues.push({
      id: 'drc-track-track-clr',
      severity: 'error',
      source: 'DRC',
      code: 'TRACK_TRACK_CLEARANCE',
      message: `${trackTrackViol} track pair(s) violate minimum 0.18mm copper-to-copper clearance.`,
    });
  }
  if (viaPadViol > 0) {
    issues.push({
      id: 'drc-via-pad-clr',
      severity: 'error',
      source: 'DRC',
      code: 'VIA_PAD_CLEARANCE',
      message: `${viaPadViol} via(s) violate minimum 0.18mm clearance to a foreign pad.`,
    });
  }
  if (viaViaViol > 0) {
    issues.push({
      id: 'drc-via-via-clr',
      severity: 'error',
      source: 'DRC',
      code: 'VIA_VIA_CLEARANCE',
      message: `${viaViaViol} via pair(s) violate minimum 0.20mm copper-to-copper clearance.`,
    });
  }
  if (viaTrackViol > 0) {
    issues.push({
      id: 'drc-via-track-clr',
      severity: 'error',
      source: 'DRC',
      code: 'VIA_TRACK_CLEARANCE',
      message: `${viaTrackViol} via(s) violate minimum 0.18mm clearance to a foreign track.`,
    });
  }
  if (viaInSmdCrt > 0) {
    issues.push({
      id: 'drc-via-courtyard',
      severity: 'warning',
      source: 'DRC',
      code: 'VIA_IN_COURTYARD',
      message: `${viaInSmdCrt} via(s) sit inside an SMD component courtyard (clear of pads, but review before assembly).`,
    });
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

  const measuredHseLen = hseMaxLenMm as number | null;
  const hseVerified = measuredHseLen === null || measuredHseLen <= board.hseMaxDistanceMm;
  if (measuredHseLen !== null && !hseVerified) {
    issues.push({
      id: 'drc-hse-dist',
      severity: 'warning',
      source: 'Constraint',
      code: 'HSE_MAX_DIST',
      message: `Measured real HSE trace length (${measuredHseLen.toFixed(2)}mm) exceeds constraint (${board.hseMaxDistanceMm.toFixed(1)}mm).`,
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

  const orderedNetSet = new Set(orderedNetNames);
  const uniqueRoutedNets = new Set(routedTracks.map((t) => t.netName).filter((n) => orderedNetSet.has(n)));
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
