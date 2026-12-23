# SPDX-License-Identifier: AGPL-3.0-or-later
import binascii
import hashlib


class sha256:
    """MicroPython's has no hexdigest()."""

    def __init__(self, data=b""):
        self.real = hashlib.sha256(data)
        self.update = self.real.update

    def digest(self):
        return self.real.digest()

    def hexdigest(self):
        return binascii.hexlify(self.real.digest()).decode()
