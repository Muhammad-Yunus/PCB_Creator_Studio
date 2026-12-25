import type { CompiledIR, ModuleLibraryDef, PcbLayout, PlacedFootprint } from './types.ts';

export interface GeneratedArtifacts {
  schContent: string;
  pcbContent: string;
  druContent: string;
  netlistJson: string;
  drcReportJson: string;
  buildPipelinePy: string;
}

function fmt(n: number): string {
  return Number(n.toFixed(2)).toString();
}

function pinEndOffset(angle: number, length: number): { dx: number; dy: number } {
  // KiCad pin angle points inward from connection tip toward body:
  // 0 = tip on left pointing right; 180 = tip on right pointing left;
  // 90 = tip on bottom pointing up; 270 = tip on top pointing down.
  const rad = (angle * Math.PI) / 180;
  return { dx: Math.cos(rad) * length, dy: Math.sin(rad) * length };
}

function buildSchematicSymbolGraphics(def: ModuleLibraryDef, halfW: number, halfH: number): string[] {
  const lines: string[] = [
    `      (rectangle (start ${fmt(-halfW)} ${fmt(-halfH)}) (end ${fmt(halfW)} ${fmt(halfH)}) (stroke (width 0.254) (type default)) (fill (type background)))`,
  ];

  // Authentic internal KiCad-style schematic sub-graphics per module type
  if (def.typeKey === 'stm32f103.BluePillCore') {
    // Internal LQFP-48 core die + 8MHz crystal symbol
    lines.push(
      `      (rectangle (start -5 -4) (end 5 4) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (circle (center -3.5 -2.5) (radius 0.55) (stroke (width 0.15) (type default)) (fill (type outline)))`,
      // Crystal bar indicator near bottom-left
      `      (polyline (pts (xy -11 7) (xy -9 7)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -9 5) (xy -9 9)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (rectangle (start -8.2 5.4) (end -6.8 8.6) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -6 5) (xy -6 9)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -6 7) (xy -4 7)) (stroke (width 0.18) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'w5500.EthernetModule') {
    // Magnetics transformer coils + isolation barrier + RJ45 outline
    lines.push(
      `      (polyline (pts (xy -6 -7) (xy -3.5 -5.5) (xy -6 -4) (xy -3.5 -2.5) (xy -6 -1)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -2.2 -8) (xy -2.2 4)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -1 -8) (xy -1 4)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 2.5 -7) (xy 0 -5.5) (xy 2.5 -4) (xy 0 -2.5) (xy 2.5 -1)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (rectangle (start 4 -7) (end 12 3) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 6 -5) (xy 10 -5) (xy 10 0) (xy 8.8 0) (xy 8.8 1.5) (xy 7.2 1.5) (xy 7.2 0) (xy 6 0) (xy 6 -5)) (stroke (width 0.16) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'max485.Transceiver') {
    // Differential RS-485 driver/receiver triangles + TVS diode symbol
    lines.push(
      `      (polyline (pts (xy -7 -5) (xy 2 -1) (xy -7 3) (xy -7 -5)) (stroke (width 0.22) (type default)) (fill (type none)))`,
      `      (circle (center 2.7 -1) (radius 0.7) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 4 3) (xy -4 7) (xy 4 11) (xy 4 3)) (stroke (width 0.22) (type default)) (fill (type none)))`,
      `      (circle (center -4.7 7) (radius 0.7) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 6 -6) (xy 9 -6) (xy 7.5 -3) (xy 6 -6)) (stroke (width 0.15) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 6 -3) (xy 9 -3)) (stroke (width 0.15) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'relay_4ch.QuadRelayModule') {
    // Optocoupler LED + isolation barrier + relay coil + SPDT switch contacts
    lines.push(
      `      (polyline (pts (xy -9 -6) (xy -6 -6) (xy -7.5 -3) (xy -9 -6)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -9 -3) (xy -6 -3)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -1 -12) (xy -1 12)) (stroke (width 0.14) (type dash)) (fill (type none)))`,
      `      (rectangle (start 1.5 -8) (end 5.5 0) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 1.5 -8) (xy 5.5 0)) (stroke (width 0.14) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 7 -6) (xy 11 -6) (xy 9 -1)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (circle (center 7 -6) (radius 0.6) (stroke (width 0.15) (type default)) (fill (type none)))`,
      `      (circle (center 11 -6) (radius 0.6) (stroke (width 0.15) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'PowerSupply_24V_3V3') {
    // Buck inductor coil + output filter cap + LDO block
    lines.push(
      `      (circle (center -8 0) (radius 2.2) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -4 0) (xy -2.5 -2) (xy -1 0) (xy 0.5 -2) (xy 2 0)) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (rectangle (start 4 -3.5) (end 10 3.5) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy 0 4.5) (xy 0 7.5)) (stroke (width 0.18) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -2.2 7.5) (xy 2.2 7.5)) (stroke (width 0.22) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -2.2 8.8) (xy 2.2 8.8)) (stroke (width 0.22) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'bme280.EnvSensor') {
    lines.push(
      `      (circle (center 0 0) (radius 4) (stroke (width 0.2) (type default)) (fill (type none)))`,
      `      (polyline (pts (xy -2 0) (xy 2 0) (xy 0 -3) (xy -2 0)) (stroke (width 0.16) (type default)) (fill (type none)))`
    );
  } else if (def.typeKey === 'tja1050.CanTransceiver') {
    lines.push(
      `      (polyline (pts (xy -6 -4) (xy 4 0) (xy -6 4) (xy -6 -4)) (stroke (width 0.22) (type default)) (fill (type none)))`
    );
  }

  return lines;
}

function buildFootprintGraphics(fp: PlacedFootprint): string[] {
  const hw = fp.wMm / 2;
  const hh = fp.hMm / 2;
  const out: string[] = [
    // F.CrtYd courtyard
    `    (fp_rect (start ${fmt(-hw - 0.5)} ${fmt(-hh - 0.5)}) (end ${fmt(hw + 0.5)} ${fmt(hh + 0.5)}) (stroke (width 0.05) (type dash)) (fill none) (layer "F.CrtYd"))`,
  ];

  if (fp.typeKey === 'stm32f103.BluePillCore') {
    // Authentic LQFP-48 7x7mm body + pin-1 bevel/dot + 12 leads per side
    const body = 3.5;
    out.push(
      `    (fp_rect (start ${fmt(-body)} ${fmt(-body)}) (end ${fmt(body)} ${fmt(body)}) (stroke (width 0.18) (type solid)) (fill solid) (layer "F.Fab"))`,
      `    (fp_rect (start ${fmt(-body - 0.15)} ${fmt(-body - 0.15)}) (end ${fmt(body + 0.15)} ${fmt(body + 0.15)}) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_circle (center -2.4 -2.4) (end -2.0 -2.4) (stroke (width 0.15) (type solid)) (fill solid) (layer "F.SilkS"))`
    );
    for (let i = 0; i < 12; i++) {
      const p = -2.75 + i * 0.5;
      // Top, bottom, left, right leads (48 leads total!)
      out.push(
        `    (fp_line (start ${fmt(p)} ${fmt(-body)}) (end ${fmt(p)} ${fmt(-body - 1.1)}) (stroke (width 0.22) (type solid)) (layer "F.Fab"))`,
        `    (fp_line (start ${fmt(p)} ${fmt(body)}) (end ${fmt(p)} ${fmt(body + 1.1)}) (stroke (width 0.22) (type solid)) (layer "F.Fab"))`,
        `    (fp_line (start ${fmt(-body)} ${fmt(p)}) (end ${fmt(-body - 1.1)} ${fmt(p)}) (stroke (width 0.22) (type solid)) (layer "F.Fab"))`,
        `    (fp_line (start ${fmt(body)} ${fmt(p)}) (end ${fmt(body + 1.1)} ${fmt(p)}) (stroke (width 0.22) (type solid)) (layer "F.Fab"))`
      );
    }
  } else if (fp.typeKey === 'w5500.EthernetModule') {
    // HR911105A RJ45 MagJack shield + cavity + link/act LEDs + silkscreen
    out.push(
      `    (fp_rect (start ${fmt(-hw)} ${fmt(-hh)}) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.18) (type solid)) (fill solid) (layer "F.Fab"))`,
      `    (fp_rect (start ${fmt(-hw + 1.4)} ${fmt(-hh + 1.2)}) (end ${fmt(hw - 1.4)} ${fmt(hh - 4.4)}) (stroke (width 0.15) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_rect (start ${fmt(-hw + 1.6)} ${fmt(hh - 3.2)}) (end ${fmt(-hw + 4.8)} ${fmt(hh - 1.3)}) (stroke (width 0.12) (type solid)) (fill solid) (layer "Eco1.User"))`,
      `    (fp_rect (start ${fmt(hw - 4.8)} ${fmt(hh - 3.2)}) (end ${fmt(hw - 1.6)} ${fmt(hh - 1.3)}) (stroke (width 0.12) (type solid)) (fill solid) (layer "Eco2.User"))`
    );
  } else if (fp.typeKey === 'relay_4ch.QuadRelayModule') {
    // 4x SANYOU SRD-05VDC relays + blue screw terminals + PC817 optocouplers
    const slotH = (fp.hMm - 3) / 4;
    for (let k = 0; k < 4; k++) {
      const yTop = -hh + k * (slotH + 1);
      const yBot = yTop + slotH;
      const yMid = (yTop + yBot) / 2;
      out.push(
        // Terminal block on outer edge
        `    (fp_rect (start ${fmt(-hw)} ${fmt(yTop)}) (end ${fmt(-hw + 5.2)} ${fmt(yBot)}) (stroke (width 0.15) (type solid)) (fill solid) (layer "Eco1.User"))`,
        `    (fp_circle (center ${fmt(-hw + 2.6)} ${fmt(yMid - 2.3)}) (end ${fmt(-hw + 4.1)} ${fmt(yMid - 2.3)}) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`,
        `    (fp_circle (center ${fmt(-hw + 2.6)} ${fmt(yMid + 2.3)}) (end ${fmt(-hw + 4.1)} ${fmt(yMid + 2.3)}) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`,
        // Relay body
        `    (fp_rect (start ${fmt(-hw + 5.8)} ${fmt(yTop)}) (end ${fmt(hw - 4.2)} ${fmt(yBot)}) (stroke (width 0.18) (type solid)) (fill solid) (layer "F.Fab"))`,
        `    (fp_rect (start ${fmt(-hw + 5.8)} ${fmt(yTop)}) (end ${fmt(hw - 4.2)} ${fmt(yBot)}) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`,
        // PC817 optocoupler near logic edge
        `    (fp_rect (start ${fmt(hw - 3.6)} ${fmt(yMid - 2.4)}) (end ${fmt(hw - 0.6)} ${fmt(yMid + 2.4)}) (stroke (width 0.14) (type solid)) (fill solid) (layer "F.SilkS"))`
      );
    }
  } else if (fp.typeKey === 'max485.Transceiver') {
    // SOIC-8 IC + 3-pin 5.08mm green Phoenix screw terminal
    out.push(
      `    (fp_rect (start -2.8 -4.0) (end 1.8 -0.8) (stroke (width 0.15) (type solid)) (fill solid) (layer "F.Fab"))`,
      `    (fp_rect (start ${fmt(-hw)} 0.0) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.18) (type solid)) (fill solid) (layer "Eco1.User"))`,
      `    (fp_circle (center -5.08 1.8) (end -3.5 1.8) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_circle (center 0 1.8) (end 1.58 1.8) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_circle (center 5.08 1.8) (end 6.66 1.8) (stroke (width 0.14) (type solid)) (fill none) (layer "F.SilkS"))`
    );
  } else if (fp.typeKey === 'PowerSupply_24V_3V3') {
    // 24V screw terminal + buck inductor + AMS1117 SOT-223
    out.push(
      `    (fp_rect (start ${fmt(-hw)} ${fmt(-hh)}) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.16) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_rect (start -1.0 -5.2) (end ${fmt(hw - 0.5)} ${fmt(hh - 0.8)}) (stroke (width 0.15) (type solid)) (fill solid) (layer "Eco1.User"))`,
      `    (fp_circle (center 2.0 -1.8) (end 3.4 -1.8) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_circle (center 2.0 2.6) (end 3.4 2.6) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_rect (start -4.5 -5.8) (end -1.5 -1.4) (stroke (width 0.15) (type solid)) (fill solid) (layer "F.Fab"))`
    );
  } else if (fp.typeKey === 'crystal.HSE_8MHz') {
    // HC49-SD metal crystal can
    out.push(
      `    (fp_rect (start ${fmt(-hw)} ${fmt(-hh)}) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.16) (type solid)) (fill solid) (layer "F.Fab"))`,
      `    (fp_rect (start ${fmt(-hw + 0.5)} ${fmt(-hh + 0.4)}) (end ${fmt(hw - 0.5)} ${fmt(hh - 0.4)}) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))`
    );
  } else {
    // Standard IC / Header / Sensor package
    out.push(
      `    (fp_rect (start ${fmt(-hw)} ${fmt(-hh)}) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.16) (type solid)) (fill solid) (layer "F.Fab"))`,
      `    (fp_rect (start ${fmt(-hw)} ${fmt(-hh)}) (end ${fmt(hw)} ${fmt(hh)}) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))`,
      `    (fp_circle (center ${fmt(-hw + 1.0)} ${fmt(-hh + 1.0)}) (end ${fmt(-hw + 1.35)} ${fmt(-hh + 1.0)}) (stroke (width 0.12) (type solid)) (fill solid) (layer "F.SilkS"))`
    );
  }

  return out;
}

/**
 * Generates authentic, KiCad 10-compatible S-expression files directly from CompiledIR + PcbLayout.
 * Uses confirmed modern S-expression schema headers (20250114 / 20241229) with generator_version "10.0"
 * so both KiCad 10 `kicad-cli` and the browser parser (`shared/kicadSexpr.ts`) load them without future-format errors.
 */
export function generateKiCadArtifacts(compiled: CompiledIR, layout: PcbLayout): GeneratedArtifacts {
  const { board, nets, strippedHeaders, modules } = compiled;
  const slug = board.projectSlug || 'industrial_controller';
  const W = layout.boardWidthMm;
  const H = layout.boardHeightMm;

  // --- KiCad 10 Schematic (.kicad_sch) with real lib_symbols graphics, pins, wires, junctions, labels ---
  const libSymbolEntries: string[] = [];
  const emittedLibIds = new Set<string>();
  const placedSymbols: string[] = [];
  const schWires: string[] = [];
  const schJunctions: string[] = [];
  const schLabels: string[] = [];

  const cols = 3;
  const colW = 86;
  const rowH = 74;
  const pinLen = 5.08;
  const pinPitch = 5.08;

  modules.forEach((m, idx) => {
    const leftPorts = m.def.ports.filter((p) => p.side === 'left');
    const rightPorts = m.def.ports.filter((p) => p.side === 'right');
    const maxRows = Math.max(leftPorts.length, rightPorts.length, 3);
    const halfW = 15.24;
    const halfH = Math.max(12.7, ((maxRows - 1) * pinPitch) / 2 + 6.35);

    if (!emittedLibIds.has(m.def.kicadLibId)) {
      emittedLibIds.add(m.def.kicadLibId);
      const gfx = buildSchematicSymbolGraphics(m.def, halfW, halfH);
      const pinDefs: string[] = [];
      leftPorts.forEach((p, pi) => {
        const py = -((leftPorts.length - 1) * pinPitch) / 2 + pi * pinPitch;
        const eType = p.direction === 'pwr' ? 'power_in' : p.direction === 'out' ? 'output' : p.direction === 'bi' ? 'bidirectional' : 'input';
        const pnum = p.pinNumber ?? pi + 1;
        pinDefs.push(
          `      (pin ${eType} line (at ${fmt(-halfW - pinLen)} ${fmt(py)} 0) (length ${fmt(pinLen)}) (name "${p.id}" (effects (font (size 1.15 1.15)))) (number "${pnum}" (effects (font (size 1.0 1.0)))))`
        );
      });
      rightPorts.forEach((p, pi) => {
        const py = -((rightPorts.length - 1) * pinPitch) / 2 + pi * pinPitch;
        const eType = p.direction === 'pwr' ? 'power_out' : p.direction === 'out' ? 'output' : p.direction === 'bi' ? 'bidirectional' : 'input';
        const pnum = p.pinNumber ?? leftPorts.length + pi + 1;
        pinDefs.push(
          `      (pin ${eType} line (at ${fmt(halfW + pinLen)} ${fmt(py)} 180) (length ${fmt(pinLen)}) (name "${p.id}" (effects (font (size 1.15 1.15)))) (number "${pnum}" (effects (font (size 1.0 1.0)))))`
        );
      });

      libSymbolEntries.push(`    (symbol "${m.def.kicadLibId}"
      (property "Reference" "${m.dslName.toUpperCase()}" (at 0 ${fmt(-halfH - 2.5)} 0))
      (property "Value" "${m.def.kicadValue}" (at 0 ${fmt(halfH + 2.5)} 0))
      (property "Footprint" "${m.def.kicadFootprint}" (at 0 ${fmt(halfH + 5)} 0))
${gfx.join('\n')}
${pinDefs.join('\n')}
    )`);
    }

    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const sx = 48 + col * colW;
    const sy = 44 + row * rowH;
    const fpRef = layout.footprints.find((f) => f.id === m.id)?.refDes ?? m.dslName.toUpperCase();

    placedSymbols.push(`  (symbol (lib_id "${m.def.kicadLibId}") (at ${fmt(sx)} ${fmt(sy)} 0) (unit 1)
    (property "Reference" "${fpRef}" (at ${fmt(sx)} ${fmt(sy - halfH - 2.5)} 0))
    (property "Value" "${m.def.kicadValue}" (at ${fmt(sx)} ${fmt(sy + halfH + 2.8)} 0))
    (property "Footprint" "${m.def.kicadFootprint}" (at ${fmt(sx)} ${fmt(sy + halfH + 5.2)} 0))
  )`);

    // Emit real wires + global labels for every connected pin
    const wireStub = 6.35;
    leftPorts.forEach((p, pi) => {
      const py = -((leftPorts.length - 1) * pinPitch) / 2 + pi * pinPitch;
      const tipX = sx - halfW - pinLen;
      const tipY = sy + py;
      const net = nets.find((n) => n.nodes.some((nd) => nd.moduleId === m.id && nd.portId === p.id));
      if (net) {
        schWires.push(
          `  (wire (pts (xy ${fmt(tipX)} ${fmt(tipY)}) (xy ${fmt(tipX - wireStub)} ${fmt(tipY)})) (stroke (width 0) (type default)))`
        );
        schLabels.push(
          `  (global_label "${net.name}" (shape bidirectional) (at ${fmt(tipX - wireStub)} ${fmt(tipY)} 180) (effects (font (size 1.15 1.15))))`
        );
        if (net.bus === 'power' || net.bus === 'gnd') {
          schJunctions.push(`  (junction (at ${fmt(tipX)} ${fmt(tipY)}) (diameter 0))`);
        }
      }
    });

    rightPorts.forEach((p, pi) => {
      const py = -((rightPorts.length - 1) * pinPitch) / 2 + pi * pinPitch;
      const tipX = sx + halfW + pinLen;
      const tipY = sy + py;
      const net = nets.find((n) => n.nodes.some((nd) => nd.moduleId === m.id && nd.portId === p.id));
      if (net) {
        schWires.push(
          `  (wire (pts (xy ${fmt(tipX)} ${fmt(tipY)}) (xy ${fmt(tipX + wireStub)} ${fmt(tipY)})) (stroke (width 0) (type default)))`
        );
        schLabels.push(
          `  (global_label "${net.name}" (shape bidirectional) (at ${fmt(tipX + wireStub)} ${fmt(tipY)} 0) (effects (font (size 1.15 1.15))))`
        );
        if (net.bus === 'power' || net.bus === 'gnd') {
          schJunctions.push(`  (junction (at ${fmt(tipX)} ${fmt(tipY)}) (diameter 0))`);
        }
      }
    });
  });

  // Ensure any valid pinEndOffset usage stays accurate if extended
  void pinEndOffset;

  const schContent = `(kicad_sch (version 20250114) (generator "pcb-creator-studio-ir") (generator_version "10.0")
  (uuid "8a12d9e0-4c0b-4f19-a6d2-10f0a4b88d01")
  (paper "A4")
  (title_block
    (title "${board.className} — Monolithic Schematic")
    (date "${new Date().toISOString().slice(0, 10)}")
    (rev "1.0")
    (comment 1 "Compiled from declarative ${slug}.py via real IR compiler (target: KiCad 10)")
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

  // --- KiCad 10 PCB (.kicad_pcb) with rich footprints, silkscreen, real drill pads, copper tracks, vias, zones ---
  const netIndex = new Map<string, number>();
  const netLines: string[] = ['  (net 0 "")'];
  nets.forEach((n, idx) => {
    const id = idx + 1;
    netIndex.set(n.name, id);
    netLines.push(`  (net ${id} "${n.name}")`);
  });

  const footprintBlocks = layout.footprints
    .map((fp) => {
      const cx = fp.xMm + fp.wMm / 2;
      const cy = fp.yMm + fp.hMm / 2;
      const gfxLines = buildFootprintGraphics(fp);
      const padLines = fp.pads
        .map((p) => {
          const nid = p.netName ? netIndex.get(p.netName) ?? 0 : 0;
          const rx = fmt(p.xMm - cx);
          const ry = fmt(p.yMm - cy);
          if (p.shape === 'circle') {
            const drill = fmt(Math.max(0.6, Math.min(1.2, p.wMm * 0.55)));
            return `    (pad "${p.padNumber}" thru_hole circle (at ${rx} ${ry}) (size ${fmt(p.wMm)} ${fmt(p.hMm)}) (drill ${drill}) (layers "*.Cu" "*.Mask") (net ${nid} "${p.netName}"))`;
          }
          return `    (pad "${p.padNumber}" smd rect (at ${rx} ${ry}) (size ${fmt(p.wMm)} ${fmt(p.hMm)}) (layers "F.Cu" "F.Paste" "F.Mask") (net ${nid} "${p.netName}"))`;
        })
        .join('\n');
      return `  (footprint "${fp.kicadFootprint}" (layer "F.Cu") (at ${fmt(cx)} ${fmt(cy)})
    (property "Reference" "${fp.refDes}" (at 0 ${fmt(-fp.hMm / 2 - 1.5)}) (layer "F.SilkS"))
    (property "Value" "${fp.value}" (at 0 ${fmt(fp.hMm / 2 + 1.8)}) (layer "F.Fab"))
${gfxLines.join('\n')}
${padLines}
  )`;
    })
    .join('\n');

  const slotLines = layout.isolationSlots
    .map(
      (s) =>
        `  (gr_rect (start ${fmt(s.xMm)} ${fmt(s.yMm)}) (end ${fmt(s.xMm + s.wMm)} ${fmt(s.yMm + s.hMm)}) (stroke (width 0.15) (type default)) (layer "Edge.Cuts"))`
    )
    .join('\n');

  const mountingHolesBlock = board.mountingHoles
    ? [
        [4, 4],
        [W - 4, 4],
        [4, H - 4],
        [W - 4, H - 4],
      ]
        .map(
          ([hx, hy], idx) => `  (footprint "MountingHole:MountingHole_3.2mm_M3" (layer "F.Cu") (at ${fmt(hx)} ${fmt(hy)})
    (property "Reference" "H${idx + 1}" (at 0 -3.2) (layer "F.SilkS"))
    (property "Value" "M3" (at 0 3.2) (layer "F.Fab"))
    (fp_circle (center 0 0) (end 2.9 0) (stroke (width 0.15) (type solid)) (fill none) (layer "F.CrtYd"))
    (pad "1" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask"))
  )`
        )
        .join('\n')
    : '  ;; Mounting holes disabled';

  const segmentLines: string[] = [];
  for (const tr of layout.routedTracks) {
    const nid = netIndex.get(tr.netName) ?? 0;
    for (let i = 1; i < tr.points.length; i++) {
      const p0 = tr.points[i - 1];
      const p1 = tr.points[i];
      if (Math.abs(p0.x - p1.x) < 0.01 && Math.abs(p0.y - p1.y) < 0.01) continue;
      segmentLines.push(
        `  (segment (start ${fmt(p0.x)} ${fmt(p0.y)}) (end ${fmt(p1.x)} ${fmt(p1.y)}) (width ${fmt(tr.widthMm)}) (layer "${tr.layer}") (net ${nid})${tr.locked ? ' (locked)' : ''})`
      );
    }
  }

  const viaLines = layout.vias
    .map((v) => {
      const nid = netIndex.get(v.netName) ?? 0;
      return `  (via (at ${fmt(v.xMm)} ${fmt(v.yMm)}) (size ${fmt(v.diameterMm)}) (drill ${fmt(v.drillMm)}) (layers "F.Cu" "B.Cu") (net ${nid}))`;
    })
    .join('\n');

  const gndNetId = netIndex.get('GND') ?? 0;
  const pourStartX = layout.isolationSlots.length > 0 ? layout.isolationSlots[0].xMm + layout.isolationSlots[0].wMm + 1 : 1;

  const pcbContent = `(kicad_pcb (version 20241229) (generator "pcb-creator-studio-ir") (generator_version "10.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
${board.layers === 4 ? '    (1 "In1.Cu" signal "GND")\n    (2 "In2.Cu" signal "PWR")\n' : ''}    (31 "B.Cu" signal)
    (36 "B.SilkS" user "B.Silkscreen")
    (37 "F.SilkS" user "F.Silkscreen")
    (44 "Edge.Cuts" user)
    (47 "F.CrtYd" user "F.Courtyard")
    (49 "F.Fab" user)
  )
${netLines.join('\n')}

  ;; Board Outline (${W}mm x ${H}mm)
  (gr_rect (start 0 0) (end ${W} ${H}) (stroke (width 0.15) (type default)) (layer "Edge.Cuts"))
${slotLines}

  ;; M3 Mounting Holes (corners=${board.mountingHoles})
${mountingHolesBlock}

${footprintBlocks}

  ;; Routed Copper Segments (${segmentLines.length} segments, ${layout.metrics.totalTrackLengthMm}mm total)
${segmentLines.join('\n')}

  ;; Layer Transition Vias
${viaLines}

  ;; Ground Copper Pour Zone
${
  board.gndPour && gndNetId > 0
    ? `  (zone (net ${gndNetId}) (net_name "GND") (layer "B.Cu")
    (polygon (pts (xy ${fmt(pourStartX)} 1.5) (xy ${W - 1.5} 1.5) (xy ${W - 1.5} ${H - 1.5}) (xy ${fmt(pourStartX)} ${H - 1.5})))
  )`
    : '  ;; GND pour disabled'
}
)
`;

  // --- KiCad Custom Design Rules (.kicad_dru) ---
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
      board,
      strippedHeaders,
      modules: modules.map((m) => ({
        dslName: m.dslName,
        typeKey: m.typeKey,
        footprint: m.def.kicadFootprint,
        value: m.def.kicadValue,
        tags: m.tags,
        edgePosition: m.edgePosition,
        isolationGapMm: m.isolationGapMm,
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
Local KiCad 10 & atopile CLI Build Runner for ${slug}
Supports Linux, macOS, and Windows (Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe).
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"
BUILD.mkdir(exist_ok=True)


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


def run_if_present(executable: str | None, args: list[str], label: str) -> None:
    if not executable:
        print(f"[SKIP] {label}: executable not found (set KICAD_CLI_PATH or install KiCad 10).")
        return
    print(f"[RUN]  {label}: {executable} {' '.join(args)}")
    subprocess.run([executable, *args], check=True)


def main() -> None:
    atopile_bin = shutil.which("atopile")
    kicad_bin = find_kicad_cli()
    if kicad_bin:
        ver = subprocess.run([kicad_bin, "--version"], capture_output=True, text=True, check=False).stdout.strip()
        print(f"[INFO] Using kicad-cli {ver} ({kicad_bin})")
    run_if_present(atopile_bin, ["build", str(ROOT / "${slug}.py")], "atopile DSL compile")
    run_if_present(kicad_bin, ["sch", "erc", "--format", "json", "--output", str(BUILD / "kicad_erc.json"), str(BUILD / "${slug}.kicad_sch")], "KiCad 10 ERC")
    run_if_present(kicad_bin, ["pcb", "drc", "--format", "json", "--output", str(BUILD / "kicad_drc.json"), str(BUILD / "${slug}.kicad_pcb")], "KiCad 10 DRC")
    run_if_present(kicad_bin, ["pcb", "export", "svg", "--layers", "F.Cu,B.Cu,F.SilkS,Edge.Cuts", "--output", str(BUILD / "svg" / "${slug}_pcb.svg"), str(BUILD / "${slug}.kicad_pcb")], "KiCad 10 PCB SVG")
    run_if_present(kicad_bin, ["sch", "export", "svg", "--output", str(BUILD / "svg"), str(BUILD / "${slug}.kicad_sch")], "KiCad 10 Sch SVG")
    run_if_present(kicad_bin, ["pcb", "export", "gerbers", "--output", str(BUILD / "gerbers"), str(BUILD / "${slug}.kicad_pcb")], "Gerber Export")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.returncode)
`;

  return { schContent, pcbContent, druContent, netlistJson, drcReportJson, buildPipelinePy };
}
