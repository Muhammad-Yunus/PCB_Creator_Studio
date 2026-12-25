import type { CompiledIR, KiCadValidationIssue, PcbLayout } from './types.ts';

export interface ResolvedSymbolPin {
  number: string;
  name: string;
  x: number;
  y: number;
  angle: number;
  length: number;
  electricalType: string;
}

export interface RealBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface RealFootprintPad {
  number: string;
  x: number;
  y: number;
  w: number;
  h: number;
  angle: number;
  drill: number;
  type: 'smd' | 'thru_hole' | 'np_thru_hole' | 'connect';
}

export interface ResolvedSymbolAsset {
  libId: string;
  rawSexpr: string;
  pins: ResolvedSymbolPin[];
  portPinMap: Record<string, ResolvedSymbolPin>;
  bbox?: RealBBox;
}

export interface ResolvedFootprintAsset {
  footprintId: string;
  rawMod: string;
  padNumbers: string[];
  realPads: RealFootprintPad[];
  courtyard: RealBBox;
  /** Outward cable/wire-entry unit direction in footprint-local KiCad coordinates (Y+ down), inferred strictly from real .kicad_mod geometry. */
  matingDirLocal?: { dx: -1 | 0 | 1; dy: -1 | 0 | 1; source: string } | null;
}

export interface ResolvedSupportPartAsset {
  key: string;
  refPrefix: 'R' | 'C' | 'Y' | 'J' | 'D';
  value: string;
  kicadLibId: string;
  kicadFootprint: string;
  group:
    | 'decoupling'
    | 'crystal'
    | 'config_left'
    | 'config_right'
    | 'connector'
    | 'termination'
    | 'power_in'
    | 'power_out';
  note?: string;
  rotationDeg?: 0 | 90 | 180 | 270;
  symbol: ResolvedSymbolAsset;
  footprint: ResolvedFootprintAsset;
  /** Resolved real pin -> net bindings (multi-pin aliases like GND/SHIELD expand cleanly). */
  pinBindings: Array<{ pin: ResolvedSymbolPin; net: string }>;
}

export interface ResolvedModuleCircuitAsset {
  moduleId: string;
  frameTitle: string;
  frameSubtitle: string;
  engineeringNote?: string;
  /** Real IC pins wired automatically (VDD, VDDA, VSSA, VBAT, BOOT0, NRST, PMODE, CSB, SDO, etc.). */
  extraIcPins: Array<{ pin: ResolvedSymbolPin; net: string }>;
  /** Real resolved supporting components forming the complete electronic module. */
  supportParts: ResolvedSupportPartAsset[];
}

export interface ResolvedKiCadAssets {
  ok: boolean;
  symbolDir: string | null;
  footprintDir: string | null;
  symbols: Record<string, ResolvedSymbolAsset>;
  footprints: Record<string, ResolvedFootprintAsset>;
  /** Expanded real electronic sub-circuits keyed by module instance ID. */
  resolvedModules?: Record<string, ResolvedModuleCircuitAsset>;
  errors: KiCadValidationIssue[];
}

export interface GeneratedArtifacts {
  schContent: string;
  pcbContent: string;
  druContent: string;
  netlistJson: string;
  drcReportJson: string;
  buildPipelinePy: string;
}

function fmt(n: number): string {
  return Number(n.toFixed(4)).toString();
}

function findMatchingParen(src: string, startIdx: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Rewrites a REAL verbatim `.kicad_mod` footprint text to place it on the board
 * at (cx, cy), set its Reference & Value properties, and bind real net IDs onto
 * real pads — WITHOUT altering or faking a single pad, drill, line, arc, or courtyard.
 */
function instantiateRealFootprint(
  rawMod: string,
  footprintId: string,
  cx: number,
  cy: number,
  refDes: string,
  value: string,
  padNetMap: Record<string, { id: number; name: string }>,
  rotationDeg = 0
): string {
  let text = rawMod.trim();
  // Rewrite top-level header (footprint "name" ... or module "name" ...)
  text = text.replace(/^\(\s*(?:footprint|module)\s+(?:"[^"]*"|[^\s)]+)/, `(footprint "${footprintId}"`);

  // Strip standalone file-level header tokens not valid inside an embedded (footprint ...)
  text = text
    .replace(/\(\s*version\s+[^\s)]+\s*\)/g, '')
    .replace(/\(\s*generator\s+"[^"]*"\s*\)/g, '')
    .replace(/\(\s*generator_version\s+"[^"]*"\s*\)/g, '')
    .replace(/\(\s*embedded_fonts\s+(?:yes|no)\s*\)/g, '');

  // Update Reference & Value (KiCad 6-10 property syntax + legacy fp_text syntax)
  text = text.replace(
    /(\(\s*property\s+"Reference"\s+)"[^"]*"/,
    `$1"${refDes}"`
  );
  text = text.replace(
    /(\(\s*property\s+"Value"\s+)"[^"]*"/,
    `$1"${value}"`
  );
  text = text.replace(
    /(\(\s*fp_text\s+reference\s+)(?:"[^"]*"|[^\s)]+)/,
    `$1"${refDes}"`
  );
  text = text.replace(
    /(\(\s*fp_text\s+value\s+)(?:"[^"]*"|[^\s)]+)/,
    `$1"${value}"`
  );

  // Refresh embedded UUIDs so multiple instances of the same real .kicad_mod (e.g. LQFP-48) never collide
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    text = text.replace(/\(\s*uuid\s+"[^"]+"\s*\)/g, () => `(uuid "${globalThis.crypto.randomUUID()}")`);
  }

  // Inject placement (at cx cy [rotDeg]) immediately after the top-level (footprint "...") header
  const normRot = ((rotationDeg % 360) + 360) % 360;
  const atClause = normRot !== 0 ? `(at ${fmt(cx)} ${fmt(cy)} ${fmt(normRot)})` : `(at ${fmt(cx)} ${fmt(cy)})`;
  const headerMatch = text.match(/^\(\s*footprint\s+"[^"]+"/);
  if (headerMatch) {
    const insertPos = headerMatch[0].length;
    text = `${text.slice(0, insertPos)} (layer "F.Cu") ${atClause}${text.slice(insertPos)}`;
    // Avoid duplicating an original top-level (layer "...") token if present right after
    text = text.replace(/\(layer\s+"F\.Cu"\)\s+\(at\s+[^\)]+\)\s+\(layer\s+"[^"]+"\)/, `(layer "F.Cu") ${atClause}`);
  }

  // Bind real net clauses directly into matching real (pad "N" ...) definitions
  let cursor = 0;
  let result = '';
  while (cursor < text.length) {
    const hit = text.indexOf('(pad ', cursor);
    if (hit === -1) {
      result += text.slice(cursor);
      break;
    }
    const end = findMatchingParen(text, hit);
    if (end === -1) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, hit);
    let padBlock = text.slice(hit, end + 1);
    const pm = padBlock.match(/^\(\s*pad\s+(?:"([^"]*)"|([^\s)]+))/);
    const padNum = pm ? pm[1] ?? pm[2] ?? '' : '';
    const net = padNetMap[padNum];
    if (net && net.id > 0 && !/\(\s*net\s+\d+/.test(padBlock)) {
      padBlock = `${padBlock.slice(0, -1)} (net ${net.id} "${net.name}"))`;
    }
    result += padBlock;
    cursor = end + 1;
  }

  return result;
}

/**
 * Deterministic 1-to-1 reference designator assignment shared by BOTH `.kicad_sch`
 * and `.kicad_pcb` so every IC (U#), crystal (Y#), connector (J#), diode (D#),
 * resistor (R#), and capacitor (C#) matches identically across schematic and board.
 */
export function buildSchematicRefPlan(
  compiled: CompiledIR,
  resolved: ResolvedKiCadAssets
): {
  orderedModules: CompiledIR['modules'];
  moduleRefMap: Map<string, string>;
  supportRefMap: Map<string, string>;
} {
  const { modules, nets } = compiled;
  const coreMod = modules.find((m) => m.typeKey === 'stm32f103.BluePillCore') ?? modules[0];
  const sharedNetCount = (aId: string, bId: string): number =>
    nets.filter(
      (n) =>
        n.bus !== 'power' &&
        n.bus !== 'gnd' &&
        n.nodes.some((nd) => nd.moduleId === aId) &&
        n.nodes.some((nd) => nd.moduleId === bId)
    ).length;

  const orderedModules = [...modules].sort((a, b) => {
    if (coreMod && a.id === coreMod.id) return -1;
    if (coreMod && b.id === coreMod.id) return 1;
    if (!coreMod) return 0;
    const sa = sharedNetCount(coreMod.id, a.id);
    const sb = sharedNetCount(coreMod.id, b.id);
    if (sb !== sa) return sb - sa;
    return 0;
  });

  const moduleRefMap = new Map<string, string>();
  const supportRefMap = new Map<string, string>();
  const counters: Record<string, number> = { U: 0, K: 0, R: 0, C: 0, Y: 0, J: 0, D: 0 };
  const nextRef = (prefix: keyof typeof counters): string => {
    counters[prefix] = (counters[prefix] ?? 0) + 1;
    return `${prefix}${counters[prefix]}`;
  };

  for (const mod of orderedModules) {
    if (mod.typeKey === 'relay_4ch.QuadRelayModule') {
      moduleRefMap.set(mod.id, nextRef('K'));
    } else if (mod.typeKey.toLowerCase().includes('swd')) {
      moduleRefMap.set(mod.id, nextRef('J'));
    } else {
      moduleRefMap.set(mod.id, nextRef('U'));
    }
    const circuit = resolved.resolvedModules?.[mod.id];
    if (circuit) {
      for (const sp of circuit.supportParts) {
        supportRefMap.set(`${mod.id}:${sp.key}`, nextRef(sp.refPrefix));
      }
    }
  }

  return { orderedModules, moduleRefMap, supportRefMap };
}

/**
 * Generates real KiCad `.kicad_sch` / `.kicad_pcb` files STRICTLY from real resolved
 * `.kicad_sym` symbols and `.kicad_mod` footprints read off disk.
 * Throws immediately if `resolved.ok` is false — zero silent fallbacks or fake graphics.
 */
export function generateStrictKiCadArtifacts(
  compiled: CompiledIR,
  layout: PcbLayout,
  resolved: ResolvedKiCadAssets,
  kicadMajorVersion: number | null = 10
): GeneratedArtifacts {
  if (!resolved.ok || resolved.errors.length > 0) {
    throw new Error(
      `Cannot generate KiCad files: strict library validation failed with ${resolved.errors.length} error(s).`
    );
  }

  const { board, nets, strippedHeaders, modules } = compiled;
  const slug = board.projectSlug || 'industrial_controller';
  const W = layout.boardWidthMm;
  const H = layout.boardHeightMm;
  const genVer = kicadMajorVersion === 9 ? '9.0' : '10.0';

  // --- 1. Real KiCad Schematic (.kicad_sch) using VERBATIM .kicad_sym blocks ---
  const normalizeRefDes = (raw: string, fallback: string): string => {
    const cleaned = (raw || '').split('/')[0].replace(/\.\..*$/, '').trim();
    return cleaned || fallback;
  };
  const snap254 = (v: number): number => Math.round(v / 2.54) * 2.54;

  const newUuid = () =>
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `00000000-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;

  const libSymbolEntries: string[] = [];
  const emittedLibIds = new Set<string>();
  const placedSymbols: string[] = [];
  const schGraphics: string[] = [];
  const schTexts: string[] = [];
  const schWires: string[] = [];
  const schJunctions: string[] = [];
  const schLabels: string[] = [];

  const ensureLibSymbol = (asset: ResolvedSymbolAsset) => {
    if (!emittedLibIds.has(asset.libId)) {
      emittedLibIds.add(asset.libId);
      libSymbolEntries.push(asset.rawSexpr);
    }
  };

  const { orderedModules, moduleRefMap, supportRefMap } = buildSchematicRefPlan(compiled, resolved);

  // Helper to emit a real symbol instance + optional caption
  const emitSymbolInstance = (
    libId: string,
    x: number,
    y: number,
    refDes: string,
    value: string,
    footprintId: string,
    refPos: { x: number; y: number; justify?: string },
    valPos: { x: number; y: number; justify?: string },
    rotDeg = 0
  ) => {
    const rJust = refPos.justify ? ` (justify ${refPos.justify})` : '';
    const vJust = valPos.justify ? ` (justify ${valPos.justify})` : '';
    placedSymbols.push(`  (symbol (lib_id "${libId}") (at ${fmt(x)} ${fmt(y)} ${fmt(rotDeg)}) (unit 1)
    (in_bom yes) (on_board yes) (dnp no) (uuid "${newUuid()}")
    (property "Reference" "${refDes}" (at ${fmt(refPos.x)} ${fmt(refPos.y)} 0) (effects (font (size 1.15 1.15))${rJust}))
    (property "Value" "${value}" (at ${fmt(valPos.x)} ${fmt(valPos.y)} 0) (effects (font (size 1.05 1.05))${vJust}))
    (property "Footprint" "${footprintId}" (at ${fmt(x)} ${fmt(valPos.y + 2.54)} 0) (effects (font (size 1.0 1.0)) hide))
    (instances
      (project "${slug}"
        (path "/"
          (reference "${refDes}") (unit 1)
        )
      )
    )
  )`);
  };

  const addWire = (x1: number, y1: number, x2: number, y2: number) => {
    if (Math.abs(x1 - x2) < 0.01 && Math.abs(y1 - y2) < 0.01) return;
    schWires.push(
      `  (wire (pts (xy ${fmt(x1)} ${fmt(y1)}) (xy ${fmt(x2)} ${fmt(y2)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
    );
  };

  const addJunction = (x: number, y: number) => {
    schJunctions.push(`  (junction (at ${fmt(x)} ${fmt(y)}) (diameter 0) (color 0 0 0 0) (uuid "${newUuid()}"))`);
  };

  const addGlobalLabel = (netName: string, x: number, y: number, side: 'left' | 'right', fontSize = 0.85) => {
    const angle = side === 'left' ? 180 : 0;
    const justify = side === 'left' ? 'right' : 'left';
    schLabels.push(
      `  (global_label "${netName}" (shape bidirectional) (at ${fmt(x)} ${fmt(y)} ${angle}) (effects (font (size ${fontSize} ${fontSize})) (justify ${justify})) (uuid "${newUuid()}"))`
    );
  };

  const addText = (text: string, x: number, y: number, fontSize: number, bold = false, justify = 'left top') => {
    const safe = text.replace(/"/g, "'");
    const boldTok = bold ? ' bold' : '';
    schTexts.push(
      `  (text "${safe}" (exclude_from_sim no) (at ${fmt(x)} ${fmt(y)} 0) (effects (font (size ${fontSize} ${fontSize})${boldTok}) (justify ${justify})) (uuid "${newUuid()}"))`
    );
  };

  const addFrameRect = (x1: number, y1: number, x2: number, y2: number) => {
    // Use closed 5-point polyline with type dash for rock-solid KiCad 6-10 compatibility
    schGraphics.push(
      `  (polyline (pts (xy ${fmt(x1)} ${fmt(y1)}) (xy ${fmt(x2)} ${fmt(y1)}) (xy ${fmt(x2)} ${fmt(y2)}) (xy ${fmt(x1)} ${fmt(y2)}) (xy ${fmt(x1)} ${fmt(y1)})) (stroke (width 0.25) (type dash) (color 55 82 120 1)) (uuid "${newUuid()}"))`
    );
  };

  // Transform a symbol-local pin point (Y+ up) into sheet coordinates (Y+ down) with rotation
  const pinToSheet = (sx: number, sy: number, pin: ResolvedSymbolPin, rotDeg = 0) => {
    const rad = (rotDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const lx = pin.x * c - pin.y * s;
    const ly = pin.x * s + pin.y * c;
    return {
      x: sx + lx,
      y: sy - ly,
      angle: ((pin.angle + rotDeg) % 360 + 360) % 360,
    };
  };

  const snap127 = (v: number): number => Math.round(v / 1.27) * 1.27;

  /**
   * Wires a single support part's pins cleanly using real pin tips from its `.kicad_sym`.
   * Returns pin tip coordinates so callers can build clean shared bus rails (e.g. decoupling banks).
   */
  const placeSupportPart = (
    sp: ResolvedSupportPartAsset,
    cx: number,
    cy: number,
    refDes: string,
    skipPinNets?: Set<string>
  ): Array<{ pinNum: string; net: string; x: number; y: number; angle: number }> => {
    ensureLibSymbol(sp.symbol);
    const rot = sp.rotationDeg ?? 0;
    const bbox = sp.symbol.bbox ?? { minX: -2.54, minY: -3.81, maxX: 2.54, maxY: 3.81 };
    const isConnector = sp.refPrefix === 'J';
    const isVertical2Pin = sp.refPrefix === 'R' || sp.refPrefix === 'C';

    const refPos = isConnector
      ? { x: cx, y: cy - Math.max(5.08, bbox.maxY) - 2.54 }
      : isVertical2Pin
      ? { x: cx + 2.54, y: cy - 1.27, justify: 'left' }
      : { x: cx, y: cy - Math.max(3.81, bbox.maxY) - 2.54 };

    const valPos = isConnector
      ? { x: cx, y: cy + Math.max(5.08, -bbox.minY) + 2.54 }
      : isVertical2Pin
      ? { x: cx + 2.54, y: cy + 1.27, justify: 'left' }
      : { x: cx, y: cy + Math.max(3.81, -bbox.minY) + 2.54 };

    emitSymbolInstance(
      sp.kicadLibId,
      cx,
      cy,
      refDes,
      sp.value,
      sp.kicadFootprint,
      refPos,
      valPos,
      rot
    );

    if (sp.note && !isVertical2Pin) {
      addText(sp.note, cx, valPos.y + 2.54, 0.8, false, 'top');
    } else if (sp.note && isVertical2Pin) {
      addText(sp.note, cx + 2.54, cy + 3.4, 0.72, false, 'left top');
    }

    const tips: Array<{ pinNum: string; net: string; x: number; y: number; angle: number }> = [];
    const seenTipKeys = new Set<string>();

    for (const pb of sp.pinBindings) {
      const pt = pinToSheet(cx, cy, pb.pin, rot);
      tips.push({ pinNum: pb.pin.number, net: pb.net, x: pt.x, y: pt.y, angle: pt.angle });

      if (skipPinNets && skipPinNets.has(`${pb.pin.number}:${pb.net}`)) continue;

      const tipKey = `${fmt(pt.x)},${fmt(pt.y)}`;
      if (seenTipKeys.has(tipKey)) continue;
      seenTipKeys.add(tipKey);

      const outRad = ((pt.angle + 180) * Math.PI) / 180;
      const outDx = Math.round(Math.cos(outRad));
      const outDy = -Math.round(Math.sin(outRad));

      if (outDy !== 0 && outDx === 0) {
        const stubY = pt.y + outDy * 2.54;
        addWire(pt.x, pt.y, pt.x, stubY);
        addGlobalLabel(pb.net, pt.x, stubY, outDy < 0 ? 'right' : 'left', 0.78);
      } else {
        const stubLen = isConnector ? 3.81 : 2.54;
        const endX = pt.x + outDx * stubLen;
        addWire(pt.x, pt.y, endX, pt.y);
        addGlobalLabel(pb.net, endX, pt.y, outDx < 0 ? 'left' : 'right', 0.78);
      }
    }

    return tips;
  };

  /**
   * Wires a bank of vertical 2-pin parts (e.g. decoupling caps or I2C pull-ups) side-by-side
   * with continuous horizontal top/bottom copper rails and real junction dots.
   */
  const placeRailBank = (
    parts: Array<{ sp: ResolvedSupportPartAsset; refDes: string }>,
    startX: number,
    centerY: number,
    pitchMm: number,
    options?: { tieTopNet?: string; tieBottomNet?: string; topLabelAt?: 'left' | 'right'; botLabelAt?: 'left' | 'right' }
  ) => {
    const topPts: Array<{ x: number; y: number; net: string }> = [];
    const botPts: Array<{ x: number; y: number; net: string }> = [];

    parts.forEach((item, idx) => {
      const cx = snap254(startX + idx * pitchMm);
      const skip = new Set<string>();
      for (const pb of item.sp.pinBindings) {
        const pt = pinToSheet(cx, centerY, pb.pin, item.sp.rotationDeg ?? 0);
        const isTop = pt.y < centerY;
        if (isTop && options?.tieTopNet && pb.net === options.tieTopNet) {
          skip.add(`${pb.pin.number}:${pb.net}`);
          topPts.push({ x: pt.x, y: pt.y, net: pb.net });
        } else if (!isTop && options?.tieBottomNet && pb.net === options.tieBottomNet) {
          skip.add(`${pb.pin.number}:${pb.net}`);
          botPts.push({ x: pt.x, y: pt.y, net: pb.net });
        }
      }
      placeSupportPart(item.sp, cx, centerY, item.refDes, skip);
    });

    if (topPts.length >= 2 && options?.tieTopNet) {
      const railY = snap127(Math.min(...topPts.map((p) => p.y)) - 2.54);
      const minX = Math.min(...topPts.map((p) => p.x));
      const maxX = Math.max(...topPts.map((p) => p.x));
      addWire(minX, railY, maxX, railY);
      topPts.forEach((p, idx) => {
        addWire(p.x, p.y, p.x, railY);
        if (idx > 0 && idx < topPts.length - 1) addJunction(p.x, railY);
      });
      const lblSide = options.topLabelAt ?? 'right';
      const lblX = lblSide === 'right' ? maxX + 2.54 : minX - 2.54;
      addWire(lblSide === 'right' ? maxX : minX, railY, lblX, railY);
      addGlobalLabel(options.tieTopNet, lblX, railY, lblSide, 0.8);
    } else if (topPts.length === 1 && options?.tieTopNet) {
      const p = topPts[0];
      const railY = snap127(p.y - 2.54);
      addWire(p.x, p.y, p.x, railY);
      addWire(p.x, railY, p.x + 2.54, railY);
      addGlobalLabel(options.tieTopNet, p.x + 2.54, railY, 'right', 0.8);
    }

    if (botPts.length >= 2 && options?.tieBottomNet) {
      const railY = snap127(Math.max(...botPts.map((p) => p.y)) + 2.54);
      const minX = Math.min(...botPts.map((p) => p.x));
      const maxX = Math.max(...botPts.map((p) => p.x));
      addWire(minX, railY, maxX, railY);
      botPts.forEach((p, idx) => {
        addWire(p.x, p.y, p.x, railY);
        if (idx > 0 && idx < botPts.length - 1) addJunction(p.x, railY);
      });
      const lblSide = options.botLabelAt ?? 'right';
      const lblX = lblSide === 'right' ? maxX + 2.54 : minX - 2.54;
      addWire(lblSide === 'right' ? maxX : minX, railY, lblX, railY);
      addGlobalLabel(options.tieBottomNet, lblX, railY, lblSide, 0.8);
    } else if (botPts.length === 1 && options?.tieBottomNet) {
      const p = botPts[0];
      const railY = snap127(p.y + 2.54);
      addWire(p.x, p.y, p.x, railY);
      addWire(p.x, railY, p.x + 2.54, railY);
      addGlobalLabel(options.tieBottomNet, p.x + 2.54, railY, 'right', 0.8);
    }
  };

  /**
   * Builds a complete self-contained framed module layout blueprint (relative to 0,0)
   * so we can measure exact frame widths/heights and pack all frames cleanly on A3/A2.
   */
  interface ModuleBlueprint {
    mod: (typeof modules)[number];
    symAsset: ResolvedSymbolAsset;
    refDes: string;
    circuit: ResolvedModuleCircuitAsset | undefined;
    w: number;
    h: number;
    draw: (originX: number, originY: number) => void;
  }

  const blueprints: ModuleBlueprint[] = orderedModules.map((m, idx) => {
    const symAsset = resolved.symbols[`__mod:${m.id}`] ?? resolved.symbols[m.def.kicadLibId];
    if (!symAsset) {
      throw new Error(`Strict invariant violated: missing resolved symbol for module "${m.dslName}" (${m.def.kicadLibId}).`);
    }
    ensureLibSymbol(symAsset);
    const circuit = resolved.resolvedModules?.[m.id];
    const fpMatch = layout.footprints.find((f) => f.id === m.id);
    const refDes = normalizeRefDes(fpMatch?.refDes ?? moduleRefMap.get(m.id) ?? '', `U${idx + 1}`);
    const bbox: RealBBox = symAsset.bbox ?? { minX: -12.7, minY: -12.7, maxX: 12.7, maxY: 12.7 };
    const icLeftExt = Math.max(5.08, -bbox.minX);
    const icRightExt = Math.max(5.08, bbox.maxX);
    const icTopExt = Math.max(5.08, bbox.maxY);
    const icBotExt = Math.max(5.08, -bbox.minY);

    // Pre-assign unique refDes from shared schematic+PCB ref plan
    const supportWithRef = (circuit?.supportParts ?? []).map((sp) => ({
      sp,
      refDes: supportRefMap.get(`${m.id}:${sp.key}`) ?? `${sp.refPrefix}?`,
    }));

    const byGroup = (g: ResolvedSupportPartAsset['group']) => supportWithRef.filter((x) => x.sp.group === g);
    const crystals = byGroup('crystal');
    const cfgLeft = byGroup('config_left');
    const cfgRight = byGroup('config_right');
    const terms = byGroup('termination');
    const decaps = byGroup('decoupling');
    const connectors = byGroup('connector');
    const pwrIn = byGroup('power_in');
    const pwrOut = byGroup('power_out');

    // Compute internal strip widths & heights (generous margins for labels & frame title)
    const padX = 7.62;
    const headerH = 12.7;
    const footerH = circuit?.engineeringNote ? 10.16 : 5.08;
    const icStubMarginX = 20.32;
    const icStubMarginTop = 12.7;
    const icStubMarginBot = 12.7;

    const hasLeftStrip = crystals.length > 0 || cfgLeft.length > 0 || pwrIn.length > 0;
    const hasRightStrip = cfgRight.length > 0 || terms.length > 0 || connectors.length > 0 || pwrOut.length > 0;

    // Left strip width (extra room for left-facing labels like HSE_IN_8MHZ / VIN_RAW inside frame)
    let leftStripW = 0;
    if (pwrIn.length > 0) leftStripW = Math.max(leftStripW, 63.5);
    if (crystals.length > 0) leftStripW = Math.max(leftStripW, 53.34);
    if (cfgLeft.length > 0) {
      const cols = Math.min(2, cfgLeft.length);
      leftStripW = Math.max(leftStripW, cols * 22.86 + 12.7);
    }

    // Right strip width (extra gap so IC right labels e.g. W5500_EXRES1 never touch J2 left labels)
    let rightStripW = 0;
    if (connectors.length > 0) rightStripW = Math.max(rightStripW, 60.96);
    if (terms.length > 0) {
      const tCols = Math.min(2, terms.length);
      rightStripW = Math.max(rightStripW, tCols * 22.86 + 15.24);
    }
    if (cfgRight.length > 0) rightStripW = Math.max(rightStripW, Math.max(2, cfgRight.length) * 15.24 + 12.7);
    if (pwrOut.length > 0) rightStripW = Math.max(rightStripW, 38.1);

    const icZoneW = icLeftExt + icRightExt + icStubMarginX * 2;
    const decapZoneW = decaps.length > 0 ? decaps.length * 15.24 + 25.4 : 0;

    const innerW = Math.max(
      leftStripW + (hasLeftStrip ? 5.08 : 0) + icZoneW + (hasRightStrip ? 5.08 : 0) + rightStripW,
      decapZoneW,
      96.52
    );

    const icZoneH = icTopExt + icBotExt + icStubMarginTop + icStubMarginBot;
    let leftStripH = 0;
    if (crystals.length > 0) leftStripH += 33.02;
    if (cfgLeft.length > 0) leftStripH += Math.ceil(cfgLeft.length / 2) * 20.32 + 5.08;
    if (pwrIn.length > 0) leftStripH = Math.max(leftStripH, 55.88);

    let rightStripH = 0;
    if (connectors.length > 0) rightStripH += 38.1;
    if (terms.length > 0) rightStripH += Math.ceil(terms.length / 2) * 20.32 + 5.08;
    if (cfgRight.length > 0) rightStripH += 27.94;
    if (pwrOut.length > 0) rightStripH = Math.max(rightStripH, 35.56);

    const decapStripH = decaps.length > 0 ? 27.94 : 0;
    const mainBodyH = Math.max(icZoneH, leftStripH, rightStripH);
    const totalW = snap254(innerW + padX * 2);
    const totalH = snap254(headerH + mainBodyH + (decapStripH > 0 ? decapStripH + 5.08 : 0) + footerH);

    const draw = (ox: number, oy: number) => {
      // 1. Dashed module frame + header + honest engineering note
      addFrameRect(ox, oy, ox + totalW, oy + totalH);
      addText(circuit?.frameTitle ?? m.def.title, ox + 3.81, oy + 2.54, 1.8, true, 'left top');
      addText(circuit?.frameSubtitle ?? m.def.subtitle, ox + 3.81, oy + 6.35, 1.0, false, 'left top');
      if (circuit?.engineeringNote) {
        addText(circuit.engineeringNote, ox + 3.81, oy + totalH - 4.5, 0.85, false, 'left bottom');
      }

      const bodyTopY = oy + headerH;
      const icCenterX = snap254(
        ox + padX + leftStripW + (hasLeftStrip ? 5.08 : 0) + icStubMarginX + icLeftExt
      );
      const icCenterY = snap254(bodyTopY + icStubMarginTop + icTopExt);

      // 2. Place main IC symbol
      emitSymbolInstance(
        m.def.kicadLibId,
        icCenterX,
        icCenterY,
        refDes,
        m.def.kicadValue,
        m.def.kicadFootprint,
        { x: icCenterX - icLeftExt, y: icCenterY - icTopExt - 2.54, justify: 'left' },
        { x: icCenterX - icLeftExt, y: icCenterY + icBotExt + 2.54, justify: 'left' },
        0
      );

      // 3. Merge DSL-connected ports + extra IC power/config pins (never leave critical pins floating!)
      const pinNetEntries = new Map<string, { pin: ResolvedSymbolPin; net: string }>();
      for (const port of m.def.ports) {
        const net = nets.find((nt) => nt.nodes.some((nd) => nd.moduleId === m.id && nd.portId === port.id));
        const realPin = symAsset.portPinMap[port.id];
        if (net && realPin) {
          pinNetEntries.set(realPin.number, { pin: realPin, net: net.name });
        }
      }
      if (circuit) {
        for (const ep of circuit.extraIcPins) {
          // Do not overwrite an active DSL signal net on the same pin
          if (!pinNetEntries.has(ep.pin.number)) {
            pinNetEntries.set(ep.pin.number, { pin: ep.pin, net: ep.net });
          }
        }
      }

      // Deduplicate stacked pins sharing identical tip coordinates
      interface PinTip {
        x: number;
        y: number;
        angle: number;
        net: string;
        side: 'top' | 'bottom' | 'left' | 'right';
      }
      const uniqueTips = new Map<string, PinTip>();
      for (const entry of pinNetEntries.values()) {
        const pt = pinToSheet(icCenterX, icCenterY, entry.pin, 0);
        const key = `${fmt(pt.x)},${fmt(pt.y)}`;
        if (uniqueTips.has(key)) continue;
        const a = Math.round(pt.angle) % 360;
        const side: PinTip['side'] =
          a === 270 ? 'top' : a === 90 ? 'bottom' : a === 0 ? 'left' : 'right';
        uniqueTips.set(key, { x: pt.x, y: pt.y, angle: a, net: entry.net, side });
      }

      // Group same-net pins on top/bottom/left/right into crisp shared bus rails with junction dots
      const bySideNet = new Map<string, PinTip[]>();
      for (const tip of uniqueTips.values()) {
        const gk = `${tip.side}:${tip.net}`;
        if (!bySideNet.has(gk)) bySideNet.set(gk, []);
        bySideNet.get(gk)!.push(tip);
      }

      for (const tips of bySideNet.values()) {
        const side = tips[0].side;
        const net = tips[0].net;

        if (side === 'top' || side === 'bottom') {
          const dir = side === 'top' ? -1 : 1;
          const railY = snap127(tips[0].y + dir * 3.81);
          const xs = tips.map((t) => t.x).sort((a, b) => a - b);
          const minX = xs[0];
          const maxX = xs[xs.length - 1];
          const lblX = maxX + 3.81;

          for (const t of tips) {
            addWire(t.x, t.y, t.x, railY);
          }
          addWire(minX, railY, lblX, railY);
          if (tips.length >= 2) {
            for (const xj of xs) {
              if (xj > minX + 0.05 && xj < maxX - 0.05) addJunction(xj, railY);
            }
            addJunction(maxX, railY);
          }
          addGlobalLabel(net, lblX, railY, 'right', 0.8);
        } else if (tips.length >= 2 && (net === 'VDD_3V3' || net === 'GND' || net === 'RS485_DE_RE' || net === '+5V')) {
          const dir = side === 'left' ? -1 : 1;
          const barX = snap127(tips[0].x + dir * 3.81);
          const ys = tips.map((t) => t.y).sort((a, b) => a - b);
          const minY = ys[0];
          const maxY = ys[ys.length - 1];
          const midY = snap127((minY + maxY) / 2);
          const lblX = barX + dir * 2.54;

          for (const t of tips) {
            addWire(t.x, t.y, barX, t.y);
          }
          addWire(barX, minY, barX, maxY);
          for (const yj of ys) {
            if (yj > minY + 0.05 && yj < maxY - 0.05) addJunction(barX, yj);
          }
          addWire(barX, midY, lblX, midY);
          if (Math.abs(midY - minY) > 0.05 && Math.abs(midY - maxY) > 0.05) {
            addJunction(barX, midY);
          }
          addGlobalLabel(net, lblX, midY, side, 0.8);
        } else {
          const dir = side === 'left' ? -1 : 1;
          for (const t of tips) {
            const endX = t.x + dir * 5.08;
            addWire(t.x, t.y, endX, t.y);
            addGlobalLabel(net, endX, t.y, side, 0.8);
          }
        }
      }

      // 4. Left sub-strip: Power Entry OR Crystal + Left Config passives
      let leftCursorY = bodyTopY + 5.08;
      const leftBaseX = snap254(ox + padX + 5.08);

      if (pwrIn.length > 0) {
        const jPwr = pwrIn.find((x) => x.sp.refPrefix === 'J');
        const dRpp = pwrIn.find((x) => x.sp.refPrefix === 'D');
        const inCaps = pwrIn.filter((x) => x.sp.refPrefix === 'C');

        if (jPwr) {
          placeSupportPart(jPwr.sp, snap254(leftBaseX + 17.78), snap254(bodyTopY + 15.24), jPwr.refDes);
        }
        if (dRpp) {
          placeSupportPart(dRpp.sp, snap254(leftBaseX + 43.18), snap254(bodyTopY + 12.7), dRpp.refDes);
        }
        if (inCaps.length > 0) {
          placeRailBank(inCaps, snap254(leftBaseX + 17.78), snap254(bodyTopY + 38.1), 15.24, {
            tieTopNet: 'VIN_5V',
            tieBottomNet: 'GND',
            topLabelAt: 'right',
            botLabelAt: 'right',
          });
        }
      }

      if (crystals.length > 0) {
        const yPart = crystals.find((x) => x.sp.refPrefix === 'Y');
        const loadCaps = crystals.filter((x) => x.sp.refPrefix === 'C');
        const xtalX = snap254(leftBaseX + 25.4);
        const xtalY = snap254(leftCursorY + 7.62);

        if (yPart && loadCaps.length >= 2) {
          ensureLibSymbol(yPart.sp.symbol);
          emitSymbolInstance(
            yPart.sp.kicadLibId,
            xtalX,
            xtalY,
            yPart.refDes,
            yPart.sp.value,
            yPart.sp.kicadFootprint,
            { x: xtalX, y: xtalY - 5.08 },
            { x: xtalX, y: xtalY - 2.79 }
          );
          const p1 = pinToSheet(xtalX, xtalY, yPart.sp.pinBindings[0].pin, 0);
          const p2 = pinToSheet(xtalX, xtalY, yPart.sp.pinBindings[1].pin, 0);
          const net1 = yPart.sp.pinBindings[0].net;
          const net2 = yPart.sp.pinBindings[1].net;

          // Load caps directly beneath crystal pins sharing bottom GND rail!
          const capY = snap254(xtalY + 12.7);
          const c1x = snap254(p1.x - 2.54);
          const c2x = snap254(p2.x + 2.54);
          placeSupportPart(loadCaps[0].sp, c1x, capY, loadCaps[0].refDes, new Set(['1:' + net1, '2:GND']));
          placeSupportPart(loadCaps[1].sp, c2x, capY, loadCaps[1].refDes, new Set(['1:' + net2, '2:GND']));

          const c1Top = pinToSheet(c1x, capY, loadCaps[0].sp.pinBindings[0].pin, 0);
          const c1Bot = pinToSheet(c1x, capY, loadCaps[0].sp.pinBindings[1].pin, 0);
          const c2Top = pinToSheet(c2x, capY, loadCaps[1].sp.pinBindings[0].pin, 0);
          const c2Bot = pinToSheet(c2x, capY, loadCaps[1].sp.pinBindings[1].pin, 0);

          // Left crystal node wire -> cap1 top -> label
          addWire(p1.x, p1.y, c1x, p1.y);
          addWire(c1x, p1.y, c1x, c1Top.y);
          addWire(c1x, p1.y, c1x - 2.54, p1.y);
          addJunction(c1x, p1.y);
          addGlobalLabel(net1, c1x - 2.54, p1.y, 'left', 0.78);

          // Right crystal node wire -> cap2 top -> label
          addWire(p2.x, p2.y, c2x, p2.y);
          addWire(c2x, p2.y, c2x, c2Top.y);
          addWire(c2x, p2.y, c2x + 2.54, p2.y);
          addJunction(c2x, p2.y);
          addGlobalLabel(net2, c2x + 2.54, p2.y, 'right', 0.78);

          // Common GND rail beneath both load caps
          const gndY = snap127(Math.max(c1Bot.y, c2Bot.y) + 2.54);
          addWire(c1x, c1Bot.y, c1x, gndY);
          addWire(c2x, c2Bot.y, c2x, gndY);
          addWire(c1x, gndY, c2x + 2.54, gndY);
          addJunction(c2x, gndY);
          addGlobalLabel('GND', c2x + 2.54, gndY, 'right', 0.78);
        } else if (yPart) {
          placeSupportPart(yPart.sp, xtalX, xtalY, yPart.refDes);
        }
        leftCursorY += 33.02;
      }

      if (cfgLeft.length > 0) {
        cfgLeft.forEach((item, i) => {
          const col = i % 2;
          const row = Math.floor(i / 2);
          const px = snap254(leftBaseX + 7.62 + col * 22.86);
          const py = snap254(leftCursorY + 7.62 + row * 20.32);
          placeSupportPart(item.sp, px, py, item.refDes);
        });
      }

      // 5. Right sub-strip: Connectors, Terminations, Right Config pull-ups, Power Out caps
      const rightBaseX = snap254(icCenterX + icRightExt + icStubMarginX + 5.08);
      let rightCursorY = bodyTopY + 5.08;

      if (pwrOut.length > 0) {
        placeRailBank(pwrOut, snap254(rightBaseX + 7.62), snap254(bodyTopY + 17.78), 15.24, {
          tieTopNet: 'VDD_3V3',
          tieBottomNet: 'GND',
          topLabelAt: 'right',
          botLabelAt: 'right',
        });
      }

      if (cfgRight.length > 0) {
        placeRailBank(cfgRight, snap254(rightBaseX + 7.62), snap254(rightCursorY + 12.7), 15.24, {
          tieTopNet: 'VDD_3V3',
          topLabelAt: 'right',
        });
        rightCursorY += 27.94;
      }

      if (terms.length > 0) {
        const tCols = Math.min(2, terms.length);
        terms.forEach((item, i) => {
          const col = i % tCols;
          const row = Math.floor(i / tCols);
          const px = snap254(rightBaseX + 7.62 + col * 22.86);
          const py = snap254(rightCursorY + 7.62 + row * 20.32);
          placeSupportPart(item.sp, px, py, item.refDes);
        });
        rightCursorY += Math.ceil(terms.length / tCols) * 20.32 + 5.08;
      }

      if (connectors.length > 0) {
        connectors.forEach((item, i) => {
          const px = snap254(rightBaseX + 35.56);
          const py = snap254(rightCursorY + 15.24 + i * 38.1);
          placeSupportPart(item.sp, px, py, item.refDes);
        });
      }

      // 6. Bottom decoupling capacitor bank with continuous top/bottom rails
      if (decaps.length > 0) {
        const decapY = snap254(bodyTopY + mainBodyH + 15.24);
        const vddDecaps = decaps.filter(
          (x) =>
            x.sp.pinBindings.some((b) => b.net === 'VDD_3V3' || b.net === '+5V') &&
            x.sp.pinBindings.some((b) => b.net === 'GND')
        );
        const otherDecaps = decaps.filter((x) => !vddDecaps.includes(x));
        const bankX = snap254(ox + padX + 12.7);
        if (vddDecaps.length > 0) {
          const railNet = vddDecaps[0].sp.pinBindings.find((b) => b.net === 'VDD_3V3' || b.net === '+5V')?.net ?? 'VDD_3V3';
          placeRailBank(vddDecaps, bankX, decapY, 15.24, {
            tieTopNet: railNet,
            tieBottomNet: 'GND',
            topLabelAt: 'right',
            botLabelAt: 'right',
          });
        }
        otherDecaps.forEach((item, i) => {
          const px = snap254(bankX + (vddDecaps.length + i) * 15.24 + 5.08);
          placeSupportPart(item.sp, px, decapY, item.refDes);
        });
      }
    };

    return { mod: m, symAsset, refDes, circuit, w: totalW, h: totalH, draw };
  });

  // Pack framed modules cleanly across 2 balanced rows on A3 (or A2 if larger)
  const frameGap = 10.16;
  const pageMargin = 10.16;
  const row0Count = blueprints.length <= 2 ? blueprints.length : Math.min(2, Math.ceil(blueprints.length / 2));
  const row0 = blueprints.slice(0, row0Count);
  const row1 = blueprints.slice(row0Count);
  const rows = [row0, row1].filter((r) => r.length > 0);

  let maxSheetX = 0;
  let maxSheetY = 0;
  let cursorRowY = pageMargin;

  for (const r of rows) {
    let cursorColX = pageMargin;
    let rowMaxH = 0;
    for (const bp of r) {
      bp.draw(cursorColX, cursorRowY);
      cursorColX += bp.w + frameGap;
      if (bp.h > rowMaxH) rowMaxH = bp.h;
    }
    if (cursorColX - frameGap > maxSheetX) maxSheetX = cursorColX - frameGap;
    cursorRowY += rowMaxH + frameGap;
  }
  maxSheetY = cursorRowY - frameGap;

  // Choose A3 (420x297mm) when everything fits neatly outside title block, else upgrade to A2 (594x420mm)
  const fitsA3 = maxSheetX <= 406 && maxSheetY <= 262;
  const paperSize = fitsA3 ? 'A3' : 'A2';

  const shortHeadersComment =
    strippedHeaders.length > 0
      ? `Expanded ${orderedModules.length} modular sub-circuits (passives, crystals, connectors)`
      : 'Modular KiCad schematic (real KiCad libs)';

  const schContent = `(kicad_sch (version 20250114) (generator "pcb-creator-studio-ir") (generator_version "${genVer}")
  (uuid "8a12d9e0-4c0b-4f19-a6d2-10f0a4b88d01")
  (paper "${paperSize}")
  (title_block
    (title "${board.className}")
    (date "${new Date().toISOString().slice(0, 10)}")
    (rev "2.0")
    (comment 1 "Compiled from ${slug}.py (real KiCad libs, modular sub-circuits)")
    (comment 2 "${shortHeadersComment}")
  )
  (lib_symbols
${libSymbolEntries.join('\n')}
  )
${schGraphics.join('\n')}
${schTexts.join('\n')}
${placedSymbols.join('\n')}
${schWires.join('\n')}
${schJunctions.join('\n')}
${schLabels.join('\n')}
)
`;

  // --- 2. Real KiCad PCB (.kicad_pcb) using VERBATIM .kicad_mod footprints ---
  const netIndex = new Map<string, number>();
  const netLines: string[] = ['  (net 0 "")'];
  let nextNetId = 1;
  const registerNet = (name: string): number => {
    if (!name) return 0;
    const existing = netIndex.get(name);
    if (existing !== undefined) return existing;
    const id = nextNetId++;
    netIndex.set(name, id);
    netLines.push(`  (net ${id} "${name}")`);
    return id;
  };
  for (const n of nets) registerNet(n.name);
  for (const fp of layout.footprints) {
    for (const p of fp.pads) if (p.netName) registerNet(p.netName);
  }
  for (const tr of layout.routedTracks) registerNet(tr.netName);
  for (const v of layout.vias) registerNet(v.netName);

  const footprintBlocks = layout.footprints
    .map((fp) => {
      const fpAsset = resolved.footprints[fp.kicadFootprint];
      if (!fpAsset) {
        throw new Error(`Strict invariant violated: missing resolved footprint "${fp.kicadFootprint}" for "${fp.refDes}".`);
      }
      const mod = modules.find((m) => m.id === fp.id);
      const symAsset = mod ? resolved.symbols[`__mod:${mod.id}`] ?? resolved.symbols[mod.def.kicadLibId] : undefined;

      // Bind nets strictly via real symbol pin number -> real footprint pad number,
      // and also bind auxiliary footprints (e.g. Y1 HSE crystal) directly from solved fp.pads.
      const padNetMap: Record<string, { id: number; name: string }> = {};
      if (mod && symAsset) {
        for (const port of mod.def.ports) {
          const net = nets.find((n) => n.nodes.some((nd) => nd.moduleId === mod.id && nd.portId === port.id));
          const realPin = symAsset.portPinMap[port.id];
          if (net && realPin) {
            const nid = netIndex.get(net.name) ?? 0;
            if (nid > 0) {
              padNetMap[realPin.number] = { id: nid, name: net.name };
            }
          }
        }
      }
      for (const pd of fp.pads) {
        if (pd.netName && pd.padNumber && !padNetMap[pd.padNumber]) {
          const nid = netIndex.get(pd.netName) ?? 0;
          if (nid > 0) {
            padNetMap[pd.padNumber] = { id: nid, name: pd.netName };
          }
        }
      }

      const cx = fp.xMm + fp.wMm / 2;
      const cy = fp.yMm + fp.hMm / 2;
      return instantiateRealFootprint(
        fpAsset.rawMod,
        fp.kicadFootprint,
        cx,
        cy,
        fp.refDes,
        fp.value,
        padNetMap,
        fp.rotationDeg ?? 0
      );
    })
    .join('\n');


  const slotLines = layout.isolationSlots
    .map(
      (s) =>
        `  (gr_rect (start ${fmt(s.xMm)} ${fmt(s.yMm)}) (end ${fmt(s.xMm + s.wMm)} ${fmt(s.yMm + s.hMm)}) (stroke (width 0.15) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${newUuid()}"))`
    )
    .join('\n');

  const mhId = 'MountingHole:MountingHole_3.2mm_M3';
  const mhAsset = resolved.footprints[mhId];
  const mountingHolesBlock =
    board.mountingHoles && mhAsset
      ? [
          [4, 4],
          [W - 4, 4],
          [4, H - 4],
          [W - 4, H - 4],
        ]
          .map(([hx, hy], idx) =>
            instantiateRealFootprint(mhAsset.rawMod, mhId, hx, hy, `H${idx + 1}`, 'M3', {})
          )
          .join('\n')
      : '';

  const segmentLines: string[] = [];
  for (const tr of layout.routedTracks) {
    const nid = netIndex.get(tr.netName) ?? 0;
    for (let i = 1; i < tr.points.length; i++) {
      const p0 = tr.points[i - 1];
      const p1 = tr.points[i];
      if (Math.abs(p0.x - p1.x) < 0.01 && Math.abs(p0.y - p1.y) < 0.01) continue;
      segmentLines.push(
        `  (segment (start ${fmt(p0.x)} ${fmt(p0.y)}) (end ${fmt(p1.x)} ${fmt(p1.y)}) (width ${fmt(tr.widthMm)}) (layer "${tr.layer}") (net ${nid})${tr.locked ? ' (locked)' : ''} (uuid "${newUuid()}"))`
      );
    }
  }

  const viaLines = layout.vias
    .map((v) => {
      const nid = netIndex.get(v.netName) ?? 0;
      return `  (via (at ${fmt(v.xMm)} ${fmt(v.yMm)}) (size ${fmt(v.diameterMm)}) (drill ${fmt(v.drillMm)}) (layers "F.Cu" "B.Cu") (net ${nid}) (uuid "${newUuid()}"))`;
    })
    .join('\n');

  const gndNetId = netIndex.get('GND') ?? 0;
  const pourStartX = layout.isolationSlots.length > 0 ? layout.isolationSlots[0].xMm + layout.isolationSlots[0].wMm + 1 : 1;

  const zoneBlock =
    board.gndPour && gndNetId > 0
      ? `  (zone (net ${gndNetId}) (net_name "GND") (layer "B.Cu") (uuid "${newUuid()}") (hatch edge 0.5)
    (connect_pads (clearance 0.3))
    (min_thickness 0.25)
    (fill (thermal_gap 0.3) (thermal_bridge_width 0.35))
    (polygon (pts (xy ${fmt(pourStartX)} 1.5) (xy ${fmt(W - 1.5)} 1.5) (xy ${fmt(W - 1.5)} ${fmt(H - 1.5)}) (xy ${fmt(pourStartX)} ${fmt(H - 1.5)})))
  )`
      : '';

  const pcbSections = [
    netLines.join('\n'),
    `  (gr_rect (start 0 0) (end ${fmt(W)} ${fmt(H)}) (stroke (width 0.15) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${newUuid()}"))`,
    slotLines,
    mountingHolesBlock,
    footprintBlocks,
    segmentLines.join('\n'),
    viaLines,
    zoneBlock,
  ].filter(Boolean);

  // Use frozen KiCad 8 schema (20240108) with the complete standard 20-layer table
  // and ZERO ';' comments — KiCad 9/10 load 20240108 natively and reject ';' comments.
  const pcbContent = `(kicad_pcb
  (version 20240108)
  (generator "pcb-creator-studio-ir")
  (generator_version "${genVer}")
  (general (thickness 1.6))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
${board.layers === 4 ? '    (1 "In1.Cu" signal "GND")\n    (2 "In2.Cu" signal "PWR")\n' : ''}    (31 "B.Cu" signal)
    (32 "B.Adhes" user "B.Adhesive")
    (33 "F.Adhes" user "F.Adhesive")
    (34 "B.Paste" user)
    (35 "F.Paste" user)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (38 "B.Mask" user)
    (39 "F.Mask" user)
    (40 "Dwgs.User" user "User.Drawings")
    (41 "Cmts.User" user "User.Comments")
    (42 "Eco1.User" user "User.Eco1")
    (43 "Eco2.User" user "User.Eco2")
    (44 "Edge.Cuts" user)
    (45 "Margin" user)
    (46 "B.CrtYd" user "B.Courtyard")
    (47 "F.CrtYd" user "F.Courtyard")
    (48 "B.Fab" user)
    (49 "F.Fab" user)
  )
  (setup
    (pad_to_mask_clearance 0)
  )
${pcbSections.join('\n')}
)
`;

  const druContent = `(version 1)

# Generated by PCB Creator Studio from ${slug}.py
(rule "CLK_8MHZ_Guard"
  (condition "A.NetClass == '${board.hseNetclass}'")
  (constraint track_width (min 0.20mm) (opt 0.25mm))
  (constraint clearance (min 0.30mm))
  (constraint length (max ${board.hseMaxDistanceMm.toFixed(1)}mm))
)

(rule "HIGH_SPEED_SPI"
  (condition "A.NetClass == '${board.spiNetclass}'")
  (constraint track_width (min ${board.signalTrackMm.toFixed(2)}mm) (opt 0.25mm))
  (constraint clearance (min 0.18mm))
)

(rule "Power_Bus_Width"
  (condition "A.NetClass == 'PWR_3V3' || A.NetClass == 'PWR_5V'")
  (constraint track_width (min ${board.powerTrackMm.toFixed(2)}mm))
  (constraint clearance (min 0.25mm))
)

(rule "Relay_Creepage_Slot"
  (condition "A.NetClass == 'RELAY_CTRL' && B.NetClass == 'PWR_GND'")
  (constraint clearance (min ${board.isolationGapMm.toFixed(1)}mm))
)
`;

  const netlistJson = JSON.stringify(
    {
      generator: 'pcb-creator-studio-ir',
      project: slug,
      className: board.className,
      generatedAt: new Date().toISOString(),
      symbolDir: resolved.symbolDir,
      footprintDir: resolved.footprintDir,
      board,
      strippedHeaders,
      modules: modules.map((m) => ({
        dslName: m.dslName,
        typeKey: m.typeKey,
        symbol: m.def.kicadLibId,
        footprint: m.def.kicadFootprint,
        value: m.def.kicadValue,
      })),
      nets,
    },
    null,
    2
  );

  const drcReportJson = JSON.stringify(
    {
      project: slug,
      generatedAt: new Date().toISOString(),
      metrics: layout.metrics,
      issues: layout.issues,
    },
    null,
    2
  );

  const buildPipelinePy = `#!/usr/bin/env python3
"""
Strict Local KiCad & atopile CLI Build Runner for ${slug}
Exits non-zero if any kicad-cli step fails (zero silent fallback).
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"


def find_kicad_cli() -> str | None:
    env_bin = os.environ.get("KICAD_CLI_PATH", "").strip()
    if env_bin and Path(env_bin).exists():
        return env_bin
    on_path = shutil.which("kicad-cli")
    if on_path:
        return on_path
    if os.name == "nt":
        for root in (
            os.environ.get("ProgramFiles", r"C:\\Program Files"),
            os.environ.get("ProgramFiles(x86)", r"C:\\Program Files (x86)"),
            str(Path(os.environ.get("LOCALAPPDATA", "")) / "Programs"),
        ):
            kicad_dir = Path(root) / "KiCad"
            if kicad_dir.exists():
                for child in sorted(kicad_dir.iterdir(), reverse=True):
                    cand = child / "bin" / "kicad-cli.exe"
                    if cand.exists():
                        return str(cand)
    return None


def main() -> None:
    kicad_bin = find_kicad_cli()
    if not kicad_bin:
        print("[ERROR] kicad-cli not found. Install KiCad 10 or set KICAD_CLI_PATH.", file=sys.stderr)
        sys.exit(1)
    sch = BUILD / "${slug}.kicad_sch"
    pcb = BUILD / "${slug}.kicad_pcb"
    if not sch.exists() or not pcb.exists():
        print("[ERROR] Missing validated .kicad_sch / .kicad_pcb in build/. Resolve validation_errors.json first.", file=sys.stderr)
        sys.exit(1)
    (BUILD / "svg").mkdir(exist_ok=True)
    subprocess.run([kicad_bin, "sch", "export", "svg", "--output", str(BUILD / "svg"), str(sch)], check=True)
    subprocess.run([kicad_bin, "pcb", "export", "svg", "--page-size-mode", "2", "--exclude-drawing-sheet", "--layers", "F.Cu,B.Cu,F.SilkS,Edge.Cuts,F.CrtYd", "--output", str(BUILD / "svg" / "${slug}_pcb.svg"), str(pcb)], check=True)
    subprocess.run([kicad_bin, "sch", "erc", "--format", "json", "--output", str(BUILD / "kicad_erc.json"), str(sch)], check=True)
    subprocess.run([kicad_bin, "pcb", "drc", "--format", "json", "--output", str(BUILD / "kicad_drc.json"), str(pcb)], check=True)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.returncode)
`;

  return { schContent, pcbContent, druContent, netlistJson, drcReportJson, buildPipelinePy };
}
