# Readiness Sync — Apple Shortcut

One Shortcut that reads raw Apple Health samples and POSTs them to the Worker's `/ingest`
endpoint. The Worker does all the math (sleep window, overnight averages, baselines, score).

## Build

All of this goes into **one** Shortcut named **Readiness Sync**, top to bottom.

### 1. Look-back
1. **Number** → `1`
2. **Set Variable** → `Days`
3. **Calculate** → `Days + 2`
4. **Set Variable** → `KcalDays`

### 2. Sleep
1. **Find Health Samples** — Type **Sleep Analysis**, Start Date *is in the last* `Days` days, sort by Start Date (oldest first). No Source filter (it matches nothing in Shortcuts).
2. **Set Variable** → `sleep_samples`
3. **Get Details of Health Sample** → Value (from `sleep_samples`) → **Set Variable** `sleep_value`
4. **Get Details** → Start Date → **Format Date** (ISO 8601, include time) → **Set Variable** `sleep_start`
5. **Get Details** → End Date → **Format Date** (ISO 8601, include time) → **Set Variable** `sleep_end`

### 3. Per-metric blocks
Same 5-action pattern for each row: **Find Health Samples** → **Set Variable** `<name>_samples` →
**Get Details** Value → **Set Variable** `<name>_value` → **Get Details** Start Date → **Format Date**
(ISO 8601) → **Set Variable** `<name>_start`.

| Health type | Name | Window | Group by |
|---|---|---|---|
| Heart Rate Variability | `hrv` | last `Days` days | — |
| Resting Heart Rate | `rhr` | last `Days` days | — |
| Respiratory Rate | `resp` | last `Days` days | — |
| Blood Oxygen Saturation | `spo2` | last `Days` days | — |
| Wrist Temperature | `temp` | last `Days` days | — |
| Active Energy | `kcal` | last `KcalDays` days | Day |
| Steps | `steps` | last `KcalDays` days | Day |

### 4. Send
**Get Contents of URL**
- URL: `https://whoop-trmnl.<subdomain>.workers.dev/ingest`
- Method: POST
- Header: `X-API-Key` = your `WORKER_API_KEY`
- Request Body: JSON, **Text** fields whose values are the variable *pills* (not typed names):
  `sleep_value`, `sleep_start`, `sleep_end`, `hrv_value`, `hrv_start`, `rhr_value`, `rhr_start`,
  `resp_value`, `resp_start`, `spo2_value`, `spo2_start`, `temp_value`, `temp_start`,
  `kcal_value`, `kcal_start`, `steps_value`, `steps_start`

## First run (seed the baseline)
1. Set the Number to **30**, run once. Response should be `"ok": true` with `baseline_nights` ≈ 30.
2. Set it back to **1**.

## Automations
Shortcuts → Automation → **+**, both **Run Immediately**:
- **Alarm → Is Stopped** → Readiness Sync
- **Time of Day → 8:15 AM, Daily** → Readiness Sync (backup; iOS blocks Health reads while locked)

Running more than once a day is safe — the Worker updates the same day instead of double counting.

## Troubleshooting
- **`baseline_nights: 0`, nothing parsed** — a JSON field holds typed text instead of a variable pill.
  The Worker stores the last payload in KV (`last_ingest`) for inspection.
- **Resting HR missing** — check `rhr_start` points at the RHR dates, not HRV's.
