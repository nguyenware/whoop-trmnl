# WHOOP → TRMNL Plugin

Displays your daily WHOOP recovery score, sleep metrics, and strain data on a TRMNL e-ink display.

![Dashboard preview](docs/preview.png)

```
┌──────────────────────────────────────────────────────────────┐
│   ╭────────╮   │ SLEEP              │ DAY STRAIN               │
│  ╱          ╲  │ 7h 10m             │ 11.4 / 21                │
│ │    78%     │ │ of 8h 09m needed   │ (MODERATE)               │
│ │  RECOVERY  │ │ 11:04 PM → 6:48 AM │ ████████████░░░░░░░░     │
│  ╲          ╱  │ ███▨▨▨▨∷∷∷∷∷∷∷∷□□  │ 0      10   14   18  21  │
│   ╰────────╯   │ Performance   86%  │ Calories    2214 kcal    │
│   (PRIMED)     │ Efficiency    93%  │ Avg HR        68 bpm     │
│                │ Consistency   74%  │ Max HR       164 bpm     │
├────────┬───────┴──┬──────────┬──────┴───┬──────────────────────┤
│ 82 ms  │ 52 bpm   │ 14.8 rpm │ 96.4%    │ 92.7°F               │
│ HRV    │ RESTING  │ RESP.    │ SpO₂     │ SKIN TEMP            │
└────────┴──────────┴──────────┴──────────┴──────────────────────┘
 WHOOP  [Wed, Sep 24 · Updated 7:15 AM]
```

---

## Architecture

```
TRMNL device  ──polls──▶  Cloudflare Worker  ──fetches──▶  WHOOP API
                          (handles OAuth,
                           token refresh,
                           data shaping)
```

TRMNL's **Polling** strategy hits your Worker URL every 15–60 minutes. The Worker uses your stored OAuth refresh token to get a fresh access token, calls three WHOOP endpoints in parallel, and returns a flat JSON object that TRMNL's Liquid template can render.

---

## Setup Guide

### Step 1 — Create a WHOOP Developer App

1. Go to [developer-dashboard.whoop.com](https://developer-dashboard.whoop.com) and sign in.
2. Click **Create App**.
3. Set the redirect URI to `http://localhost:3000/callback` (for the one-time token fetch).
4. Note your **Client ID** and **Client Secret**.
5. Enable these scopes: `offline`, `read:recovery`, `read:cycles`, `read:sleep`, `read:profile`, `read:body_measurement`.

### Step 2 — Get Your Refresh Token (one time only)

```bash
cd oauth/
npm install       # installs nothing; uses only Node built-ins
WHOOP_CLIENT_ID=xxx WHOOP_CLIENT_SECRET=yyy node get_token.js
```

Open the printed URL in your browser, authorize, and your terminal will print a `WHOOP_REFRESH_TOKEN`. **Save it securely.**

### Step 3 — Deploy the Cloudflare Worker

You need [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (Cloudflare's CLI):

```bash
npm install -g wrangler
wrangler login

cd worker/
wrangler deploy
```

Then store secrets (you'll be prompted for each value):

```bash
wrangler secret put WHOOP_CLIENT_ID
wrangler secret put WHOOP_CLIENT_SECRET
wrangler secret put WHOOP_REFRESH_TOKEN   # from Step 2
wrangler secret put WORKER_API_KEY        # make up a random string, e.g. openssl rand -hex 16
```

**Optional but recommended:** Add KV-based token caching (reduces API calls):

```bash
wrangler kv:namespace create "WHOOP_KV"
# copy the printed id, uncomment the [[kv_namespaces]] block in wrangler.toml, paste the id
wrangler deploy
```

Your Worker URL will be something like:
`https://whoop-trmnl.YOUR_SUBDOMAIN.workers.dev`

Test it:
```bash
curl "https://whoop-trmnl.YOUR_SUBDOMAIN.workers.dev/?api_key=YOUR_KEY"
```

You should see JSON like:
```json
{
  "recovery_score": 78,
  "hrv_rmssd_milli": 82,
  "resting_heart_rate": 52,
  "sleep_performance_pct": 84,
  "sleep_duration": "7h 48m",
  ...
}
```

### Step 4 — Create the TRMNL Private Plugin

1. In TRMNL, go to **Plugins → Private Plugin → Add**.
2. **Name:** WHOOP Dashboard (or whatever you like).
3. **Strategy:** Polling.
4. **Polling URL:**
   ```
   https://whoop-trmnl.YOUR_SUBDOMAIN.workers.dev/?api_key=YOUR_KEY
   ```
5. Click **Edit Markup**, open the **Full** tab, and paste the contents of `trmnl/markup.html`.
6. Save, click **Force Refresh**, and add the plugin to your playlist.

---

## Available Template Variables

| Variable | Type | Description |
|---|---|---|
| `recovery_score` | integer | Recovery % (0–100), latest *scored* recovery |
| `recovery_color` | string | `green` / `yellow` / `red` |
| `recovery_label` | string | `Primed` / `Maintaining` / `Recovering` |
| `recovery_calibrating` | boolean | WHOOP is still calibrating (first weeks) |
| `hrv_rmssd_milli` | integer | HRV in milliseconds |
| `resting_heart_rate` | integer | RHR in bpm |
| `spo2_percentage` | string | Blood oxygen % (4.0+ only) |
| `skin_temp_celsius` / `skin_temp_fahrenheit` | string | Skin temp (4.0+ only) |
| `sleep_performance_pct` | integer | Sleep performance % |
| `sleep_efficiency_pct` | integer | Sleep efficiency % |
| `sleep_consistency_pct` | integer | Sleep consistency % |
| `sleep_duration` | string | Time asleep (in bed minus awake), e.g. `"7h 10m"` |
| `sleep_time_in_bed` | string | Total time in bed |
| `sleep_needed` | string | WHOOP's sleep need for the night |
| `sleep_deep_duration` / `sleep_rem_duration` / `sleep_light_duration` / `sleep_awake_duration` | string | Stage durations |
| `sleep_deep_pct` / `sleep_rem_pct` / `sleep_light_pct` / `sleep_awake_pct` | integer | Stage share of time in bed |
| `sleep_disturbances` | integer | Disturbance count |
| `sleep_start` / `sleep_end` | string | Local bed/wake time, e.g. `"11:04 PM"` |
| `respiratory_rate` | string | Breaths per minute |
| `day_strain` | string | Strain score (0–21 scale) |
| `strain_pct` | integer | Strain as % of 21 (for bars) |
| `strain_label` | string | `Light` / `Moderate` / `Strenuous` / `All Out` |
| `avg_heart_rate` / `max_heart_rate` | integer | Heart rate over the current cycle |
| `calories` / `kilojoules` | integer | Energy burned |
| `score_state` | string | `SCORED` / `PENDING_SCORE` / `UNSCORABLE` |
| `date_label` / `updated_local` | string | Wearer's local date and time of this fetch |
| `last_updated` | string | ISO timestamp (UTC) |
| `stale` | boolean | `true` when WHOOP failed and this is the last good payload |
| `error` | string | Why the last WHOOP fetch failed (null when fine) |

---

## Customization Tips

**Celsius skin temperature:** Change `{% assign temp_unit = "F" %}` at the top of the markup to `"C"`.

**Show only recovery (minimal layout):** Remove the two `wh-col` divs after the recovery ring.

**Refresh rate:** In TRMNL plugin settings, set the refresh interval. 30–60 minutes is ideal since WHOOP data updates after sleep/workouts are processed, not in real time.

---

## File Structure

```
whoop-trmnl/
├── worker/
│   ├── index.js         ← Cloudflare Worker (deploy this)
│   └── wrangler.toml    ← Deployment config
├── trmnl/
│   └── markup.html      ← Paste into TRMNL plugin editor
├── oauth/
│   └── get_token.js     ← One-time OAuth helper
└── README.md
```

---

## Troubleshooting

**The TRMNL screen says "WHOOP data unavailable":** The Worker couldn't reach WHOOP and has no cached data yet. The message under the title is the exact error. Most often it's `Token refresh failed (400) … invalid_grant`: see below.

**Title bar says "Stale: WHOOP sync failed":** The screen shows the last good data. Open the polling URL in a browser to see the `error` field.

**Token refresh fails (`invalid_grant`):** WHOOP rotates the refresh token on every refresh, and the Worker keeps the live one in KV. If it gets lost (the device was offline for a long time, or two refreshes raced), re-run `get_token.js` and `wrangler secret put WHOOP_REFRESH_TOKEN`. The Worker falls back to the secret automatically when the KV token is rejected; you don't need to clear KV.

**Worker returns 401:** Check that `WORKER_API_KEY` secret matches the `api_key` query param.

**Nothing changes after editing markup:** Click **Force Refresh** on the plugin; TRMNL skips re-rendering when the data hasn't changed.

**`score_state` shows `PENDING_SCORE`:** WHOOP hasn't scored today's recovery yet. The dashboard keeps showing the previous scored recovery until it does.

**SpO2 / skin temp are empty:** These are WHOOP 4.0+ only features.
