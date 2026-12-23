# SPDX-License-Identifier: AGPL-3.0-or-later
import mp_os as os


def is_folder(name):
    return os.stat(name)[0] & 0o170000 == 0o040000


def rmtree(folder):
    for name in os.listdir(folder):
        name = folder + "/" + name
        rmtree(name) if is_folder(name) else os.remove(name)
    os.rmdir(folder)


def copytree(source, target):
    parts = target.split("/")
    for n in range(2, len(parts) + 1):
        if not os.path.exists("/".join(parts[:n])):
            os.mkdir("/".join(parts[:n]))
    for name in os.listdir(source):
        if is_folder(source + "/" + name):
            copytree(source + "/" + name, target + "/" + name)
        else:
            with open(source + "/" + name, "rb") as old, open(target + "/" + name, "wb") as new:
                new.write(old.read())
