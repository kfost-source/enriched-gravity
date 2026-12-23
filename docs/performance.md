# Speed and size

## Goals

- A click shows a response within **100 ms**.
- A screen opens from data on the same computer within **1 second**.
- No runtime dependencies and no build step.

## Results

Measured on 23 December 2026 (UTC) on a Windows 11 PC (Intel Core Ultra 5 225F, 16 GB, Node 26.15.1, Firefox 162.0.2).
Five runs each, back to back; the middle result, with the slowest in brackets. "Before" is version
0.1.0 as first published (commit 27002a4). "After" was measured before the app could open without the hub:
the download of the app's files in the background, for that purpose, is not included.

| | Before | After |
|---|---|---|
| Start-up to first page | 115 ms (118) | 104 ms (120) |
| Memory after 10 s idle | 67 MB | 57 MB |
| Page weight, sent | 191 KB | 77 KB |
| Page weight, unpacked | 186 KB | 207 KB |

| Same computer | Before | After |
|---|---|---|
| First visit, dashboard shows readings | 162 ms (191) | 130 ms (198) |
| First visit, all charts drawn | 191 ms (290) | 170 ms (199) |
| Reload, dashboard shows readings | 58 ms (107) | 41 ms (71) |
| Open the overview: responds / ready | 13 (25) / 21 ms (34) | 11 (14) / 13 ms (44) |
| Open a project: responds / ready | 8 (159) / 173 ms (231) | 5 (11) / 173 ms (217) |
| Open the dashboard tab: responds / ready | 6 (6) / 16 ms (20) | 7 (12) / 7 ms (12) |
| Flip a switch: responds | 2 ms (3) | 2 ms (7) |

| Slower connection, 150 ms added to every reply | Before | After |
|---|---|---|
| First visit, dashboard shows readings | 1353 ms (1371) | 1061 ms (1066) |
| First visit, all charts drawn | 2445 ms (2470) | 1378 ms (1393) |
| Reload, dashboard shows readings | 1282 ms (1316) | 986 ms (1017) |
| Open the overview: responds / ready | 7 (14) / 171 ms (172) | 9 (14) / 171 ms (179) |
| Open a project: responds / ready | 21 (24) / 327 ms (336) | 5 (22) / 174 ms (189) |
| Open the dashboard tab: responds / ready | 5 (5) / 173 ms (173) | 8 (11) / 8 ms (11) |
| Flip a switch: responds | 2 ms (7) | 4 ms (7) |

How to read this:

- Both goals are met on the same computer. Version 0.1.0 mostly met them too, apart from a slowest
  response of 159 ms when opening a project. The clearest gains are on a slower connection.
- Differences of a few milliseconds are noise. So is the memory figure: an earlier pair of runs
  gave 63 MB before and 66 MB after, so treat memory as unchanged.
- Other programs were running on the PC. Numbers from another computer are not comparable; measure
  both versions on the same one.
- Not measured: a real phone, and browsers other than Firefox.

## With a lot in it

50 simulated projects, all running, with a year of hourly history each and 30 days of single readings
for one of them. Measured on the same PC on 23 December 2026 (UTC), each at least five times;
the rows come from three runs of the tool:

| | Middle (slowest) | Goal |
|---|---|---|
| First visit, overview is there | 208 ms (351) | 1000 ms |
| Opening the app again, overview is there | 147 ms (152) | 1000 ms |
| Any click: responds | 4 to 29 ms (43) | 100 ms |
| Any screen or chart: ready | 6 to 181 ms (269) | 1000 ms |
| Switch: applied by the simulation | 11 ms (15) | 100 ms |
| Switch, while the hub reads 30 days of history for somebody else | 9 ms (12) | 100 ms |
| Live readings, scrolling, moving a chart: time per frame | 8 ms (42, once while scrolling) | 34 ms |

Over 5.5 minutes, in which the hub's regular look at its history came by once, no small question to it
took longer than 41 ms. The tool does not repeat this part.
Not measured: a small computer such as a Raspberry Pi, a phone, and many people at the same time.

```bash
npm run measure:scale
```

## Limits

GitHub checks start-up and memory for every change, on Linux and Windows. This needs no browser, and
the limits leave a lot of room, because GitHub's computers are slower and differ from day to day. They
catch a mistake and do not replace measuring. The download sizes are only shown, and never fail a change.

| | Limit |
|---|---|
| First screen when signed in, sent (without the 3D view, which is loaded later) | none, only shown |
| All files of the app, sent | none, only shown |
| Start-up to first page, middle of five | 2000 ms |
| Memory after 10 s idle | 150 MB |

```bash
npm run check:speed
```

The limits are in `tools/check-speed.js`.

## Method

`npm run measure` does all of this with temporary simulated data and an installed copy of Firefox:

1. **Start-up:** starts the hub and asks for the first page until it answers.
2. **Memory:** the hub's resident memory after 10 seconds with one simulated project and no page open.
3. **Page weight:** every file of the app loaded on a first visit to a dashboard, as sent over the network and after unpacking.
4. **Screens:** a real browser opens each screen with an empty cache. Times run from the navigation, or from the real click, until the browser has painted the change. "Responds" is the first visible change; "ready" is when the content is there (for a project, when its 3D view has been added).
5. Step 4 is repeated through a small relay that holds back each reply by 150 ms, to stand in for a remote or weak connection.

To compare with another version, unpack it somewhere and measure it the same way:

```bash
npm run measure -- --root /path/to/other/version
```
