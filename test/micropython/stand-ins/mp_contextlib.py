# SPDX-License-Identifier: AGPL-3.0-or-later
import builtins


class redirect_stdout:
    """MicroPython's sys.stdout cannot be replaced, but print() can."""

    def __init__(self, target):
        self.target = target

    def __enter__(self):
        self.real = builtins.print
        builtins.print = lambda *values, sep=" ", end="\n", **_: self.target.write(sep.join(str(v) for v in values) + end)
        return self.target

    def __exit__(self, *_):
        builtins.print = self.real


class redirect_stderr:
    def __init__(self, target):
        self.target = target

    def __enter__(self):
        return self.target

    def __exit__(self, *_):
        pass
