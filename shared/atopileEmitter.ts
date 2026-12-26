/**
 * Deterministic 1:1 atopile (^0.16.0) project emitter & validator.
 *
 * Strictly follows real atopile DSL grammar:
 *   - `import ClassName from "modules/file.ato"` (correct import-from order!)
 *   - Self-contained `modules/interfaces.ato` defining `ElectricPower`, `SPI`,
 *     `I2C`, `UART`, `CAN`, `SWD` so every module uses typed atopile interfaces
 *   - Real `assert <param> within <value>` constraints on passives, crystals,
 *     and supply voltage rails
 *   - Top-level `component` definitions with `package`, `mpn`, `footprint`,
 *     and verified KiCad pin bindings (STM32F103, W5500, MAX485E, BME280, AMS1117)
 *   - Never fabricates pad numbers for pinNames-only MagJack footprints.
 */

import { MODULE_CIRCUITS, type SupportPartSpec } from './moduleCircuits.ts';
import type { AtopileBuildIssue, AtopileFileEntry, CompiledIR } from './types.ts';

export const ATOPILE_REQUIRED_SPEC = '>=0.12.0';

const ATO_KEYWORDS = new Set([
  'module',
  'component',
  'interface',
  'signal',
  'pin',
  'new',
  'import',
  'from',
  'assert',
  'trait',
  'is',
  'for',
  'in',
  'within',
  'pass',
  'to',
  'true',
  'false',
  'True',
  'False',
  'None',
  'class',
  'def',
  'return',
  'if',
  'else',
  'elif',
  'and',
  'or',
  'not',
]);

/**
 * Verified IC pin maps matching official KiCad library symbols used in this studio.
 * Keeps `modules/*.ato` pin bindings electrically accurate without inventing pins.
 */
const VERIFIED_IC_SIGNAL_PINS: Record<string, Array<{ pin: string; net: string; note: string }>> = {
  'w5500.EthernetModule': [
    { pin: '32', net: 'SPI1_NSS', note: 'SCSn' },
    { pin: '33', net: 'SPI1_SCK', note: 'SCLK' },
    { pin: '34', net: 'SPI1_MISO', note: 'MISO' },
    { pin: '35', net: 'SPI1_MOSI', note: 'MOSI' },
    { pin: '36', net: 'W5500_INT', note: 'INTn' },
  ],
  'max485.Transceiver': [
    { pin: '1', net: 'USART2_RX', note: 'RO' },
    { pin: '4', net: 'USART2_TX', note: 'DI' },
  ],
  'bme280.EnvSensor': [
    { pin: '3', net: 'I2C1_SDA', note: 'SDI/SDA' },
    { pin: '4', net: 'I2C1_SCL', note: 'SCK/SCL' },
  ],
  'tja1050.CanTransceiver': [
    { pin: '1', net: 'CAN_TX', note: 'TXD' },
    { pin: '4', net: 'CAN_RX', note: 'RXD' },
  ],
};

/**
 * Extracts compact atopile package code (e.g. "0603", "0805", "LQFP-48", "SOIC-8").
 */
export function inferPackageCode(kicadFootprint: string): string {
  const fp = String(kicadFootprint || '');
  if (fp.includes('_0402_')) return '0402';
  if (fp.includes('_0603_')) return '0603';
  if (fp.includes('_0805_')) return '0805';
  if (fp.includes('_1206_')) return '1206';
  if (fp.includes('LQFP-48')) return 'LQFP-48';
  if (fp.includes('SOIC-8')) return 'SOIC-8';
  if (fp.includes('SOT-223-3')) return 'SOT-223-3';
  if (fp.includes('D_SMA')) return 'SMA';
  if (fp.includes('LGA-8')) return 'LGA-8';
  if (fp.includes('HC49-SD')) return 'HC49-SD';
  if (fp.includes('PinHeader_1x04')) return 'HDR-1x4';
  if (fp.includes('HR911105A')) return 'RJ45-HR911105A';
  if (fp.includes('RJMG1BD3B8K1ANR')) return 'RJ45-MagJack';
  if (fp.includes('MKDS-1,5-3')) return 'TB-1x3-5.08';
  if (fp.includes('MKDS-1,5-2')) return 'TB-1x2-5.08';
  return fp.split(':').pop() || 'custom';
}

export function toAtoIdentifier(raw: string, fallback = 'item'): string {
  let clean = String(raw || '')
    .trim()
    .replace(/\+/g, 'p')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!clean) clean = fallback;
  if (/^[0-9]/.test(clean)) clean = `n_${clean}`;
  if (ATO_KEYWORDS.has(clean)) clean = `${clean}_sig`;
  return clean;
}

export function toAtoSignalName(netName: string): string {
  const raw = String(netName || '').trim();
  if (!raw) return 'nc_sig';
  if (raw === 'VDD_3V3' || raw === '3V3' || raw === '+3V3') return 'vdd_3v3';
  if (raw === '+5V' || raw === '5V' || raw === 'VCC_5V') return 'vcc_5v';
  if (raw === 'VIN_5V') return 'vin_5v';
  if (raw === 'VIN_RAW') return 'vin_raw';
  if (raw === 'GND' || raw === 'VSS') return 'gnd';
  return toAtoIdentifier(raw.toLowerCase(), 'sig');
}

export function toAtoClassName(raw: string, fallback = 'MainBoard'): string {
  const parts = String(raw || '')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  let pascal = parts
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  if (/^[0-9]/.test(pascal)) pascal = `Mod${pascal}`;
  if (ATO_KEYWORDS.has(pascal)) pascal = `${pascal}Module`;
  return pascal;
}

export function typeKeyToModuleFilename(typeKey: string): string {
  const base = toAtoIdentifier(typeKey.toLowerCase().replace(/\./g, '_'), 'custom_module');
  return `modules/${base}.ato`;
}

export function typeKeyToClassName(typeKey: string): string {
  const seg = typeKey.includes('.') ? typeKey.split('.').pop() || typeKey : typeKey;
  return toAtoClassName(seg, 'HardwareModule');
}

function escapeAtoString(value: string): string {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/**
 * Emits typed parameter + `assert ... within ...` constraint lines matching
 * real atopile ^0.16.0 solver grammar.
 */
export function parsePartConstraintLines(part: SupportPartSpec): string[] {
  const raw = String(part.value || '').trim();
  if (!raw) return [];

  if (part.refPrefix === 'R') {
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*(k|K|M|R|ohm|Ω)?(?:\s*(\d+(?:\.\d+)?%))?$/i);
    if (m) {
      const num = m[1];
      const unitRaw = (m[2] || '').toLowerCase();
      const tol = m[3] || (raw.includes('1%') ? '1%' : '5%');
      const unit = unitRaw === 'k' ? 'kohm' : unitRaw === 'm' ? 'Mohm' : 'ohm';
      return [
        'resistance: ohm',
        `assert resistance within ${num}${unit} +/- ${tol}`,
      ];
    }
    return [`# value: ${escapeAtoString(raw)}`];
  }

  if (part.refPrefix === 'C') {
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*(p|n|u|µ|m)?F(?:\s*(\d+(?:\.\d+)?%))?$/i);
    if (m) {
      const num = m[1];
      const prefixRaw = (m[2] || '').toLowerCase();
      const prefix = prefixRaw === 'µ' ? 'u' : prefixRaw;
      const defaultTol = prefix === 'p' ? '5%' : prefix === 'n' ? '10%' : '20%';
      const tol = m[3] || defaultTol;
      return [
        'capacitance: F',
        `assert capacitance within ${num}${prefix}F +/- ${tol}`,
      ];
    }
    return [`# value: ${escapeAtoString(raw)}`];
  }

  if (part.refPrefix === 'Y') {
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*(k|M|G)?Hz$/i);
    if (m) {
      const num = m[1];
      const prefixRaw = m[2] || '';
      const prefix = prefixRaw.toLowerCase() === 'k' ? 'k' : prefixRaw.toUpperCase();
      return [
        'frequency: Hz',
        `assert frequency within ${num}${prefix}Hz +/- 50ppm`,
      ];
    }
    return [`# value: ${escapeAtoString(raw)}`];
  }

  return [`mpn = "${escapeAtoString(raw)}"`];
}

function emitInterfacesFile(): AtopileFileEntry {
  const content = [
    '# Shared hardware interfaces for modular atopile (^0.16.0) interconnect',
    '# Self-contained definitions — compatible with local `ato build` without external registry.',
    '# Replace with `import ElectricPower, SPI, I2C, UART from "atopile/..."` once installed via `ato add`.',
    '',
    'interface ElectricPower:',
    '    signal hv',
    '    signal lv',
    '    voltage: V',
    '',
    'interface SPI:',
    '    signal sclk',
    '    signal miso',
    '    signal mosi',
    '    signal cs',
    '',
    'interface I2C:',
    '    signal scl',
    '    signal sda',
    '    frequency: Hz',
    '',
    'interface UART:',
    '    signal tx',
    '    signal rx',
    '',
    'interface CAN:',
    '    signal tx',
    '    signal rx',
    '',
    'interface SWD:',
    '    signal swdio',
    '    signal swclk',
    '',
  ].join('\n');

  return {
    path: 'modules/interfaces.ato',
    kind: 'module',
    content,
  };
}

function collectModulePortBindings(
  compiled: CompiledIR,
  typeKey: string
): {
  exposedSignals: Set<string>;
  mainIcPinWires: Array<{ pin: string; signal: string; comment?: string }>;
  usedInterfaces: Set<'ElectricPower' | 'SPI' | 'I2C' | 'UART' | 'CAN' | 'SWD'>;
  has3v3: boolean;
  has5v: boolean;
} {
  const sampleMod = compiled.modules.find((m) => m.typeKey === typeKey);
  const exposedSignals = new Set<string>();
  const pinWireMap = new Map<string, { pin: string; signal: string; comment?: string }>();
  const usedInterfaces = new Set<'ElectricPower' | 'SPI' | 'I2C' | 'UART' | 'CAN' | 'SWD'>(['ElectricPower']);

  const circuit = MODULE_CIRCUITS[typeKey];
  if (circuit) {
    for (const extra of circuit.extraIcPinNets) {
      const sig = toAtoSignalName(extra.net);
      exposedSignals.add(sig);
      for (const pn of extra.pinNumbers ?? []) {
        if (/^[A-Za-z0-9_]+$/.test(pn)) {
          pinWireMap.set(pn, {
            pin: pn,
            signal: sig,
            comment: extra.pinNames?.[0] ? `${extra.pinNames[0]} -> ${extra.net}` : undefined,
          });
        }
      }
    }
    for (const sp of circuit.supportParts) {
      for (const b of sp.pinNets) {
        exposedSignals.add(toAtoSignalName(b.net));
      }
    }
  }

  // Verified IC bus pins from official KiCad symbol mappings
  const verifiedPins = VERIFIED_IC_SIGNAL_PINS[typeKey];
  if (verifiedPins) {
    for (const vp of verifiedPins) {
      const sig = toAtoSignalName(vp.net);
      exposedSignals.add(sig);
      pinWireMap.set(vp.pin, {
        pin: vp.pin,
        signal: sig,
        comment: `${vp.note} -> ${vp.net}`,
      });
    }
  }

  if (sampleMod) {
    for (const port of sampleMod.def.ports) {
      if (port.bus === 'spi') usedInterfaces.add('SPI');
      if (port.bus === 'i2c') usedInterfaces.add('I2C');
      if (port.bus === 'uart') usedInterfaces.add('UART');
      if (port.bus === 'can') usedInterfaces.add('CAN');
      if (port.bus === 'swd') usedInterfaces.add('SWD');

      const isPowerOrGnd = port.bus === 'power' || port.bus === 'gnd';
      const isUsedInConn = compiled.connections.some(
        (c) =>
          (c.fromModule === sampleMod.id && c.fromPort === port.id) ||
          (c.toModule === sampleMod.id && c.toPort === port.id)
      );
      if (isPowerOrGnd || isUsedInConn) {
        const sigName = isPowerOrGnd
          ? toAtoSignalName(port.netAlias || port.id)
          : toAtoSignalName(port.id);
        exposedSignals.add(sigName);

        if (port.pinNumber !== undefined) {
          const pn = String(port.pinNumber);
          if (!pinWireMap.has(pn)) {
            pinWireMap.set(pn, {
              pin: pn,
              signal: sigName,
              comment: port.mcuPin ? `${port.mcuPin} (${port.label})` : port.label,
            });
          }
        }
      }
    }
  }

  exposedSignals.add('gnd');
  const has3v3 = exposedSignals.has('vdd_3v3');
  const has5v = exposedSignals.has('vcc_5v');

  const mainIcPinWires = [...pinWireMap.values()].sort((a, b) => {
    const na = Number(a.pin);
    const nb = Number(b.pin);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.pin.localeCompare(b.pin);
  });

  return { exposedSignals, mainIcPinWires, usedInterfaces, has3v3, has5v };
}

function emitModuleAtoFile(compiled: CompiledIR, typeKey: string): AtopileFileEntry {
  const sampleMod = compiled.modules.find((m) => m.typeKey === typeKey)!;
  const def = sampleMod.def;
  const circuit = MODULE_CIRCUITS[typeKey];
  const className = typeKeyToClassName(typeKey);
  const relPath = typeKeyToModuleFilename(typeKey);
  const mainCompName = toAtoIdentifier(
    def.category === 'core' ? 'mcu' : def.category === 'debug' ? 'header' : 'ic',
    'ic'
  );

  const { exposedSignals, mainIcPinWires, usedInterfaces, has3v3, has5v } =
    collectModulePortBindings(compiled, typeKey);
  const sortedSignals = [...exposedSignals].sort((a, b) => a.localeCompare(b));
  const ifacesSorted = [...usedInterfaces];

  const lines: string[] = [];
  lines.push(`# Auto-generated 1:1 atopile module for ${typeKey}`);
  lines.push(`# Title: ${circuit?.frameTitle ?? def.title}`);
  if (circuit?.frameSubtitle) lines.push(`# Spec:  ${circuit.frameSubtitle}`);
  if (circuit?.engineeringNote) lines.push(`# NOTE:  ${circuit.engineeringNote}`);
  lines.push(`# Requires atopile ${ATOPILE_REQUIRED_SPEC}`);
  lines.push('');
  // Correct atopile import syntax: `import Symbol from "path"`
  lines.push(`import ${ifacesSorted.join(', ')} from "interfaces.ato"`);
  lines.push('');

  const mainCompClass = toAtoClassName(def.kicadValue, 'MainIC');
  const usedCompClasses = new Set<string>([mainCompClass]);

  // Top-level component blocks with package / mpn / footprint / solver assertions
  lines.push(`component ${mainCompClass}:`);
  lines.push(`    footprint = "${escapeAtoString(def.kicadFootprint)}"`);
  lines.push(`    package = "${inferPackageCode(def.kicadFootprint)}"`);
  lines.push(`    mpn = "${escapeAtoString(def.kicadValue)}"`);
  lines.push(`    # KiCad symbol: ${def.kicadLibId}`);
  lines.push('');

  const emittedInstances: string[] = [];
  const emittedWires: string[] = [];

  if (circuit && circuit.supportParts.length > 0) {
    const usedNames = new Set<string>([
      mainCompName,
      'power_3v3',
      'power_5v',
      'spi',
      'i2c',
      'uart',
      'can',
      'swd',
      ...sortedSignals,
    ]);

    for (const part of circuit.supportParts) {
      let instName = toAtoIdentifier(part.key, part.refPrefix.toLowerCase());
      let suffix = 2;
      while (usedNames.has(instName)) {
        instName = `${toAtoIdentifier(part.key, 'p')}_${suffix++}`;
      }
      usedNames.add(instName);

      const compClass = toAtoClassName(
        `${part.refPrefix}_${part.value.replace(/[^A-Za-z0-9]/g, '_')}`,
        `Part_${part.refPrefix}`
      );
      const uniqueClass = usedCompClasses.has(compClass)
        ? `${compClass}_${toAtoClassName(part.key, 'Sub')}`
        : compClass;

      if (!usedCompClasses.has(uniqueClass)) {
        usedCompClasses.add(uniqueClass);
        const constraintLines = parsePartConstraintLines(part);
        lines.push(`component ${uniqueClass}:`);
        lines.push(`    footprint = "${escapeAtoString(part.kicadFootprint)}"`);
        lines.push(`    package = "${inferPackageCode(part.kicadFootprint)}"`);
        for (const cl of constraintLines) {
          lines.push(`    ${cl}`);
        }
        lines.push(`    # KiCad symbol: ${part.kicadLibId}${part.note ? ` · ${part.note}` : ''}`);
        lines.push('');
      }

      emittedInstances.push(
        `    ${instName} = new ${uniqueClass}  # ${part.group} (${part.value})`
      );

      for (const b of part.pinNets) {
        const sig = toAtoSignalName(b.net);
        if (b.pin && /^[A-Za-z0-9_]+$/.test(b.pin)) {
          emittedWires.push(`    ${instName}.pin ${b.pin} ~ ${sig}`);
        } else if (b.pinNames && b.pinNames.length > 0) {
          emittedWires.push(
            `    # Verify pad number for ${instName} [${b.pinNames.join('/')}] -> ${sig}`
          );
        }
      }
    }
  }

  lines.push(`module ${className}:`);
  // Typed power interfaces with real voltage assertions
  if (has3v3) {
    lines.push('    power_3v3 = new ElectricPower');
    lines.push('    assert power_3v3.voltage within 3.3V +/- 5%');
  }
  if (has5v) {
    lines.push('    power_5v = new ElectricPower');
    lines.push('    assert power_5v.voltage within 5.0V +/- 5%');
  }
  if (typeKey === 'max485.Transceiver') {
    lines.push('    # WARNING: MAX485E datasheet specifies 4.75V-5.25V VCC; use MAX3485 for 3.3V logic');
  }
  if (typeKey === 'PowerSupply_24V_3V3') {
    lines.push('    vin_supply = new ElectricPower');
    lines.push('    assert vin_supply.voltage within 4.8V to 12.0V');
  }

  lines.push('');
  lines.push('    # External & internal module signals');
  for (const sig of sortedSignals) {
    lines.push(`    signal ${sig}`);
  }
  lines.push('');

  // Alias typed power interface pins to rail signals
  if (has3v3) {
    lines.push('    power_3v3.hv ~ vdd_3v3');
    lines.push('    power_3v3.lv ~ gnd');
  }
  if (has5v) {
    lines.push('    power_5v.hv ~ vcc_5v');
    lines.push('    power_5v.lv ~ gnd');
  }

  // Expose typed bus interfaces mapped to verified pins/signals
  if (typeKey === 'stm32f103.BluePillCore') {
    lines.push('    spi = new SPI');
    lines.push('    spi.sclk ~ spi1_sck');
    lines.push('    spi.miso ~ spi1_miso');
    lines.push('    spi.mosi ~ spi1_mosi');
    lines.push('    spi.cs ~ spi1_nss');
    lines.push('    uart = new UART');
    lines.push('    uart.tx ~ usart2_tx');
    lines.push('    uart.rx ~ usart2_rx');
    lines.push('    i2c = new I2C');
    lines.push('    i2c.scl ~ i2c1_scl');
    lines.push('    i2c.sda ~ i2c1_sda');
    lines.push('    assert i2c.frequency <= 400kHz');
    lines.push('    swd = new SWD');
    lines.push('    swd.swdio ~ swdio');
    lines.push('    swd.swclk ~ swclk');
  } else if (typeKey === 'w5500.EthernetModule') {
    lines.push('    spi = new SPI');
    lines.push('    spi.sclk ~ spi1_sck');
    lines.push('    spi.miso ~ spi1_miso');
    lines.push('    spi.mosi ~ spi1_mosi');
    lines.push('    spi.cs ~ spi1_nss');
  } else if (typeKey === 'max485.Transceiver') {
    lines.push('    uart = new UART');
    lines.push('    uart.rx ~ usart2_rx');
    lines.push('    uart.tx ~ usart2_tx');
  } else if (typeKey === 'bme280.EnvSensor') {
    lines.push('    i2c = new I2C');
    lines.push('    i2c.scl ~ i2c1_scl');
    lines.push('    i2c.sda ~ i2c1_sda');
    lines.push('    assert i2c.frequency <= 400kHz');
  } else if (typeKey === 'tja1050.CanTransceiver') {
    lines.push('    can = new CAN');
    lines.push('    can.tx ~ can_tx');
    lines.push('    can.rx ~ can_rx');
  }
  lines.push('');

  // Primary IC instance & pin connections
  lines.push(`    # Primary component (${def.kicadLibId})`);
  lines.push(`    ${mainCompName} = new ${mainCompClass}`);
  lines.push('');

  if (mainIcPinWires.length > 0) {
    lines.push('    # Main IC verified pin connections');
    for (const w of mainIcPinWires) {
      const cmt = w.comment ? `  # ${w.comment}` : '';
      lines.push(`    ${mainCompName}.pin ${w.pin} ~ ${w.signal}${cmt}`);
    }
    lines.push('');
  }

  if (emittedInstances.length > 0) {
    lines.push(`    # Supporting electronic module parts (${emittedInstances.length} components)`);
    lines.push(...emittedInstances);
    lines.push('');
    lines.push('    # Sub-circuit net wiring');
    lines.push(...emittedWires);
    lines.push('');
  }

  return {
    path: relPath,
    kind: 'module',
    content: lines.join('\n').trimEnd() + '\n',
  };
}

function emitMainAtoFile(compiled: CompiledIR, boardClassName: string): AtopileFileEntry {
  const lines: string[] = [];
  const uniqueTypeKeys = [...new Set(compiled.modules.map((m) => m.typeKey))];

  lines.push(`# Auto-generated 1:1 atopile top-level design for "${compiled.board.projectSlug}"`);
  lines.push(`# Target MCU:    ${compiled.board.targetMcu}`);
  lines.push(`# Board Outline: ${compiled.board.widthMm}mm x ${compiled.board.heightMm}mm (${compiled.board.layers}-layer)`);
  lines.push(`# Track Widths:  signal=${compiled.board.signalTrackMm}mm, power=${compiled.board.powerTrackMm}mm, GND pour=${compiled.board.gndPour}`);
  lines.push(`# Constraints:   HSE max=${compiled.board.hseMaxDistanceMm}mm, isolation=${compiled.board.isolationGapMm}mm, RJ45 edge=${compiled.board.rj45Edge}, RS485 edge=${compiled.board.rs485Edge}`);
  lines.push('');

  // Correct atopile import syntax: `import Class from "path"`
  lines.push('import ElectricPower from "modules/interfaces.ato"');
  for (const tk of uniqueTypeKeys) {
    lines.push(`import ${typeKeyToClassName(tk)} from "${typeKeyToModuleFilename(tk)}"`);
  }
  lines.push('');

  lines.push(`module ${boardClassName}:`);

  if (compiled.modules.length === 0) {
    lines.push('    # Add modules in Block Design or ask the AI Hardware Agent to populate this board.');
    lines.push('    pass');
    return { path: 'main.ato', kind: 'main', content: lines.join('\n') + '\n' };
  }

  // Board-level power rails with voltage assertions
  lines.push('    # Board power domains & solver assertions');
  lines.push('    rail_3v3 = new ElectricPower');
  lines.push('    assert rail_3v3.voltage within 3.3V +/- 5%');
  lines.push('    rail_5v = new ElectricPower');
  lines.push('    assert rail_5v.voltage within 5.0V +/- 5%');
  lines.push('');

  // Instantiate every placed module 1:1
  const instNameById = new Map<string, string>();
  const usedInstNames = new Set<string>(['rail_3v3', 'rail_5v']);

  lines.push('    # Electronic module instances');
  for (const mod of compiled.modules) {
    let inst = toAtoIdentifier(mod.dslName, 'mod');
    let suffix = 2;
    while (usedInstNames.has(inst)) {
      inst = `${toAtoIdentifier(mod.dslName, 'mod')}_${suffix++}`;
    }
    usedInstNames.add(inst);
    instNameById.set(mod.id, inst);

    const cls = typeKeyToClassName(mod.typeKey);
    const metaBits = [
      mod.edgePosition ? `edge=${mod.edgePosition}` : '',
      mod.isolationGapMm !== undefined ? `isolation=${mod.isolationGapMm}mm` : '',
      mod.tags.length > 0 ? `tags=[${mod.tags.join(',')}]` : '',
    ].filter(Boolean);
    lines.push(
      `    ${inst} = new ${cls}${metaBits.length > 0 ? `  # ${metaBits.join(' · ')}` : ''}`
    );
  }
  lines.push('');

  // Power rail distribution via typed ElectricPower interfaces
  lines.push('    # Power rail distribution');
  for (const mod of compiled.modules) {
    const inst = instNameById.get(mod.id);
    if (!inst) continue;
    const { has3v3, has5v } = collectModulePortBindings(compiled, mod.typeKey);
    if (has3v3) lines.push(`    ${inst}.power_3v3 ~ rail_3v3`);
    if (has5v) lines.push(`    ${inst}.power_5v ~ rail_5v`);
  }
  lines.push('');

  // High-level typed bus interconnect wiring (deduplicated)
  const busWired = new Set<string>();
  const busLines: string[] = [];
  const mcuMod = compiled.modules.find((m) => m.typeKey === 'stm32f103.BluePillCore');
  const mcuInst = mcuMod ? instNameById.get(mcuMod.id) : undefined;

  if (mcuInst) {
    for (const mod of compiled.modules) {
      if (mod.id === mcuMod?.id) continue;
      const inst = instNameById.get(mod.id);
      if (!inst) continue;
      const hasConn = (bus: string) =>
        compiled.connections.some(
          (c) =>
            c.bus === bus &&
            ((c.fromModule === mod.id && c.toModule === mcuMod?.id) ||
              (c.toModule === mod.id && c.fromModule === mcuMod?.id))
        );

      if (mod.typeKey === 'w5500.EthernetModule' && hasConn('spi')) {
        const key = `${mcuInst}.spi~${inst}.spi`;
        if (!busWired.has(key)) {
          busWired.add(key);
          busLines.push(`    ${mcuInst}.spi ~ ${inst}.spi  # HIGH_SPEED_SPI`);
        }
      } else if (mod.typeKey === 'max485.Transceiver' && hasConn('uart')) {
        const key = `${mcuInst}.uart~${inst}.uart`;
        if (!busWired.has(key)) {
          busWired.add(key);
          busLines.push(`    ${mcuInst}.uart ~ ${inst}.uart  # UART_RS485`);
        }
      } else if (mod.typeKey === 'bme280.EnvSensor' && hasConn('i2c')) {
        const key = `${mcuInst}.i2c~${inst}.i2c`;
        if (!busWired.has(key)) {
          busWired.add(key);
          busLines.push(`    ${mcuInst}.i2c ~ ${inst}.i2c  # I2C_BUS`);
        }
      } else if (mod.typeKey === 'tja1050.CanTransceiver' && hasConn('can')) {
        const key = `${mcuInst}.can~${inst}.can`;
        if (!busWired.has(key)) {
          busWired.add(key);
          busLines.push(`    ${mcuInst}.can ~ ${inst}.can  # CAN_BUS`);
        }
      } else if (mod.typeKey === 'relay_4ch.QuadRelayModule' && hasConn('relay')) {
        busLines.push(`    # ${inst} control inputs driven from ${mcuInst} GPIO_B[0..3]`);
      }
    }
  }

  if (busLines.length > 0) {
    lines.push('    # Inter-module typed bus interconnect');
    lines.push(...busLines);
    lines.push('');
  }

  return {
    path: 'main.ato',
    kind: 'main',
    content: lines.join('\n').trimEnd() + '\n',
  };
}

function emitAtoYaml(compiled: CompiledIR, boardClassName: string): AtopileFileEntry {
  const slug = compiled.board.projectSlug;
  const content = [
    `# atopile project configuration for ${slug}`,
    `# Generated by PCB Creator Studio (target: atopile ${ATOPILE_REQUIRED_SPEC})`,
    `requires-atopile: "${ATOPILE_REQUIRED_SPEC}"`,
    '',
    'paths:',
    '  src: ./',
    '  layout: ./layouts',
    '',
    'builds:',
    '  default:',
    `    entry: main.ato:${boardClassName}`,
    '',
  ].join('\n');

  return {
    path: 'ato.yaml',
    kind: 'yaml',
    content,
  };
}

export function emitAtopileProject(compiled: CompiledIR): AtopileFileEntry[] {
  const boardClassName = toAtoClassName(
    compiled.board.className || compiled.board.projectSlug,
    'MainBoard'
  );
  const files: AtopileFileEntry[] = [
    emitAtoYaml(compiled, boardClassName),
    emitMainAtoFile(compiled, boardClassName),
    emitInterfacesFile(),
  ];

  const seenTypes = new Set<string>();
  for (const mod of compiled.modules) {
    if (seenTypes.has(mod.typeKey)) continue;
    seenTypes.add(mod.typeKey);
    files.push(emitModuleAtoFile(compiled, mod.typeKey));
  }

  return files;
}

export function isAllowedAtoRelativePath(relPath: string): boolean {
  const clean = String(relPath || '').trim().replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('\0')) {
    return false;
  }
  if (clean === 'ato.yaml' || clean === 'main.ato') return true;
  return /^modules\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.ato$/.test(clean);
}

export function validateAtoSyntaxBasic(
  relativePath: string,
  content: string
): AtopileBuildIssue[] {
  const issues: AtopileBuildIssue[] = [];
  const raw = typeof content === 'string' ? content : '';

  if (!raw.trim()) {
    issues.push({
      code: 'ATO_EMPTY_FILE',
      severity: 'error',
      file: relativePath,
      line: 1,
      message: `${relativePath} is empty.`,
    });
    return issues;
  }

  if (raw.includes('\0')) {
    issues.push({
      code: 'ATO_NULL_BYTE',
      severity: 'error',
      file: relativePath,
      message: `${relativePath} contains invalid null bytes.`,
    });
    return issues;
  }

  const lines = raw.split(/\r?\n/);

  if (relativePath === 'ato.yaml') {
    if (!/^\s*requires-atopile\s*:/m.test(raw)) {
      issues.push({
        code: 'ATO_YAML_MISSING_VERSION',
        severity: 'warning',
        file: relativePath,
        message: 'ato.yaml is missing `requires-atopile: ">=0.12.0"`.',
      });
    }
    if (!/^\s*builds\s*:/m.test(raw)) {
      issues.push({
        code: 'ATO_YAML_MISSING_BUILDS',
        severity: 'error',
        file: relativePath,
        message: 'ato.yaml must define a `builds:` section with an `entry:` target.',
      });
    }
    if (!/^\s*entry\s*:/m.test(raw)) {
      issues.push({
        code: 'ATO_YAML_MISSING_ENTRY',
        severity: 'error',
        file: relativePath,
        message: 'ato.yaml build target is missing `entry: main.ato:<ModuleName>`.',
      });
    }
    return issues;
  }

  const hasBlock = /^\s*(module|component|interface)\s+[A-Za-z_][A-Za-z0-9_]*\s*:/m.test(raw);
  if (!hasBlock) {
    issues.push({
      code: 'ATO_MISSING_BLOCK',
      severity: 'error',
      file: relativePath,
      line: 1,
      message: `${relativePath} does not declare any \`module\`, \`component\`, or \`interface\` block.`,
    });
  }

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;

    // Catch reversed Python-style imports (atopile requires `import X from "file.ato"`)
    if (/^\s*from\s+["'][^"']+["']\s+import\s+/.test(line)) {
      issues.push({
        code: 'ATO_REVERSED_IMPORT',
        severity: 'error',
        file: relativePath,
        line: lineNo,
        message: 'Use atopile import syntax: `import ClassName from "file.ato"` (not `from "..." import ...`).',
      });
    }

    if (/^\t+ +|^ +\t+/.test(line)) {
      issues.push({
        code: 'ATO_MIXED_INDENT',
        severity: 'warning',
        file: relativePath,
        line: lineNo,
        message: 'Mixed tabs and spaces in indentation.',
      });
    }

    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const prev = i > 0 ? line[i - 1] : '';
      if (ch === '#' && !inSingle && !inDouble) break;
      if (ch === '"' && !inSingle && prev !== '\\') inDouble = !inDouble;
      if (ch === "'" && !inDouble && prev !== '\\') inSingle = !inSingle;
    }
    if (inSingle || inDouble) {
      issues.push({
        code: 'ATO_UNMATCHED_QUOTE',
        severity: 'error',
        file: relativePath,
        line: lineNo,
        message: 'Unclosed string literal quote.',
      });
    }

    if (/^\s*new\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*new\s+/.test(line)) {
      issues.push({
        code: 'ATO_DOUBLE_NEW',
        severity: 'error',
        file: relativePath,
        line: lineNo,
        message: 'Invalid instantiation syntax. Use `name = new ModuleClass` (without leading `new`).',
      });
    }
  });

  return issues;
}
