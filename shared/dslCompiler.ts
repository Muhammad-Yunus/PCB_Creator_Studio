import { BUS_EXPANSIONS, MODULE_LIBRARY, STM32_LQFP48_BASE_PINS } from './componentLibrary.ts';
import type {
  BoardSpec,
  CompiledIR,
  ConnectionDef,
  DslDiagnostic,
  EdgePosition,
  MergedNet,
  ModuleInstance,
  PinAssignmentIR,
} from './types.ts';

const VALID_EDGES: EdgePosition[] = [
  'top_right',
  'top_left',
  'top_center',
  'bottom_left',
  'bottom_right',
  'bottom_center',
  'left',
  'right',
];

export const DEFAULT_INDUSTRIAL_DSL = `import atopile, stm32f103, w5500, max485, relay_4ch

class IndustrialController(atopile.Board):
    # Physical constraints
    board_size = atopile.Rect(100mm, 70mm)
    mounting_holes = atopile.M3_Holes(corners=True)
    layers = 2
    gnd_pour = True

    # Core & Modules (positions synced bi-directionally with canvas)
    mcu = stm32f103.BluePillCore()  # @canvas(x=48, y=48)
    eth = w5500.EthernetModule()  # @canvas(x=416, y=48)
    rs485 = max485.Transceiver()  # @canvas(x=416, y=224)
    relays = relay_4ch.QuadRelayModule()  # @canvas(x=416, y=384)
    power = PowerSupply_24V_3V3()  # @canvas(x=48, y=448)

    # High-Speed & Critical Signal Rules
    eth.spi_bus.connect(mcu.spi1)
    eth.spi_bus.netclass = "HIGH_SPEED_SPI"
    eth.rj45.position = board.edge.top_right

    # RS-485 Configuration
    rs485.uart.connect(mcu.usart2)
    rs485.terminal.position = board.edge.bottom_left

    # Industrial Outputs & Isolation
    relays.inputs.connect(mcu.gpio_b[0..3])
    relays.isolation_gap = 4.5mm

    # Clock & Power Constraints
    mcu.hse_crystal.max_distance = 2.0mm
    mcu.hse_crystal.netclass = "CLK_8MHZ"
    mcu.usb.diff_impedance = 90ohm
    signal.track_width = 0.2mm
    power.track_width = 0.8mm
`;

export const DEFAULT_GATEWAY_DSL = `import atopile, stm32f103, w5500, max485, bme280

class EthernetRs485Gateway(atopile.Board):
    # Physical constraints
    board_size = atopile.Rect(82mm, 58mm)
    mounting_holes = atopile.M3_Holes(corners=True)
    layers = 2
    gnd_pour = True

    # Core & Modules
    mcu = stm32f103.BluePillCore()  # @canvas(x=48, y=48)
    eth = w5500.EthernetModule()  # @canvas(x=416, y=48)
    rs485 = max485.Transceiver()  # @canvas(x=416, y=224)
    env = bme280.EnvSensor()  # @canvas(x=416, y=384)
    power = PowerSupply_24V_3V3()  # @canvas(x=48, y=448)

    # Connections & Placement
    eth.spi_bus.connect(mcu.spi1)
    eth.spi_bus.netclass = "HIGH_SPEED_SPI"
    eth.rj45.position = board.edge.top_center
    rs485.uart.connect(mcu.usart2)
    rs485.terminal.position = board.edge.bottom_right
    env.i2c.connect(mcu.i2c1)

    # Clock & Power Constraints
    mcu.hse_crystal.max_distance = 1.8mm
    mcu.hse_crystal.netclass = "CLK_8MHZ"
    mcu.usb.diff_impedance = 90ohm
    signal.track_width = 0.2mm
    power.track_width = 0.8mm
`;

export const DEFAULT_BLANK_DSL = `import atopile, stm32f103

class CustomBoard(atopile.Board):
    board_size = atopile.Rect(80mm, 60mm)
    mounting_holes = atopile.M3_Holes(corners=True)
    layers = 2
    gnd_pour = True

    mcu = stm32f103.BluePillCore()  # @canvas(x=48, y=48)
    power = PowerSupply_24V_3V3()  # @canvas(x=48, y=448)

    mcu.hse_crystal.max_distance = 2.0mm
    mcu.hse_crystal.netclass = "CLK_8MHZ"
    signal.track_width = 0.2mm
    power.track_width = 0.8mm
`;

/**
 * Real declarative parser compiling atopile-like Python DSL into CompiledIR.
 * Every module, connection, net, pin assignment, schematic symbol, PCB footprint,
 * and DRC check is derived directly from this output.
 */
export function compileDslToIR(
  dslCode: string,
  projectSlug: string,
  targetMcu: string,
  pinLocks: Record<number, boolean> = {}
): CompiledIR {
  const diagnostics: DslDiagnostic[] = [];

  const board: BoardSpec = {
    projectSlug,
    className: 'CustomBoard',
    targetMcu,
    widthMm: 100,
    heightMm: 70,
    mountingHoles: true,
    layers: 2,
    signalTrackMm: 0.2,
    powerTrackMm: 0.8,
    gndPour: true,
    hseMaxDistanceMm: 2.0,
    hseNetclass: 'CLK_8MHZ',
    spiNetclass: 'HIGH_SPEED_SPI',
    usbDiffImpedanceOhm: 90,
    isolationGapMm: 4.5,
    rj45Edge: 'top_right',
    rs485Edge: 'bottom_left',
  };

  const modulesMap = new Map<string, ModuleInstance & { def: typeof MODULE_LIBRARY[string] }>();
  const rawAliases: Array<{ alias: string; from: string; to: string; netclass?: string; line: number }> = [];
  const rawDirectConnections: Array<{ fromMod: string; fromPort: string; toMod: string; toPort: string; line: number }> = [];
  const netclassOverrides = new Map<string, string>();

  const lines = dslCode.replace(/\r\n/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('import ') || trimmed.startsWith('from ')) {
      continue;
    }

    // class Name(atopile.Board):
    const classMatch = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*atopile\.Board\s*\)\s*:$/);
    if (classMatch) {
      board.className = classMatch[1];
      continue;
    }

    // board_size = atopile.Rect(100mm, 70mm)
    const sizeMatch = trimmed.match(/^board_size\s*=\s*atopile\.Rect\(\s*(\d+(?:\.\d+)?)mm\s*,\s*(\d+(?:\.\d+)?)mm\s*\)/i);
    if (sizeMatch) {
      const w = Number(sizeMatch[1]);
      const h = Number(sizeMatch[2]);
      if (w < 40 || w > 300 || h < 30 || h > 250) {
        diagnostics.push({
          id: `dsl-size-${lineNum}`,
          severity: 'error',
          source: 'DSL',
          code: 'BOARD_RANGE',
          message: `Board size ${w}x${h}mm is outside valid fabrication bounds (40..300mm x 30..250mm).`,
          line: lineNum,
        });
      }
      board.widthMm = Math.max(40, Math.min(300, Math.round(w)));
      board.heightMm = Math.max(30, Math.min(250, Math.round(h)));
      continue;
    }

    // mounting_holes = atopile.M3_Holes(corners=True)
    const holesMatch = trimmed.match(/^mounting_holes\s*=\s*atopile\.M3_Holes\(\s*corners\s*=\s*(True|False)\s*\)/i);
    if (holesMatch) {
      board.mountingHoles = holesMatch[1].toLowerCase() === 'true';
      continue;
    }

    // layers = 2 | 4
    const layersMatch = trimmed.match(/^layers\s*=\s*(\d+)/);
    if (layersMatch) {
      const l = Number(layersMatch[1]);
      if (l !== 2 && l !== 4) {
        diagnostics.push({
          id: `dsl-layer-${lineNum}`,
          severity: 'error',
          source: 'DSL',
          code: 'LAYER_COUNT',
          message: `Unsupported layer count (${l}). Supported FR4 stackups are 2 or 4.`,
          line: lineNum,
        });
      } else {
        board.layers = l;
      }
      continue;
    }

    // gnd_pour = True | False (or gnd_pour.enabled = True|False)
    const pourMatch = trimmed.match(/^gnd_pour(?:\.enabled)?\s*=\s*(True|False)/i);
    if (pourMatch) {
      board.gndPour = pourMatch[1].toLowerCase() === 'true';
      continue;
    }

    // signal.track_width = 0.2mm / power.track_width = 0.8mm
    const sigWidth = trimmed.match(/^signal\.track_width\s*=\s*(\d+(?:\.\d+)?)mm/i);
    if (sigWidth) {
      board.signalTrackMm = Math.max(0.1, Math.min(1.0, Number(sigWidth[1])));
      continue;
    }
    const pwrWidth = trimmed.match(/^power\.track_width\s*=\s*(\d+(?:\.\d+)?)mm/i);
    if (pwrWidth) {
      board.powerTrackMm = Math.max(0.2, Math.min(3.0, Number(pwrWidth[1])));
      continue;
    }

    // Module instantiation: mcu = stm32f103.BluePillCore()  # @canvas(x=48, y=112)
    const modMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*([a-zA-Z0-9_.]+)\(\s*\)(?:\s*#\s*@canvas\(\s*x\s*=\s*(-?\d+)\s*,\s*y\s*=\s*(-?\d+)\s*\))?$/);
    if (modMatch) {
      const dslName = modMatch[1];
      const typeKey = modMatch[2];
      const def = MODULE_LIBRARY[typeKey];
      if (!def) {
        diagnostics.push({
          id: `dsl-mod-${lineNum}`,
          severity: 'error',
          source: 'DSL',
          code: 'UNKNOWN_MODULE',
          message: `Unknown hardware module "${typeKey}". Available: ${Object.keys(MODULE_LIBRARY).join(', ')}.`,
          target: dslName,
          line: lineNum,
        });
        continue;
      }
      const idx = modulesMap.size;
      const defaultX = idx === 0 ? 48 : idx % 2 === 1 ? 416 : 48;
      const defaultY = 48 + Math.floor(idx / 2) * 176;
      const cx = modMatch[3] !== undefined ? Number(modMatch[3]) : defaultX;
      const cy = modMatch[4] !== undefined ? Number(modMatch[4]) : defaultY;
      modulesMap.set(dslName, {
        id: dslName,
        dslName,
        typeKey,
        x: Math.max(16, Math.min(800, Math.round(cx / 16) * 16)),
        y: Math.max(16, Math.min(640, Math.round(cy / 16) * 16)),
        tags: [...def.defaultTags],
        edgePosition: def.defaultEdge,
        isolationGapMm: def.defaultIsolationGapMm,
        enabled: true,
        def,
      });
      continue;
    }

    // Connection: eth.spi_bus.connect(mcu.spi1) or env.SCL.connect(mcu.I2C1_SCL)
    const connMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z0-9_[\].]+)\.connect\(\s*([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z0-9_[\].]+)\s*\)/);
    if (connMatch) {
      const [, fromMod, fromPort, toMod, toPort] = connMatch;
      const expandKey = `${fromPort}->${toPort}`.toLowerCase();
      if (BUS_EXPANSIONS[expandKey]) {
        rawAliases.push({ alias: expandKey, from: `${fromMod}.${fromPort}`, to: `${toMod}.${toPort}`, line: lineNum });
      } else {
        rawDirectConnections.push({ fromMod, fromPort, toMod, toPort, line: lineNum });
      }
      continue;
    }

    // Edge position: eth.rj45.position = board.edge.top_right
    const posMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)(?:\.[a-zA-Z0-9_]+)?\.position\s*=\s*board\.edge\.([a-z_]+)/i);
    if (posMatch) {
      const modName = posMatch[1];
      const edge = posMatch[2].toLowerCase() as EdgePosition;
      if (!VALID_EDGES.includes(edge)) {
        diagnostics.push({
          id: `dsl-edge-${lineNum}`,
          severity: 'error',
          source: 'DSL',
          code: 'INVALID_EDGE',
          message: `Invalid edge "${edge}". Expected one of: ${VALID_EDGES.join(', ')}.`,
          target: modName,
          line: lineNum,
        });
        continue;
      }
      const mod = modulesMap.get(modName);
      if (mod) {
        mod.edgePosition = edge;
        if (mod.typeKey === 'w5500.EthernetModule') board.rj45Edge = edge;
        if (mod.typeKey === 'max485.Transceiver') board.rs485Edge = edge;
      }
      continue;
    }

    // isolation_gap = 4.5mm
    const isoMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.isolation_gap\s*=\s*(\d+(?:\.\d+)?)mm/i);
    if (isoMatch) {
      const val = Number(isoMatch[2]);
      board.isolationGapMm = Math.max(0.5, Math.min(12.0, val));
      const mod = modulesMap.get(isoMatch[1]);
      if (mod) mod.isolationGapMm = board.isolationGapMm;
      continue;
    }

    // hse_crystal.max_distance = 2.0mm
    const hseMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.hse_crystal\.max_distance\s*=\s*(\d+(?:\.\d+)?)mm/i);
    if (hseMatch) {
      board.hseMaxDistanceMm = Math.max(0.8, Math.min(15.0, Number(hseMatch[2])));
      continue;
    }

    // usb.diff_impedance = 90ohm
    const usbMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.usb\.diff_impedance\s*=\s*(\d+)ohm/i);
    if (usbMatch) {
      board.usbDiffImpedanceOhm = Math.max(60, Math.min(120, Number(usbMatch[2])));
      continue;
    }

    // netclass = "HIGH_SPEED_SPI"
    const ncMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_.]*)\.netclass\s*=\s*["']([^"']+)["']/);
    if (ncMatch) {
      const key = ncMatch[1];
      const val = ncMatch[2];
      netclassOverrides.set(key, val);
      if (key.includes('spi_bus')) board.spiNetclass = val;
      if (key.includes('hse_crystal')) board.hseNetclass = val;
      continue;
    }

    // Unrecognized statement — report honest DSL warning instead of silently pretending!
    diagnostics.push({
      id: `dsl-syntax-${lineNum}`,
      severity: 'warning',
      source: 'DSL',
      code: 'UNRECOGNIZED_STMT',
      message: `Unrecognized DSL statement: "${trimmed.slice(0, 64)}"`,
      line: lineNum,
    });
  }

  // Expand bus connections into real electrical ConnectionDefs
  const connections: ConnectionDef[] = [];
  for (const ra of rawAliases) {
    const [fromMod, fromBus] = ra.from.split('.');
    const [toMod] = ra.to.split('.');
    if (!modulesMap.has(fromMod) || !modulesMap.has(toMod)) {
      diagnostics.push({
        id: `dsl-ref-${ra.line}`,
        severity: 'error',
        source: 'ERC',
        code: 'MISSING_MODULE',
        message: `Connection "${ra.from}.connect(${ra.to})" references an undeclared module.`,
        line: ra.line,
      });
      continue;
    }
    const overrideNc = netclassOverrides.get(`${fromMod}.${fromBus}`);
    const expanded = BUS_EXPANSIONS[ra.alias];
    for (const item of expanded) {
      connections.push({
        id: `c_${fromMod}_${item.fromPort}_${toMod}_${item.toPort}_${item.netName}`,
        fromModule: fromMod,
        fromPort: item.fromPort,
        toModule: toMod,
        toPort: item.toPort,
        netName: item.netName,
        bus: item.bus,
        netclass: overrideNc || item.defaultNetclass,
        widthMm: item.widthMm,
        critical: item.critical,
        dslLine: ra.line,
      });
    }
  }

  // Add direct port-to-port connections
  for (const dc of rawDirectConnections) {
    const fm = modulesMap.get(dc.fromMod);
    const tm = modulesMap.get(dc.toMod);
    if (!fm || !tm) {
      diagnostics.push({
        id: `dsl-dref-${dc.line}`,
        severity: 'error',
        source: 'ERC',
        code: 'MISSING_MODULE',
        message: `Connection "${dc.fromMod}.${dc.fromPort} -> ${dc.toMod}.${dc.toPort}" references an undeclared module.`,
        line: dc.line,
      });
      continue;
    }
    const fp = fm.def.ports.find((p) => p.id === dc.fromPort);
    const tp = tm.def.ports.find((p) => p.id === dc.toPort);
    if (!fp || !tp) {
      diagnostics.push({
        id: `dsl-port-${dc.line}`,
        severity: 'error',
        source: 'ERC',
        code: 'UNKNOWN_PORT',
        message: `Unknown port in "${dc.fromMod}.${dc.fromPort}.connect(${dc.toMod}.${dc.toPort})".`,
        line: dc.line,
      });
      continue;
    }
    // Avoid duplicate identical connections regardless of endpoint order
    const alreadyExists = connections.some(
      (c) =>
        (c.fromModule === dc.fromMod && c.fromPort === dc.fromPort && c.toModule === dc.toMod && c.toPort === dc.toPort) ||
        (c.fromModule === dc.toMod && c.fromPort === dc.toPort && c.toModule === dc.fromMod && c.toPort === dc.fromPort)
    );
    if (alreadyExists) continue;

    // Derive canonical net name from MCU / power rail side even when written reversed (e.g. mcu.I2C1_SCL.connect(env.SCL))
    const canonicalFrom = fm.typeKey === 'stm32f103.BluePillCore' || fm.typeKey === 'PowerSupply_24V_3V3';
    const canonicalTo = tm.typeKey === 'stm32f103.BluePillCore' || tm.typeKey === 'PowerSupply_24V_3V3';
    const derivedNetName =
      canonicalTo && !canonicalFrom
        ? tp.netAlias || tp.id
        : canonicalFrom && !canonicalTo
        ? fp.netAlias || fp.id
        : tp.netAlias || fp.netAlias || `${dc.toMod.toUpperCase()}_${dc.toPort}`;

    // Normalize MCU/power endpoint as toModule so pin assignment mapping stays consistent
    const normFromMod = canonicalFrom && !canonicalTo ? dc.toMod : dc.fromMod;
    const normFromPort = canonicalFrom && !canonicalTo ? dc.toPort : dc.fromPort;
    const normToMod = canonicalFrom && !canonicalTo ? dc.fromMod : dc.toMod;
    const normToPort = canonicalFrom && !canonicalTo ? dc.fromPort : dc.toPort;
    const normFromPortDef = canonicalFrom && !canonicalTo ? tp : fp;

    connections.push({
      id: `c_${normFromMod}_${normFromPort}_${normToMod}_${normToPort}`,
      fromModule: normFromMod,
      fromPort: normFromPort,
      toModule: normToMod,
      toPort: normToPort,
      netName: derivedNetName,
      bus: normFromPortDef.bus,
      netclass: normFromPortDef.bus.toUpperCase(),
      widthMm: normFromPortDef.bus === 'power' || normFromPortDef.bus === 'gnd' ? board.powerTrackMm : board.signalTrackMm,
      dslLine: dc.line,
    });
  }

  const modules = Array.from(modulesMap.values());

  // Implicit power rail connections from power supply module (if declared) to every module's VDD/5V/GND ports
  const powerMod = modules.find((m) => m.typeKey === 'PowerSupply_24V_3V3');
  if (powerMod) {
    for (const mod of modules) {
      if (mod.id === powerMod.id) continue;
      for (const port of mod.def.ports) {
        if (port.netAlias === 'VDD_3V3') {
          connections.push({
            id: `pwr3v3_${powerMod.id}_${mod.id}_${port.id}`,
            fromModule: powerMod.id,
            fromPort: 'Vout_3V3',
            toModule: mod.id,
            toPort: port.id,
            netName: 'VDD_3V3',
            bus: 'power',
            netclass: 'PWR_3V3',
            widthMm: board.powerTrackMm,
            critical: true,
          });
        } else if (port.netAlias === '+5V') {
          connections.push({
            id: `pwr5v_${powerMod.id}_${mod.id}_${port.id}`,
            fromModule: powerMod.id,
            fromPort: 'Vout_5V',
            toModule: mod.id,
            toPort: port.id,
            netName: '+5V',
            bus: 'power',
            netclass: 'PWR_5V',
            widthMm: board.powerTrackMm,
            critical: true,
          });
        } else if (port.netAlias === 'GND' && (port.id === 'GND' || port.id === 'VSS')) {
          connections.push({
            id: `gnd_${powerMod.id}_${mod.id}_${port.id}`,
            fromModule: powerMod.id,
            fromPort: 'GND',
            toModule: mod.id,
            toPort: port.id,
            netName: 'GND',
            bus: 'gnd',
            netclass: 'PWR_GND',
            widthMm: board.powerTrackMm,
            critical: true,
          });
        }
      }
    }
  } else {
    diagnostics.push({
      id: 'erc-no-power',
      severity: 'error',
      source: 'ERC',
      code: 'NO_POWER_SUPPLY',
      message: 'No PowerSupply_24V_3V3 module declared. Add a regulator to feed VDD_3V3, +5V, and GND rails.',
    });
  }

  // Merge connections into true electrical nets
  const netsMap = new Map<string, MergedNet>();
  const ensureNet = (name: string, bus: ConnectionDef['bus'], netclass: string, widthMm: number, critical: boolean) => {
    let n = netsMap.get(name);
    if (!n) {
      n = { name, bus, netclass, widthMm, critical, nodes: [] };
      netsMap.set(name, n);
    }
    return n;
  };

  // Intrinsic MCU crystal nets (RIGID_CLUSTER)
  const mcuMod = modules.find((m) => m.typeKey === 'stm32f103.BluePillCore');
  if (mcuMod) {
    const nIn = ensureNet('HSE_IN_8MHZ', 'clock', board.hseNetclass, 0.25, true);
    nIn.nodes.push({ moduleId: mcuMod.id, portId: 'OSC_IN', mcuPin: 'PD0' });
    const nOut = ensureNet('HSE_OUT_8MHZ', 'clock', board.hseNetclass, 0.25, true);
    nOut.nodes.push({ moduleId: mcuMod.id, portId: 'OSC_OUT', mcuPin: 'PD1' });
  } else {
    diagnostics.push({
      id: 'erc-no-mcu',
      severity: 'warning',
      source: 'ERC',
      code: 'NO_CORE_IC',
      message: 'No STM32F103 Blue Pill Core declared on board.',
    });
  }

  for (const c of connections) {
    const n = ensureNet(c.netName, c.bus, c.netclass, c.widthMm, Boolean(c.critical));
    const fm = modulesMap.get(c.fromModule);
    const tm = modulesMap.get(c.toModule);
    const fMcuPin = fm?.def.ports.find((p) => p.id === c.fromPort)?.mcuPin;
    const tMcuPin = tm?.def.ports.find((p) => p.id === c.toPort)?.mcuPin;
    if (!n.nodes.some((nd) => nd.moduleId === c.fromModule && nd.portId === c.fromPort)) {
      n.nodes.push({ moduleId: c.fromModule, portId: c.fromPort, mcuPin: fMcuPin });
    }
    if (!n.nodes.some((nd) => nd.moduleId === c.toModule && nd.portId === c.toPort)) {
      n.nodes.push({ moduleId: c.toModule, portId: c.toPort, mcuPin: tMcuPin });
    }
  }

  // ERC: Check required floating ports on every active module
  for (const mod of modules) {
    if (mod.typeKey === 'stm32f103.BluePillCore' || mod.typeKey === 'PowerSupply_24V_3V3') continue;
    const requiredPorts = mod.def.ports.filter((p) => p.required && p.direction !== 'pwr');
    const missing = requiredPorts.filter(
      (rp) =>
        !connections.some(
          (c) => (c.fromModule === mod.id && c.fromPort === rp.id) || (c.toModule === mod.id && c.toPort === rp.id)
        )
    );
    if (missing.length > 0) {
      diagnostics.push({
        id: `erc-float-${mod.id}`,
        severity: 'warning',
        source: 'ERC',
        code: 'FLOATING_PORT',
        message: `Module "${mod.dslName}" has unconnected required signal port(s): ${missing.map((m) => m.label).join(', ')}.`,
        target: mod.dslName,
      });
    }
  }

  // Compute REAL STM32F103C8T6 48-Pin LQFP assignments directly from active IR nets
  const relayConn = connections.filter((c) => c.bus === 'relay');
  const pinToSignal = new Map<number, { signal: string; module: string; netclass: string; type: PinAssignmentIR['type']; constraint: string }>();

  for (const c of connections) {
    if (c.toModule === mcuMod?.id) {
      const pDef = mcuMod.def.ports.find((p) => p.id === c.toPort);
      if (pDef?.pinNumber) {
        if (c.netName === 'RELAY_IN1') pinToSignal.set(18, { signal: 'RELAY_IN1', module: c.fromModule, netclass: c.netclass, type: 'GPIO', constraint: 'Opto drive' });
        else if (c.netName === 'RELAY_IN2') pinToSignal.set(19, { signal: 'RELAY_IN2', module: c.fromModule, netclass: c.netclass, type: 'GPIO', constraint: 'Opto drive' });
        else if (c.netName === 'RELAY_IN3') pinToSignal.set(25, { signal: 'RELAY_IN3', module: c.fromModule, netclass: c.netclass, type: 'GPIO', constraint: 'Opto drive' });
        else if (c.netName === 'RELAY_IN4') pinToSignal.set(26, { signal: 'RELAY_IN4', module: c.fromModule, netclass: c.netclass, type: 'GPIO', constraint: 'Opto drive' });
        else {
          const typeMap: Record<string, PinAssignmentIR['type']> = {
            spi: 'SPI',
            uart: 'UART',
            usb: 'USB',
            i2c: 'I2C',
            can: 'CAN',
            swd: 'SWD',
            clock: 'Clock',
            power: 'Power',
            gnd: 'Power',
          };
          pinToSignal.set(pDef.pinNumber, {
            signal: c.netName,
            module: c.fromModule,
            netclass: c.netclass,
            type: typeMap[c.bus] || 'GPIO',
            constraint: c.critical ? `Critical (${c.netclass})` : `${c.widthMm.toFixed(1)}mm trace`,
          });
        }
      }
    }
  }

  // Detect real pin conflict: if CAN is wired AND USB pins (32/33) are needed
  if (connections.some((c) => c.bus === 'can')) {
    diagnostics.push({
      id: 'erc-can-usb-mux',
      severity: 'warning',
      source: 'ERC',
      code: 'PIN_MUX_CONFLICT',
      message: 'STM32F103 shares PA11/PA12 between CAN1 and USB. Remap CAN1 to PB8/PB9 if USB is used simultaneously.',
      target: 'mcu',
    });
  }

  // Detect real bus contention when multiple peripheral modules share one Chip-Select (SPI1_NSS) or UART RX driver
  const spiCsMods = new Set(
    connections
      .filter((c) => c.netName === 'SPI1_NSS' && c.fromModule !== mcuMod?.id)
      .map((c) => c.fromModule)
  );
  if (spiCsMods.size > 1) {
    diagnostics.push({
      id: 'erc-spi-cs-conflict',
      severity: 'error',
      source: 'ERC',
      code: 'SPI_CS_CONFLICT',
      message: `Multiple modules share chip-select net SPI1_NSS (${Array.from(spiCsMods).join(', ')}). Each SPI slave needs a dedicated CS GPIO pin.`,
      target: Array.from(spiCsMods).join(', '),
    });
  }

  const uartRxMods = new Set(
    connections
      .filter((c) => c.netName === 'USART2_RX' && c.fromModule !== mcuMod?.id)
      .map((c) => c.fromModule)
  );
  if (uartRxMods.size > 1) {
    diagnostics.push({
      id: 'erc-uart-rx-contention',
      severity: 'error',
      source: 'ERC',
      code: 'UART_RX_CONTENTION',
      message: `Multiple transceivers drive USART2_RX simultaneously (${Array.from(uartRxMods).join(', ')}). Disconnect one or assign a separate UART peripheral.`,
      target: Array.from(uartRxMods).join(', '),
    });
  }

  if (relayConn.length > 0 && relayConn.length < 4) {
    diagnostics.push({
      id: 'erc-relay-partial',
      severity: 'info',
      source: 'ERC',
      code: 'PARTIAL_BUS',
      message: `Only ${relayConn.length} of 4 relay inputs connected.`,
    });
  }

  const pinAssignments: PinAssignmentIR[] = STM32_LQFP48_BASE_PINS.map((bp) => {
    const dyn = pinToSignal.get(bp.pin);
    if (dyn) {
      return {
        pin: bp.pin,
        name: bp.name,
        port: bp.port,
        signal: dyn.signal,
        module: dyn.module,
        netclass: dyn.netclass,
        type: dyn.type,
        locked: pinLocks[bp.pin] ?? (dyn.type === 'SPI' || dyn.type === 'Clock' || dyn.type === 'Power'),
        constraint: dyn.constraint,
      };
    }
    if (bp.fixedRole) {
      const isClk = bp.fixedRole.startsWith('HSE_');
      const isPwr = bp.fixedRole === 'VDD_3V3' || bp.fixedRole === 'GND';
      return {
        pin: bp.pin,
        name: bp.name,
        port: bp.port,
        signal: bp.fixedRole,
        module: isClk ? (mcuMod?.id ?? 'mcu') : isPwr ? (powerMod?.id ?? 'power') : (mcuMod?.id ?? 'mcu'),
        netclass: isClk ? board.hseNetclass : bp.fixedRole === 'GND' ? 'PWR_GND' : isPwr ? 'PWR_3V3' : 'SYS_CTRL',
        type: isClk ? 'Clock' : isPwr ? 'Power' : 'Control',
        locked: pinLocks[bp.pin] ?? true,
        constraint: isClk ? `≤ ${board.hseMaxDistanceMm.toFixed(1)}mm to Y1` : isPwr ? 'Power rail' : 'Fixed boot/reset',
      };
    }
    return {
      pin: bp.pin,
      name: bp.name,
      port: bp.port,
      signal: 'UNASSIGNED',
      module: '—',
      netclass: '—',
      type: 'NC',
      locked: pinLocks[bp.pin] ?? false,
      constraint: 'Available',
    };
  });

  const strippedHeaders = modules.map((m) => m.def.strippedHeader);

  return {
    board,
    modules,
    connections,
    nets: Array.from(netsMap.values()),
    strippedHeaders,
    pinAssignments,
    dslDiagnostics: diagnostics,
    busAliases: rawAliases.map((a) => ({ alias: a.alias, from: a.from, to: a.to })),
  };
}

/**
 * Real serializer: turns structured modules + connections + board spec back into clean atopile DSL
 * preserving every module's exact canvas coordinates via `# @canvas(x=..., y=...)`.
 */
export function serializeIRToDsl(compiled: CompiledIR): string {
  const { board, modules, busAliases, connections } = compiled;
  const imports = new Set<string>(['atopile']);
  for (const m of modules) {
    const pkg = m.typeKey.split('.')[0];
    if (pkg && pkg !== 'PowerSupply_24V_3V3') imports.add(pkg);
  }

  const lines: string[] = [
    `import ${Array.from(imports).join(', ')}`,
    ``,
    `class ${board.className}(atopile.Board):`,
    `    # Physical constraints`,
    `    board_size = atopile.Rect(${board.widthMm}mm, ${board.heightMm}mm)`,
    `    mounting_holes = atopile.M3_Holes(corners=${board.mountingHoles ? 'True' : 'False'})`,
    `    layers = ${board.layers}`,
    `    gnd_pour = ${board.gndPour ? 'True' : 'False'}`,
    ``,
    `    # Core & Modules (positions synced bi-directionally with canvas)`,
  ];

  for (const m of modules) {
    lines.push(`    ${m.dslName} = ${m.def.dslCall}  # @canvas(x=${m.x}, y=${m.y})`);
  }

  lines.push(``);
  lines.push(`    # Signal Connections & Placement Rules`);
  const emittedPairs = new Set<string>();
  for (const ba of busAliases) {
    const key = `${ba.from}->${ba.to}`;
    if (emittedPairs.has(key)) continue;
    emittedPairs.add(key);
    lines.push(`    ${ba.from}.connect(${ba.to})`);
    if (ba.alias === 'spi_bus->spi1') {
      lines.push(`    ${ba.from}.netclass = "${board.spiNetclass}"`);
    }
  }

  // Direct non-power/non-alias connections (deduplicated symmetrically)
  for (const c of connections) {
    if (c.bus === 'power' || c.bus === 'gnd') continue;
    const isInAlias = busAliases.some((ba) => ba.from.startsWith(`${c.fromModule}.`) && ba.to.startsWith(`${c.toModule}.`));
    if (isInAlias) continue;
    const stmt = `${c.fromModule}.${c.fromPort}.connect(${c.toModule}.${c.toPort})`;
    const revStmt = `${c.toModule}.${c.toPort}.connect(${c.fromModule}.${c.fromPort})`;
    if (!emittedPairs.has(stmt) && !emittedPairs.has(revStmt)) {
      emittedPairs.add(stmt);
      lines.push(`    ${stmt}`);
    }
  }

  for (const m of modules) {
    if (m.typeKey === 'w5500.EthernetModule') {
      lines.push(`    ${m.dslName}.rj45.position = board.edge.${m.edgePosition || board.rj45Edge}`);
    }
    if (m.typeKey === 'max485.Transceiver') {
      lines.push(`    ${m.dslName}.terminal.position = board.edge.${m.edgePosition || board.rs485Edge}`);
    }
    if (m.typeKey === 'relay_4ch.QuadRelayModule') {
      lines.push(`    ${m.dslName}.isolation_gap = ${(m.isolationGapMm ?? board.isolationGapMm).toFixed(1)}mm`);
    }
  }

  lines.push(``);
  lines.push(`    # Clock & Power Constraints`);
  const mcu = modules.find((m) => m.typeKey === 'stm32f103.BluePillCore');
  if (mcu) {
    lines.push(`    ${mcu.dslName}.hse_crystal.max_distance = ${board.hseMaxDistanceMm.toFixed(1)}mm`);
    lines.push(`    ${mcu.dslName}.hse_crystal.netclass = "${board.hseNetclass}"`);
    lines.push(`    ${mcu.dslName}.usb.diff_impedance = ${board.usbDiffImpedanceOhm}ohm`);
  }
  lines.push(`    signal.track_width = ${board.signalTrackMm.toFixed(1)}mm`);
  lines.push(`    power.track_width = ${board.powerTrackMm.toFixed(1)}mm`);

  return lines.join('\n') + '\n';
}

/** Deterministic constraint optimizer modifying real AST / DSL text */
export function applyNaturalLanguageConstraintToDsl(
  prompt: string,
  dslCode: string,
  projectSlug: string,
  targetMcu: string
): { nextDsl: string; summary: string; matched: boolean } {
  const q = prompt.trim().toLowerCase();
  if (!q) {
    return { nextDsl: dslCode, summary: 'Enter a constraint command.', matched: false };
  }

  const ir = compileDslToIR(dslCode, projectSlug, targetMcu);
  const actions: string[] = [];

  // Move RJ45
  if (q.includes('rj45') || q.includes('ethernet') || q.includes('magjack')) {
    const eth = ir.modules.find((m) => m.typeKey === 'w5500.EthernetModule');
    if (eth) {
      let edge: EdgePosition | null = null;
      if (q.includes('top left') || q.includes('top-left')) edge = 'top_left';
      else if (q.includes('top center') || q.includes('top middle')) edge = 'top_center';
      else if (q.includes('top right') || q.includes('top-right')) edge = 'top_right';
      else if (q.includes('top')) edge = 'top_center';
      else if (q.includes('bottom right') || q.includes('bottom-right')) edge = 'bottom_right';
      else if (q.includes('right')) edge = 'right';
      if (edge) {
        eth.edgePosition = edge;
        ir.board.rj45Edge = edge;
        actions.push(`Moved ${eth.dslName}.rj45 to board.edge.${edge}`);
      }
    }
  }

  // Move RS-485
  if (q.includes('rs485') || q.includes('rs-485') || q.includes('max485') || q.includes('terminal')) {
    const rs = ir.modules.find((m) => m.typeKey === 'max485.Transceiver');
    if (rs) {
      let edge: EdgePosition | null = null;
      if (q.includes('bottom right') || q.includes('bottom-right')) edge = 'bottom_right';
      else if (q.includes('bottom center') || q.includes('bottom middle')) edge = 'bottom_center';
      else if (q.includes('bottom left') || q.includes('bottom-left') || q.includes('bottom')) edge = 'bottom_left';
      else if (q.includes('right')) edge = 'right';
      if (edge) {
        rs.edgePosition = edge;
        ir.board.rs485Edge = edge;
        actions.push(`Moved ${rs.dslName}.terminal to board.edge.${edge}`);
      }
    }
  }

  // Relay creepage
  const gapMatch = q.match(/(?:creepage|isolation|gap|slot|clearance)[^\d]*(\d+(?:\.\d+)?)\s*mm/);
  if (gapMatch || (q.includes('relay') && q.match(/(\d+(?:\.\d+)?)\s*mm/))) {
    const valStr = gapMatch ? gapMatch[1] : q.match(/(\d+(?:\.\d+)?)\s*mm/)?.[1];
    if (valStr) {
      const val = Math.max(0.5, Math.min(12, Number(valStr)));
      ir.board.isolationGapMm = val;
      const relays = ir.modules.find((m) => m.typeKey === 'relay_4ch.QuadRelayModule');
      if (relays) relays.isolationGapMm = val;
      actions.push(`Set relay creepage slot to ${val.toFixed(1)}mm`);
    }
  }

  // HSE crystal distance
  if (q.includes('hse') || q.includes('crystal') || q.includes('clock')) {
    const dm = q.match(/(\d+(?:\.\d+)?)\s*mm/);
    if (dm) {
      const val = Math.max(1.0, Math.min(10.0, Number(dm[1])));
      ir.board.hseMaxDistanceMm = val;
      actions.push(`Set HSE 8MHz max_distance to ${val.toFixed(1)}mm`);
    }
  }

  // Board size
  const sizeMatch = q.match(/(\d{2,3})\s*(?:mm)?\s*[x×by]+\s*(\d{2,3})\s*(?:mm)?/);
  if (sizeMatch && (q.includes('board') || q.includes('size') || q.includes('resize'))) {
    ir.board.widthMm = Math.max(50, Math.min(200, Number(sizeMatch[1])));
    ir.board.heightMm = Math.max(40, Math.min(150, Number(sizeMatch[2])));
    actions.push(`Resized board to ${ir.board.widthMm}mm x ${ir.board.heightMm}mm`);
  }

  // Add real hardware modules from library!
  const mcu = ir.modules.find((m) => m.typeKey === 'stm32f103.BluePillCore');
  if (q.includes('add') && q.includes('bme280')) {
    if (!ir.modules.some((m) => m.typeKey === 'bme280.EnvSensor')) {
      const def = MODULE_LIBRARY['bme280.EnvSensor'];
      ir.modules.push({ id: 'env', dslName: 'env', typeKey: def.typeKey, x: 48, y: 592, tags: [...def.defaultTags], enabled: true, def });
      if (mcu) ir.busAliases.push({ alias: 'i2c->i2c1', from: 'env.i2c', to: `${mcu.dslName}.i2c1` });
      actions.push('Added BME280 I2C sensor and wired to mcu.i2c1');
    }
  }
  if (q.includes('add') && q.includes('can')) {
    if (!ir.modules.some((m) => m.typeKey === 'tja1050.CanTransceiver')) {
      const def = MODULE_LIBRARY['tja1050.CanTransceiver'];
      ir.modules.push({ id: 'can', dslName: 'can', typeKey: def.typeKey, x: 416, y: 560, tags: [...def.defaultTags], enabled: true, def });
      if (mcu) ir.busAliases.push({ alias: 'can_bus->can1', from: 'can.can_bus', to: `${mcu.dslName}.can1` });
      actions.push('Added TJA1050 CAN transceiver and wired to mcu.can1');
    }
  }
  if (q.includes('add') && q.includes('swd')) {
    if (!ir.modules.some((m) => m.typeKey === 'debug.SwdHeader')) {
      const def = MODULE_LIBRARY['debug.SwdHeader'];
      ir.modules.push({ id: 'swd', dslName: 'swd', typeKey: def.typeKey, x: 416, y: 560, tags: [...def.defaultTags], enabled: true, def });
      if (mcu) ir.busAliases.push({ alias: 'port->swd', from: 'swd.port', to: `${mcu.dslName}.swd` });
      actions.push('Added SWD Debug Header and wired to mcu.swd');
    }
  }

  // Layers / GND pour / holes
  if (q.includes('4 layer') || q.includes('4-layer')) {
    ir.board.layers = 4;
    actions.push('Switched stackup to 4-Layer FR4');
  } else if (q.includes('2 layer') || q.includes('2-layer')) {
    ir.board.layers = 2;
    actions.push('Switched stackup to 2-Layer FR4');
  }
  if ((q.includes('disable') || q.includes('hide') || q.includes('remove')) && q.includes('pour')) {
    ir.board.gndPour = false;
    actions.push('Disabled GND copper pour');
  } else if ((q.includes('enable') || q.includes('show') || q.includes('flood')) && q.includes('pour')) {
    ir.board.gndPour = true;
    actions.push('Enabled GND copper pour');
  }
  if (q.includes('hole')) {
    ir.board.mountingHoles = !(q.includes('remove') || q.includes('disable') || q.includes('no '));
    actions.push(`${ir.board.mountingHoles ? 'Enabled' : 'Removed'} M3 corner mounting holes`);
  }

  if (actions.length === 0) {
    return {
      nextDsl: dslCode,
      summary: 'Try: "Move RJ45 to top center", "Set relay creepage to 5mm", "Add BME280 sensor", "Add SWD header", or "Resize board to 115x75mm".',
      matched: false,
    };
  }

  return {
    nextDsl: serializeIRToDsl(ir),
    summary: actions.join(' · '),
    matched: true,
  };
}
