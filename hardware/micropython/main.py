# SPDX-License-Identifier: AGPL-3.0-or-later
# MicroPython runs this file when the board starts.
# Compiling a file needs far more memory than keeping it, so tidy up after each one.
import gc

for module in ("eg_devices", "eg_limits", "eg_board"):
    __import__(module)
    gc.collect()

import eg_board  # noqa: E402

eg_board.main()
