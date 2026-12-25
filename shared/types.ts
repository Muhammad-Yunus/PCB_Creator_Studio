export type ModuleCategory = 'core' | 'comms' | 'transceiver' | 'relay' | 'power' | 'sensor' | 'debug';

export type SemanticTag =
  | 'CORE_IC'
  | 'RIGID_CLUSTER'
  | 'EDGE_CONNECTOR'
  | 'ISOLATION_ZONE'
  | 'POWER_ENTRY'
  | 'SENSOR'
  | 'DEBUG_PORT';

export type EdgePosition =
  | 'top_right'
  | 'top_left'
  | 'top_center'
  | 'bottom_left'
  | 'bottom_right'
  | 'bottom_center'
  | 'left'
  | 'right';

export type BusType = 'spi' | 'uart' | 'relay' | 'power' | 'gnd' | 'clock' | 'usb' | 'i2c' | 'can' | 'swd';

export interface PortDef {
  id: string;
  label: string;
  side: 'left' | 'right';
  offsetY: number;
  bus: BusType;
  direction: 'in' | 'out' | 'bi' | 'pwr';
  mcuPin?: string;
  pinNumber?: number;
  netAlias?: string;
  required?: boolean;
}

export interface FootprintPadDef {
  number: string;
  portId: string;
  rx: number; // relative to footprint center (mm)
  ry: number;
  w: number;
  h: number;
  shape: 'rect' | 'circle';
}

export interface ModuleLibraryDef {
  typeKey: string;
  dslCall: string;
  defaultDslName: string;
  title: string;
  subtitle: string;
  category: ModuleCategory;
  canvasWidth: number;
  canvasHeight: number;
  defaultTags: SemanticTag[];
  strippedHeader: string;
  kicadLibId: string;
  kicadFootprint: string;
  kicadValue: string;
  footprintWidthMm: number;
  footprintHeightMm: number;
  highVoltage?: boolean;
  defaultEdge?: EdgePosition;
  defaultIsolationGapMm?: number;
  ports: PortDef[];
  pads: FootprintPadDef[];
}

export interface ModuleInstance {
  id: string; // matches dslName
  dslName: string;
  typeKey: string;
  x: number;
  y: number;
  tags: SemanticTag[];
  edgePosition?: EdgePosition;
  isolationGapMm?: number;
  maxDistanceMm?: number;
  enabled: boolean;
}

export interface ConnectionDef {
  id: string;
  fromModule: string;
  fromPort: string;
  toModule: string;
  toPort: string;
  netName: string;
  bus: BusType;
  netclass: string;
  widthMm: number;
  critical?: boolean;
  dslLine?: number;
}

export interface BoardSpec {
  projectSlug: string;
  className: string;
  targetMcu: string;
  widthMm: number;
  heightMm: number;
  mountingHoles: boolean;
  layers: 2 | 4;
  signalTrackMm: number;
  powerTrackMm: number;
  gndPour: boolean;
  hseMaxDistanceMm: number;
  hseNetclass: string;
  spiNetclass: string;
  usbDiffImpedanceOhm: number;
  isolationGapMm: number;
  rj45Edge: EdgePosition;
  rs485Edge: EdgePosition;
}

export interface DslDiagnostic {
  id: string;
  severity: 'error' | 'warning' | 'info';
  source: 'DSL' | 'ERC' | 'DRC' | 'Constraint';
  code: string;
  message: string;
  target?: string;
  line?: number;
}

export type DrcDiagnostic = DslDiagnostic;

export interface MergedNet {
  name: string;
  bus: BusType;
  netclass: string;
  widthMm: number;
  critical: boolean;
  nodes: Array<{ moduleId: string; portId: string; mcuPin?: string }>;
}

export interface PinAssignmentIR {
  pin: number;
  name: string;
  port: string;
  signal: string;
  module: string;
  netclass: string;
  type: 'Power' | 'Clock' | 'USB' | 'SPI' | 'UART' | 'GPIO' | 'Control' | 'I2C' | 'CAN' | 'SWD' | 'NC';
  locked: boolean;
  constraint: string;
}

export interface CompiledIR {
  board: BoardSpec;
  modules: Array<ModuleInstance & { def: ModuleLibraryDef }>;
  connections: ConnectionDef[];
  nets: MergedNet[];
  strippedHeaders: string[];
  pinAssignments: PinAssignmentIR[];
  dslDiagnostics: DslDiagnostic[];
  busAliases: Array<{ alias: string; from: string; to: string; netclass?: string }>;
}

export interface PlacedPad {
  moduleId: string;
  portId: string;
  padNumber: string;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  shape: 'rect' | 'circle';
  netName: string;
}

export interface PlacedFootprint {
  id: string;
  dslName: string;
  typeKey: string;
  title: string;
  category: ModuleCategory;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  refDes: string;
  value: string;
  kicadFootprint: string;
  rotationDeg?: number;
  edgePosition?: EdgePosition;
  highVoltage?: boolean;
  pads: PlacedPad[];
}

export interface RoutedTrack {
  id: string;
  netName: string;
  netclass: string;
  bus: BusType;
  layer: 'F.Cu' | 'B.Cu';
  widthMm: number;
  locked: boolean;
  points: Array<{ x: number; y: number }>;
  lengthMm: number;
}

export interface PcbVia {
  xMm: number;
  yMm: number;
  netName: string;
  drillMm: number;
  diameterMm: number;
}

export interface IsolationSlot {
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  gapMm: number;
}

export interface PcbLayout {
  boardWidthMm: number;
  boardHeightMm: number;
  footprints: PlacedFootprint[];
  isolationSlots: IsolationSlot[];
  routedTracks: RoutedTrack[];
  vias: PcbVia[];
  unroutedPairs: Array<{ netName: string; from: { x: number; y: number }; to: { x: number; y: number } }>;
  metrics: {
    componentCount: number;
    totalPads: number;
    totalNets: number;
    routedNets: number;
    unconnectedCount: number;
    totalTrackLengthMm: number;
    hseTraceLengthMm: number | null;
    hseVerified: boolean;
    minMeasuredCreepageMm: number | null;
    copperCoveragePct: number;
    drcErrors: number;
    drcWarnings: number;
    ercErrors: number;
    ercWarnings: number;
    dslErrors: number;
    mcuPinsUsed: number;
    mcuPinsTotal: number;
  };
  issues: DrcDiagnostic[];
}

export interface ProjectFileEntry {
  path: string;
  size: number;
  mtime: string;
  kind: 'file' | 'folder';
}

export interface BuildRunRecord {
  id: number;
  projectSlug: string;
  status: 'passed' | 'warnings' | 'failed';
  durationMs: number;
  netCount: number;
  routedCount: number;
  drcErrors: number;
  drcWarnings: number;
  ercErrors: number;
  ercWarnings: number;
  summary: string;
  createdAt: string;
}

export interface ConsoleLogRecord {
  id: number;
  projectSlug: string;
  channel: 'output' | 'terminal';
  level: 'info' | 'success' | 'warn' | 'error' | 'cmd';
  message: string;
  createdAt: string;
}

export interface ProjectSummary {
  slug: string;
  name: string;
  description: string;
  targetMcu: string;
  updatedAt: string;
  lastBuildAt: string | null;
  lastDrcErrors: number;
  lastDrcWarnings: number;
  netCount: number;
  moduleCount: number;
  folderExists: boolean;
}

export interface KiCadValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  module?: string;
  target?: string;
  message: string;
  hint?: string;
}

export interface KiCadBuildStatus {
  validated: boolean;
  errors: KiCadValidationIssue[];
  symbolDir: string | null;
  footprintDir: string | null;
  schSvgAvailable: boolean;
  pcbSvgAvailable: boolean;
  schSource: string | null;
  pcbSource: string | null;
}

export interface ProjectFullState {
  project: ProjectSummary;
  dslCode: string;
  compiled: CompiledIR;
  pcbLayout: PcbLayout;
  files: ProjectFileEntry[];
  logs: ConsoleLogRecord[];
  buildRuns: BuildRunRecord[];
  pinLocks: Record<number, boolean>;
  kicadStatus: KiCadBuildStatus;
}

export interface BackendCapabilities {
  sqlite: boolean;
  python3: boolean;
  kicadCli: boolean;
  kicadVersion?: string | null;
  kicadReason?: string;
  kicadSymbolDir?: string | null;
  kicadFootprintDir?: string | null;
  atopile: boolean;
  compiler: string;
  projectsRoot: string;
}

export type TopViewMode = 'design' | 'pin_planner' | 'code';
export type LeftPaneTab = 'block' | 'code';
export type RightPaneTab = 'schematic' | 'pcb';
export type CanvasTool = 'select' | 'wire' | 'probe';
export type BottomPanelTab = 'output' | 'terminal' | 'problems' | 'telemetry' | 'files';
