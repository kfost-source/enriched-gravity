# SPDX-License-Identifier: AGPL-3.0-or-later
class SimpleNamespace:
    def __init__(self, **names):
        for name in names:
            setattr(self, name, names[name])
