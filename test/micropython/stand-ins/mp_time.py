# SPDX-License-Identifier: AGPL-3.0-or-later
from time import sleep, ticks_diff, ticks_ms, time  # noqa: F401

START = ticks_ms()


def monotonic():
    return ticks_diff(ticks_ms(), START) / 1000  # small, because a board's numbers have only seven digits
