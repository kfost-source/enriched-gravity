# SPDX-License-Identifier: AGPL-3.0-or-later
import os
from os import listdir, mkdir, remove, rmdir, stat, system  # noqa: F401

unlink = remove
sep = "/"


class path:
    @staticmethod
    def join(*parts):
        out = ""
        for part in parts:
            out = part if part[:1] == "/" or not out else out.rstrip("/") + "/" + part
        return out

    @staticmethod
    def abspath(name):
        return name if name[:1] == "/" else os.getcwd() + "/" + name

    @staticmethod
    def dirname(name):
        return name.rsplit("/", 1)[0] if "/" in name else ""

    @staticmethod
    def basename(name):
        return name.rsplit("/", 1)[-1]

    @staticmethod
    def exists(name):
        try:
            stat(name)
            return True
        except OSError:
            return False

    @staticmethod
    def getsize(name):
        return stat(name)[6]


class environ:
    def __getitem__(self, name):
        value = os.getenv(name)
        if value is None:
            raise KeyError(name)
        return value

    def __contains__(self, name):
        return os.getenv(name) is not None

    def get(self, name, other=None):
        return self[name] if name in self else other


environ = environ()
