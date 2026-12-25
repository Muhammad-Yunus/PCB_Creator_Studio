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
const ROUTE_CHANNEL_GAP_MM = 2.4;
const SUPPORT_GAP_MM = 0.85;
const CRYSTAL_MCU_GAP_MM = 0.75;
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
    const gaps = opts?.minGapList ?? [SUPPORT_GAP_MM, 0.5, 0.25, 0.08];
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
        // Align W5500 right beneath J2's signal pins with a clean channel for 49.9Ω termination resistors
        return {
          x: r2(Math.max(logicLeftMm + 18, Math.min(W - 18, cc.x - 4))),
          y: r2(Math.max(20, Math.min(H - 15, ownConn.worldCourtyard.maxY + 13))),
        };
      }
      return { x: r2(W * 0.64), y: r2(H * 0.56) };
    }
    if (mod.typeKey === 'max485.Transceiver') {
      if (ownConn) {
        const cc = worldCenterOf(ownConn);
        return { x: r2(Math.min(W - 9, cc.x)), y: r2(Math.max(18, ownConn.worldCourtyard.minY - 12)) };
      }
      return { x: r2(W * 0.8), y: r2(H * 0.62) };
    }
    if (mod.typeKey === 'bme280.EnvSensor') {
      return { x: r2(logicLeftMm + (W - logicLeftMm) * 0.3), y: r2(Math.max(9, H * 0.16)) };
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
      minGapList: isFine ? [4.2, 2.8, 1.5, 0.75] : [2.8, 1.5, 0.7],
      radius: 20,
      step: 1.5,
      edgeAllowance: EDGE_MARGIN_MM,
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
    const gapList = isCrystal ? [CRYSTAL_MCU_GAP_MM, 0.4] : [SUPPORT_GAP_MM, 0.5, 0.25, 0.1];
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
          if (distSq(wx, wy, mh.x, mh.y) < (mh.r - 0.35) * (mh.r - 0.35)) {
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

  const copperOwner = new Int16Array(totalNodes);
  const fcuBodyCost = new Float32Array(layerSize);

  // Stamp real component pads & soft F.Cu IC interior body keepouts
  for (const pm of placed) {
    if (!pm.isSupport || pm.allWorldPads.length >= 6) {
      const padInset = pm.typeKey.includes('Y') ? 1.4 : 0.9;
      const bodyMinX = pm.worldCourtyard.minX + padInset;
      const bodyMaxX = pm.worldCourtyard.maxX - padInset;
      const bodyMinY = pm.worldCourtyard.minY + padInset;
      const bodyMaxY = pm.worldCourtyard.maxY - padInset;
      if (bodyMaxX > bodyMinX && bodyMaxY > bodyMinY) {
        for (let gy = toGy(bodyMinY); gy <= toGy(bodyMaxY); gy++) {
          for (let gx = toGx(bodyMinX); gx <= toGx(bodyMaxX); gx++) {
            fcuBodyCost[gy * cols + gx] = 22.0;
          }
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

  const routedTracks: RoutedTrack[] = [];
  const vias: PcbVia[] = [];
  const viaDedup = new Set<string>();
  const unroutedPairs: Array<{ netName: string; from: { x: number; y: number }; to: { x: number; y: number } }> = [];

  const gScore = new Float32Array(totalNodes);
  const cameFrom = new Int32Array(totalNodes);
  const closed = new Uint8Array(totalNodes);
  const visitedToken = new Int32Array(totalNodes);
  let searchToken = 1;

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
    for (let dy = -1; dy <= 1; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= rows) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= cols) continue;
        const i0 = toIdx(0, nx, ny);
        const i1 = toIdx(1, nx, ny);
        if (!onlyEmpty || copperOwner[i0] === 0) copperOwner[i0] = nid;
        if (!onlyEmpty || copperOwner[i1] === 0) copperOwner[i1] = nid;
      }
    }
  };

  const isViaSafe = (gx: number, gy: number, nid: number, clearanceCells: number): boolean => {
    if (gx < 1 || gx >= cols - 1 || gy < 1 || gy >= rows - 1) return false;
    for (let dy = -clearanceCells; dy <= clearanceCells; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= rows) return false;
      for (let dx = -clearanceCells; dx <= clearanceCells; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= cols) return false;
        const i0 = toIdx(0, nx, ny);
        const i1 = toIdx(1, nx, ny);
        if (permBlocked[i0] || permBlocked[i1]) return false;
        const o0 = copperOwner[i0];
        const o1 = copperOwner[i1];
        if ((o0 !== 0 && o0 !== nid) || (o1 !== 0 && o1 !== nid)) return false;
      }
    }
    return true;
  };

  const isSegmentClear = (layer: number, ax: number, ay: number, bx: number, by: number, nid: number): boolean => {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (GRID_MM * 0.5)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = toGx(ax + (bx - ax) * t);
      const gy = toGy(ay + (by - ay) * t);
      const idx = toIdx(layer, gx, gy);
      if (permBlocked[idx]) return false;
      const own = copperOwner[idx];
      if (own !== 0 && own !== nid) return false;
    }
    return true;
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
        proxPenalty += 1.6;
      }
    } else if (
      checkForeign(gx + 1, gy) ||
      checkForeign(gx - 1, gy) ||
      checkForeign(gx, gy + 1) ||
      checkForeign(gx, gy - 1)
    ) {
      proxPenalty += isGoalOrStartNeighborhood ? 14.0 : 4.5;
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
    const maxExpansions = allowTight ? 65_000 : 38_000;

    while (heap.size > 0 && expansions < maxExpansions) {
      const cur = heap.pop();
      if (closed[cur] === searchToken) continue;
      if (cur === goalNode) {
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

        const nearStartOrGoal =
          (Math.abs(nx - sx) <= 1 && Math.abs(ny - sy) <= 1) ||
          (Math.abs(nx - tx) <= 1 && Math.abs(ny - ty) <= 1);

        const safe = isCellSafe(curLayer, nx, ny, nid, allowTight, nearStartOrGoal);
        if (!safe.ok && nxt !== goalNode) continue;

        const isBend = (prevDx !== 0 || prevDy !== 0) && (prevDx !== dx || prevDy !== dy);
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

      if (allowVias) {
        const otherLayer = curLayer === 0 ? 1 : 0;
        const nxt = toIdx(otherLayer, cx, cy);
        if (closed[nxt] !== searchToken) {
          const nearPadCenter = (cx === sx && cy === sy) || (cx === tx && cy === ty);
          const safeOther = isCellSafe(otherLayer, cx, cy, nid, allowTight, false);
          if (!nearPadCenter && safeOther.ok && isViaSafe(cx, cy, nid, allowTight ? 1 : 2)) {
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

  // Group ALL connected real pads across ALL 45 placed footprints by net name
  const padsByNet = new Map<string, PlacedPad[]>();
  for (const pm of placed) {
    for (const pd of pm.pads) {
      if (!pd.netName) continue;
      if (!padsByNet.has(pd.netName)) padsByNet.set(pd.netName, []);
      padsByNet.get(pd.netName)!.push(pd);
    }
  }

  let trackCounter = 0;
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

  let hseMaxLenMm: number | null = null;

  for (const netName of orderedNetNames) {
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
      const owner = placed.find((m) => m.id === p.moduleId);
      return owner && owner.allWorldPads.length >= 16;
    });
    const trackW =
      spec.bus === 'clock'
        ? 0.2
        : spec.bus === 'power'
        ? hasFinePitch
          ? 0.25
          : 0.35
        : spec.bus === 'gnd'
        ? hasFinePitch
          ? 0.25
          : 0.3
        : Math.min(0.22, Math.max(0.18, spec.widthMm));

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

      const chunks: Array<{ layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> }> = [];
      let curChunk: { layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> } = {
        layer: solved[0].layer,
        pts: [{ x: edge.a.xMm, y: edge.a.yMm }, { x: solved[0].x, y: solved[0].y }],
      };

      for (let i = 1; i < solved.length; i++) {
        const pt = solved[i];
        if (pt.layer !== curChunk.layer) {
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

      if (netName.startsWith('HSE_')) {
        hseMaxLenMm = hseMaxLenMm === null ? r2(edgeLen) : Math.max(hseMaxLenMm, r2(edgeLen));
      }
    }
  }

  // After all critical signal & power nets are routed, stitch every SMD GND pad directly to the B.Cu GND plane
  // using outward escape stubs and strict foreign-copper clearance checks so fine-pitch ICs are never blocked.
  if (board.gndPour) {
    const gndPads = padsByNet.get('GND') ?? [];
    const gndNid = netIdMap.get('GND') ?? 0;
    const ownerById = new Map<string, PlacedMeta>();
    for (const pm of placed) ownerById.set(pm.id, pm);

    for (const gp of gndPads) {
      if (gp.shape === 'circle') continue; // thru-hole pads already penetrate B.Cu GND pour directly
      const pm = ownerById.get(gp.moduleId);
      // Primary outward unit vector away from parent component center
      let ox = pm ? gp.xMm - pm.cx : 1;
      let oy = pm ? gp.yMm - pm.cy : 0;
      if (Math.abs(ox) >= Math.abs(oy)) {
        ox = ox >= 0 ? 1 : -1;
        oy = 0;
      } else {
        ox = 0;
        oy = oy >= 0 ? 1 : -1;
      }
      const px = -oy;
      const py = ox;

      const candidateOffsets: Array<[number, number]> = [];
      // 1. Escape straight outward first (ideal for QFP/LGA/SOIC/0603)
      for (const d of [1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0]) {
        candidateOffsets.push([ox * d, oy * d]);
      }
      // 2. Slight diagonal escape outward (avoids blocking adjacent pin escapes)
      for (const d of [1.0, 1.5, 2.0, 2.5]) {
        candidateOffsets.push([ox * d + px * 0.5, oy * d + py * 0.5]);
        candidateOffsets.push([ox * d - px * 0.5, oy * d - py * 0.5]);
        candidateOffsets.push([ox * d + px * 1.0, oy * d + py * 1.0]);
        candidateOffsets.push([ox * d - px * 1.0, oy * d - py * 1.0]);
      }
      // 3. Fallback lateral/inward directions (incl. empty IC body center for LQFP/SOIC GND pins)
      for (const d of [1.25, 1.75, 2.25]) {
        candidateOffsets.push([px * d, py * d]);
        candidateOffsets.push([-px * d, -py * d]);
        candidateOffsets.push([-ox * d, -oy * d]);
      }
      if (pm && (!pm.isSupport || pm.allWorldPads.length >= 8)) {
        for (const d of [2.5, 3.0, 3.5, 4.0]) {
          candidateOffsets.push([-ox * d, -oy * d]);
          candidateOffsets.push([-ox * d + px * 0.75, -oy * d + py * 0.75]);
          candidateOffsets.push([-ox * d - px * 0.75, -oy * d - py * 0.75]);
        }
      }

      let placedVia: { x: number; y: number } | null = null;
      for (const clearCells of [2, 1]) {
        for (const [dx, dy] of candidateOffsets) {
          const vx = r4(gp.xMm + dx);
          const vy = r4(gp.yMm + dy);
          if (vx < 1.2 || vx > W - 1.2 || vy < 1.2 || vy > H - 1.2) continue;
          const gx = toGx(vx);
          const gy = toGy(vy);
          if (!isViaSafe(gx, gy, gndNid, clearCells)) continue;
          if (!isSegmentClear(0, gp.xMm, gp.yMm, vx, vy, gndNid)) continue;
          placedVia = { x: vx, y: vy };
          break;
        }
        if (placedVia) break;
      }

      if (placedVia) {
        const vKey = `GND:${r2(placedVia.x)}:${r2(placedVia.y)}`;
        if (!viaDedup.has(vKey)) {
          viaDedup.add(vKey);
          vias.push({ xMm: placedVia.x, yMm: placedVia.y, netName: 'GND', drillMm: 0.3, diameterMm: 0.6 });
          stampVia(placedVia.x, placedVia.y, gndNid, true);
        }
        const len = r2(Math.hypot(placedVia.x - gp.xMm, placedVia.y - gp.yMm));
        routedTracks.push({
          id: `tr_GND_stitch_${trackCounter++}`,
          netName: 'GND',
          netclass: 'PWR_GND',
          bus: 'gnd',
          layer: 'F.Cu',
          widthMm: 0.25,
          locked: false,
          points: [
            { x: gp.xMm, y: gp.yMm },
            { x: placedVia.x, y: placedVia.y },
          ],
          lengthMm: len,
        });
        stampSegment(0, gp.xMm, gp.yMm, placedVia.x, placedVia.y, gndNid, 0.25, true);
      } else {
        // Fallback: route to the nearest existing GND via or thru-hole GND pad using A*
        const targetVias = vias.filter((v) => v.netName === 'GND');
        let bestTarget: PlacedPad | null = null;
        let bestDist = Infinity;
        for (const v of targetVias) {
          const d = distSq(gp.xMm, gp.yMm, v.xMm, v.yMm);
          if (d < bestDist) {
            bestDist = d;
            bestTarget = { ...gp, xMm: v.xMm, yMm: v.yMm, shape: 'circle' };
          }
        }
        for (const other of gndPads) {
          if (other === gp) continue;
          const d = distSq(gp.xMm, gp.yMm, other.xMm, other.yMm);
          if (d < bestDist) {
            bestDist = d;
            bestTarget = other;
          }
        }
        const solved = bestTarget
          ? runAStar(gp, bestTarget, gndNid, true, false) || runAStar(gp, bestTarget, gndNid, true, true)
          : null;
        if (solved && solved.length > 0 && bestTarget) {
          const chunks: Array<{ layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> }> = [];
          let curChunk: { layer: 'F.Cu' | 'B.Cu'; pts: Array<{ x: number; y: number }> } = {
            layer: solved[0].layer,
            pts: [{ x: gp.xMm, y: gp.yMm }, { x: solved[0].x, y: solved[0].y }],
          };
          for (let i = 1; i < solved.length; i++) {
            const pt = solved[i];
            if (pt.layer !== curChunk.layer) {
              const vKey = `GND:${r2(pt.x)}:${r2(pt.y)}`;
              if (!viaDedup.has(vKey)) {
                viaDedup.add(vKey);
                vias.push({ xMm: r4(pt.x), yMm: r4(pt.y), netName: 'GND', drillMm: 0.3, diameterMm: 0.6 });
                stampVia(pt.x, pt.y, gndNid, true);
              }
              chunks.push(curChunk);
              curChunk = { layer: pt.layer, pts: [{ x: pt.x, y: pt.y }] };
            } else {
              curChunk.pts.push({ x: pt.x, y: pt.y });
            }
          }
          curChunk.pts.push({ x: bestTarget.xMm, y: bestTarget.yMm });
          chunks.push(curChunk);

          for (const ch of chunks) {
            const merged = mergeCollinear(ch.pts);
            if (merged.length < 2) continue;
            const len = r2(pathLength(merged));
            if (len < 0.01) continue;
            routedTracks.push({
              id: `tr_GND_fan_${trackCounter++}`,
              netName: 'GND',
              netclass: 'PWR_GND',
              bus: 'gnd',
              layer: ch.layer,
              widthMm: 0.2,
              locked: false,
              points: merged,
              lengthMm: len,
            });
            const lIdx = ch.layer === 'F.Cu' ? 0 : 1;
            for (let k = 1; k < merged.length; k++) {
              stampSegment(lIdx, merged[k - 1].x, merged[k - 1].y, merged[k].x, merged[k].y, gndNid, 0.2, true);
            }
          }
        } else if (bestTarget) {
          unroutedPairs.push({
            netName: 'GND',
            from: { x: gp.xMm, y: gp.yMm },
            to: { x: bestTarget.xMm, y: bestTarget.yMm },
          });
        }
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
