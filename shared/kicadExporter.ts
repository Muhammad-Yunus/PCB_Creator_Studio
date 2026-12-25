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

export interface ResolvedSymbolAsset {
  libId: string;
  rawSexpr: string;
  pins: ResolvedSymbolPin[];
  portPinMap: Record<string, ResolvedSymbolPin>;
}

export interface ResolvedFootprintAsset {
  footprintId: string;
  rawMod: string;
  padNumbers: string[];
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
  padNetMap: Record<string, { id: number; name: string }>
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

  // Inject placement (at cx cy) immediately after the top-level (footprint "...") header
  const headerMatch = text.match(/^\(\s*footprint\s+"[^"]+"/);
  if (headerMatch) {
    const insertPos = headerMatch[0].length;
    text = `${text.slice(0, insertPos)} (layer "F.Cu") (at ${fmt(cx)} ${fmt(cy)})${text.slice(insertPos)}`;
    // Avoid duplicating an original top-level (layer "...") token if present right after
    text = text.replace(/\(layer\s+"F\.Cu"\)\s+\(at\s+[^\)]+\)\s+\(layer\s+"[^"]+"\)/, `(layer "F.Cu") (at ${fmt(cx)} ${fmt(cy)})`);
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
  const libSymbolEntries: string[] = [];
  const emittedLibIds = new Set<string>();
  const placedSymbols: string[] = [];
  const schWires: string[] = [];
  const schJunctions: string[] = [];
  const schLabels: string[] = [];

  const cols = 3;
  const colW = 92;
  const rowH = 82;

  modules.forEach((m, idx) => {
    const symAsset = resolved.symbols[`__mod:${m.id}`] ?? resolved.symbols[m.def.kicadLibId];
    if (!symAsset) {
      throw new Error(`Strict invariant violated: missing resolved symbol for module "${m.dslName}" (${m.def.kicadLibId}).`);
    }

    if (!emittedLibIds.has(m.def.kicadLibId)) {
      emittedLibIds.add(m.def.kicadLibId);
      libSymbolEntries.push(symAsset.rawSexpr);
    }

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    // Align placement cleanly on KiCad 1.27mm / 50mil grid
    const sx = Math.round((50.8 + col * colW) / 1.27) * 1.27;
    const sy = Math.round((50.8 + row * rowH) / 1.27) * 1.27;
    const fpRef = layout.footprints.find((f) => f.id === m.id)?.refDes ?? m.dslName.toUpperCase();

    placedSymbols.push(`  (symbol (lib_id "${m.def.kicadLibId}") (at ${fmt(sx)} ${fmt(sy)} 0) (unit 1)
    (in_bom yes) (on_board yes) (dnp no)
    (property "Reference" "${fpRef}" (at ${fmt(sx)} ${fmt(sy - 20.32)} 0) (effects (font (size 1.27 1.27))))
    (property "Value" "${m.def.kicadValue}" (at ${fmt(sx)} ${fmt(sy + 20.32)} 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "${m.def.kicadFootprint}" (at ${fmt(sx)} ${fmt(sy + 22.86)} 0) (effects (font (size 1.27 1.27)) hide))
    (instances
      (project "${slug}"
        (path "/"
          (reference "${fpRef}") (unit 1)
        )
      )
    )
  )`);

    // Connect real wires to exact REAL pin tip coordinates parsed from the .kicad_sym definition
    const connectedTips = new Set<string>();
    for (const port of m.def.ports) {
      const net = nets.find((n) => n.nodes.some((nd) => nd.moduleId === m.id && nd.portId === port.id));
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

      // Outward wire vector is opposite the pin's inward pointing angle
      const rad = ((realPin.angle + 180) * Math.PI) / 180;
      const stubLen = 5.08;
      const endX = tipX + Math.round(Math.cos(rad)) * stubLen;
      const endY = tipY - Math.round(Math.sin(rad)) * stubLen;
      const labelAngle = Math.round(Math.cos(rad)) < 0 ? 180 : Math.round(Math.cos(rad)) > 0 ? 0 : Math.round(Math.sin(rad)) > 0 ? 90 : 270;

      schWires.push(
        `  (wire (pts (xy ${fmt(tipX)} ${fmt(tipY)}) (xy ${fmt(endX)} ${fmt(endY)})) (stroke (width 0) (type default)))`
      );
      schLabels.push(
        `  (global_label "${net.name}" (shape bidirectional) (at ${fmt(endX)} ${fmt(endY)} ${labelAngle}) (effects (font (size 1.0 1.0))))`
      );
    }
  });

  const schContent = `(kicad_sch (version 20250114) (generator "pcb-creator-studio-ir") (generator_version "${genVer}")
  (uuid "8a12d9e0-4c0b-4f19-a6d2-10f0a4b88d01")
  (paper "A4")
  (title_block
    (title "${board.className}")
    (date "${new Date().toISOString().slice(0, 10)}")
    (rev "1.0")
    (comment 1 "Compiled from ${slug}.py using real installed KiCad libraries")
    (comment 2 "Stripped breakout headers: ${strippedHeaders.join(', ')}")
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
  nets.forEach((n, idx) => {
    const id = idx + 1;
    netIndex.set(n.name, id);
    netLines.push(`  (net ${id} "${n.name}")`);
  });

  const footprintBlocks = layout.footprints
    .map((fp) => {
      const fpAsset = resolved.footprints[fp.kicadFootprint];
      if (!fpAsset) {
        throw new Error(`Strict invariant violated: missing resolved footprint "${fp.kicadFootprint}" for "${fp.refDes}".`);
      }
      const mod = modules.find((m) => m.id === fp.id);
      const symAsset = mod ? resolved.symbols[`__mod:${mod.id}`] ?? resolved.symbols[mod.def.kicadLibId] : undefined;

      // Bind nets strictly via real symbol pin number -> real footprint pad number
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

      const cx = fp.xMm + fp.wMm / 2;
      const cy = fp.yMm + fp.hMm / 2;
      return instantiateRealFootprint(fpAsset.rawMod, fp.kicadFootprint, cx, cy, fp.refDes, fp.value, padNetMap);
    })
    .join('\n');

  const newUuid = () =>
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `00000000-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;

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
    subprocess.run([kicad_bin, "pcb", "export", "svg", "--layers", "F.Cu,B.Cu,F.SilkS,Edge.Cuts", "--output", str(BUILD / "svg" / "${slug}_pcb.svg"), str(pcb)], check=True)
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
