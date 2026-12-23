# Detailed 3D models

Most projects are drawn from simple shapes that an AI agent or you describe (`server/schema.js`). A
machine can also have a detailed model that ships with the app. The first is the
[Nutrient Dosing Machine V3](https://github.com/kfost-source/nutrient-dosing-machine).

| File | What it holds |
|---|---|
| `public/models/ndm-v3.bin` | The shape, materials and shading of every part. Plain data, no program code. |
| `public/models/ndm-v3-light.bin` | The same parts in the same places with about half the triangles, for devices that draw slowly. |
| `public/js/models.js` | The list of models, and the code that unpacks one. |
| `server/machines/ndm3-parts.js` | Where each part is, in metres. |
| `server/machines/ndm3.js` | The project: the parts, the machine's signals, the pipes and the build guide. |
| `server/machines/ndm3-sim.js` | The simulator: the machine's own steps, with volumes, flows, pH and EC that agree with each other. |
| `public/js/ndm3.js` | The control screen, drawn once for the dashboard and once for the touchscreen on the model. |

`test/machine.test.js` checks that the model, the project, the control screen and the simulator name
the same devices, and that the simulator follows the same steps as a recording of the machine's own
controller program.

## Where the shape comes from

It is made from the machine's CAD assembly, version 3.11.0, not drawn by hand:

1. Every CAD part is turned into triangles and put in its place in the assembly.
2. Triangles that can't be seen from outside are left out, and the rest are reduced to the fewest
   that keep the outline. Parts that repeat, such as the eight zone valves, are stored once.
3. Each corner gets a fixed shade for how much light reaches it.
4. The colours and materials are the ones of the CAD assembly.

The machine has not been built yet, so the model shows the design. The numbers on the screens are simulated.

## Size

The model has about a million triangles. The file is 14.5 MB, and is sent compressed, as 4.7 MB. The hub reads
and compresses it when somebody first opens the 3D view of a project that uses it, so it slows down neither the
start of the hub nor the first screen. It is also not part of the copy that opens without the hub.

## Devices that draw slowly

- The light version (530,000 triangles, 8.1 MB, sent as 2.7 MB) is fetched first. The page measures how long
  the device takes to draw it. If that is more than 34 ms, the fine one is never fetched.
- Otherwise the fine one takes its place. If the fine one takes more than 34 ms, the light one is shown while the
  view turns, and the fine one again as soon as it is still. This ends only when the fine one takes less than
  20 ms, so the picture does not flip back and forth. What counts is the measured time, never the kind of device.
- While the view is still, a finished picture is kept. Only the moving drops and the touchscreen are drawn over it.
  When nothing moves, nothing is drawn, and neither is a view that is out of sight or in a hidden tab.
- While a level moves, the whole picture is drawn at most once a second. A lamp or valve shows at once, and on a
  slow device within a second. The drops move 20 times a second, on a slow device 10 times.
- A new model needs both versions, listed in `public/js/models.js`, with the same parts and boxes.

## The file format, EGM3

All numbers are little-endian.

| Bytes | Content |
|---|---|
| 4 | `EGM3` |
| 4 | Length of the header |
| ... | Header: JSON, filled up with spaces to a multiple of 4 |
| `vertices` x 10 | Corners: x, y, z (16 bits each), shade (8 bits), material number (8 bits), direction of the surface (2 x 8 bits) |
| `indices` x 2 | Triangles: three corner numbers each (16 bits), counted from the start of their range |

- The header has `lo` and `hi` (the box around the model, in metres; positions run from 0 to 16383
  between them), `materials` (red, green, blue, roughness, metal, opacity, glow) and `parts`.
- A part has its `box`, and `ranges` of `[first corner, first index, number of indices, see-through]`.
  `like` names the part whose shape it repeats. `fill` gives the lowest and highest liquid level and the
  material of the wall, for tanks.
- Corners are stored one column after another, each value as the difference to the one before it. For 16-bit
  columns the low bytes come first, then the high bytes. A triangle's corner is stored as its distance
  back from the next corner not used yet. This makes the file compress well.
- The direction of the surface at each corner comes from the CAD file, so round parts look round. It is stored as a point on a square,
  onto which the unit sphere is folded.

Y points up, the front faces +Z, and the origin is on the floor under the middle of the machine.
