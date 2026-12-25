import atopile, stm32f103, w5500, max485, bme280

class EthernetRs485Gateway(atopile.Board):
    # Physical constraints
    board_size = atopile.Rect(82mm, 58mm)
    mounting_holes = atopile.M3_Holes(corners=True)
    layers = 2
    gnd_pour = True

    # Core & Modules (positions synced bi-directionally with canvas)
    mcu = stm32f103.BluePillCore()  # @canvas(x=48, y=48)
    eth = w5500.EthernetModule()  # @canvas(x=416, y=48)
    rs485 = max485.Transceiver()  # @canvas(x=416, y=224)
    env = bme280.EnvSensor()  # @canvas(x=416, y=384)
    power = PowerSupply_24V_3V3()  # @canvas(x=32, y=464)

    # Signal Connections & Placement Rules
    eth.spi_bus.connect(mcu.spi1)
    eth.spi_bus.netclass = "HIGH_SPEED_SPI"
    rs485.uart.connect(mcu.usart2)
    env.i2c.connect(mcu.i2c1)
    eth.rj45.position = board.edge.top_center
    rs485.terminal.position = board.edge.bottom_right

    # Clock & Power Constraints
    mcu.hse_crystal.max_distance = 1.8mm
    mcu.hse_crystal.netclass = "CLK_8MHZ"
    mcu.usb.diff_impedance = 90ohm
    signal.track_width = 0.2mm
    power.track_width = 0.8mm
