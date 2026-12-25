/**
 * Real electronic sub-circuit definitions for high-level declarative modules.
 *
 * Instead of emitting a bare IC symbol for each block (e.g. only STM32F103C8Tx or only W5500),
 * every module expands into a real production-style sub-circuit containing ONLY official
 * KiCad symbol & footprint library parts (crystals, load caps, decoupling banks, pull-ups,
 * termination resistors, Schottky protection diodes, headers, MagJack, screw terminals).
 *
 * Zero silent fallbacks: server/kicadLibraryResolver.ts strictly verifies every symbol,
 * footprint, pin name/number, and pad number against the real installed KiCad libraries.
 */

export interface SupportPartCandidate {
  kicadLibId: string;
  kicadFootprint: string;
  value?: string;
}

export interface SupportPinBinding {
  /** Exact KiCad symbol pin number (e.g. "1", "2"). */
  pin?: string;
  /** Alternative real KiCad symbol pin names (matched case-insensitively, ignoring ~{...} overline). */
  pinNames?: string[];
  /** Net name to connect this pin to (e.g. "VDD_3V3", "GND", "HSE_IN_8MHZ"). */
  net: string;
}

export interface SupportPartSpec {
  /** Unique key within the parent module circuit. */
  key: string;
  /** Reference designator prefix (R, C, Y, J, D). */
  refPrefix: 'R' | 'C' | 'Y' | 'J' | 'D';
  /** Part value shown in schematic (e.g. "100nF", "8MHz", "49.9R"). */
  value: string;
  /** Primary official KiCad symbol ID ("Lib:Symbol"). */
  kicadLibId: string;
  /** Primary official KiCad footprint ID ("PrettyLib:Footprint"). */
  kicadFootprint: string;
  /**
   * Optional ordered list of real official KiCad lib+footprint pairs to support minor
   * library naming differences between KiCad 8/9/10 (still strictly validated on disk).
   */
  candidates?: SupportPartCandidate[];
  /** Visual role inside the module schematic frame. */
  group:
    | 'decoupling'
    | 'crystal'
    | 'config_left'
    | 'config_right'
    | 'connector'
    | 'termination'
    | 'power_in'
    | 'power_out';
  /** Optional short human-readable role caption below/beside component. */
  note?: string;
  /** Symbol rotation in degrees (0, 90, 180, 270) in KiCad schematic coordinates. */
  rotationDeg?: 0 | 90 | 180 | 270;
  /** Exact pin-to-net bindings. */
  pinNets: SupportPinBinding[];
}

export interface ExtraIcPinBinding {
  /** Exact KiCad symbol pin number(s) if known. */
  pinNumbers?: string[];
  /** Exact KiCad symbol pin name(s) (ignoring ~{...} overline). */
  pinNames?: string[];
  /** Net name to attach to matching IC pin(s). */
  net: string;
}

export interface ModuleCircuitSpec {
  typeKey: string;
  /** Human-readable module box title on the schematic sheet. */
  frameTitle: string;
  /** Short technical subtitle / function description. */
  frameSubtitle: string;
  /** Optional honest engineering note shown inside the frame footer. */
  engineeringNote?: string;
  /** Extra IC power/config/analog pins to wire so no critical IC pins are left floating. */
  extraIcPinNets: ExtraIcPinBinding[];
  /** Supporting discrete/passive/connector parts that form the real module. */
  supportParts: SupportPartSpec[];
}

const R_0603 = {
  kicadLibId: 'Device:R',
  kicadFootprint: 'Resistor_SMD:R_0603_1608Metric',
};

const C_0603 = {
  kicadLibId: 'Device:C',
  kicadFootprint: 'Capacitor_SMD:C_0603_1608Metric',
};

const C_0805 = {
  kicadLibId: 'Device:C',
  kicadFootprint: 'Capacitor_SMD:C_0805_2012Metric',
};

export const MODULE_CIRCUITS: Record<string, ModuleCircuitSpec> = {
  'stm32f103.BluePillCore': {
    typeKey: 'stm32f103.BluePillCore',
    frameTitle: 'STM32F103C8T6 Core Module',
    frameSubtitle: 'ARM Cortex-M3 · 8MHz HSE · SWD · Decoupling · Reset/Boot',
    extraIcPinNets: [
      { pinNumbers: ['1'], pinNames: ['VBAT'], net: 'VDD_3V3' },
      { pinNumbers: ['9'], pinNames: ['VDDA'], net: 'VDD_3V3' },
      { pinNumbers: ['24', '36', '48'], pinNames: ['VDD'], net: 'VDD_3V3' },
      { pinNumbers: ['8'], pinNames: ['VSSA'], net: 'GND' },
      { pinNumbers: ['23', '35', '47'], pinNames: ['VSS'], net: 'GND' },
      { pinNumbers: ['5'], pinNames: ['PD0'], net: 'HSE_IN_8MHZ' },
      { pinNumbers: ['6'], pinNames: ['PD1'], net: 'HSE_OUT_8MHZ' },
      { pinNumbers: ['7'], pinNames: ['NRST'], net: 'MCU_NRST' },
      { pinNumbers: ['44'], pinNames: ['BOOT0'], net: 'MCU_BOOT0' },
      { pinNumbers: ['34'], pinNames: ['PA13'], net: 'SWDIO' },
      { pinNumbers: ['37'], pinNames: ['PA14'], net: 'SWCLK' },
    ],
    supportParts: [
      // HSE 8MHz crystal oscillator cluster
      {
        key: 'y_hse',
        refPrefix: 'Y',
        value: '8MHz',
        kicadLibId: 'Device:Crystal',
        kicadFootprint: 'Crystal:Crystal_SMD_HC49-SD',
        group: 'crystal',
        note: 'HSE',
        pinNets: [
          { pin: '1', net: 'HSE_IN_8MHZ' },
          { pin: '2', net: 'HSE_OUT_8MHZ' },
        ],
      },
      {
        key: 'c_hse1',
        refPrefix: 'C',
        value: '20pF',
        ...C_0603,
        group: 'crystal',
        pinNets: [
          { pin: '1', net: 'HSE_IN_8MHZ' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_hse2',
        refPrefix: 'C',
        value: '20pF',
        ...C_0603,
        group: 'crystal',
        pinNets: [
          { pin: '1', net: 'HSE_OUT_8MHZ' },
          { pin: '2', net: 'GND' },
        ],
      },
      // Boot & Reset network
      {
        key: 'r_boot0',
        refPrefix: 'R',
        value: '10k',
        ...R_0603,
        group: 'config_left',
        note: 'BOOT0',
        pinNets: [
          { pin: '1', net: 'MCU_BOOT0' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'r_nrst',
        refPrefix: 'R',
        value: '10k',
        ...R_0603,
        group: 'config_left',
        note: 'NRST PU',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'MCU_NRST' },
        ],
      },
      {
        key: 'c_nrst',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'config_left',
        note: 'NRST',
        pinNets: [
          { pin: '1', net: 'MCU_NRST' },
          { pin: '2', net: 'GND' },
        ],
      },
      // VDD / VDDA / VBAT decoupling bank
      {
        key: 'c_dec1',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_dec2',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_dec3',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_dec4',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_bulk',
        refPrefix: 'C',
        value: '4.7uF',
        ...C_0805,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      // SWD 1x4 programming header
      {
        key: 'j_swd',
        refPrefix: 'J',
        value: 'SWD_1x4',
        kicadLibId: 'Connector:Conn_01x04_Pin',
        kicadFootprint: 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical',
        group: 'connector',
        note: 'SWD Prog',
        pinNets: [
          { pin: '1', net: 'SWDIO' },
          { pin: '2', net: 'SWCLK' },
          { pin: '3', net: 'VDD_3V3' },
          { pin: '4', net: 'GND' },
        ],
      },
    ],
  },

  'w5500.EthernetModule': {
    typeKey: 'w5500.EthernetModule',
    frameTitle: 'W5500 Ethernet Module',
    frameSubtitle: '10/100 SPI PHY · 25MHz XTAL · 49.9Ω Term · RJ45 MagJack',
    engineeringNote: 'PMODE[2:0]=111 (all-capable auto-neg) · EXRES1=12.4k 1% · 1V2O internal cap only',
    extraIcPinNets: [
      { pinNumbers: ['4'], pinNames: ['AVDD'], net: 'VDD_3V3' },
      { pinNumbers: ['28'], pinNames: ['VDD'], net: 'VDD_3V3' },
      { pinNumbers: ['3'], pinNames: ['AGND'], net: 'GND' },
      { pinNumbers: ['29'], pinNames: ['GND'], net: 'GND' },
      { pinNumbers: ['45'], pinNames: ['PMODE0'], net: 'VDD_3V3' },
      { pinNumbers: ['44'], pinNames: ['PMODE1'], net: 'VDD_3V3' },
      { pinNumbers: ['43'], pinNames: ['PMODE2'], net: 'VDD_3V3' },
      { pinNumbers: ['10'], pinNames: ['EXRES1'], net: 'W5500_EXRES1' },
      { pinNumbers: ['20'], pinNames: ['TOCAP'], net: 'W5500_TOCAP' },
      { pinNumbers: ['22'], pinNames: ['1V2O'], net: 'W5500_1V2O' },
      { pinNumbers: ['30'], pinNames: ['XI/CLKIN', 'XI'], net: 'W5500_XI' },
      { pinNumbers: ['31'], pinNames: ['XO'], net: 'W5500_XO' },
      { pinNumbers: ['1'], pinNames: ['TXN'], net: 'ETH_TXN' },
      { pinNumbers: ['2'], pinNames: ['TXP'], net: 'ETH_TXP' },
      { pinNumbers: ['5'], pinNames: ['RXN'], net: 'ETH_RXN' },
      { pinNumbers: ['6'], pinNames: ['RXP'], net: 'ETH_RXP' },
      { pinNumbers: ['37'], pinNames: ['RST'], net: 'W5500_RST' },
    ],
    supportParts: [
      // 25MHz crystal cluster
      {
        key: 'y_eth',
        refPrefix: 'Y',
        value: '25MHz',
        kicadLibId: 'Device:Crystal',
        kicadFootprint: 'Crystal:Crystal_SMD_HC49-SD',
        group: 'crystal',
        note: 'ETH CLK',
        pinNets: [
          { pin: '1', net: 'W5500_XI' },
          { pin: '2', net: 'W5500_XO' },
        ],
      },
      {
        key: 'c_xi',
        refPrefix: 'C',
        value: '18pF',
        ...C_0603,
        group: 'crystal',
        pinNets: [
          { pin: '1', net: 'W5500_XI' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_xo',
        refPrefix: 'C',
        value: '18pF',
        ...C_0603,
        group: 'crystal',
        pinNets: [
          { pin: '1', net: 'W5500_XO' },
          { pin: '2', net: 'GND' },
        ],
      },
      // PHY reference bias, internal regulator caps, reset pull-up
      {
        key: 'r_exres',
        refPrefix: 'R',
        value: '12.4k 1%',
        ...R_0603,
        group: 'config_left',
        note: 'EXRES1',
        pinNets: [
          { pin: '1', net: 'W5500_EXRES1' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'r_rst',
        refPrefix: 'R',
        value: '10k',
        ...R_0603,
        group: 'config_left',
        note: 'RST PU',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'W5500_RST' },
        ],
      },
      {
        key: 'c_tocap',
        refPrefix: 'C',
        value: '4.7uF',
        ...C_0805,
        group: 'config_left',
        note: 'TOCAP',
        pinNets: [
          { pin: '1', net: 'W5500_TOCAP' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_1v2o',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'config_left',
        note: '1V2O',
        pinNets: [
          { pin: '1', net: 'W5500_1V2O' },
          { pin: '2', net: 'GND' },
        ],
      },
      // 49.9Ω 1% Ethernet differential pair termination resistors
      {
        key: 'r_txn',
        refPrefix: 'R',
        value: '49.9R 1%',
        ...R_0603,
        group: 'termination',
        pinNets: [
          { pin: '1', net: 'ETH_TXN' },
          { pin: '2', net: 'VDD_3V3' },
        ],
      },
      {
        key: 'r_txp',
        refPrefix: 'R',
        value: '49.9R 1%',
        ...R_0603,
        group: 'termination',
        pinNets: [
          { pin: '1', net: 'ETH_TXP' },
          { pin: '2', net: 'VDD_3V3' },
        ],
      },
      {
        key: 'r_rxn',
        refPrefix: 'R',
        value: '49.9R 1%',
        ...R_0603,
        group: 'termination',
        pinNets: [
          { pin: '1', net: 'ETH_RXN' },
          { pin: '2', net: 'ETH_RCT' },
        ],
      },
      {
        key: 'r_rxp',
        refPrefix: 'R',
        value: '49.9R 1%',
        ...R_0603,
        group: 'termination',
        pinNets: [
          { pin: '1', net: 'ETH_RXP' },
          { pin: '2', net: 'ETH_RCT' },
        ],
      },
      // Decoupling capacitors (VDD / AVDD / RCT)
      {
        key: 'c_dec1',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_dec2',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_rct',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        note: 'RCT',
        pinNets: [
          { pin: '1', net: 'ETH_RCT' },
          { pin: '2', net: 'GND' },
        ],
      },
      // RJ45 MagJack connector (prefers HR911105A when present in official lib, else Amphenol RJMG1BD3B8K1ANR)
      {
        key: 'j_rj45',
        refPrefix: 'J',
        value: 'HR911105A',
        kicadLibId: 'Connector:RJ45_Hanrun_HR911105A',
        kicadFootprint: 'Connector_RJ:RJ45_Hanrun_HR911105A_Horizontal',
        candidates: [
          {
            kicadLibId: 'Connector:RJ45_Hanrun_HR911105A',
            kicadFootprint: 'Connector_RJ:RJ45_Hanrun_HR911105A_Horizontal',
            value: 'HR911105A',
          },
          {
            kicadLibId: 'Connector:RJ45_Amphenol_RJMG1BD3B8K1ANR',
            kicadFootprint: 'Connector_RJ:RJ45_Amphenol_RJMG1BD3B8K1ANR',
            value: 'RJMG1BD3B8K1ANR',
          },
        ],
        group: 'connector',
        note: 'MagJack',
        pinNets: [
          { pinNames: ['TD+'], net: 'ETH_TXP' },
          { pinNames: ['TD-'], net: 'ETH_TXN' },
          { pinNames: ['TCT'], net: 'VDD_3V3' },
          { pinNames: ['RD+'], net: 'ETH_RXP' },
          { pinNames: ['RD-'], net: 'ETH_RXN' },
          { pinNames: ['RCT'], net: 'ETH_RCT' },
          { pinNames: ['GND', 'SHIELD', 'CHSGND'], net: 'GND' },
        ],
      },
    ],
  },

  'max485.Transceiver': {
    typeKey: 'max485.Transceiver',
    frameTitle: 'MAX485E RS-485 Module',
    frameSubtitle: 'Half-Duplex Transceiver · 120Ω Term · 3-Pin Screw Terminal',
    engineeringNote: 'NOTE: MAX485E is a 5V part (shown on VDD_3V3); use MAX3485 for native 3.3V operation',
    extraIcPinNets: [
      { pinNumbers: ['2'], pinNames: ['RE'], net: 'RS485_DE_RE' },
      { pinNumbers: ['3'], pinNames: ['DE'], net: 'RS485_DE_RE' },
      { pinNumbers: ['6'], pinNames: ['A'], net: 'RS485_A' },
      { pinNumbers: ['7'], pinNames: ['B'], net: 'RS485_B' },
      { pinNumbers: ['8'], pinNames: ['VCC'], net: 'VDD_3V3' },
      { pinNumbers: ['5'], pinNames: ['GND'], net: 'GND' },
    ],
    supportParts: [
      {
        key: 'r_term',
        refPrefix: 'R',
        value: '120R',
        ...R_0603,
        group: 'termination',
        note: 'A-B Term',
        pinNets: [
          { pin: '1', net: 'RS485_A' },
          { pin: '2', net: 'RS485_B' },
        ],
      },
      {
        key: 'r_de_pd',
        refPrefix: 'R',
        value: '10k',
        ...R_0603,
        group: 'config_left',
        note: 'RX default',
        pinNets: [
          { pin: '1', net: 'RS485_DE_RE' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_dec',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'j_rs485',
        refPrefix: 'J',
        value: 'RS485_3P',
        kicadLibId: 'Connector:Screw_Terminal_01x03',
        kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-3-5.08_1x03_P5.08mm_Horizontal',
        candidates: [
          {
            kicadLibId: 'Connector:Screw_Terminal_01x03',
            kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-3-5.08_1x03_P5.08mm_Horizontal',
            value: 'RS485_3P',
          },
          {
            kicadLibId: 'Connector:Screw_Terminal_01x03',
            kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-3_1x03_P5.00mm_Horizontal',
            value: 'RS485_3P',
          },
        ],
        group: 'connector',
        note: '1:A 2:B 3:G',
        pinNets: [
          { pin: '1', net: 'RS485_A' },
          { pin: '2', net: 'RS485_B' },
          { pin: '3', net: 'GND' },
        ],
      },
    ],
  },

  'bme280.EnvSensor': {
    typeKey: 'bme280.EnvSensor',
    frameTitle: 'BME280 Sensor Module',
    frameSubtitle: 'I2C Temp/Humidity/Pressure · Pull-Ups · Addr 0x76',
    engineeringNote: 'CSB->VDD_3V3 selects I2C mode · SDO->GND sets I2C address 0x76',
    extraIcPinNets: [
      { pinNumbers: ['6'], pinNames: ['VDDIO'], net: 'VDD_3V3' },
      { pinNumbers: ['8'], pinNames: ['VDD'], net: 'VDD_3V3' },
      { pinNumbers: ['2'], pinNames: ['CSB'], net: 'VDD_3V3' },
      { pinNumbers: ['5'], pinNames: ['SDO'], net: 'GND' },
      { pinNumbers: ['1', '7'], pinNames: ['GND'], net: 'GND' },
    ],
    supportParts: [
      {
        key: 'r_scl',
        refPrefix: 'R',
        value: '4.7k',
        ...R_0603,
        group: 'config_right',
        note: 'SCL PU',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'I2C1_SCL' },
        ],
      },
      {
        key: 'r_sda',
        refPrefix: 'R',
        value: '4.7k',
        ...R_0603,
        group: 'config_right',
        note: 'SDA PU',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'I2C1_SDA' },
        ],
      },
      {
        key: 'c_dec',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
    ],
  },

  'PowerSupply_24V_3V3': {
    typeKey: 'PowerSupply_24V_3V3',
    frameTitle: 'AMS1117-3.3 Power Module',
    frameSubtitle: 'Input Terminal · Reverse-Polarity Diode · Bulk/Filter Caps',
    engineeringNote: 'NOTE: AMS1117-3.3 accepts ~4.8-12V input (5V->3.3V LDO); add 24V->5V buck stage for 24V supply',
    extraIcPinNets: [
      { pinNumbers: ['3'], pinNames: ['VI'], net: 'VIN_5V' },
      { pinNumbers: ['2'], pinNames: ['VO'], net: 'VDD_3V3' },
      { pinNumbers: ['1'], pinNames: ['GND'], net: 'GND' },
    ],
    supportParts: [
      {
        key: 'j_pwr',
        refPrefix: 'J',
        value: 'PWR_IN_2P',
        kicadLibId: 'Connector:Screw_Terminal_01x02',
        kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-2-5.08_1x02_P5.08mm_Horizontal',
        candidates: [
          {
            kicadLibId: 'Connector:Screw_Terminal_01x02',
            kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-2-5.08_1x02_P5.08mm_Horizontal',
            value: 'PWR_IN_2P',
          },
          {
            kicadLibId: 'Connector:Screw_Terminal_01x02',
            kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-2_1x02_P5.00mm_Horizontal',
            value: 'PWR_IN_2P',
          },
        ],
        group: 'power_in',
        note: '1:+5V 2:G',
        pinNets: [
          { pin: '1', net: 'VIN_RAW' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'd_rpp',
        refPrefix: 'D',
        value: 'SS34',
        kicadLibId: 'Device:D_Schottky',
        kicadFootprint: 'Diode_SMD:D_SMA',
        group: 'power_in',
        note: 'Rev Pol',
        rotationDeg: 180,
        // Device:D_Schottky pin 1 = Cathode (output VIN_5V), pin 2 = Anode (input VIN_RAW)
        pinNets: [
          { pin: '2', net: 'VIN_RAW' },
          { pin: '1', net: 'VIN_5V' },
        ],
      },
      {
        key: 'c_in_bulk',
        refPrefix: 'C',
        value: '10uF',
        ...C_0805,
        group: 'power_in',
        pinNets: [
          { pin: '1', net: 'VIN_5V' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_in_hf',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'power_in',
        pinNets: [
          { pin: '1', net: 'VIN_5V' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_out_bulk',
        refPrefix: 'C',
        value: '22uF',
        ...C_0805,
        group: 'power_out',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'c_out_hf',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'power_out',
        pinNets: [
          { pin: '1', net: 'VDD_3V3' },
          { pin: '2', net: 'GND' },
        ],
      },
    ],
  },

  'tja1050.CanTransceiver': {
    typeKey: 'tja1050.CanTransceiver',
    frameTitle: 'TJA1050 CAN Module',
    frameSubtitle: '1Mbps Transceiver · 120Ω Term · 2-Pin Terminal',
    extraIcPinNets: [
      { pinNumbers: ['3'], pinNames: ['VCC'], net: '+5V' },
      { pinNumbers: ['2'], pinNames: ['GND'], net: 'GND' },
      { pinNumbers: ['7'], pinNames: ['CANH'], net: 'CAN_H' },
      { pinNumbers: ['6'], pinNames: ['CANL'], net: 'CAN_L' },
      { pinNumbers: ['8'], pinNames: ['S'], net: 'GND' },
    ],
    supportParts: [
      {
        key: 'r_term',
        refPrefix: 'R',
        value: '120R',
        ...R_0603,
        group: 'termination',
        pinNets: [
          { pin: '1', net: 'CAN_H' },
          { pin: '2', net: 'CAN_L' },
        ],
      },
      {
        key: 'c_dec',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: '+5V' },
          { pin: '2', net: 'GND' },
        ],
      },
      {
        key: 'j_can',
        refPrefix: 'J',
        value: 'CAN_2P',
        kicadLibId: 'Connector:Screw_Terminal_01x02',
        kicadFootprint: 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-2-5.08_1x02_P5.08mm_Horizontal',
        group: 'connector',
        pinNets: [
          { pin: '1', net: 'CAN_H' },
          { pin: '2', net: 'CAN_L' },
        ],
      },
    ],
  },

  'debug.SwdHeader': {
    typeKey: 'debug.SwdHeader',
    frameTitle: 'SWD Debug Header',
    frameSubtitle: '1x4 ST-Link Programming Port',
    extraIcPinNets: [],
    supportParts: [],
  },

  'relay_4ch.QuadRelayModule': {
    typeKey: 'relay_4ch.QuadRelayModule',
    frameTitle: 'Relay Output Module',
    frameSubtitle: 'SPDT Relay · Coil Decoupling',
    engineeringNote: 'Add flyback diode + NPN/opto driver stage before production fabrication',
    extraIcPinNets: [],
    supportParts: [
      {
        key: 'c_dec',
        refPrefix: 'C',
        value: '100nF',
        ...C_0603,
        group: 'decoupling',
        pinNets: [
          { pin: '1', net: '+5V' },
          { pin: '2', net: 'GND' },
        ],
      },
    ],
  },
};
