import atopile, stm32f103, w5500, max485, relay_4ch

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
