# METROPOLIS

A digital twin of central New Delhi. It simulates every car on the real streets around Connaught
Place, in 3D, and answers one question: **what happens if we close this road?**

**[Try it in your browser](https://khushiatgithub.github.io/METROPOLIS/)**. Nothing to install: the C++ engine runs on your own
device as WebAssembly.

![Closing one block of Outer Circle at rush hour](docs/closure.jpg)

*One block of Outer Circle closed at rush hour. Red roads gained traffic, blue roads lost it.*

## What it does

- **Live city.** About 850 to 1,700 cars at once, streamed to the browser ten times a second. Drivers
  follow the car ahead, obey signals, give way, and choose routes by current travel time.
- **What-if tests.** Close a block or a whole street. The same trips are then sent through the city with
  and without the closure, six times each, and the result shows the change in trip time and where the
  traffic went. If the six runs disagree on the direction, it says there is no clear effect.
- **Adaptive signals.** Each junction can time its own lights from its queues (max-pressure control).

## Run it

You need Python 3.10+, Node 20+ and a C++17 compiler (`g++` or `clang++`).

```sh
pip install -r requirements.txt
cd web
npm install
npm run build
cd ..
python -m server
```

Open http://localhost:8000. The engine is compiled the first time.

| Command | What it does |
|---|---|
| `python -m pytest` | 23 tests, about 30 s (three need the WebAssembly build) |
| `python benchmark.py` | reproduce the table below, a few minutes |
| `python tune_signals.py` | search again for the best fixed timings |
| `python build_city.py --download` | rebuild from the latest OpenStreetMap data |
| `python build_wasm.py`, then `npm run demo` in `web` | build the online demo (needs Emscripten) |

## How it works

```
OpenStreetMap -> build_city.py -> network -> C++ engine -> FastAPI -> WebSocket -> React + Three.js
                                                              |
                                                           SQLite (experiments)
Online demo:   network -> the same C++ engine as WebAssembly, in web workers -> React + Three.js
```

| Part | File |
|---|---|
| Map import: junctions, lanes, signal phases | `build_city.py` |
| Traffic model, A* routing, signal control | `engine/engine.hpp` |
| Paired experiments | `server/engine.py` |
| SQL schema and street ranking | `server/store.py` |
| API and live streaming | `server/app.py` |
| 3D model | `web/src/scene.ts` |
| Server and in-browser backends behind one interface | `web/src/backend/` |

The A* estimate is the exact empty-road time to each destination. Traffic and closures only add to it,
so routes stay optimal while far fewer roads are searched.

## Results

Average door-to-door seconds per trip over 10 random seeds that were not used for tuning:

| Trips per hour | Untuned timers | Tuned timers | Adaptive | Adaptive vs tuned (range over seeds) |
|---|---|---|---|---|
| 6,000 | 256.1 | 240.4 | **236.3** | -1.7% (-2.2 to -1.2) |
| 12,000 | 268.8 | 251.6 | **243.6** | -3.1% (-3.6 to -2.6) |
| 20,000 (rush hour) | 326.2 | 288.7 | **282.3** | -2.2% (-5.7 to +0.7) |
| 25,000 (overload) | 417.9 | 408.6 | **366.9** | -9.5% (-30.0 to +18.2) |

Adaptive signals are clearly better than untuned timers (13% at rush hour), but only slightly better than
well-tuned ones, and at rush hour and above not on every seed. "Tuned" means the best of eight cycle
lengths at 20,000 trips per hour, with green time shared by traffic.

The engine ran 734 times faster than real time at rush hour, with up to 1,680 cars, on one laptop core.

The browser and native builds of the engine give the same time for every single trip; a test checks this
on x86 machines.

Checks on the model itself: a queue discharges at 1,851 cars per lane per hour (about 1,900 is typical of
real roads), and a rush hour checked at every step has no overlapping cars, no red lights run and no
lost cars.

## Limits

- **Trips are synthetic.** The streets are real, but there are no public counts here to calibrate
  against, so results compare options within the model. They do not predict real Delhi traffic.
- OpenStreetMap gives lanes for about one road in eight and heights for about one building in eight. The
  rest use defaults by road type and a 9 m height.
- Signals have two phases. There are no separate right-turn phases, turn bans, lane changes within a
  block, buses, two-wheelers or pedestrians. Crossing conflicts at small junctions are simplified.
- The server is for local use: it accepts connections from this computer only and has no accounts.

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the
[Open Database License](https://opendatacommons.org/licenses/odbl/).
