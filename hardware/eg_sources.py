# SPDX-License-Identifier: AGPL-3.0-or-later
"""Where home.py finds sensors besides MQTT. Each source is a module of its own, listed here once, with:

KEY                          its key in home.json. The names of its sensors begin with KEY and a colon.
TITLE                        what it connects, for the owner.
MORE                         one or two sentences for the owner: how to get sensors that did not fit in the list for the hub.
                             It has room for 200, and the sources take turns to fill it.
check_settings(settings)     raises ValueError if they are not in order.
set_up(folder, ask, old)     asks its questions, prints what it found, and returns its settings, or None if it is not
                             wanted. `old` is what it returned before, or None. ask(question, check) is home.ask.
start(settings, folder, log) returns at once, without waiting for a device, an object with
    results()                a list of {name, label, unit, type, output: False}, or None if nothing changed since the last call.
                             One that cannot be used has a "problem" instead of a name.
    value(name)              (value, its age in seconds, or None if nobody knows), or an error if there is none. The age counts from
                             when the device was asked, by time.monotonic(). If the computer slept since, home.py sends the
                             age as unknown. It never waits for the network: it runs in the loop that talks to the hub.
    close()

A source only reads. Outputs need devices.json and an approval, see DEVICES.md.
"""

import eg_modbus_home

SOURCES = (eg_modbus_home,)
