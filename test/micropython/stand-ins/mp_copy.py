# SPDX-License-Identifier: AGPL-3.0-or-later
def deepcopy(value):
    if isinstance(value, dict):
        return {k: deepcopy(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return type(value)([deepcopy(v) for v in value])
    return value
