/**
 * Cloudflare Worker: WHOOP → TRMNL Data Proxy
 *
 * Returns a flat JSON object for TRMNL's Polling strategy. Authorized
 * requests always get a 200 so TRMNL keeps rendering: when WHOOP is
 * unreachable we serve the last good payload (stale: true) or, failing
 * that, an error payload the template turns into a helpful screen.
 */

const WHOOP_BASE = "https://api.prod.whoop.com/developer";
const TOKEN_URL  = "https://api.prod.whoop.com/oauth/oauth2/token";

// ── OAuth ────────────────────────────────────────────────────────────

async function requestToken(env, refreshToken) {
  const body = new URLSearchParams({
    grant_type:    "refresh_token",
    refresh_token: refreshToken,
    client_id:     env.WHOOP_CLIENT_ID.trim(),
    client_secret: env.WHOOP_CLIENT_SECRET.trim(),
    scope:         "offline", // required by WHOOP to receive a new refresh token
  });

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Token refresh failed (${res.status}): ${text}`);
  return JSON.parse(text);
}

async function refreshAccessToken(env) {
  const secretToken = env.WHOOP_REFRESH_TOKEN?.trim() || null;
  const kvToken     = env.WHOOP_KV ? await env.WHOOP_KV.get("refresh_token") : null;

  // WHOOP rotates refresh tokens, so the KV copy is normally the live one.
  // If it has gone bad (expired, or lost to a concurrent refresh), fall back
  // to the secret — re-running get_token.js and updating the secret then
  // recovers the Worker without touching KV by hand.
  const candidates = [...new Set([kvToken, secretToken].filter(Boolean))];
  if (candidates.length === 0) {
    throw new Error("No refresh token available. Set the WHOOP_REFRESH_TOKEN secret (see README Step 2).");
  }

  let lastErr;
  for (const refreshToken of candidates) {
    try {
      const data = await requestToken(env, refreshToken);
      if (env.WHOOP_KV) {
        if (data.refresh_token) await env.WHOOP_KV.put("refresh_token", data.refresh_token);
        await env.WHOOP_KV.put("access_token", data.access_token, {
          expirationTtl: Math.max(60, (data.expires_in ?? 3600) - 300),
        });
      }
      return data.access_token;
    } catch (err) {
      lastErr = err;
    }
  }

  // A concurrent request may have rotated the token under us — use its result.
  if (env.WHOOP_KV) {
    const cached = await env.WHOOP_KV.get("access_token");
    if (cached) return cached;
  }
  throw new Error(`${lastErr.message} — re-run oauth/get_token.js and update the WHOOP_REFRESH_TOKEN secret.`);
}

async function getAccessToken(env) {
  if (env.WHOOP_KV) {
    const cached = await env.WHOOP_KV.get("access_token");
    if (cached) return cached;
  }
  return refreshAccessToken(env);
}

// ── WHOOP API ────────────────────────────────────────────────────────

// Returns null instead of throwing on 404
async function whoopGet(path, token) {
  const res = await fetch(`${WHOOP_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = new Error(`WHOOP ${path} → ${res.status}: ${await res.text()}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function fetchWhoopData(token) {
  return Promise.all([
    whoopGet("/v2/recovery?limit=3", token),
    whoopGet("/v2/activity/sleep?limit=5", token),
    whoopGet("/v2/cycle?limit=1", token),
  ]);
}

// ── Formatting ───────────────────────────────────────────────────────

function fmtDuration(ms) {
  if (!ms) return "—";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

// "-07:00" → -420
function offsetMinutes(tz) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(tz ?? "");
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

// Shift a timestamp into the wearer's local time; read it back with UTC getters.
function toLocal(iso, tz) {
  if (!iso) return null;
  return new Date(Date.parse(iso) + offsetMinutes(tz) * 60000);
}

function fmtClock(d) {
  if (!d) return null;
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}

const DAYS   = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate(d) {
  return `${DAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function recoveryColor(score) {
  if (score >= 67) return "green";
  if (score >= 34) return "yellow";
  return "red";
}

function recoveryLabel(score) {
  if (score >= 67) return "Primed";
  if (score >= 34) return "Maintaining";
  return "Recovering";
}

function strainLabel(strain) {
  if (strain >= 18) return "All Out";
  if (strain >= 14) return "Strenuous";
  if (strain >= 10) return "Moderate";
  return "Light";
}

const round  = (v) => (v != null ? Math.round(v) : null);
const fixed1 = (v) => (v != null ? v.toFixed(1) : null);
const pct    = (part, whole) => (part != null && whole ? Math.round((part / whole) * 100) : 0);

function buildPayload(recoveryData, sleepData, cycleData) {
  const recs  = recoveryData?.records ?? [];
  const rec   = recs.find((r) => r.score_state === "SCORED") ?? recs[0] ?? null;
  const cycle = cycleData?.records?.[0] ?? null;

  const sleeps = sleepData?.records ?? [];
  const sleep  = sleeps.find((s) => s.nap === false && s.score_state === "SCORED")
              ?? sleeps.find((s) => s.nap === false)
              ?? sleeps[0] ?? null;

  const rs     = rec?.score ?? null;
  const ss     = sleep?.score ?? null;
  const stages = ss?.stage_summary ?? null;
  const need   = ss?.sleep_needed ?? null;
  const cs     = cycle?.score ?? null;

  const recScore = round(rs?.recovery_score);
  const strain   = cs?.strain ?? null;

  const inBedMs  = stages?.total_in_bed_time_milli ?? null;
  const awakeMs  = stages?.total_awake_time_milli ?? 0;
  const asleepMs = inBedMs != null ? inBedMs - awakeMs : null;
  const needMs   = need
    ? (need.baseline_milli ?? 0) + (need.need_from_sleep_debt_milli ?? 0)
      + (need.need_from_recent_strain_milli ?? 0) + (need.need_from_recent_nap_milli ?? 0)
    : null;

  const tz  = cycle?.timezone_offset ?? sleep?.timezone_offset ?? rec?.timezone_offset ?? null;
  const now = toLocal(new Date().toISOString(), tz);

  return {
    // Recovery
    recovery_score:        recScore,
    recovery_color:        recScore != null ? recoveryColor(recScore) : "unknown",
    recovery_label:        recScore != null ? recoveryLabel(recScore) : null,
    recovery_calibrating:  rs?.user_calibrating ?? false,
    hrv_rmssd_milli:       round(rs?.hrv_rmssd_milli),
    resting_heart_rate:    rs?.resting_heart_rate ?? null,
    spo2_percentage:       fixed1(rs?.spo2_percentage),
    skin_temp_celsius:     fixed1(rs?.skin_temp_celsius),
    skin_temp_fahrenheit:  rs?.skin_temp_celsius != null ? ((rs.skin_temp_celsius * 9 / 5) + 32).toFixed(1) : null,

    // Sleep
    sleep_performance_pct: round(ss?.sleep_performance_percentage),
    sleep_efficiency_pct:  round(ss?.sleep_efficiency_percentage),
    sleep_consistency_pct: round(ss?.sleep_consistency_percentage),
    respiratory_rate:      fixed1(ss?.respiratory_rate),
    sleep_duration:        fmtDuration(asleepMs),
    sleep_time_in_bed:     fmtDuration(inBedMs),
    sleep_needed:          fmtDuration(needMs),
    sleep_deep_duration:   fmtDuration(stages?.total_slow_wave_sleep_time_milli),
    sleep_rem_duration:    fmtDuration(stages?.total_rem_sleep_time_milli),
    sleep_light_duration:  fmtDuration(stages?.total_light_sleep_time_milli),
    sleep_awake_duration:  fmtDuration(stages?.total_awake_time_milli),
    sleep_deep_pct:        pct(stages?.total_slow_wave_sleep_time_milli, inBedMs),
    sleep_rem_pct:         pct(stages?.total_rem_sleep_time_milli, inBedMs),
    sleep_light_pct:       pct(stages?.total_light_sleep_time_milli, inBedMs),
    sleep_awake_pct:       pct(stages?.total_awake_time_milli, inBedMs),
    sleep_disturbances:    stages?.disturbance_count ?? null,
    sleep_start:           fmtClock(toLocal(sleep?.start, sleep?.timezone_offset)),
    sleep_end:             fmtClock(toLocal(sleep?.end, sleep?.timezone_offset)),

    // Strain
    day_strain:            fixed1(strain),
    strain_pct:            strain != null ? Math.min(100, Math.round((strain / 21) * 100)) : 0,
    strain_label:          strain != null ? strainLabel(strain) : null,
    avg_heart_rate:        cs?.average_heart_rate ?? null,
    max_heart_rate:        cs?.max_heart_rate ?? null,
    kilojoules:            round(cs?.kilojoule),
    calories:              cs?.kilojoule != null ? Math.round(cs.kilojoule / 4.184) : null,

    // Meta
    score_state:           recs[0]?.score_state ?? "UNKNOWN",
    date_label:            fmtDate(now),
    updated_local:         fmtClock(now),
    last_updated:          new Date().toISOString(),
    stale:                 false,
    error:                 null,
  };
}

// ── Handler ──────────────────────────────────────────────────────────

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type":                "application/json",
      "Cache-Control":               "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export default {
  async fetch(request, env) {
    const apiKey = request.headers.get("X-API-Key") || new URL(request.url).searchParams.get("api_key");
    if (apiKey !== env.WORKER_API_KEY) {
      return json({ error: "Unauthorized" }, 401);
    }

    try {
      let token = await getAccessToken(env);
      let data;
      try {
        data = await fetchWhoopData(token);
      } catch (err) {
        if (err.status !== 401) throw err;
        token = await refreshAccessToken(env);
        data = await fetchWhoopData(token);
      }

      const payload = buildPayload(...data);
      if (env.WHOOP_KV) await env.WHOOP_KV.put("last_payload", JSON.stringify(payload));
      return json(payload);

    } catch (err) {
      console.error(err);
      const last = env.WHOOP_KV ? await env.WHOOP_KV.get("last_payload", "json") : null;
      if (last) return json({ ...last, stale: true, error: err.message });
      return json({ error: err.message, stale: false, last_updated: new Date().toISOString() });
    }
  },
};
