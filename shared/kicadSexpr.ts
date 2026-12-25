/**
 * Real recursive-descent KiCad S-Expression (.kicad_sch / .kicad_pcb / .kicad_sym / .kicad_mod) parser.
 * Allows the studio's Schematic and PCB viewers to parse and render the exact S-expression
 * artifacts produced for and by KiCad 10 — zero separate fake representation!
 */

export type SexprNode = string | SexprNode[];

export function parseSexpr(input: string): SexprNode[] {
  const nodes: SexprNode[] = [];
  const stack: SexprNode[][] = [nodes];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    // KiCad comment lines (;;)
    if (ch === ';') {
      while (i < n && input[i] !== '\n') i++;
      continue;
    }

    if (ch === '(') {
      const list: SexprNode[] = [];
      stack[stack.length - 1].push(list);
      stack.push(list);
      i++;
      continue;
    }

    if (ch === ')') {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }

    if (ch === '"') {
      let str = '';
      i++;
      while (i < n && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < n) {
          i++;
          const esc = input[i];
          if (esc === 'n') str += '\n';
          else if (esc === 't') str += '\t';
          else str += esc;
        } else {
          str += input[i];
        }
        i++;
      }
      i++; // skip closing quote
      stack[stack.length - 1].push(str);
      continue;
    }

    // Atom token
    let atom = '';
    while (i < n && !' \t\n\r()";'.includes(input[i])) {
      atom += input[i];
      i++;
    }
    if (atom) {
      stack[stack.length - 1].push(atom);
    }
  }

  return nodes;
}

export function isList(node: SexprNode | undefined): node is SexprNode[] {
  return Array.isArray(node);
}

export function tagOf(node: SexprNode | undefined): string {
  return Array.isArray(node) && typeof node[0] === 'string' ? node[0] : '';
}

export function findChild(list: SexprNode[], tag: string): SexprNode[] | undefined {
  for (let i = 1; i < list.length; i++) {
    const item = list[i];
    if (Array.isArray(item) && item[0] === tag) return item;
  }
  return undefined;
}

export function findChildren(list: SexprNode[], tag: string): SexprNode[][] {
  const out: SexprNode[][] = [];
  for (let i = 1; i < list.length; i++) {
    const item = list[i];
    if (Array.isArray(item) && item[0] === tag) out.push(item);
  }
  return out;
}

export function strAt(list: SexprNode[] | undefined, idx: number, fallback = ''): string {
  if (!list || idx < 0 || idx >= list.length) return fallback;
  const v = list[idx];
  return typeof v === 'string' ? v : fallback;
}

export function numAt(list: SexprNode[] | undefined, idx: number, fallback = 0): number {
  if (!list || idx < 0 || idx >= list.length) return fallback;
  const v = list[idx];
  const n = typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function getXY(node: SexprNode[] | undefined): { x: number; y: number } {
  if (!node) return { x: 0, y: 0 };
  return { x: numAt(node, 1, 0), y: numAt(node, 2, 0) };
}

export interface ParsedSchPin {
  number: string;
  name: string;
  x: number;
  y: number;
  angle: number;
  length: number;
  type: string;
}

export interface ParsedSchGraphic {
  kind: 'rect' | 'polyline' | 'circle';
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  cx?: number;
  cy?: number;
  r?: number;
  pts?: Array<{ x: number; y: number }>;
  fill?: 'background' | 'outline' | 'none';
}

export interface ParsedSchSymbolDef {
  libId: string;
  graphics: ParsedSchGraphic[];
  pins: ParsedSchPin[];
}

export interface ParsedSchInstance {
  libId: string;
  ref: string;
  value: string;
  x: number;
  y: number;
  angle: number;
}

export interface ParsedSchematic {
  title: string;
  rev: string;
  libSymbols: Record<string, ParsedSchSymbolDef>;
  symbols: ParsedSchInstance[];
  wires: Array<{ x1: number; y1: number; x2: number; y2: number }>;
  junctions: Array<{ x: number; y: number }>;
  labels: Array<{ text: string; x: number; y: number; angle: number; kind: 'local' | 'global' | 'power' }>;
}

/** Parses real KiCad 10 `.kicad_sch` S-expression text into renderable geometry */
export function parseKiCadSchematic(sexprText: string): ParsedSchematic {
  const roots = parseSexpr(sexprText);
  const root = roots.find((r) => Array.isArray(r) && r[0] === 'kicad_sch');
  const empty: ParsedSchematic = {
    title: '',
    rev: '',
    libSymbols: {},
    symbols: [],
    wires: [],
    junctions: [],
    labels: [],
  };
  if (!Array.isArray(root)) return empty;

  const tb = findChild(root, 'title_block');
  if (tb) {
    empty.title = strAt(findChild(tb, 'title'), 1);
    empty.rev = strAt(findChild(tb, 'rev'), 1);
  }

  const libSymNode = findChild(root, 'lib_symbols');
  if (libSymNode) {
    for (const sym of findChildren(libSymNode, 'symbol')) {
      const libId = strAt(sym, 1);
      const graphics: ParsedSchGraphic[] = [];
      const pins: ParsedSchPin[] = [];

      const collect = (container: SexprNode[]) => {
        for (const r of findChildren(container, 'rectangle')) {
          const st = getXY(findChild(r, 'start'));
          const en = getXY(findChild(r, 'end'));
          const fillNode = findChild(r, 'fill');
          const ft = strAt(findChild(fillNode ?? [], 'type'), 1, 'none') as 'background' | 'outline' | 'none';
          graphics.push({ kind: 'rect', x1: st.x, y1: st.y, x2: en.x, y2: en.y, fill: ft });
        }
        for (const c of findChildren(container, 'circle')) {
          const ctr = getXY(findChild(c, 'center'));
          const rad = numAt(findChild(c, 'radius'), 1, 1);
          const fillNode = findChild(c, 'fill');
          const ft = strAt(findChild(fillNode ?? [], 'type'), 1, 'none') as 'background' | 'outline' | 'none';
          graphics.push({ kind: 'circle', cx: ctr.x, cy: ctr.y, r: rad, fill: ft });
        }
        for (const pl of findChildren(container, 'polyline')) {
          const ptsNode = findChild(pl, 'pts');
          const pts = ptsNode ? findChildren(ptsNode, 'xy').map(getXY) : [];
          graphics.push({ kind: 'polyline', pts, fill: 'none' });
        }
        for (const p of findChildren(container, 'pin')) {
          const at = findChild(p, 'at');
          const len = numAt(findChild(p, 'length'), 1, 2.54);
          const nameNode = findChild(p, 'name');
          const numNode = findChild(p, 'number');
          pins.push({
            type: strAt(p, 1, 'passive'),
            x: numAt(at, 1, 0),
            y: numAt(at, 2, 0),
            angle: numAt(at, 3, 0),
            length: len,
            name: strAt(nameNode, 1, ''),
            number: strAt(numNode, 1, ''),
          });
        }
      };

      collect(sym);
      for (const sub of findChildren(sym, 'symbol')) {
        collect(sub);
      }

      empty.libSymbols[libId] = { libId, graphics, pins };
    }
  }

  for (const sym of findChildren(root, 'symbol')) {
    const libId = strAt(findChild(sym, 'lib_id'), 1);
    const at = findChild(sym, 'at');
    let ref = '';
    let value = '';
    for (const prop of findChildren(sym, 'property')) {
      const pn = strAt(prop, 1);
      if (pn === 'Reference') ref = strAt(prop, 2);
      if (pn === 'Value') value = strAt(prop, 2);
    }
    empty.symbols.push({
      libId,
      ref,
      value,
      x: numAt(at, 1, 0),
      y: numAt(at, 2, 0),
      angle: numAt(at, 3, 0),
    });
  }

  for (const w of findChildren(root, 'wire')) {
    const ptsNode = findChild(w, 'pts');
    const pts = ptsNode ? findChildren(ptsNode, 'xy').map(getXY) : [];
    for (let i = 1; i < pts.length; i++) {
      empty.wires.push({ x1: pts[i - 1].x, y1: pts[i - 1].y, x2: pts[i].x, y2: pts[i].y });
    }
  }

  for (const j of findChildren(root, 'junction')) {
    const at = findChild(j, 'at');
    empty.junctions.push({ x: numAt(at, 1, 0), y: numAt(at, 2, 0) });
  }

  for (const lbl of findChildren(root, 'label')) {
    const at = findChild(lbl, 'at');
    empty.labels.push({
      text: strAt(lbl, 1),
      x: numAt(at, 1, 0),
      y: numAt(at, 2, 0),
      angle: numAt(at, 3, 0),
      kind: 'local',
    });
  }
  for (const gl of findChildren(root, 'global_label')) {
    const at = findChild(gl, 'at');
    empty.labels.push({
      text: strAt(gl, 1),
      x: numAt(at, 1, 0),
      y: numAt(at, 2, 0),
      angle: numAt(at, 3, 0),
      kind: 'global',
    });
  }

  return empty;
}

export interface ParsedPcbPrimitive {
  kind: 'rect' | 'line' | 'circle';
  layer: string;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  cx?: number;
  cy?: number;
  r?: number;
  width: number;
  fill?: string;
}

export interface ParsedPcbPad {
  number: string;
  type: string; // 'smd' | 'thru_hole' | 'np_thru_hole'
  shape: string; // 'rect' | 'roundrect' | 'circle' | 'oval'
  x: number;
  y: number;
  w: number;
  h: number;
  drill: number;
  netName: string;
}

export interface ParsedPcbFootprint {
  footprint: string;
  ref: string;
  value: string;
  x: number;
  y: number;
  graphics: ParsedPcbPrimitive[];
  pads: ParsedPcbPad[];
}

export interface ParsedPcb {
  outlineRects: Array<{ x1: number; y1: number; x2: number; y2: number; layer: string }>;
  footprints: ParsedPcbFootprint[];
  segments: Array<{ x1: number; y1: number; x2: number; y2: number; width: number; layer: string; netId: number; netName: string }>;
  vias: Array<{ x: number; y: number; size: number; drill: number; netName: string }>;
  zones: Array<{ netName: string; layer: string; pts: Array<{ x: number; y: number }> }>;
  nets: Record<number, string>;
}

/** Parses real KiCad 10 `.kicad_pcb` S-expression text into renderable geometry */
export function parseKiCadPcb(sexprText: string): ParsedPcb {
  const roots = parseSexpr(sexprText);
  const root = roots.find((r) => Array.isArray(r) && r[0] === 'kicad_pcb');
  const out: ParsedPcb = {
    outlineRects: [],
    footprints: [],
    segments: [],
    vias: [],
    zones: [],
    nets: {},
  };
  if (!Array.isArray(root)) return out;

  for (const n of findChildren(root, 'net')) {
    out.nets[numAt(n, 1, 0)] = strAt(n, 2, '');
  }

  for (const gr of findChildren(root, 'gr_rect')) {
    const st = getXY(findChild(gr, 'start'));
    const en = getXY(findChild(gr, 'end'));
    const layer = strAt(findChild(gr, 'layer'), 1, 'Edge.Cuts');
    out.outlineRects.push({ x1: st.x, y1: st.y, x2: en.x, y2: en.y, layer });
  }

  for (const fp of findChildren(root, 'footprint')) {
    const at = findChild(fp, 'at');
    const fx = numAt(at, 1, 0);
    const fy = numAt(at, 2, 0);
    let ref = '';
    let value = '';
    for (const prop of findChildren(fp, 'property')) {
      const pn = strAt(prop, 1);
      if (pn === 'Reference') ref = strAt(prop, 2);
      if (pn === 'Value') value = strAt(prop, 2);
    }

    const graphics: ParsedPcbPrimitive[] = [];
    for (const r of findChildren(fp, 'fp_rect')) {
      const st = getXY(findChild(r, 'start'));
      const en = getXY(findChild(r, 'end'));
      const layer = strAt(findChild(r, 'layer'), 1, 'F.SilkS');
      const stroke = findChild(r, 'stroke');
      const w = numAt(findChild(stroke ?? [], 'width'), 1, 0.15);
      const fillNode = findChild(r, 'fill');
      const fill = fillNode ? strAt(fillNode, 1, 'none') : 'none';
      graphics.push({ kind: 'rect', layer, x1: fx + st.x, y1: fy + st.y, x2: fx + en.x, y2: fy + en.y, width: w, fill });
    }
    for (const l of findChildren(fp, 'fp_line')) {
      const st = getXY(findChild(l, 'start'));
      const en = getXY(findChild(l, 'end'));
      const layer = strAt(findChild(l, 'layer'), 1, 'F.SilkS');
      const stroke = findChild(l, 'stroke');
      const w = numAt(findChild(stroke ?? [], 'width'), 1, 0.15);
      graphics.push({ kind: 'line', layer, x1: fx + st.x, y1: fy + st.y, x2: fx + en.x, y2: fy + en.y, width: w });
    }
    for (const c of findChildren(fp, 'fp_circle')) {
      const ctr = getXY(findChild(c, 'center'));
      const endPt = getXY(findChild(c, 'end'));
      const r = Math.hypot(endPt.x - ctr.x, endPt.y - ctr.y);
      const layer = strAt(findChild(c, 'layer'), 1, 'F.SilkS');
      const stroke = findChild(c, 'stroke');
      const w = numAt(findChild(stroke ?? [], 'width'), 1, 0.15);
      const fillNode = findChild(c, 'fill');
      const fill = fillNode ? strAt(fillNode, 1, 'none') : 'none';
      graphics.push({ kind: 'circle', layer, cx: fx + ctr.x, cy: fy + ctr.y, r, width: w, fill });
    }

    const pads: ParsedPcbPad[] = [];
    for (const pd of findChildren(fp, 'pad')) {
      const pat = findChild(pd, 'at');
      const sz = findChild(pd, 'size');
      const dr = findChild(pd, 'drill');
      const net = findChild(pd, 'net');
      pads.push({
        number: strAt(pd, 1),
        type: strAt(pd, 2, 'smd'),
        shape: strAt(pd, 3, 'rect'),
        x: fx + numAt(pat, 1, 0),
        y: fy + numAt(pat, 2, 0),
        w: numAt(sz, 1, 0.8),
        h: numAt(sz, 2, 0.8),
        drill: dr ? numAt(dr, 1, 0) : 0,
        netName: net ? strAt(net, 2, '') : '',
      });
    }

    out.footprints.push({
      footprint: strAt(fp, 1),
      ref,
      value,
      x: fx,
      y: fy,
      graphics,
      pads,
    });
  }

  for (const seg of findChildren(root, 'segment')) {
    const st = getXY(findChild(seg, 'start'));
    const en = getXY(findChild(seg, 'end'));
    const netId = numAt(findChild(seg, 'net'), 1, 0);
    out.segments.push({
      x1: st.x,
      y1: st.y,
      x2: en.x,
      y2: en.y,
      width: numAt(findChild(seg, 'width'), 1, 0.2),
      layer: strAt(findChild(seg, 'layer'), 1, 'F.Cu'),
      netId,
      netName: out.nets[netId] ?? '',
    });
  }

  for (const v of findChildren(root, 'via')) {
    const at = findChild(v, 'at');
    const netId = numAt(findChild(v, 'net'), 1, 0);
    out.vias.push({
      x: numAt(at, 1, 0),
      y: numAt(at, 2, 0),
      size: numAt(findChild(v, 'size'), 1, 0.6),
      drill: numAt(findChild(v, 'drill'), 1, 0.3),
      netName: out.nets[netId] ?? '',
    });
  }

  for (const z of findChildren(root, 'zone')) {
    const poly = findChild(z, 'polygon');
    const ptsNode = poly ? findChild(poly, 'pts') : undefined;
    const pts = ptsNode ? findChildren(ptsNode, 'xy').map(getXY) : [];
    out.zones.push({
      netName: strAt(findChild(z, 'net_name'), 1, 'GND'),
      layer: strAt(findChild(z, 'layer'), 1, 'B.Cu'),
      pts,
    });
  }

  return out;
}
