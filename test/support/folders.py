# SPDX-License-Identifier: AGPL-3.0-or-later
"""A folder for one test, removed afterwards. A program under test may still be writing its last file to a slow disk then, and
Windows removes no file that is open, so this tries for a while."""
import os
import shutil
import tempfile
import time

clock, sleep = time.monotonic, time.sleep  # tests replace those of the module


def temp_folder(test):
    folder = tempfile.mkdtemp()
    test.addCleanup(remove, folder)
    return folder


def remove(folder):
    end = clock() + 60
    while os.path.isdir(folder):
        try:
            shutil.rmtree(folder)
        except OSError:
            if clock() > end:
                raise
            sleep(0.1)
