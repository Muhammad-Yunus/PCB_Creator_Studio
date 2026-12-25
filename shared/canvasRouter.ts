import type { BusType } from './types.ts';

export interface RouterObstacle {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RouterWireInput {
  id: string;
  netName: string;
  bus: BusType;
  fromModule: string;
  fromSide: 'left' | 'right';
  fromPort?: string;
  ax: number;
  ay: number;
  toModule: string;
  toSide: 'left' | 'right';
  toPort?: string;
  bx: number;
  by: number;
  critical?: boolean;
}

export interface RoutedWirePath {
  id: string;
  netName: string;
  bus: BusType;
  fromModule: string;
  toModule: string;
  critical?: boolean;
  points: Array<{ x: number; y: number }>;
  d: string;
  fallbackUsed: boolean;
}

export interface RoutedCanvasResult {
  wires: RoutedWirePath[];
  junctions: Array<{ x: number; y: number; bus: BusType }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

const GRID = 16;

const snapGrid = (v: number) => Math.round(v / GRID) * GRID;
const edgeKey = (x1: number, y1: number, x2: number, y2: number) =>
  x1 < x2 || (x1 === x2 && y1 < y2)
    ? `${x1},${y1}-${x2},${y2}`
    : `${x2},${y2}-${x1},${y1}`;
const nodeKey = (x: number, y: number) => `${x},${y}`;

function compressPoints(pts: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  if (pts.length <= 2) return pts;
  const out: Array<{ x: number; y: number }> = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = out[out.length - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const sameX = prev.x === curr.x && curr.x === next.x;
    const sameY = prev.y === curr.y && curr.y === next.y;
    if (sameX || sameY) continue;
    out.push(curr);
  }
  const last = pts[pts.length - 1];
  if (out[out.length - 1].x !== last.x || out[out.length - 1].y !== last.y) {
    out.push(last);
  }
  return out;
}

function pointsToPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return '';
  return pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
}

function isPointBlocked(
  x: number,
  y: number,
  obstacles: RouterObstacle[],
  margin: number,
  strictInterior: boolean
): boolean {
  for (const o of obstacles) {
    const x1 = o.x - margin;
    const y1 = o.y - margin;
    const x2 = o.x + o.width + margin;
    const y2 = o.y + o.height + margin;
    if (strictInterior) {
      if (x > x1 && x < x2 && y > y1 && y < y2) return true;
    } else {
      if (x >= x1 && x <= x2 && y >= y1 && y <= y2) return true;
    }
  }
  return false;
}

function isEdgeBlocked(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  obstacles: RouterObstacle[],
  strictInterior: boolean
): boolean {
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  for (const o of obstacles) {
    if (strictInterior) {
      if (mx > o.x && mx < o.x + o.width && my > o.y && my < o.y + o.height) return true;
    } else {
      if (mx >= o.x && mx <= o.x + o.width && my >= o.y && my <= o.y + o.height) {
        // Allow edges strictly perpendicular to an exterior block border? No: endpoint is already
        // offset outside, so any midpoint touching a block border is disallowed in non-strict mode.
        return true;
      }
    }
  }
  return false;
}

interface HeapItem {
  key: string;
  x: number;
  y: number;
  dir: number; // 0=R, 1=L, 2=D, 3=U, -1=start
  g: number;
  f: number;
}

class MinHeap {
  private items: HeapItem[] = [];
  get size() {
    return this.items.length;
  }
  push(item: HeapItem) {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].f <= this.items[i].f) break;
      const tmp = this.items[p];
      this.items[p] = this.items[i];
      this.items[i] = tmp;
      i = p;
    }
  }
  pop(): HeapItem | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let i = 0;
      const n = this.items.length;
      while (true) {
        let s = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.items[l].f < this.items[s].f) s = l;
        if (r < n && this.items[r].f < this.items[s].f) s = r;
        if (s === i) break;
        const tmp = this.items[i];
        this.items[i] = this.items[s];
        this.items[s] = tmp;
        i = s;
      }
    }
    return top;
  }
}

const DIRS: Array<{ dx: number; dy: number; id: number }> = [
  { dx: GRID, dy: 0, id: 0 },
  { dx: -GRID, dy: 0, id: 1 },
  { dx: 0, dy: GRID, id: 2 },
  { dx: 0, dy: -GRID, id: 3 },
];

function runAStar(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  netName: string,
  bus: BusType,
  obstacles: RouterObstacle[],
  world: { minX: number; minY: number; maxX: number; maxY: number },
  edgeNets: Map<string, Set<string>>,
  nodeNets: Map<string, Set<string>>,
  margin: number,
  strictInterior: boolean,
  allowBlockPenalty: boolean
): Array<{ x: number; y: number }> | null {
  const startState = `${sx},${sy},-1`;
  const bestG = new Map<string, number>();
  const parent = new Map<string, { prev: string; x: number; y: number }>();
  const heap = new MinHeap();

  const h = (x: number, y: number) => (Math.abs(tx - x) + Math.abs(ty - y)) / GRID;
  const startItem: HeapItem = { key: startState, x: sx, y: sy, dir: -1, g: 0, f: h(sx, sy) };
  bestG.set(startState, 0);
  heap.push(startItem);

  const isPowerNet = bus === 'power' || bus === 'gnd';
  const maxIterations = 24000;
  let iter = 0;

  while (heap.size > 0 && iter++ < maxIterations) {
    const cur = heap.pop()!;
    const known = bestG.get(cur.key);
    if (known !== undefined && cur.g > known) continue;

    if (cur.x === tx && cur.y === ty) {
      const path: Array<{ x: number; y: number }> = [];
      let k: string | undefined = cur.key;
      let cx = cur.x;
      let cy = cur.y;
      path.push({ x: cx, y: cy });
      while (k) {
        const p = parent.get(k);
        if (!p) break;
        path.push({ x: p.x, y: p.y });
        k = p.prev;
      }
      path.reverse();
      return path;
    }

    for (const d of DIRS) {
      const nx = cur.x + d.dx;
      const ny = cur.y + d.dy;
      if (nx < world.minX || nx > world.maxX || ny < world.minY || ny > world.maxY) continue;

      const isGoal = nx === tx && ny === ty;
      let stepPenalty = 1;

      const blockedNode = !isGoal && isPointBlocked(nx, ny, obstacles, margin, strictInterior);
      const blockedSeg = !isGoal && isEdgeBlocked(cur.x, cur.y, nx, ny, obstacles, strictInterior);

      if (blockedNode || blockedSeg) {
        if (!allowBlockPenalty) continue;
        stepPenalty += 500;
      }

      // Discourage turning so routes remain crisp and minimal-bend
      if (cur.dir !== -1 && cur.dir !== d.id) {
        stepPenalty += 12;
      }

      // Track sharing / collision avoidance on edges
      const ek = edgeKey(cur.x, cur.y, nx, ny);
      const usedBy = edgeNets.get(ek);
      if (usedBy && usedBy.size > 0) {
        if (usedBy.has(netName)) {
          // Encourage clean shared trunks for identical nets (VDD_3V3, GND, +5V, etc.)
          stepPenalty *= isPowerNet ? 0.35 : 0.75;
        } else {
          // Avoid overlapping parallel wires belonging to different nets
          stepPenalty += 14;
        }
      }

      // Mild penalty for perpendicular crossing of another net at a node
      if (!isGoal) {
        const nk = nodeKey(nx, ny);
        const nodeUsed = nodeNets.get(nk);
        if (nodeUsed && !nodeUsed.has(netName)) {
          stepPenalty += 2.5;
        }
      }

      const ng = cur.g + stepPenalty;
      const nState = `${nx},${ny},${d.id}`;
      const prevBest = bestG.get(nState);
      if (prevBest === undefined || ng < prevBest) {
        bestG.set(nState, ng);
        parent.set(nState, { prev: cur.key, x: cur.x, y: cur.y });
        heap.push({ key: nState, x: nx, y: ny, dir: d.id, g: ng, f: ng + h(nx, ny) });
      }
    }
  }

  return null;
}

function wirePriority(w: RouterWireInput): number {
  if (w.ay === w.by && w.fromSide !== w.toSide) return 0; // direct horizontal aligned first
  if (w.bus === 'spi') return 1;
  if (w.bus === 'uart') return 2;
  if (w.bus === 'relay') return 3;
  if (w.bus === 'i2c' || w.bus === 'can' || w.bus === 'swd') return 4;
  if (w.bus === 'power') return 5;
  return 6; // gnd routes cleanly on outer/free lanes
}

/**
 * Obstacle-avoiding 16px orthogonal Manhattan router for the Block Design canvas.
 * Guarantees wires exit outward from module ports and route strictly around all
 * block bounding boxes whenever free space exists.
 */
export function routeBlockDesignWires(
  obstacles: RouterObstacle[],
  wires: RouterWireInput[]
): RoutedCanvasResult {
  const obsMinX = obstacles.length ? Math.min(...obstacles.map((o) => o.x)) : 48;
  const obsMinY = obstacles.length ? Math.min(...obstacles.map((o) => o.y)) : 48;
  const obsMaxX = obstacles.length ? Math.max(...obstacles.map((o) => o.x + o.width)) : 608;
  const obsMaxY = obstacles.length ? Math.max(...obstacles.map((o) => o.y + o.height)) : 576;

  // Generous routing gutter on all 4 sides so wires can always detour around any block cluster
  const world = {
    minX: snapGrid(Math.min(0, obsMinX - 80)),
    minY: snapGrid(Math.min(0, obsMinY - 64)),
    maxX: snapGrid(Math.max(672, obsMaxX + 80)),
    maxY: snapGrid(Math.max(608, obsMaxY + 80)),
  };

  const edgeNets = new Map<string, Set<string>>();
  const nodeNets = new Map<string, Set<string>>();
  const netEdgeAdj = new Map<string, { bus: BusType; adj: Map<string, Set<string>> }>();

  const registerSegment = (x1: number, y1: number, x2: number, y2: number, netName: string, bus: BusType) => {
    const dx = Math.sign(x2 - x1);
    const dy = Math.sign(y2 - y1);
    let cx = x1;
    let cy = y1;
    if (!netEdgeAdj.has(netName)) netEdgeAdj.set(netName, { bus, adj: new Map() });
    const adj = netEdgeAdj.get(netName)!.adj;

    while (cx !== x2 || cy !== y2) {
      const nx = cx + dx * GRID;
      const ny = cy + dy * GRID;
      const ek = edgeKey(cx, cy, nx, ny);
      if (!edgeNets.has(ek)) edgeNets.set(ek, new Set());
      edgeNets.get(ek)!.add(netName);

      const k1 = nodeKey(cx, cy);
      const k2 = nodeKey(nx, ny);
      if (!nodeNets.has(k1)) nodeNets.set(k1, new Set());
      nodeNets.get(k1)!.add(netName);
      if (!nodeNets.has(k2)) nodeNets.set(k2, new Set());
      nodeNets.get(k2)!.add(netName);

      if (!adj.has(k1)) adj.set(k1, new Set());
      if (!adj.has(k2)) adj.set(k2, new Set());
      adj.get(k1)!.add(k2);
      adj.get(k2)!.add(k1);

      cx = nx;
      cy = ny;
    }
  };

  const ordered = [...wires].sort((a, b) => {
    const pa = wirePriority(a);
    const pb = wirePriority(b);
    if (pa !== pb) return pa - pb;
    const da = Math.abs(a.ax - a.bx) + Math.abs(a.ay - a.by);
    const db = Math.abs(b.ax - b.bx) + Math.abs(b.ay - b.by);
    return da - db;
  });

  const routedById = new Map<string, RoutedWirePath>();

  let boundsMinX = obsMinX - 32;
  let boundsMinY = obsMinY - 32;
  let boundsMaxX = obsMaxX + 32;
  let boundsMaxY = obsMaxY + 32;

  for (const w of ordered) {
    const shareKey =
      w.bus === 'relay' && w.toPort ? `BUS:${w.toModule}:${w.toPort}` : w.netName;
    const aOutX = snapGrid(w.ax + (w.fromSide === 'left' ? -GRID : GRID));
    const bOutX = snapGrid(w.bx + (w.toSide === 'left' ? -GRID : GRID));
    const ay = snapGrid(w.ay);
    const by = snapGrid(w.by);
    const ax = snapGrid(w.ax);
    const bx = snapGrid(w.bx);

    // Try fast 0-bend straight line first when aligned and completely clear of all blocks
    let fullPath: Array<{ x: number; y: number }> | null = null;
    let fallbackUsed = false;

    if (ay === by) {
      let clear = true;
      const stepX = bx >= ax ? GRID : -GRID;
      for (let x = ax + stepX; x !== bx; x += stepX) {
        if (isPointBlocked(x, ay, obstacles, 0, false)) {
          clear = false;
          break;
        }
      }
      if (clear && Math.abs(bx - ax) >= GRID) {
        // Also ensure no edge midpoint enters a block
        let segClear = true;
        for (let x = ax; x !== bx; x += stepX) {
          if (isEdgeBlocked(x, ay, x + stepX, ay, obstacles, false)) {
            segClear = false;
            break;
          }
        }
        if (segClear) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let x = ax; x !== bx; x += stepX) pts.push({ x, y: ay });
          pts.push({ x: bx, y: ay });
          fullPath = pts;
        }
      }
    }

    if (!fullPath) {
      // Determine clean outward stub start/end cells
      const startBlocked = isPointBlocked(aOutX, ay, obstacles, 0, true);
      const endBlocked = isPointBlocked(bOutX, by, obstacles, 0, true);
      const sx = startBlocked ? ax : aOutX;
      const tx = endBlocked ? bx : bOutX;

      // Pass 1: Strict block avoidance + 0px border exclusion (never touches any block border)
      let midPath = runAStar(sx, ay, tx, by, shareKey, w.bus, obstacles, world, edgeNets, nodeNets, 0, false, false);

      // Pass 2: Strict interior avoidance (allows skimming block outer perimeter if corridor is 16px wide)
      if (!midPath) {
        midPath = runAStar(sx, ay, tx, by, shareKey, w.bus, obstacles, world, edgeNets, nodeNets, 0, true, false);
      }

      // Pass 3: Soft obstacle penalty fallback (only when user manually drags blocks directly on top of ports)
      if (!midPath) {
        fallbackUsed = true;
        midPath = runAStar(sx, ay, tx, by, shareKey, w.bus, obstacles, world, edgeNets, nodeNets, 0, true, true);
      }

      if (midPath) {
        const assembled: Array<{ x: number; y: number }> = [];
        if (sx !== ax) assembled.push({ x: ax, y: ay });
        assembled.push(...midPath);
        if (tx !== bx) assembled.push({ x: bx, y: by });
        fullPath = assembled;
      } else {
        fallbackUsed = true;
        const midY = snapGrid(Math.min(obsMinY - 32, ay));
        fullPath = [
          { x: ax, y: ay },
          { x: sx, y: ay },
          { x: sx, y: midY },
          { x: tx, y: midY },
          { x: tx, y: by },
          { x: bx, y: by },
        ];
      }
    }

    // Register all atomic grid segments for net sharing & junction detection
    for (let i = 0; i < fullPath.length - 1; i++) {
      registerSegment(fullPath[i].x, fullPath[i].y, fullPath[i + 1].x, fullPath[i + 1].y, shareKey, w.bus);
    }

    const compressed = compressPoints(fullPath);
    for (const p of compressed) {
      boundsMinX = Math.min(boundsMinX, p.x - 16);
      boundsMinY = Math.min(boundsMinY, p.y - 16);
      boundsMaxX = Math.max(boundsMaxX, p.x + 16);
      boundsMaxY = Math.max(boundsMaxY, p.y + 16);
    }

    routedById.set(w.id, {
      id: w.id,
      netName: w.netName,
      bus: w.bus,
      fromModule: w.fromModule,
      toModule: w.toModule,
      critical: w.critical,
      points: compressed,
      d: pointsToPath(compressed),
      fallbackUsed,
    });
  }

  // Compute genuine junction dots where 3+ routed segments of the same net meet
  const junctions: Array<{ x: number; y: number; bus: BusType }> = [];
  netEdgeAdj.forEach(({ bus, adj }) => {
    adj.forEach((neighbors, key) => {
      if (neighbors.size >= 3) {
        const [xStr, yStr] = key.split(',');
        junctions.push({ x: Number(xStr), y: Number(yStr), bus });
      }
    });
  });

  // Preserve original wire order for deterministic rendering
  const orderedResult = wires.map((w) => routedById.get(w.id)!).filter(Boolean);

  return {
    wires: orderedResult,
    junctions,
    bounds: {
      minX: snapGrid(Math.min(0, boundsMinX)),
      minY: snapGrid(Math.min(0, boundsMinY)),
      maxX: snapGrid(Math.max(672, boundsMaxX)),
      maxY: snapGrid(Math.max(608, boundsMaxY)),
    },
  };
}
