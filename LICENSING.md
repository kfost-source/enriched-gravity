# Licensing

Enriched Gravity is meant to stay open, repairable and free to study, change and share.

## Software: AGPL-3.0-or-later

Everything in this repository (the hub, the browser app, the node client, the bridge and the
tests) is licensed under the **GNU Affero General Public License, version 3 or (at your option)
any later version**. Each source file carries the identifier:

```
SPDX-License-Identifier: AGPL-3.0-or-later
```

In short: you may use, study, modify and share it, including commercially. If you distribute it
or run a modified version that other people use over a network, you must offer them the source
of your version under the same licence. That keeps improvements to a network-connected tool
available to everyone who relies on it.

> **To do before publishing:** add the official licence text as a file named `LICENSE` in the
> repository root. It is published at <https://www.gnu.org/licenses/agpl-3.0.txt>. It was not
> bundled here because it was not downloaded as part of building this project.

If the AGPL's network clause is more than you want, GPL-3.0-or-later (no network clause) or
Apache-2.0 (permissive, with a patent grant) are reasonable alternatives. Change the SPDX lines
and this file together. This is the copyright holder's decision.

## Hardware designs: CERN-OHL-S-2.0 (recommended)

Schematics, PCB layouts, enclosures and mechanical drawings are not software, and software
licences fit them poorly. For hardware you publish alongside this project, the **CERN Open
Hardware Licence Version 2 – Strongly Reciprocal** gives hardware the same share-alike terms the
AGPL gives the software: <https://ohwr.org/cern_ohl_s_v2.txt>.

## Documentation and build guides: CC BY-SA 4.0 (recommended)

For guides, photos and diagrams: <https://creativecommons.org/licenses/by-sa/4.0/>.

## Your data

Your projects, designs, readings and build guides are yours. Nothing in these licences applies
to data you create with the software.

## The Nutrient Dosing Machine

The 3D model (`public/models/ndm-v3.bin` and `ndm-v3-light.bin`), the list of its parts and the project made from them
(`server/machines/`) come from the
[Nutrient Dosing Machine](https://github.com/kfost-source/nutrient-dosing-machine), Copyright (c) 2026
Kurt Foster. Its hardware design is licensed under **CERN-OHL-P-2.0**
(<https://ohwr.org/cern_ohl_p_v2.txt>), and its programs under MIT. The model here was changed: it was turned into triangles
and simplified for the screen, see [docs/models.md](docs/models.md).

## Font

The app uses **DM Sans**, under the SIL Open Font License 1.1. The files and the licence are in `public/fonts/`.

## Third-party code

The hub, browser app and node client have **no third-party runtime dependencies**. The optional
in-app brainstorming feature uses `@anthropic-ai/sdk` (MIT licence) for Claude only if you install
it; its ChatGPT option needs no package. Claude and ChatGPT themselves are commercial services that
you choose to connect; the hub works without either.

## Right to repair

Design choices that follow from the project's aims, and that contributions should keep:

- No vendor cloud, account or proprietary hub is ever required.
- Open, documented protocols (see `hardware/README.md`).
- Standard parts available from more than one supplier, with a full bill of materials.
- Every automated function has a manual override.
