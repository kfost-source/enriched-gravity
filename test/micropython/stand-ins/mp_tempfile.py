# SPDX-License-Identifier: AGPL-3.0-or-later
import binascii
import os

import mp_shutil


def mkdtemp(prefix="eg-"):
    folder = "%s/%s%s" % (os.getenv("EG_TEST_TEMP"), prefix, binascii.hexlify(os.urandom(8)).decode())
    os.mkdir(folder)
    return folder


class TemporaryDirectory:
    def __init__(self):
        self.name = mkdtemp()

    def cleanup(self):
        mp_shutil.rmtree(self.name)

    def __enter__(self):
        return self.name

    def __exit__(self, *_):
        self.cleanup()
