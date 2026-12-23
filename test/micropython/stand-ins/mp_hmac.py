# SPDX-License-Identifier: AGPL-3.0-or-later
import mp_hashlib


def new(key, message, _sha256):
    if len(key) > 64:
        key = mp_hashlib.sha256(key).digest()
    key = key + b"\0" * (64 - len(key))
    inner = mp_hashlib.sha256(bytes([b ^ 0x36 for b in key]) + message).digest()
    return mp_hashlib.sha256(bytes([b ^ 0x5C for b in key]) + inner)
