# SPDX-License-Identifier: AGPL-3.0-or-later
"""Where home.py finds sensors besides MQTT. Each source is a module of its own, listed here once, with:

KEY                          its key in home.json. The names of its sensors begin with KEY and a colon.
TITLE                        what it connects, for the owner.
MORE                         one or two sentences for the owner: how to get sensors that did not fit in the list for the hub.
                             It has room for up to 200, and the sources take turns to fill it.
check_settings(settings)     raises ValueError if they are not in order. Then the source is left out, or runs with what repair()
                             gives, and the others go on.
repair(settings)             may be missing. Makes settings that are in order out of damaged ones. The source runs with them, and
                             --add begins with them.
                             A name that a device had must never go to another one, also after home.json was deleted: the
                             hub may still have it picked. A random part in new names does it.
here()                       may be missing. False on a computer where the source can't have any device: then it is not mentioned there.
set_up(folder, ask, old)     asks its questions, prints what it found, and returns its settings, or None if it is not
                             wanted. `old` is what it returned before, or None, also if that is damaged and repair() can't help. ask(question, check) is home.ask. They are
                             kept as JSON, so use only what JSON gives back unchanged: no tuples, and text as keys.
switches(settings, folder, ask) may be missing. For --add switches: looks for them, and returns a list as devices.py find has it, and
                             what "io" in devices.json needs for them, or {}. `settings` as above, or None.
start(settings, folder, log) is called only if the owner lets the hub know the names. Returns at once, without waiting for a device, an object with
    results()                a list of {name, label, unit, type, output: False}, or None if nothing changed since the last call.
                             `name` has up to 120 characters (an emoji counts as two), none of them invisible, and no space at its ends. `label` is cut after
                             60 characters and `unit` after 12. `type` is "number" or "boolean". One that is described in another
                             way is left out. One that cannot be used has a label and a "problem" instead of a name.
                             "device" may be there too: the name of the device it comes from. The dashboard begins with a group for each.
                             A "boolean" may have a "class", only if the source says so itself: a word from Home Assistant's list for binary sensors,
                             such as "door", where True is open. Then the dashboard says "Open" and "Closed".
                             After an error the last list stays, so count a change as told only once the list is ready.
    value(name)              (value, its age in seconds, or None if nobody knows), or an error if there is none. The age counts from
                             when the device was asked, by time.monotonic(). If the computer slept since, home.py sends the
                             age as unknown, also if it is over 30 days. A "boolean" is True or False, a "number" an int or a
                             float, at most 1e9 either way. Others are not sent, nor one with a negative age.
    close()                  is called when the program ends, if it can. All sources together have 3 seconds. Threads must be daemon threads.

results() and value() never wait for the network: they run in the loop that talks to the hub.
A source only reads. Outputs need devices.json and an approval, see DEVICES.md.
"""

import eg_esphome
import eg_homeassistant
import eg_json_home
import eg_modbus_home
import eg_wifi_home
import eg_wired

SOURCES = (eg_wifi_home, eg_modbus_home, eg_homeassistant, eg_esphome, eg_wired, eg_json_home)
