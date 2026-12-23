# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs under the real MicroPython: the same tests of the board client that ordinary Python runs.
prepare.py has put them, changed only in their imports, beside this file."""
import sys

import eg_board
import mp_ssl
import mp_unittest

eg_board.ssl = mp_ssl  # these tests use pretend certificates; board.js tries real ones
result = mp_unittest.Result()
for name in sys.argv[1:]:
    module = __import__(name)
    for each in sorted(dir(module)):
        case = getattr(module, each)
        if isinstance(case, type) and issubclass(case, mp_unittest.TestCase) and case is not mp_unittest.TestCase:
            result.run(case)
print("MicroPython %s: %d tests, %d failed, %d skipped" % (".".join(str(n) for n in sys.implementation[1][:3]), result.count, len(result.failed), result.skipped))
sys.exit(1 if result.failed or not result.count else 0)
