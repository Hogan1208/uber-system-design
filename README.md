# 🚗 Uber System Design Academy — Staff Level

An interactive, offline platform for learning the **Uber / ride-hailing system design at staff-engineer depth**,
going from **one request on one server** to **a million requests per second across regions**.

- Every component deep-dived like a real interview: **interviewer ↔ staff-candidate conversations**, hard follow-ups,
  weak-vs-strong answer contrasts, and the hidden rubric.
- **Live labs** in every module: geo-index playgrounds (geohash / quadtree / H3-style hexes), matching simulators
  (greedy vs batched), surge heatmaps, Kafka partition/lag simulators, sharding & resharding, Sentinel-style failover,
  load shedding, multi-region failover, and more.
- A **runnable mini-Uber backend** (`server/`) with location ingestion, geo index, matching, ETA, surge, trips, payments,
  an event bus, a live dashboard and a load generator — plus a Docker mode with an nginx LB, N API replicas, and Redis locks.
- **Staff-level interview prep**: full mock transcripts, a branching "choose-your-answer" interview, 70+ hard questions
  with model answers, flashcards, incident-debugging puzzles, and a timed mock interview with curveballs.

- 🎬 **Narrated explainers for every page** — don't want to read? Press **▶ Watch the explainer** on any page
  (or **🎬 Watch the explainers instead** on the home page). A video-like player talks you through the page step by step,
  **spotlights the exact part it is explaining** ("Step 4 · Read replicas"), shows an animated visual, and drives the labs
  for you (clicks the buttons, moves the sliders) with "Your turn" pauses. See [TOURS.md](TOURS.md).

## Start the platform

No build step. Pick one:

```bash
cd uber-system-design

# Option 1 — the practical server (also serves the platform + live dashboard)
node server/index.js            # → http://localhost:7070
                                #   dashboard: http://localhost:7070/server/dashboard.html

# Option 2 — static only
python3 -m http.server 8766     # → http://localhost:8766
```

Stop with `Ctrl + C`. You can also open `index.html` directly from disk (the live-server lab then uses its in-browser fallback).

See [`server/README.md`](server/README.md) for the load generator, chaos experiments and the Docker scale-out mode.

## Watching the explainers

| Action | How |
|---|---|
| Start | **▶ Watch the explainer** at the top of a page, the floating **🎬 Explain this page** button, or add `?tour` to the URL (e.g. `http://localhost:7070/#/scaling-journey?tour`) |
| Watch the whole course | Home page → **🎬 Watch the explainers instead** — each page's explainer plays and then continues to the next page |
| Controls | `Space` play/pause · `←` / `→` previous/next step · `Esc` close · ☰ chapters · speed 0.8–1.7× · 🔊 voice on/off (captions only) |

Narration uses your browser's built-in speech (Chrome/Edge/Safari; best voices: macOS "Samantha", Chrome "Google US English").
With voice off the steps advance on a timer and you read the captions.

## Curriculum

| Section | Modules |
|---|---|
| 🎯 Interview framing | Requirements & estimation · APIs, protocols & data model · High-level architecture & life of a ride · **Whiteboard HLD: interactive diagrams for every scaling stage (0 → 5), the final interview HLD and 5 deep-dive boards, with diff highlighting, animated flows, a drawing coach and a recall drill** |
| 📈 Scaling journey 1 → 1M | The scaling journey · Application tier scaling (LB, Ringpop-style rings, autoscaling) · Database scaling (replicas, sharding, resharding) · Caching, Kafka & async |
| 🚗 Core deep dives | Location ingestion · Geospatial indexing (geohash, quadtree, S2, H3) · Matching & dispatch · ETA, routing & maps · Real-time communication |
| 💳 Trips, pricing & payments | Surge pricing · Trip lifecycle (state machines, sagas, outbox) · Payments & double-entry ledger |
| 🌍 Reliability & global | Multi-region & cells · Reliability, load shedding & observability · Data/ML platform & fraud · Uber's real architecture evolution |
| 🧪 Practical lab | Run a mini-Uber & scale it |
| 🧠 Staff-level interview | Mock transcripts & deep dives · 70+ hard questions · Timed mock interview simulator |

## Project layout

```
index.html            app shell
assets/               core runtime (router, components, sim helpers) + theme
modules/NN-*.js       one file per topic
server/               runnable mini-Uber backend, dashboard, load generator, Docker mode
tours/NN-*.js         narrated explainer script for each module (engine: assets/tour.js + tour.css)
tools/validate.js     jsdom smoke test (cd tools && npm i && node validate.js)
tools/validate-tours.js  checks every explainer step targets something real on its page
AUTHORING.md          how to write/extend a module
TOURS.md              how to write/extend an explainer
```
