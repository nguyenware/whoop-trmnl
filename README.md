# Apple Watch Readiness → TRMNL

An Apple Watch "readiness" dashboard for TRMNL e-ink displays. It started life as a WHOOP plugin,
which is why the Cloudflare Worker is still named `whoop-trmnl`. It now runs entirely on Apple Health
data; the WHOOP API is no longer used.

![Layouts](docs/layouts.png)

## How it works

```
Apple Watch → Apple Health → "Readiness Sync" Shortcut ──POST /ingest──▶ Cloudflare Worker (KV)
                                                                              │
                                              TRMNL device ◀──polls GET /─────┘
```

- **Shortcut** (`shortcut/README.md`) reads raw Health samples (sleep stages, HRV, resting HR,
  respiratory rate, blood oxygen, wrist temperature, active energy, steps) and posts them each morning.
- **Worker** (`worker/index.js`) picks the main sleep block, averages vitals over the hours you were
  asleep, keeps a rolling ~30-night baseline and 14-night history in KV, and serves a flat JSON payload.
- **TRMNL templates** (`trmnl/`) render full, half-horizontal, half-vertical and quadrant layouts.

### About the score
Apple does not expose its Readiness score to other apps. The Worker computes an **estimate** in the
same spirit: 0–10 with Apple's labels (Go for it 8–10, Ready 5–7, Pace yourself 2–4, Recover 0–1),
from overnight vitals vs. your baseline, last night's sleep, and yesterday's/today's activity.
It needs 7 nights of data before scoring.

## Repo layout

```
worker/index.js        Cloudflare Worker (ingest, baseline, scoring, TRMNL payload)
worker/wrangler.toml   Worker config (KV binding, optional TZ)
trmnl/*.liquid         TRMNL markup: full, half_horizontal, half_vertical, quadrant
shortcut/README.md     Step-by-step build guide for the "Readiness Sync" Shortcut
docs/layouts.png       Preview of all four layouts
```

## Setup

1. **Worker**
   ```bash
   cd worker
   wrangler deploy
   wrangler secret put WORKER_API_KEY   # any random string, e.g. openssl rand -hex 16
   ```
   Optional `TZ` var in `wrangler.toml` (default `America/Los_Angeles`).
2. **Shortcut** — build it from `shortcut/README.md`, run once with a 30-day look-back to seed the
   baseline, then add the two automations.
3. **TRMNL** — Private Plugin → Strategy **Polling** →
   `https://whoop-trmnl.<subdomain>.workers.dev/?api_key=<WORKER_API_KEY>`.
   Paste `trmnl/full.liquid`, `half_horizontal.liquid`, `half_vertical.liquid`, `quadrant.liquid`
   into the matching markup tabs.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/ingest` | `X-API-Key` | Shortcut payload (or Health Auto Export JSON) |
| `GET` | `/` | `X-API-Key` or `?api_key=` | TRMNL polling payload |
| `POST` | `/reset?confirm=yes` | `X-API-Key` | Clears the baseline and history |

## Payload fields (highlights)

| Field | Meaning |
|---|---|
| `readiness_score`, `readiness_label`, `readiness_factors[_text]` | Estimated score, label, top reasons |
| `vitals[]`, `hrv_status`, `rhr_status`, `resp_status`, `spo2_status`, `temp_status` | Typical / Favorable / Slightly off / Notably off / Learning |
| `hrv_sdnn_ms`, `resting_heart_rate`, `respiratory_rate`, `spo2_percentage`, `wrist_temp_dev_f` | Last night's values |
| `sleep_duration`, `sleep_start`, `sleep_end`, `sleep_*_duration`, `sleep_*_pct` | Sleep and stages |
| `sleep_consistency_pct`, `bedtime_spread_min`, `bedtime_avg`, `waketime_avg` | 7-night consistency |
| `sleep_debt`, `sleep_debt_hours`, `sleep_target` | 7-night debt vs 7.5 h |
| `trend_labels`, `trend_hrv[_pct]`, `trend_rhr[_pct]`, `trend_sleep[_pct]` | 7-night trends (`_pct` = bar heights) |
| `steps_today`, `steps_yesterday`, `steps_avg7`, `calories`, `calories_yesterday`, `calories_usual` | Activity |

Legacy WHOOP field names (`recovery_score` = readiness × 10, `day_strain` = today's calories vs a
usual day, etc.) are still emitted so older markup keeps rendering.

## Updating
- **Worker:** edit `worker/index.js`, then `cd worker && wrangler deploy`. The baseline in KV survives
  deploys; use `POST /reset?confirm=yes` and re-run the Shortcut with a 30-day look-back if a change
  affects how past nights are computed.
- **TRMNL:** paste the changed `.liquid` file into the matching markup tab of the private plugin.

## Notes
- HRV from Apple Watch is SDNN, not RMSSD — values run lower than WHOOP's.
- Sleep: when a night has Apple Watch stages, generic "Asleep" segments from other apps are ignored.
- Days under 50 active kcal (watch not worn) are excluded from the calorie baseline.
- The last ingest payload is kept in KV as `last_ingest` for debugging.
