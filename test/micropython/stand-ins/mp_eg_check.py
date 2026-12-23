# SPDX-License-Identifier: AGPL-3.0-or-later
"""The compatibility check runs on a computer only. This is the part that loads a pretend device."""


def read_files(folder, *names):
    out = []
    for name in names:
        with open(folder + "/" + name, "rb") as fh:
            out.append(fh.read())
    return out


def load_fake(source, name, _imports=()):
    if isinstance(source, str):  # a folder
        source = read_files(source, "fake.py")[0]
    space = {"__name__": "fake_" + name}
    exec(source.decode(), space)
    return space["Fake"]
