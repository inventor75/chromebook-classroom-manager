# How big a server do I need?

Measured with `tools/loadtest.mjs`, which starts a throwaway server and simulates Chromebooks and teachers
(one teacher watching each class of 25). Run it yourself: `node tools/loadtest.mjs --students 100,500,1000`.

Test machine: Intel i5-10400F (6 cores / 12 threads), Node 22, Linux. The server uses **one CPU core** (Node is
single-threaded), so "CPU" below is percent of one core. Memory stays around 160-180 MB in every test.

## Real frame sizes (measured on school Chromebooks)

| Picture | Size | When |
|---|---|---|
| Thumbnail (320 px) | 2-4 KB | every Chromebook in a class a teacher is watching |
| Zoomed (1280 px) | about 63 KB | only the student a teacher clicked on |

Nothing is sent while nobody is watching a class.

## Results

All Chromebooks watched at once, one zoomed student per class. Frames were 100% delivered with a 95th-percentile
delay of 3 ms in every row.

| Chromebooks | Today: thumbnail every 3 s, zoom every 1 s | Faster: thumbnail every 1 s, zoom every 0.5 s |
|---|---|---|
| 250 | 7% CPU, 8 Mbit/s | 15% CPU, 20 Mbit/s |
| 500 | 13% CPU, 17 Mbit/s | 29% CPU, 40 Mbit/s |
| 1000 | 26% CPU, 34 Mbit/s | 47% CPU, 80 Mbit/s |

A separate stress run (500 Chromebooks, a thumbnail every 250 ms, about 2000 frames per second) used 79% of one
core and still delivered every frame.

**Rule of thumb:** one modest CPU core handles a school of about 1000 Chromebooks watched at the same time. Frame
rate is not what limits the server; network bandwidth is (80 Mbit/s into the server for 1000 Chromebooks at the
faster rate, the same amount out to teachers). A 1 Gbit/s network card is plenty; a 100 Mbit/s one is not.

## Known limit: everyone connecting at once

Each Chromebook that connects makes the server update every teacher's view, so a mass reconnect gets slower
faster than the Chromebook count grows: 500 Chromebooks connected in 5 s, 1000 in 31 s, and 1500 or more had
not all connected after 60 s. It only happens when the server restarts (or after a network outage) and the
Chromebooks reconnect by themselves, but plan a restart outside class time for large schools.

## What limits the frame rate

The server is not the limit; the extension is. Chrome allows a Chromebook roughly two screen captures per second
(`chrome.tabs.captureVisibleTab`), so zoomed view tops out near 2 frames per second. For smooth video a different
capture method would be needed.

Set `FRAME_THUMB_MS` and `FRAME_FULL_MS` (milliseconds, 500 to 10000) in the server environment to change how
often watched Chromebooks send pictures. The server tells the extension, so no extension update is needed.
