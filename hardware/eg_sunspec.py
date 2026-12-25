# SPDX-License-Identifier: AGPL-3.0-or-later
"""SunSpec: how many solar inverters, batteries and meters describe themselves over Modbus.

A device has a chain of numbered models at one of three known places. A "common" model says who made it, and the
models after it hold its readings. Places and values are those of the "SunSpec Device Information Model Specification"
V1.4 and of the model files that the SunSpec Alliance publishes under the Apache License 2.0 (sunspec.org).
"""
from eg_devices import clean
from eg_modbus import FORMATS, HOLDING, MOST, Refused, number, shifted

PLACES = (40000, 0, 50000)
MOST_MODELS = 80
NOTHING = {"int16": -0x8000, "uint16": 0xFFFF, "int32": -0x80000000, "uint32": 0xFFFFFFFF, "int64": -1 << 63, "uint64": (1 << 64) - 1}


def phases(label, unit, places, form, scale=None):
    return [("%s_l%d" % (label, i), "%s L%d" % (label, i), unit, place, form, scale, 0) for i, place in enumerate(places, 1)]


# key, label, unit, its place in the model, form, the place of its scale factor, and a shift by tens (Wh to kWh is -3)
WHOLE = [("power", "power", "W", 14, "int16", 15, 0), ("energy", "energy produced", "kWh", 24, "acc32", 26, -3), ("dc_power", "DC power", "W", 31, "int16", 32, 0),
         ("dc_voltage", "DC voltage", "V", 29, "uint16", 30, 0), ("dc_current", "DC current", "A", 27, "uint16", 28, 0)] + phases("voltage", "V", (10, 11, 12), "uint16", 13) \
    + [("current", "current", "A", 2, "uint16", 6, 0)] + phases("current", "A", (3, 4, 5), "uint16", 6) + [("frequency", "frequency", "Hz", 16, "uint16", 17, 0), ("temperature", "temperature", "°C", 33, "int16", 37, 0)]
FLOAT = [("power", "power", "W", 22, "float32", None, 0), ("energy", "energy produced", "kWh", 32, "float32", None, -3), ("dc_power", "DC power", "W", 38, "float32", None, 0),
         ("dc_voltage", "DC voltage", "V", 36, "float32", None, 0), ("dc_current", "DC current", "A", 34, "float32", None, 0)] + phases("voltage", "V", (16, 18, 20), "float32") \
    + [("current", "current", "A", 2, "float32", None, 0)] + phases("current", "A", (4, 6, 8), "float32") + [("frequency", "frequency", "Hz", 24, "float32", None, 0), ("temperature", "temperature", "°C", 40, "float32", None, 0)]
NEWER = [("power", "power", "W", 10, "int16", 116, 0), ("energy", "energy produced", "kWh", 19, "uint64", 120, -3), ("energy_taken", "energy taken", "kWh", 23, "uint64", 120, -3)] \
    + phases("voltage", "V", (47, 70, 93), "uint16", 114) + [("current", "current", "A", 14, "int16", 113, 0)] + phases("current", "A", (45, 68, 91), "int16", 113) \
    + [("frequency", "frequency", "Hz", 17, "uint32", 115, 0), ("temperature", "temperature", "°C", 36, "int16", 122, 0)]
METER = [("power", "power", "W", 18, "int16", 22, 0)] + phases("power", "W", (19, 20, 21), "int16", 22) \
    + [("imported", "energy imported", "kWh", 46, "acc32", 54, -3), ("exported", "energy exported", "kWh", 38, "acc32", 54, -3)] + phases("voltage", "V", (8, 9, 10), "int16", 15) \
    + [("current", "current", "A", 2, "int16", 6, 0)] + phases("current", "A", (3, 4, 5), "int16", 6) + [("frequency", "frequency", "Hz", 16, "int16", 17, 0)]
FLOAT_METER = [("power", "power", "W", 28, "float32", None, 0)] + phases("power", "W", (30, 32, 34), "float32") \
    + [("imported", "energy imported", "kWh", 68, "float32", None, -3), ("exported", "energy exported", "kWh", 60, "float32", None, -3)] + phases("voltage", "V", (12, 14, 16), "float32") \
    + [("current", "current", "A", 2, "float32", None, 0)] + phases("current", "A", (4, 6, 8), "float32") + [("frequency", "frequency", "Hz", 26, "float32", None, 0)]
BATTERY = [("charge", "charge", "%", 11, "uint16", 56, 0), ("health", "health", "%", 13, "uint16", 58, 0), ("power", "power", "W", 47, "int16", 63, 0),
           ("voltage", "voltage", "V", 34, "uint16", 59, 0), ("current", "current", "A", 44, "int16", 61, 0)]
CAPACITY = [("charge", "charge", "%", 4, "uint16", 8, 0), ("health", "health", "%", 5, "uint16", 8, 0), ("left", "energy left", "kWh", 3, "uint16", 7, -3)]
STORAGE = [("charge", "charge", "%", 8, "uint16", 22, 0), ("voltage", "voltage", "V", 10, "uint16", 24, 0)]
# The same for each DC input: key, label, unit, place in its part, form, scale factor in the model, shift
INPUTS = [("power", "power", "W", 11, "uint16", 4, 0), ("voltage", "voltage", "V", 10, "uint16", 3, 0), ("current", "current", "A", 9, "uint16", 2, 0), ("energy", "energy", "kWh", 12, "acc32", 5, -3)]
PORTS = [("power", "power", "W", 12, "int16", 17, 0), ("voltage", "voltage", "V", 11, "uint16", 16, 0), ("current", "current", "A", 10, "int16", 15, 0), ("energy", "energy", "kWh", 13, "uint64", 18, -3)]
REPEATED = {160: (INPUTS, 8, 10, 20, 1), 714: (PORTS, 4, 20, 25, 2)}  # readings, place of the number of inputs, of the first input, length of one, place of its name in it
# If a device has several models for the same thing, the first one here is read.
KINDS = (("ac", {111: FLOAT, 112: FLOAT, 113: FLOAT, 101: WHOLE, 102: WHOLE, 103: WHOLE, 701: NEWER}), ("meter", {211: FLOAT_METER, 212: FLOAT_METER, 213: FLOAT_METER, 214: FLOAT_METER, 201: METER, 202: METER, 203: METER, 204: METER}),
         ("battery", {802: BATTERY, 713: CAPACITY, 124: STORAGE}), ("dc", {160: INPUTS, 714: PORTS}))


TITLES = {"ac": "Inverter ", "meter": "Meter ", "battery": "Battery "}


def titled(kind, number_, label):
    """The label for the second meter, or for the inputs of the second inverter."""
    title = TITLES.get(kind, "")
    return label if number_ < 2 else "%s%d %s" % (title, number_, label[len(title):]) if title else "Inverter %d %s" % (number_, label[0].lower() + label[1:])


def word(data, place):
    return int.from_bytes(data[2 * place:2 * place + 2], "big")


def words(data, place, length):
    """Text from a device, safe to show."""
    return clean(data[2 * place:2 * (place + length)].split(b"\0")[0].decode("utf-8", "replace")).strip()


def who(bus, unit, at):
    """Maker, model and serial number from the common model at this address."""
    data = bus.read(unit, HOLDING, at, 66)
    if word(data, 0) != 1:
        raise OSError("its registers have moved")
    return {"maker": words(data, 2, 16), "model": words(data, 18, 16), "serial": words(data, 50, 16)}


def parts(bus, unit):
    """(What is there: [{maker, model, serial, at, blocks}], one for each common model; is that all?)
    (None, True) if this is no SunSpec device."""
    for start in PLACES:
        try:
            if bus.read(unit, HOLDING, start, 2) == b"SunS":
                break
        except Refused as e:
            if not e.no_such:
                raise
    else:
        return None, True
    out, at, count, complete = [], start + 2, 0, True
    while count < MOST_MODELS and at < 65534:
        try:
            head = bus.read(unit, HOLDING, at, 2)
            model, length = word(head, 0), word(head, 1)
            if model == 0xFFFF or not length or at + 2 + length > 65536:
                break
            if model == 1 and length >= 64:
                out.append(dict(who(bus, unit, at), at=at, models=[]))
            elif out:
                out[-1]["models"].append((model, at, length))
        except OSError as e:
            if not out:
                raise
            complete = isinstance(e, Refused) and e.no_such  # some end without the closing mark
            break
        at, count = at + 2 + length, count + 1
    for part in out:
        part["blocks"] = blocks(part.pop("models"))
    return out, complete


def blocks(models):
    """The models to read: [(kind, its number if there are several, model, address, length)]"""
    out = []
    for kind, known in KINDS:
        numbers = [n for n in known if any(m[0] == n for m in models)]
        same = [m for m in models if numbers and m[0] == numbers[0]]
        out += [(kind if i == 1 else "%s%d" % (kind, i), *m) for i, m in enumerate(same, 1)]
    return out


def value(data, place, form, scale, tens):
    """A reading, or None if the device says that it has none. `data` begins with the model's number."""
    kind = "uint32" if form == "acc32" else form
    end = place + FORMATS[kind][0]
    if 2 * end > len(data):
        return None  # an older, shorter version of the model
    raw = number(data[2 * place:2 * end], kind)
    if raw is None or raw == NOTHING.get(kind) or (form == "acc32" and raw == 0):  # by the standard, a meter at 0 has not counted
        return None
    if scale is not None:
        if 2 * scale + 2 > len(data):
            return None
        factor = number(data[2 * scale:2 * scale + 2], "int16")
        if not -10 <= factor <= 10:
            return None  # without it, nobody knows what the number means
        tens += factor
    return shifted(raw, tens)


def read_block(bus, unit, block):
    """The readings of one model: {key: (label, unit, value)}. Those that the device doesn't have are left out."""
    kind, model, at, length = block
    title = TITLES.get(kind.rstrip("0123456789"), "")
    repeated = REPEATED.get(model)
    points = dict(KINDS)[kind.rstrip("0123456789")][model]
    if repeated:
        wanted = 2 + length
    else:
        wanted = max(max(p[3] + FORMATS["uint32" if p[4] == "acc32" else p[4]][0], (p[5] or 0) + 1) for p in points)
    wanted, data = min(wanted, 2 + length, 1000), b""
    while 2 * wanted > len(data):
        data += bus.read(unit, HOLDING, at + len(data) // 2, min(MOST, wanted - len(data) // 2))
    if (word(data, 0), word(data, 1)) != (model, length):
        raise OSError("its registers have moved")
    out = {}
    if not repeated:
        for key, label, unit_, place, form, scale, tens in points:
            got = value(data, place, form, scale, tens)
            if got is not None:
                out["%s.%s" % (kind, key)] = (title + label, unit_, got)
        return out
    points, count, first, size, name = repeated
    if wanted > MOST:  # read in pieces, so the scale factors at its beginning may no longer belong to the end
        again = bus.read(unit, HOLDING, at, first)
        if any(word(again, p[5]) != word(data, p[5]) for p in points):
            raise OSError("its scale changed while it was read")
    for i in range(min(word(data, count), 40, (2 + length - first) // size)):
        base = first + i * size
        called = words(data, base + name, 8)[:16]
        for key, label, unit_, place, form, scale, tens in points:
            got = value(data, base + place, form, scale, tens)
            if got is not None:
                out["%s.%d_%s" % (kind, i + 1, key)] = ("%s %s" % ("Input %d%s" % (i + 1, " (%s)" % called if called else ""), label), unit_, got)
    return out
