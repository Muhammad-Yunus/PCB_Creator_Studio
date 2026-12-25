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
}

export interface ResolvedKiCadAssets {
  ok: boolean;
  symbolDir: string | null;
  footprintDir: string | null;
  symbols: Record<string, ResolvedSymbolAsset>;
  footprints: Record<string, ResolvedFootprintAsset>;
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
  const schWires: string[] = [];
  const schJunctions: string[] = [];
  const schLabels: string[] = [];

  // Order modules: core MCU first, then peers ranked by direct connection count to MCU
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

  // Measure real .kicad_sym bounding boxes (symbol-local Y+ up -> sheet Y+ down)
  interface SchNodeMeta {
    mod: (typeof modules)[number];
    symAsset: ResolvedSymbolAsset;
    refDes: string;
    bbox: RealBBox;
    leftExt: number;
    rightExt: number;
    topExt: number;
    botExt: number;
    row: number;
    col: number;
    sx: number;
    sy: number;
    hasTopPins: boolean;
    hasBotPins: boolean;
  }

  const schNodes: SchNodeMeta[] = orderedModules.map((m, idx) => {
    const symAsset = resolved.symbols[`__mod:${m.id}`] ?? resolved.symbols[m.def.kicadLibId];
    if (!symAsset) {
      throw new Error(`Strict invariant violated: missing resolved symbol for module "${m.dslName}" (${m.def.kicadLibId}).`);
    }
    if (!emittedLibIds.has(m.def.kicadLibId)) {
      emittedLibIds.add(m.def.kicadLibId);
      libSymbolEntries.push(symAsset.rawSexpr);
    }

    const bbox: RealBBox = symAsset.bbox ?? { minX: -12.7, minY: -12.7, maxX: 12.7, maxY: 12.7 };
    const usedPins = m.def.ports
      .filter((p) => nets.some((n) => n.nodes.some((nd) => nd.moduleId === m.id && nd.portId === p.id)))
      .map((p) => symAsset.portPinMap[p.id])
      .filter(Boolean);

    const hasTopPins = usedPins.some((p) => Math.round(p.angle) === 270);
    const hasBotPins = usedPins.some((p) => Math.round(p.angle) === 90);
    const fpMatch = layout.footprints.find((f) => f.id === m.id);
    const refDes = normalizeRefDes(fpMatch?.refDes ?? '', `U${idx + 1}`);

    return {
      mod: m,
      symAsset,
      refDes,
      bbox,
      leftExt: Math.max(5.08, -bbox.minX),
      rightExt: Math.max(5.08, bbox.maxX),
      topExt: Math.max(5.08, bbox.maxY),
      botExt: Math.max(5.08, -bbox.minY),
      row: Math.floor(idx / 3),
      col: idx % 3,
      sx: 0,
      sy: 0,
      hasTopPins,
      hasBotPins,
    };
  });

  // Compute dynamic column widths and row heights from real symbol bboxes + label margins
  const numCols = Math.min(3, Math.max(1, schNodes.length));
  const numRows = Math.ceil(schNodes.length / 3);
  const labelMarginX = 20.32; // room for global_label stubs & readable net names
  const busChannelMm = 35.56; // 14 * 2.54mm clean orthogonal routing channel between columns

  const colLeftMax: number[] = Array(numCols).fill(0);
  const colRightMax: number[] = Array(numCols).fill(0);
  const rowTopMax: number[] = Array(numRows).fill(0);
  const rowBotMax: number[] = Array(numRows).fill(0);

  for (const n of schNodes) {
    colLeftMax[n.col] = Math.max(colLeftMax[n.col], n.leftExt);
    colRightMax[n.col] = Math.max(colRightMax[n.col], n.rightExt);
    rowTopMax[n.row] = Math.max(rowTopMax[n.row], n.topExt + (n.hasTopPins ? 10.16 : 7.62));
    rowBotMax[n.row] = Math.max(rowBotMax[n.row], n.botExt + (n.hasBotPins ? 10.16 : 7.62));
  }

  const colCenterX: number[] = [];
  let cursorX = 25.4 + labelMarginX;
  for (let c = 0; c < numCols; c++) {
    const cx = snap254(cursorX + colLeftMax[c]);
    colCenterX.push(cx);
    // Widen channel between adjacent columns that share direct horizontal signal wires
    cursorX = cx + colRightMax[c] + (c === 0 ? busChannelMm : labelMarginX * 2 + 12.7);
  }

  const rowCenterY: number[] = [];
  let cursorY = 25.4;
  for (let r = 0; r < numRows; r++) {
    const cy = snap254(cursorY + rowTopMax[r]);
    rowCenterY.push(cy);
    cursorY = cy + rowBotMax[r] + 22.86;
  }

  let sheetMaxX = 0;
  let sheetMaxY = 0;
  let overlapsA4TitleBlock = false;
  for (const n of schNodes) {
    n.sx = colCenterX[n.col];
    n.sy = rowCenterY[n.row];
    const rightBound = n.sx + n.rightExt + labelMarginX;
    const botBound = n.sy + n.botExt + 10.16;
    if (rightBound > sheetMaxX) sheetMaxX = rightBound;
    if (botBound > sheetMaxY) sheetMaxY = botBound;
    // Standard KiCad A4 title block occupies roughly x >= 175, y >= 158 (page 297x210)
    if (rightBound > 175 && botBound > 158) overlapsA4TitleBlock = true;
  }

  // Upgrade to A3 automatically when content exceeds A4 safe drawing area or hits title block
  const useA3 = sheetMaxX > 282 || sheetMaxY > 195 || overlapsA4TitleBlock;
  const paperSize = useA3 ? 'A3' : 'A4';

  const nodeByModId = new Map<string, SchNodeMeta>();
  for (const n of schNodes) nodeByModId.set(n.mod.id, n);

  // Plan direct orthogonal Manhattan wires for 2-node signal nets between facing adjacent symbols
  const directWiredPortKeys = new Set<string>();
  interface DirectWirePlan {
    netName: string;
    a: { x: number; y: number };
    b: { x: number; y: number };
    channelKey: string;
    chMinX: number;
    chMaxX: number;
  }
  const directPlans: DirectWirePlan[] = [];

  for (const net of nets) {
    if (net.bus === 'power' || net.bus === 'gnd' || net.bus === 'clock') continue;
    if (net.nodes.length !== 2) continue;
    const [nd0, nd1] = net.nodes;
    if (nd0.moduleId === nd1.moduleId) continue;
    const n0 = nodeByModId.get(nd0.moduleId);
    const n1 = nodeByModId.get(nd1.moduleId);
    if (!n0 || !n1 || n0.row !== n1.row) continue;
    if (Math.abs(n0.col - n1.col) !== 1) continue;

    const leftNode = n0.col < n1.col ? n0 : n1;
    const rightNode = n0.col < n1.col ? n1 : n0;
    const leftPortId = n0.col < n1.col ? nd0.portId : nd1.portId;
    const rightPortId = n0.col < n1.col ? nd1.portId : nd0.portId;

    const pinL = leftNode.symAsset.portPinMap[leftPortId];
    const pinR = rightNode.symAsset.portPinMap[rightPortId];
    if (!pinL || !pinR) continue;

    // Outward vector check: leftNode pin must face RIGHT (inward angle 180) and rightNode pin must face LEFT (inward angle 0)
    const outLx = Math.round(Math.cos(((pinL.angle + 180) * Math.PI) / 180));
    const outRx = Math.round(Math.cos(((pinR.angle + 180) * Math.PI) / 180));
    if (outLx !== 1 || outRx !== -1) continue;

    const ax = leftNode.sx + pinL.x;
    const ay = leftNode.sy - pinL.y;
    const bx = rightNode.sx + pinR.x;
    const by = rightNode.sy - pinR.y;
    if (bx - ax < 10.16) continue;

    directPlans.push({
      netName: net.name,
      a: { x: ax, y: ay },
      b: { x: bx, y: by },
      channelKey: `${leftNode.row}:${leftNode.col}-${rightNode.col}`,
      chMinX: leftNode.sx + leftNode.rightExt + 5.08,
      chMaxX: rightNode.sx - rightNode.leftExt - 5.08,
    });
    directWiredPortKeys.add(`${leftNode.mod.id}:${leftPortId}`);
    directWiredPortKeys.add(`${rightNode.mod.id}:${rightPortId}`);
  }

  // Assign distinct non-overlapping vertical 2.54mm lanes per channel, sorted by Y to minimize crossings
  const snap127 = (v: number): number => Math.round(v / 1.27) * 1.27;
  const plansByChannel = new Map<string, DirectWirePlan[]>();
  for (const dp of directPlans) {
    if (!plansByChannel.has(dp.channelKey)) plansByChannel.set(dp.channelKey, []);
    plansByChannel.get(dp.channelKey)!.push(dp);
  }
  for (const list of plansByChannel.values()) {
    list.sort((p, q) => (p.a.y + p.b.y) / 2 - (q.a.y + q.b.y) / 2);
    const laneSpacing = 2.54;
    const totalSpan = (list.length - 1) * laneSpacing;
    const chMid = (list[0].chMinX + list[0].chMaxX) / 2;
    list.forEach((dp, idx) => {
      const laneX = snap127(chMid - totalSpan / 2 + idx * laneSpacing);
      if (Math.abs(dp.a.y - dp.b.y) < 0.05) {
        schWires.push(
          `  (wire (pts (xy ${fmt(dp.a.x)} ${fmt(dp.a.y)}) (xy ${fmt(dp.b.x)} ${fmt(dp.b.y)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
      } else {
        schWires.push(
          `  (wire (pts (xy ${fmt(dp.a.x)} ${fmt(dp.a.y)}) (xy ${fmt(laneX)} ${fmt(dp.a.y)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
        schWires.push(
          `  (wire (pts (xy ${fmt(laneX)} ${fmt(dp.a.y)}) (xy ${fmt(laneX)} ${fmt(dp.b.y)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
        schWires.push(
          `  (wire (pts (xy ${fmt(laneX)} ${fmt(dp.b.y)}) (xy ${fmt(dp.b.x)} ${fmt(dp.b.y)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
      }
      // Put a neat readable local net label on the left horizontal leg away from the lane corner
      const lblX = snap127((dp.a.x + Math.min(laneX, dp.b.x)) / 2);
      schLabels.push(
        `  (label "${dp.netName}" (at ${fmt(lblX)} ${fmt(dp.a.y)} 0) (effects (font (size 0.9 0.9)) (justify center bottom)) (uuid "${newUuid()}"))`
      );
    });
  }

  // Emit symbols with Reference & Value strictly OUTSIDE symbol boxes and clear of pin stubs
  for (const n of schNodes) {
    const { mod: m, symAsset, refDes, sx, sy, topExt, botExt, hasTopPins, hasBotPins } = n;
    const refY = sy - topExt - 5.08;
    const valY = sy + botExt + 5.08;
    const refX = hasTopPins ? sx - n.leftExt + 1.27 : sx;
    const valX = hasBotPins ? sx - n.leftExt + 1.27 : sx;
    const refJustify = hasTopPins ? ' (justify right)' : '';
    const valJustify = hasBotPins ? ' (justify right)' : '';

    placedSymbols.push(`  (symbol (lib_id "${m.def.kicadLibId}") (at ${fmt(sx)} ${fmt(sy)} 0) (unit 1)
    (in_bom yes) (on_board yes) (dnp no) (uuid "${newUuid()}")
    (property "Reference" "${refDes}" (at ${fmt(refX)} ${fmt(refY)} 0) (effects (font (size 1.27 1.27))${refJustify}))
    (property "Value" "${m.def.kicadValue}" (at ${fmt(valX)} ${fmt(valY)} 0) (effects (font (size 1.27 1.27))${valJustify}))
    (property "Footprint" "${m.def.kicadFootprint}" (at ${fmt(sx)} ${fmt(valY + 2.54)} 0) (effects (font (size 1.27 1.27)) hide))
    (instances
      (project "${slug}"
        (path "/"
          (reference "${refDes}") (unit 1)
        )
      )
    )
  )`);

    // Connect remaining non-directly-wired pins with clean stubs & horizontal global labels
    const connectedTips = new Set<string>();
    for (const port of m.def.ports) {
      if (directWiredPortKeys.has(`${m.id}:${port.id}`)) continue;
      const net = nets.find((nt) => nt.nodes.some((nd) => nd.moduleId === m.id && nd.portId === port.id));
      if (!net) continue;
      const realPin = symAsset.portPinMap[port.id];
      if (!realPin) {
        throw new Error(`Strict invariant violated: port "${m.dslName}.${port.id}" has no mapped real pin on "${m.def.kicadLibId}".`);
      }

      // In KiCad .kicad_sym, symbol local Y+ points UP while sheet Y+ points DOWN
      const tipX = sx + realPin.x;
      const tipY = sy - realPin.y;
      const tipKey = `${fmt(tipX)},${fmt(tipY)}`;
      if (connectedTips.has(tipKey)) continue;
      connectedTips.add(tipKey);

      const rad = ((realPin.angle + 180) * Math.PI) / 180;
      const outDx = Math.round(Math.cos(rad));
      const outDy = -Math.round(Math.sin(rad));

      if (outDy !== 0 && outDx === 0) {
        // Vertical pin (e.g. top VDD / bottom GND): short vertical step + horizontal elbow right so label stays crisp & readable
        const elbowY = tipY + outDy * 2.54;
        const endX = tipX + 5.08;
        schWires.push(
          `  (wire (pts (xy ${fmt(tipX)} ${fmt(tipY)}) (xy ${fmt(tipX)} ${fmt(elbowY)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
        schWires.push(
          `  (wire (pts (xy ${fmt(tipX)} ${fmt(elbowY)}) (xy ${fmt(endX)} ${fmt(elbowY)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
        schLabels.push(
          `  (global_label "${net.name}" (shape bidirectional) (at ${fmt(endX)} ${fmt(elbowY)} 0) (effects (font (size 1.0 1.0)) (justify left)) (uuid "${newUuid()}"))`
        );
      } else {
        const stubLen = 5.08;
        const endX = tipX + outDx * stubLen;
        const endY = tipY + outDy * stubLen;
        const labelAngle = outDx < 0 ? 180 : 0;
        const justify = outDx < 0 ? 'right' : 'left';
        schWires.push(
          `  (wire (pts (xy ${fmt(tipX)} ${fmt(tipY)}) (xy ${fmt(endX)} ${fmt(endY)})) (stroke (width 0) (type default)) (uuid "${newUuid()}"))`
        );
        schLabels.push(
          `  (global_label "${net.name}" (shape bidirectional) (at ${fmt(endX)} ${fmt(endY)} ${labelAngle}) (effects (font (size 1.0 1.0)) (justify ${justify})) (uuid "${newUuid()}"))`
        );
      }
    }
  }

  const shortHeadersComment =
    strippedHeaders.length > 0
      ? `Stripped ${strippedHeaders.length} breakout header(s) (monolithic)`
      : 'Monolithic schematic (no breakout headers)';

  const schContent = `(kicad_sch (version 20250114) (generator "pcb-creator-studio-ir") (generator_version "${genVer}")
  (uuid "8a12d9e0-4c0b-4f19-a6d2-10f0a4b88d01")
  (paper "${paperSize}")
  (title_block
    (title "${board.className}")
    (date "${new Date().toISOString().slice(0, 10)}")
    (rev "1.0")
    (comment 1 "Compiled from ${slug}.py (real KiCad libs)")
    (comment 2 "${shortHeadersComment}")
  )
  (lib_symbols
${libSymbolEntries.join('\n')}
  )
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
