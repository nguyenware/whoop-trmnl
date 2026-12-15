/**
 * readiness-trmnl (deployed as the `whoop-trmnl` Worker)
 *
 * Apple Watch → Health Auto Export → this Worker → TRMNL (polling)
 *
 *   POST /ingest   Health Auto Export "REST API" automation (JSON, Days aggregation,
 *                  Summarize on). Auth: X-API-Key header = WORKER_API_KEY.
 *   GET  /         TRMNL polling endpoint (X-API-Key header or ?api_key=).
 *                  Returns the old WHOOP field names (so existing Liquid markup keeps
 *                  rendering) plus new readiness_* fields.
 *
 * The readiness score is an ESTIMATE modelled on Apple's Readiness (0–10, labels
 * Go for it / Ready / Pace yourself / Recover). Apple does not expose its score.
 * Baselines: rolling ~30-night mean/SD per metric, kept in KV.
 */

const TZ_DEFAULT = "America/Los_Angeles";
// index: 0 hrv, 1 rhr, 2 resp, 3 spo2, 4 wrist temp (°C), 5 sleep h, 6 active kcal
const FLOORS = [4, 1.5, 0.4, 0.8, 0.17, 0.5, 100];
const N = 7;
const empty = () => Array(N).fill(null);

// ── time helpers ────────────────────────────────────────────────────────────
function localParts(tz, d = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false,
  }).formatToParts(d);
  const g = (t) => f.find((p) => p.type === t)?.value;
  const hour = Number(g("hour")) % 24;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hour, minute: Number(g("minute")), weekday: g("weekday") };
}
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const fmtDate = (p) => `${p.weekday}, ${MONTHS[Number(p.date.slice(5, 7)) - 1]} ${Number(p.date.slice(8, 10))}`;
const fmtClockHM = (h, m) => `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
function clockFromStamp(s) {
  // "2026-12-04 06:41:00 -0800" → "6:41 AM" (already local time)
  const m = /\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/.exec(s ?? "");
  return m ? fmtClockHM(Number(m[1]), Number(m[2])) : null;
}
function fmtHours(h) {
  if (h == null || !isFinite(h)) return "—";
  const mins = Math.round(h * 60);
  const hh = Math.floor(mins / 60), mm = mins % 60;
  return hh ? `${hh}h ${String(mm).padStart(2, "0")}m` : `${mm}m`;
}
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const r0 = (v) => (v == null ? null : Math.round(v));
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

// ── payload parsing ─────────────────────────────────────────────────────────
// Returns { [date]: { v: [7], detail: {...} } }
function parseHae(body) {
  const metrics = body?.data?.metrics ?? [];
  const days = {};
  const day = (d) => (days[d] ??= { v: empty(), detail: {} });
  for (const mt of metrics) {
    const name = String(mt?.name ?? "").toLowerCase();
    const units = String(mt?.units ?? "").toLowerCase();
    for (const pt of mt?.data ?? []) {
      const q = num(pt?.qty);
      if (name === "sleep_analysis") {
        const key = String(pt.sleepEnd ?? pt.inBedEnd ?? pt.date ?? "").slice(0, 10);
        if (!key) continue;
        const core = num(pt.core) ?? 0, deep = num(pt.deep) ?? 0, rem = num(pt.rem) ?? 0;
        const total = Math.max(num(pt.totalSleep) ?? 0, num(pt.asleep) ?? 0, core + deep + rem);
        if (total <= 0) continue;
        const D = day(key);
        D.v[5] = total;
        Object.assign(D.detail, {
          deep, rem, core, awake: num(pt.awake) ?? 0,
          inBed: num(pt.inBed), start: pt.sleepStart ?? pt.inBedStart ?? null, end: pt.sleepEnd ?? pt.inBedEnd ?? null,
        });
        continue;
      }
      const key = String(pt?.date ?? "").slice(0, 10);
      if (!key) continue;
      const D = day(key);
      if (name.includes("variability")) D.v[0] = q;
      else if (name.includes("resting_heart")) D.v[1] = q;
      else if (name.includes("respiratory")) D.v[2] = q;
      else if (name.includes("oxygen")) D.v[3] = q != null && q <= 1 ? q * 100 : q;
      else if (name.includes("wrist")) D.v[4] = q != null && (units.includes("f") || q > 50) ? (q - 32) * 5 / 9 : q;
      else if (name === "active_energy") D.v[6] = q != null && units === "kj" ? q / 4.184 : q;
      else if (name === "heart_rate") { D.detail.hrAvg = num(pt.Avg); D.detail.hrMax = num(pt.Max); }
    }
  }
  return days;
}

// ── Apple Shortcut payload ("shortcut-1") ───────────────────────────────────
// Flat JSON of newline-separated text fields, as Shortcuts produces from lists:
//   sleep_value / sleep_start / sleep_end / sleep_source
//   hrv_value / hrv_start, rhr_*, resp_*, spo2_*, temp_*   (value + start)
//   kcal_value / kcal_start   (Active Energy grouped by Day, last 2 days)
// The Worker picks the main sleep block and averages vitals inside it,
// the way Apple's Vitals app measures overnight.
const lines = (f) => (Array.isArray(f) ? f : String(f ?? "").split(/\r?\n/)).map((x) => String(x).trim()).filter((x) => x !== "");
const toNum = (x) => { const n = parseFloat(String(x).replace(/,/g, "")); return isFinite(n) ? n : null; };
const toMs = (x) => { const t = Date.parse(String(x)); return isFinite(t) ? t : null; };
function series(body, key, withEnd = false) {
  const v = lines(body[`${key}_value`]), s = lines(body[`${key}_start`]);
  const e = withEnd ? lines(body[`${key}_end`]) : [], src = lines(body[`${key}_source`]);
  const out = [];
  for (let i = 0; i < Math.min(v.length, s.length); i++) {
    const t = toMs(s[i]);
    if (t == null) continue;
    out.push({ v: v[i], n: toNum(v[i]), t, e: withEnd ? toMs(e[i]) : null, src: src[i] ?? "" });
  }
  return out;
}
function localStamp(tz, ms) {
  const p = localParts(tz, new Date(ms));
  return `${p.date} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
function parseShortcut(body, tz, nowMs = Date.now()) {
  const days = {};
  const day = (d) => (days[d] ??= { v: empty(), detail: {} });
  const today = localParts(tz, new Date(nowMs)).date;
  const dateOf = (ms) => localParts(tz, new Date(ms)).date;
  // sleep: prefer Apple Watch segments when present (Whoop etc. also write sleep)
  let segs = series(body, "sleep", true).filter((x) => x.e != null && x.e > x.t);
  const isWatch = (x) => /watch/i.test(x.src);
  if (segs.some(isWatch)) segs = segs.filter(isWatch);
  const stage = (v) => { v = v.toLowerCase(); return v.includes("deep") ? "deep" : v.includes("rem") ? "rem" : v.includes("core") ? "core" : v.includes("awake") ? "awake" : v.includes("bed") ? "inbed" : v.includes("asleep") ? "asleep" : null; };
  segs = segs.map((x) => ({ ...x, st: stage(x.v) })).filter((x) => x.st && x.st !== "inbed").sort((a, b) => a.t - b.t);
  // cluster into blocks (gap < 90 min); the biggest block ending on a date is that date's night
  const blocks = [];
  for (const sg of segs) {
    const b = blocks[blocks.length - 1];
    if (b && sg.t - b.end < 90 * 60e3) { b.items.push(sg); b.end = Math.max(b.end, sg.e); }
    else blocks.push({ start: sg.t, end: sg.e, items: [sg] });
  }
  const hrs = (b, k) => b.items.filter((x) => x.st === k).reduce((a, x) => a + (x.e - x.t), 0) / 3600e3;
  // staged sleep wins: when a block has Apple Watch stages (Core/Deep/REM), drop generic
  // "Asleep" segments other apps write (Whoop etc.) so they are not double counted
  for (const b of blocks) {
    if (b.items.some((x) => x.st === "deep" || x.st === "rem" || x.st === "core")) {
      b.items = b.items.filter((x) => x.st !== "asleep");
      b.start = Math.min(...b.items.map((x) => x.t));
      b.end = Math.max(...b.items.map((x) => x.e));
    }
  }
  const nights = {};
  for (const b of blocks) {
    b.asleep = hrs(b, "deep") + hrs(b, "rem") + hrs(b, "core") + hrs(b, "asleep");
    if (b.asleep < 2) continue; // naps
    const d = dateOf(b.end);
    if (!nights[d] || b.asleep > nights[d].asleep) nights[d] = b;
  }
  const hrv = series(body, "hrv"), resp = series(body, "resp"), spo2 = series(body, "spo2");
  const rhr = series(body, "rhr"), temp = series(body, "temp");
  const mean = (arr) => (arr.length ? arr.reduce((a, x) => a + x.n, 0) / arr.length : null);
  const win = (arr, lo, hi) => arr.filter((x) => x.n != null && x.t >= lo && x.t <= hi);
  const lastOn = (arr, d) => { const r = arr.filter((x) => x.n != null && dateOf(x.t) === d).sort((a, b) => b.t - a.t); return r.length ? r[0].n : null; };
  for (const [d, b] of Object.entries(nights)) {
    const D = day(d), lo = b.start - 30 * 60e3, hi = b.end + 30 * 60e3;
    D.v[5] = b.asleep;
    Object.assign(D.detail, { deep: hrs(b, "deep"), rem: hrs(b, "rem"), core: hrs(b, "core") + hrs(b, "asleep"),
      awake: hrs(b, "awake"), inBed: (b.end - b.start) / 3600e3, start: localStamp(tz, b.start), end: localStamp(tz, b.end) });
    D.v[0] = mean(win(hrv, lo, hi));
    D.v[2] = mean(win(resp, lo, hi));
    const o2 = mean(win(spo2, lo, hi));
    D.v[3] = o2 != null && o2 <= 1 ? o2 * 100 : o2;
    const tw = win(temp, lo - 6 * 3600e3, hi + 6 * 3600e3);
    const tmp = tw.length ? tw[tw.length - 1].n : lastOn(temp, d);
    D.v[4] = tmp != null && tmp > 50 ? (tmp - 32) * 5 / 9 : tmp;
  }
  // resting HR: Apple writes one per day
  for (const x of rhr) if (x.n != null && nights[dateOf(x.t)]) day(dateOf(x.t)).v[1] = lastOn(rhr, dateOf(x.t));
  if (!nights[today]) {
    // no main sleep yet today: fall back to the last 12 hours for HRV / resting HR
    const T = day(today);
    T.v[0] = mean(hrv.filter((x) => x.n != null && nowMs - x.t < 12 * 3600e3));
    T.v[1] = lastOn(rhr, today);
  } else if (day(today).v[1] == null) day(today).v[1] = lastOn(rhr, today);
  // active energy daily totals (Group by Day)
  for (const k of series(body, "kcal")) {
    if (k.n == null || k.n < 50) continue; // days the watch was not worn
    const D = day(dateOf(k.t));
    D.v[6] = (D.v[6] ?? 0) + k.n;
  }
  for (const k of series(body, "steps")) {
    if (k.n == null) continue;
    const D = day(dateOf(k.t));
    D.steps = (D.steps ?? 0) + k.n;
  }
  return days;
}

// ── baseline / state ────────────────────────────────────────────────────────
function newState() {
  return { d: null, n: 0, m: empty(), s: Array(N).fill(0), p: empty(), pd: {}, ky: null, kyDate: null, updated: null };
}
function commit(st, vals) {
  if (!vals.some((x) => x != null)) return;
  st.n += 1;
  const a = 1 / Math.min(st.n, 30);
  for (let i = 0; i < N; i++) {
    const x = vals[i], mo = st.m[i], so = st.s[i] ?? 0;
    if (x == null) continue;
    if (mo == null) { st.m[i] = r2(x); st.s[i] = 0; continue; }
    st.m[i] = r2(mo + a * (x - mo));
    st.s[i] = r2(Math.sqrt((1 - a) * (so * so + a * (x - mo) ** 2)));
  }
}
function record(st, d, v, det, steps) {
  st.h = (st.h ?? []).filter((x) => x.d !== d);
  st.h.push({ d, hrv: v[0] != null ? r2(v[0]) : null, rhr: v[1] != null ? r2(v[1]) : null, sl: v[5] != null ? r2(v[5]) : null,
    st: det?.start ?? null, en: det?.end ?? null, steps: steps != null ? Math.round(steps) : null });
  st.h.sort((a, b) => (a.d < b.d ? -1 : 1));
  st.h = st.h.slice(-14);
}
function ingest(st, days, nowLocal) {
  const today = nowLocal.date;
  const morning = nowLocal.hour < 11;
  // roll forward the pending day if the calendar moved on
  // a full-day calorie total for the pending day beats the morning partial
  if (st.d && days[st.d]?.v[6] != null) st.p[6] = r0(days[st.d].v[6]);
  if (st.d && days[st.d]?.steps != null) st.psteps = Math.round(days[st.d].steps);
  if (st.d && st.d < today) {
    commit(st, st.p);
    record(st, st.d, st.p, st.pd, st.psteps);
    st.ky = st.p[6]; st.kyDate = st.d; st.ysteps = st.psteps ?? null;
    st.p = empty(); st.pd = {}; st.psteps = null; st.d = today;
  }
  st.d ??= today;
  // backfill: complete past days newer than anything committed (seeding only)
  const past = Object.keys(days).filter((k) => k < today && (!st.kyDate || k > st.kyDate)).sort();
  for (const k of past) {
    if (days[k].v.slice(0, 6).some((x) => x != null)) { commit(st, days[k].v); record(st, k, days[k].v, days[k].detail, days[k].steps); }
    st.ky = days[k].v[6] ?? st.ky; st.kyDate = k; st.ysteps = days[k].steps != null ? Math.round(days[k].steps) : st.ysteps;
  }
  const t = days[today];
  if (t) {
    for (let i = 0; i < 6; i++) {
      const v = t.v[i];
      if (v != null && (morning || st.p[i] == null)) st.p[i] = r2(v);
    }
    if (t.v[6] != null) st.p[6] = r0(t.v[6]);
    if (t.steps != null) st.psteps = Math.round(t.steps);
    if (t.detail && (morning || st.pd.deep == null)) st.pd = { ...st.pd, ...t.detail };
    else if (t.detail?.hrAvg != null) Object.assign(st.pd, { hrAvg: t.detail.hrAvg, hrMax: t.detail.hrMax });
  }
  st.updated = new Date().toISOString();
}

// ── scoring ─────────────────────────────────────────────────────────────────
function z(st, i) {
  const v = st.p[i], b = st.m[i];
  if (v == null || b == null) return null;
  return (v - b) / Math.max(st.s[i] ?? 0, FLOORS[i]);
}
function vitalStatus(i, zz) {
  if (zz == null) return "Learning";
  const adv = i === 0 || i === 3 ? -zz : i === 4 ? Math.abs(zz) : zz;
  if (adv >= 2) return "Notably off";
  if (adv >= 1) return "Slightly off";
  if ((i === 0 && zz >= 1) || (i === 1 && zz <= -1)) return "Favorable";
  return "Typical";
}
function score(st) {
  const why = [];
  let vit = 0, bad = 0, nv = 0;
  const Z = [0, 1, 2, 3, 4].map((i) => z(st, i));
  const pen = (cond2, cond1, two, one, lbl2, lbl1) => {
    if (cond2) { vit -= two; bad++; why.push(lbl2); } else if (cond1) { vit -= one; bad++; why.push(lbl1); }
  };
  if (Z[0] != null) { nv++; pen(Z[0] <= -2, Z[0] <= -1, 2, 1, "HRV well below normal", "HRV low"); if (Z[0] >= 1) { vit += 0.5; why.push("HRV high"); } }
  if (Z[1] != null) { nv++; pen(Z[1] >= 2, Z[1] >= 1, 2, 1, "Resting HR high", "Resting HR up"); }
  if (Z[2] != null) { nv++; pen(Z[2] >= 2, Z[2] >= 1, 2, 1, "Breathing rate high", "Breathing rate up"); }
  if (Z[3] != null) { nv++; pen(Z[3] <= -2, false, 1, 0, "Blood oxygen low", ""); }
  if (Z[4] != null) { nv++; pen(Math.abs(Z[4]) >= 2, Math.abs(Z[4]) >= 1, 2, 1, "Wrist temp off", "Wrist temp shifted"); }
  vit = Math.max(vit, -4);
  if (bad === 0 && nv >= 2) { vit += 1; why.unshift("Vitals typical"); }
  let sl = 0;
  const h = st.p[5];
  if (h != null) {
    if (h >= 7.5) { sl = 1; why.push("Great sleep"); }
    else if (h >= 6.5) sl = 0;
    else if (h >= 5.5) { sl = -1; why.push("Short sleep"); }
    else { sl = -2; why.push("Very short sleep"); }
  }
  let act = 0;
  const kb = st.m[6];
  if (st.ky != null && kb > 0) {
    const r = st.ky / kb;
    if (r >= 1.8) { act -= 2; why.push("Very hard day yesterday"); }
    else if (r >= 1.35) { act -= 1; why.push("Hard day yesterday"); }
    else if (r <= 0.6) { act += 0.5; why.push("Easy day yesterday"); }
  }
  if (st.p[6] != null && kb > 0 && st.p[6] / kb >= 1) { act -= 1; why.push("Big day so far"); }
  const ready = st.n >= 7;
  const sc = ready ? Math.min(10, Math.max(0, Math.round(6 + vit + sl + act))) : null;
  const label = !ready ? "Calibrating" : sc >= 8 ? "Go for it" : sc >= 5 ? "Ready" : sc >= 2 ? "Pace yourself" : "Recover";
  return { sc, label, why: why.filter(Boolean).slice(0, 4), Z, ready };
}

// ── TRMNL payload ───────────────────────────────────────────────────────────
function extras(st) {
  const hist = (st.h ?? []).filter((h) => h.d < st.d).slice(-6);
  const pd = st.pd ?? {};
  const nights = [...hist, { d: st.d, hrv: st.p[0], rhr: st.p[1], sl: st.p[5], st: pd.start, en: pd.end, steps: st.psteps }];
  const DOW = ["S", "M", "T", "W", "T", "F", "S"];
  const lab = nights.map((n) => (n.d ? DOW[new Date(n.d + "T12:00:00Z").getUTCDay()] : ""));
  const bars = (key) => {
    const vals = nights.map((n) => n[key]); const nums = vals.filter((v) => v != null);
    if (!nums.length) return vals.map(() => 0);
    const lo = Math.min(...nums), hi = Math.max(...nums);
    return vals.map((v) => (v == null ? 0 : hi === lo ? 60 : Math.round(20 + (80 * (v - lo)) / (hi - lo))));
  };
  const mins = (stamp, shift) => { const m = /(\d{2}):(\d{2})$/.exec(stamp ?? ""); if (!m) return null; const x = +m[1] * 60 + +m[2]; return shift ? (x + 720) % 1440 : x; };
  const sd = (a) => { if (a.length < 3) return null; const mu = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - mu) ** 2, 0) / a.length); };
  const avgClock = (a, shift) => { if (!a.length) return null; let mu = Math.round(a.reduce((s, x) => s + x, 0) / a.length); if (shift) mu = (mu + 720) % 1440; return fmtClockHM(Math.floor(mu / 60), mu % 60); };
  const beds = nights.map((n) => mins(n.st, true)).filter((x) => x != null);
  const wakes = nights.map((n) => mins(n.en, false)).filter((x) => x != null);
  const sdb = sd(beds), sdw = sd(wakes);
  const spread = sdb != null && sdw != null ? (sdb + sdw) / 2 : null;
  const need = 7.5;
  const sleeps = nights.map((n) => n.sl).filter((x) => x != null);
  const debt = sleeps.length ? Math.max(0, sleeps.reduce((s, x) => s + (need - x), 0)) : null;
  const stepsHist = hist.map((h) => h.steps).filter((x) => x != null);
  return {
    trend_labels: lab,
    trend_hrv: nights.map((n) => (n.hrv != null ? Math.round(n.hrv) : null)), trend_hrv_pct: bars("hrv"),
    trend_rhr: nights.map((n) => (n.rhr != null ? Math.round(n.rhr) : null)), trend_rhr_pct: bars("rhr"),
    trend_sleep: nights.map((n) => (n.sl != null ? fmtHours(n.sl) : null)),
    trend_sleep_pct: nights.map((n) => (n.sl != null ? Math.min(100, Math.round((n.sl / 9) * 100)) : 0)),
    sleep_consistency_pct: spread != null ? Math.max(0, Math.min(100, Math.round(100 - spread * 0.8))) : null,
    bedtime_avg: avgClock(beds, true), waketime_avg: avgClock(wakes, false),
    bedtime_spread_min: spread != null ? Math.round(spread) : null,
    sleep_debt_hours: debt != null ? r1(debt) : null, sleep_debt: debt != null ? fmtHours(debt) : null, sleep_target: fmtHours(need),
    steps_today: st.psteps ?? null, steps_yesterday: st.ysteps ?? null,
    steps_avg7: stepsHist.length ? Math.round(stepsHist.reduce((s, x) => s + x, 0) / stepsHist.length) : null,
  };
}
function buildPayload(st, tz) {
  const now = localParts(tz);
  const { sc: rawSc, label: rawLabel, why: rawWhy, Z, ready } = score(st);
  const p = st.p, m = st.m, pd = st.pd ?? {};
  // freshness: the day rolls forward at midnight even when no new sync arrived,
  // so a missing sync must not look like "Learning" or produce a score from nothing
  const last = st.updated ? localParts(tz, new Date(st.updated)) : null;
  const fresh = !!last && last.date === now.date;
  const daysSince = last ? Math.round((Date.parse(now.date) - Date.parse(last.date)) / 864e5) : null;
  const waiting = !!last && !fresh && daysSince <= 1; // before this morning's sync
  const syncNote = !last ? "Waiting for first sync" : fresh ? null : waiting ? "Waiting for today's sync" : `No data since ${fmtDate(last)}`;
  const sc = fresh ? rawSc : null;
  const label = fresh ? rawLabel : waiting ? "Waiting" : "No data";
  const why = fresh ? rawWhy : [syncNote];
  const missing = waiting ? "Waiting" : "No data";
  const color = sc == null ? "unknown" : sc >= 8 ? "green" : sc >= 5 ? "yellow" : "red";
  const tempC = p[4], tempDev = p[4] != null && m[4] != null ? p[4] - m[4] : null;
  const sleepH = p[5], need = m[5] != null ? Math.max(m[5], 7.5) : 7.5;
  const inBed = num(pd.inBed) ?? (sleepH != null ? sleepH + (pd.awake ?? 0) : null);
  const pctOf = (x) => (x != null && inBed ? Math.round((x / inBed) * 100) : 0);
  const kcal = p[6], usual = m[6];
  const effort = kcal != null && usual > 0 ? kcal / usual : null;
  const vitals = ["HRV", "Resting HR", "Breathing", "Blood O₂", "Wrist temp"].map((name, i) => ({
    // "Learning" only while there is no baseline; a missing value with a baseline is missing data
    name, status: Z[i] == null && m[i] != null ? missing : vitalStatus(i, Z[i]),
  }));
  return {
    // ── new readiness fields
    readiness_score: sc,
    readiness_label: label,
    readiness_factors: why,
    readiness_factors_text: !fresh ? syncNote : ready ? why.join(" · ") : `Baseline night ${Math.min(st.n + 1, 7)} of 7`,
    readiness_calibrating: fresh && !ready,
    data_fresh: fresh,
    sync_note: syncNote,
    days_since_sync: daysSince,
    last_sync_label: last ? `${fmtDate(last)}, ${fmtClockHM(last.hour, last.minute)}` : null,
    baseline_nights: st.n,
    vitals,
    hrv_status: vitals[0].status, rhr_status: vitals[1].status, resp_status: vitals[2].status,
    spo2_status: vitals[3].status, temp_status: vitals[4].status,
    hrv_sdnn_ms: r0(p[0]), hrv_baseline_ms: r0(m[0]),
    rhr_baseline: r0(m[1]), resp_baseline: r1(m[2]),
    wrist_temp_dev_c: r2(tempDev), wrist_temp_dev_f: tempDev != null ? r1(tempDev * 9 / 5) : null,
    sleep_hours: r2(sleepH), sleep_baseline: fmtHours(m[5]),
    calories_yesterday: r0(st.ky), calories_usual: r0(usual),
    // ── WHOOP-compatible fields (existing Liquid markup keeps working)
    ...extras(st),
    recovery_score: sc != null ? sc * 10 : null,
    recovery_color: color,
    recovery_label: ready || !fresh ? label : null,
    recovery_calibrating: fresh && !ready,
    hrv_rmssd_milli: r0(p[0]), // NOTE: Apple reports SDNN, not RMSSD
    resting_heart_rate: r0(p[1]),
    spo2_percentage: p[3] != null ? p[3].toFixed(1) : null,
    skin_temp_celsius: tempC != null ? tempC.toFixed(1) : null,
    skin_temp_fahrenheit: tempC != null ? (tempC * 9 / 5 + 32).toFixed(1) : null,
    sleep_performance_pct: sleepH != null ? Math.min(100, Math.round((sleepH / need) * 100)) : null,
    sleep_efficiency_pct: sleepH != null && inBed ? Math.min(100, Math.round((sleepH / inBed) * 100)) : null,
    respiratory_rate: p[2] != null ? p[2].toFixed(1) : null,
    sleep_duration: fmtHours(sleepH),
    sleep_time_in_bed: fmtHours(inBed),
    sleep_needed: fmtHours(need),
    sleep_deep_duration: fmtHours(pd.deep),
    sleep_rem_duration: fmtHours(pd.rem),
    sleep_light_duration: fmtHours(pd.core),
    sleep_awake_duration: fmtHours(pd.awake),
    sleep_deep_pct: pctOf(pd.deep), sleep_rem_pct: pctOf(pd.rem),
    sleep_light_pct: pctOf(pd.core), sleep_awake_pct: pctOf(pd.awake),
    sleep_disturbances: null,
    sleep_start: clockFromStamp(pd.start),
    sleep_end: clockFromStamp(pd.end),
    // Strain stand-in: today's active calories vs a usual day (no Apple strain metric)
    day_strain: effort != null ? `${Math.round(effort * 100)}%` : null,
    strain_pct: effort != null ? Math.min(100, Math.round((effort / 1.5) * 100)) : 0,
    strain_label: effort == null ? null : effort >= 1.5 ? "All Out" : effort >= 1 ? "Strenuous" : effort >= 0.6 ? "Moderate" : "Light",
    avg_heart_rate: r0(pd.hrAvg), max_heart_rate: r0(pd.hrMax),
    calories: r0(kcal),
    kilojoules: kcal != null ? Math.round(kcal * 4.184) : null,
    // meta
    source: "apple_watch",
    score_state: !fresh ? "NO_DATA" : ready ? "SCORED" : "CALIBRATING",
    date_label: fmtDate(now),
    updated_local: last ? `${fresh ? "" : `${MONTHS[Number(last.date.slice(5, 7)) - 1]} ${Number(last.date.slice(8, 10))}, `}${fmtClockHM(last.hour, last.minute)}` : null,
    last_updated: st.updated,
    stale: st.updated ? Date.now() - Date.parse(st.updated) > 36 * 3600e3 : true,
    error: st.updated ? null : "Waiting for first sync",
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
  });
}
async function loadState(env) {
  return (await env.WHOOP_KV.get("readiness_state", "json")) ?? newState();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = request.headers.get("X-API-Key") || url.searchParams.get("api_key");
    if (!env.WORKER_API_KEY || key !== env.WORKER_API_KEY) return json({ error: "Unauthorized" }, 401);
    const tz = env.TZ || TZ_DEFAULT;

    if (request.method === "POST" && url.pathname === "/ingest") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Body must be JSON" }, 400); }
      await env.WHOOP_KV.put("last_ingest", JSON.stringify(body).slice(0, 300000));
      const days = body?.data?.metrics ? parseHae(body) : parseShortcut(body, tz);
      if (!Object.keys(days).length) return json({ ok: false, error: "No recognised metrics in payload" }, 422);
      const st = await loadState(env);
      ingest(st, days, localParts(tz));
      await env.WHOOP_KV.put("readiness_state", JSON.stringify(st));
      const out = buildPayload(st, tz);
      return json({ ok: true, days: Object.keys(days).sort(), readiness_score: out.readiness_score, readiness_label: out.readiness_label, baseline_nights: st.n });
    }

    if (request.method === "POST" && url.pathname === "/reset" && url.searchParams.get("confirm") === "yes") {
      await env.WHOOP_KV.delete("readiness_state");
      return json({ ok: true, reset: true });
    }

    if (request.method === "GET") {
      const st = await loadState(env);
      // roll the day forward on read too, so the score shows "today" even before the first sync
      if (st.d && st.d < localParts(tz).date) {
        const copy = structuredClone(st);
        ingest(copy, {}, localParts(tz));
        copy.updated = st.updated;
        return json(buildPayload(copy, tz));
      }
      return json(buildPayload(st, tz));
    }
    return json({ error: "Not found" }, 404);
  },
};
