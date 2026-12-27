# SPDX-License-Identifier: AGPL-3.0-or-later
"""Devices that don't describe themselves over Modbus, and where their readings are.

Each list was written from the document named in "source", nearly always the maker's own. None was tried with a real device. Addresses are those in
the request, counted from 0. The numbers in a point are its register, how it is stored, and a shift by tens: -1 means tenths.
"""
from eg_modbus import HOLDING, INPUT


def three(label, unit, first, form, tens=0, step=2):
    return [("%s_l%d" % (label.lower(), i + 1), "%s L%d" % (label, i + 1), unit, first + i * step, form, tens) for i in range(3)]


# title     what the owner picks from
# unit      its usual device number ("unit id")
# function  how its registers are read
# swapped   True if the lowest register of a value comes first
# single    True if it gives only one value in each request; then `pause` is the time between two, in seconds
# is_it     (function, register, the values that show that it is this device)
TYPES = {
    "gavazzi_em24": {
        "title": "Carlo Gavazzi EM24 Ethernet power meter", "source": "Carlo Gavazzi, EM24 Ethernet communication protocol", "unit": 1, "function": HOLDING, "swapped": True, "is_it": (HOLDING, 0x0B, range(1648, 1654)),
        "points": [("power", "Power", "W", 0x28, "int32", -1)] + three("Power", "W", 0x12, "int32", -1) + [("imported", "Energy imported", "kWh", 0x34, "int32", -1), ("exported", "Energy exported", "kWh", 0x4E, "int32", -1)]
        + three("Voltage", "V", 0x00, "int32", -1) + three("Current", "A", 0x0C, "int32", -3) + [("frequency", "Frequency", "Hz", 0x33, "uint16", -1)]},
    "eastron_sdm120": {
        "title": "Eastron SDM120 power meter, through a gateway", "source": "Eastron, SDM120-Modbus protocol", "unit": 1, "function": INPUT, "is_it": (HOLDING, 0xFC02, (0x20,)),
        "points": [("power", "Power", "W", 0x0C, "float32", 0), ("imported", "Energy imported", "kWh", 0x48, "float32", 0), ("exported", "Energy exported", "kWh", 0x4A, "float32", 0),
                   ("voltage", "Voltage", "V", 0x00, "float32", 0), ("current", "Current", "A", 0x06, "float32", 0), ("frequency", "Frequency", "Hz", 0x46, "float32", 0)]},
    "eastron_sdm630": {
        "title": "Eastron SDM630 power meter, through a gateway", "source": "Eastron, SDM630Modbus protocol implementation V1.8", "unit": 1, "function": INPUT,
        "points": [("power", "Power", "W", 0x34, "float32", 0)] + three("Power", "W", 0x0C, "float32") + [("imported", "Energy imported", "kWh", 0x48, "float32", 0), ("exported", "Energy exported", "kWh", 0x4A, "float32", 0)]
        + three("Voltage", "V", 0x00, "float32") + three("Current", "A", 0x06, "float32") + [("frequency", "Frequency", "Hz", 0x46, "float32", 0)]},
    "abb_b21": {
        "title": "ABB B21 power meter, through a gateway", "source": "ABB, B21 user manual 2CMC485004M0201", "unit": 1, "function": HOLDING,
        "points": [("power", "Power", "W", 0x5B14, "int32", -2), ("imported", "Energy imported", "kWh", 0x5000, "uint64", -2), ("exported", "Energy exported", "kWh", 0x5004, "uint64", -2),
                   ("voltage", "Voltage", "V", 0x5B00, "uint32", -1), ("current", "Current", "A", 0x5B0C, "uint32", -2), ("frequency", "Frequency", "Hz", 0x5B2C, "uint16", -2)]},
    "abb_b23": {
        "title": "ABB B23 or B24 power meter, through a gateway", "source": "ABB, B23/B24 user manual", "unit": 1, "function": HOLDING,
        "points": [("power", "Power", "W", 0x5B14, "int32", -2)] + three("Power", "W", 0x5B16, "int32", -2) + [("imported", "Energy imported", "kWh", 0x5000, "uint64", -2), ("exported", "Energy exported", "kWh", 0x5004, "uint64", -2)]
        + three("Voltage", "V", 0x5B00, "uint32", -1) + three("Current", "A", 0x5B0C, "uint32", -2) + [("frequency", "Frequency", "Hz", 0x5B2C, "uint16", -2)]},
    "janitza_umg511": {
        "title": "Janitza UMG 511 power analyser", "source": "Janitza, UMG 511 Modbus address list 1.037.021.9", "unit": 1, "function": HOLDING,
        "points": [("power", "Power", "W", 19026, "float32", 0)] + three("Power", "W", 19020, "float32") + three("Voltage", "V", 19000, "float32") + three("Current", "A", 19012, "float32")
        + [("frequency", "Frequency", "Hz", 19050, "float32", 0), ("energy", "Energy", "kWh", 19060, "float32", -3)]},
    "keba_p30": {
        "title": "KEBA KeContact P30 car charger", "source": "KEBA, KeContact P30 Modbus TCP programmers guide V1.09", "unit": 255, "function": HOLDING, "single": True, "pause": 0.5,
        "points": [("power", "Power", "W", 1020, "uint32", -3), ("energy", "Energy", "kWh", 1036, "uint32", -4), ("session", "Energy of this charge", "kWh", 1502, "uint32", -4)]
        + three("Current", "A", 1008, "uint32", -3) + three("Voltage", "V", 1040, "uint32")},
    "abb_terra_ac": {
        "title": "ABB Terra AC car charger", "source": "ABB, Terra AC charger Modbus communication V1.7", "unit": 1, "function": HOLDING,
        "points": [("power", "Power", "W", 0x401C, "uint32", 0), ("session", "Energy of this charge", "kWh", 0x401E, "uint32", -3)]
        + three("Current", "A", 0x4010, "uint32", -3) + three("Voltage", "V", 0x4016, "uint32", -1)},
    # The maker's list could not be read here. Two others that were made from it agree on each of these. One by one, because a register
    # that this system does not have would take its neighbours with it.
    "victron_gx": {
        "title": "Victron Cerbo GX, or another Victron GX device", "source": "Victron, CCGX Modbus TCP register list, as given by voltrus.id and aggsoft.com", "unit": 100, "function": HOLDING, "single": True,
        "points": [("charge", "Battery charge", "%", 843, "uint16", 0), ("battery_power", "Battery power", "W", 842, "int16", 0), ("battery_voltage", "Battery voltage", "V", 840, "uint16", -1),
                   ("battery_current", "Battery current", "A", 841, "int16", -1), ("solar", "Solar power, by solar chargers", "W", 850, "uint16", 0)]
        + three("Consumption", "W", 817, "uint16", step=1) + three("Grid", "W", 820, "int16", step=1)
        + [("solar_out_l%d" % (i + 1), "Solar power, inverters at the output L%d" % (i + 1), "W", 808 + i, "uint16", 0) for i in range(3)]
        + [("solar_in_l%d" % (i + 1), "Solar power, inverters at the grid L%d" % (i + 1), "W", 811 + i, "uint16", 0) for i in range(3)]
        + [("dc", "Power of other DC devices", "W", 860, "int16", 0)]},
}
