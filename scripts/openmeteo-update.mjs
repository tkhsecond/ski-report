// Builds openmeteo.json for openmeteo.html from Open-Meteo (free, no API key).
// Run by .github/workflows/openmeteo.yml on a schedule. Node 20+, no dependencies.
//
// Days 1–7: NOAA National Blend of Models (NBM), which has realistic snow ratios.
//           GFS and ECMWF are shown alongside as a check on model agreement.
// Days 8–15: ECMWF 51-member ensemble (median, 10th–90th percentile, chance of a big total).
// Temperatures: for each window, the coldest low at the summit and the warmest high at the base
//           (NBM for days 1–7, the ensemble's middle estimate for days 8–15), in °F.

import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const OUT = process.env.OUT_FILE || "openmeteo.json";
const TZ = "auto";            // each resort's own local time, so days split at local midnight
const BIG_IN = 6;            // "big storm" threshold for days 8–15, inches
const HISTORY_KEEP = 16;     // past runs kept for the 24-hour comparison
// Open-Meteo reports ECMWF snowfall at a fixed 7:1 snow-to-liquid ratio, which is too low
// for mountain snow. Ensemble totals are rescaled to these ratios (adjustable).
const SNOW_RATIO = { East: 10, Utah: 12 };

const RESORTS = [  // elev = summit, base = base area (metres, from snow-forecast.com)
  { region: "East", name: "Killington", lat: 43.62, lon: -72.81, elev: 1293, base: 329, url: "https://www.killington.com/the-mountain/conditions-weather/current-conditions-weather" },
  { region: "East", name: "Tremblant", lat: 46.21, lon: -74.58, elev: 875, base: 230, url: "https://www.tremblant.ca/mountain-village/mountain-report" },
  { region: "Utah", name: "Snowbird", lat: 40.58, lon: -111.65, elev: 3352, base: 2364, url: "https://www.snowbird.com/the-mountain/mountain-report/current-conditions-weather/" },
  { region: "Utah", name: "Brighton", lat: 40.60, lon: -111.58, elev: 3200, base: 2668, url: "https://www.brightonresort.com/conditions" },
  { region: "Utah", name: "Alta", lat: 40.58, lon: -111.64, elev: 3373, base: 2600, url: "https://www.alta.com/weather" },
  { region: "Utah", name: "Solitude", lat: 40.63, lon: -111.59, elev: 3058, base: 2434, url: "https://www.solitudemountain.com/mountain-and-village/conditions-and-maps" },
  { region: "Utah", name: "Deer Valley", lat: 40.64, lon: -111.48, elev: 2917, base: 2002, url: "https://www.deervalley.com/explore-the-mountain/mountain-report" },
  { region: "Utah", name: "Park City", lat: 40.64, lon: -111.50, elev: 3047, base: 2102, url: "https://www.parkcitymountain.com/the-mountain/mountain-conditions/weather-report.aspx" },
  { region: "Utah", name: "Woodward Park City", lat: 40.74, lon: -111.57, elev: 2076, base: 1970, url: "https://www.woodwardparkcity.com/" },
  { region: "Utah", name: "Snowbasin", lat: 41.21, lon: -111.85, elev: 2838, base: 1935, url: "https://www.snowbasin.com/the-mountain/mountain-report/" },
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJSON(url, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "ski-report (github.com/tkhsecond/ski-report)" } });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      const j = JSON.parse(body);
      if (j && j.error) throw new Error(`API error: ${j.reason}`);
      return j;
    } catch (e) { last = e; await sleep(2000 * (i + 1)); }
  }
  throw new Error(`Failed ${url.split("?")[0]}: ${last.message}`);
}

const coords = () => ({
  latitude: RESORTS.map(r => r.lat).join(","),
  longitude: RESORTS.map(r => r.lon).join(","),
  elevation: RESORTS.map(r => r.elev).join(","),
});
// Every resort twice: summit first, then base (for temperatures).
const coords2 = () => {
  const both = [...RESORTS, ...RESORTS];
  return {
    latitude: both.map(r => r.lat).join(","),
    longitude: both.map(r => r.lon).join(","),
    elevation: [...RESORTS.map(r => r.elev), ...RESORTS.map(r => r.base)].join(","),
  };
};
const qs = o => new URLSearchParams(o).toString();
const asArray = j => (Array.isArray(j) ? j : [j]);
const toIn = (v, unit) => (v == null ? null : unit === "cm" ? v / 2.54 : unit === "mm" ? v / 25.4 : v);
const sum = a => a.reduce((x, y) => x + (y ?? 0), 0);
const r0 = v => (v == null ? null : Math.round(v));
const r1 = v => (v == null ? null : Math.round(v * 10) / 10);
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.round(p * (s.length - 1))]; };
const fmtDate = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const fmtDow = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const label = (a, b) => `${fmtDate(a)} – ${fmtDate(b)}`;

// Change in each displayed number since the previous update, compared over the same calendar days.
// A window is only compared when the previous run covered all of its days (after midnight the
// windows shift, so some cells skip one update). Returns { short, medium, long, chance }, each
// { by, was } or null when there is nothing comparable or the change rounds to zero.
const DELTA_MIN = { snow: 1, chance: 10 };  // smallest change worth an arrow: inches / percentage points
export function deltaSince(x, old) {
  const none = { short: null, medium: null, long: null, chance: null };
  if (!old) return none;
  const oldMap = Object.fromEntries((old.daily || []).map(d => [d.date, d.in]));
  const win = (a, b, nowVal) => {
    const days = x.daily.slice(a, b);
    if (!days.length || !days.every(d => d.date in oldMap)) return null;
    const was = Math.round(sum(days.map(d => oldMap[d.date])));
    const by = nowVal - was;
    return Math.abs(by) >= DELTA_MIN.snow ? { by, was } : null;
  };
  const sameLong = x.long && old.longStart && old.longStart === x.longStart;
  const cmp = (nowVal, was, min) =>
    nowVal != null && was != null && Math.abs(nowVal - was) >= min ? { by: nowVal - was, was } : null;
  return {
    short: win(0, 3, x.short),
    medium: win(3, 7, x.medium),
    long: sameLong ? cmp(x.long.p50, old.p50, DELTA_MIN.snow) : null,
    chance: sameLong ? cmp(x.long.chanceBig, old.chanceBig, DELTA_MIN.chance) : null,
  };
}

async function runTimes() {
  const meta = async (host, model) => {
    try {
      const j = await getJSON(`https://${host}.open-meteo.com/data/${model}/static/meta.json`, 2);
      return new Date(j.last_run_initialisation_time * 1000).toISOString();
    } catch { return null; }
  };
  const [nbm, gfs, ecmwf, ens] = await Promise.all([
    meta("api", "ncep_nbm_conus"), meta("api", "ncep_gfs013"),
    meta("api", "ecmwf_ifs025"), meta("ensemble-api", "ecmwf_ifs025_ensemble"),
  ]);
  return { nbm, gfs, ecmwf, ecmwfEnsemble: ens };
}

async function main() {
  const forecast = asArray(await getJSON("https://api.open-meteo.com/v1/forecast?" + qs({
    ...coords(), daily: "snowfall_sum", models: "ncep_nbm_conus,gfs_seamless,ecmwf_ifs025",
    forecast_days: 16, timezone: TZ, precipitation_unit: "inch",
  })));
  const ensemble = asArray(await getJSON("https://ensemble-api.open-meteo.com/v1/ensemble?" + qs({
    ...coords(), daily: "snowfall_sum", models: "ecmwf_ifs025",
    forecast_days: 15, timezone: TZ, precipitation_unit: "inch",
  })));
  const temps = asArray(await getJSON("https://api.open-meteo.com/v1/forecast?" + qs({
    ...coords2(), daily: "temperature_2m_max,temperature_2m_min", models: "ncep_nbm_conus,gfs_seamless",
    forecast_days: 16, timezone: TZ, temperature_unit: "fahrenheit",
  })));
  const ensTemps = asArray(await getJSON("https://ensemble-api.open-meteo.com/v1/ensemble?" + qs({
    ...coords2(), daily: "temperature_2m_max,temperature_2m_min", models: "ecmwf_ifs025",
    forecast_days: 15, timezone: TZ, temperature_unit: "fahrenheit",
  })));
  const N = RESORTS.length;
  if (forecast.length !== N || ensemble.length !== N || temps.length !== 2 * N || ensTemps.length !== 2 * N)
    throw new Error("Unexpected number of locations returned");

  const dates = forecast[0].daily.time;           // East dates, used for the column labels
  const results = RESORTS.map((r, i) => {
    const d = forecast[i].daily, u = forecast[i].daily_units;
    const dts = d.time;                            // this resort's local dates, day 1 = today
    const series = m => d[`snowfall_sum_${m}`].map(v => toIn(v, u[`snowfall_sum_${m}`]));
    const nbm = series("ncep_nbm_conus"), gfs = series("gfs_seamless"), ec = series("ecmwf_ifs025");
    // Days 1–7: NBM, falling back to GFS for any day NBM doesn't cover.
    const primary = dts.slice(0, 7).map((_, k) => nbm[k] ?? gfs[k] ?? null);
    const usedFallback = dts.slice(0, 7).some((_, k) => nbm[k] == null);
    let big = 0;
    for (let k = 1; k < 7; k++) if ((primary[k] ?? 0) > (primary[big] ?? 0)) big = k;

    // Days 8–15: ECMWF ensemble, rescaled from 7:1 to the regional snow ratio.
    const e = ensemble[i].daily, eu = ensemble[i].daily_units;
    const scale = SNOW_RATIO[r.region] / 7;
    const ensDates = e.time;
    let iStart = ensDates.indexOf(dts[7]);
    if (iStart < 0) iStart = 7;
    const memberKeys = Object.keys(e).filter(k => k === "snowfall_sum" || /^snowfall_sum_member\d+$/.test(k));
    const totals = memberKeys
      .map(k => e[k].slice(iStart).map(v => toIn(v, eu[k] || eu.snowfall_sum)))
      .filter(a => a.some(v => v != null))
      .map(a => sum(a) * scale);
    const longEnd = ensDates[ensDates.length - 1];

    // Temperatures: coldest summit low to warmest base high in each window.
    const top = temps[i].daily, bot = temps[i + N].daily;
    const tSeries = (dd, v) => dd[`${v}_ncep_nbm_conus`].map((x, k) => x ?? dd[`${v}_gfs_seamless`][k] ?? null);
    const tLow = tSeries(top, "temperature_2m_min"), tHigh = tSeries(bot, "temperature_2m_max");
    const tRange = (a, b) => {
      const lo = tLow.slice(a, b).filter(v => v != null), hi = tHigh.slice(a, b).filter(v => v != null);
      return lo.length && hi.length ? { lo: Math.round(Math.min(...lo)), hi: Math.round(Math.max(...hi)) } : null;
    };
    const et = ensTemps[i].daily, eb = ensTemps[i + N].daily;
    let tStart = et.time.indexOf(dts[7]);
    if (tStart < 0) tStart = 7;
    const memberSeries = (dd, v) => Object.keys(dd).filter(k => k === v || new RegExp(`^${v}_member\\d+$`).test(k)).map(k => dd[k].slice(tStart).filter(x => x != null));
    const lows = memberSeries(et, "temperature_2m_min").filter(a => a.length).map(a => Math.min(...a));
    const highs = memberSeries(eb, "temperature_2m_max").filter(a => a.length).map(a => Math.max(...a));
    const longTemps = lows.length && highs.length ? { lo: Math.round(pct(lows, 0.5)), hi: Math.round(pct(highs, 0.5)) } : null;

    return {
      region: r.region, name: r.name, url: r.url, elevM: r.elev,
      short: r0(sum(primary.slice(0, 3))),
      medium: r0(sum(primary.slice(3, 7))),
      next7: r1(sum(primary)),
      check: {
        gfsShort: r0(sum(gfs.slice(0, 3))), gfsMedium: r0(sum(gfs.slice(3, 7))),
        ecShort: r0(sum(ec.slice(0, 3))), ecMedium: r0(sum(ec.slice(3, 7))),
      },
      bigDay: primary[big] >= 0.5 ? fmtDow(dts[big]) : null,
      bigIn: primary[big] >= 0.5 ? r0(primary[big]) : null,
      long: totals.length ? {
        p10: r0(pct(totals, 0.1)), p50: r0(pct(totals, 0.5)), p90: r0(pct(totals, 0.9)),
        chanceBig: Math.round(100 * totals.filter(t => t >= BIG_IN).length / totals.length),
        members: totals.length, end: longEnd,
      } : null,
      daily: dts.slice(0, 7).map((dt, k) => ({ date: dt, in: r1(primary[k]) })),
      longStart: dts[7] ?? null,
      source7: usedFallback ? "NBM + GFS" : "NBM",
      temps: { short: tRange(0, 3), medium: tRange(3, 7), week: tRange(0, 7), long: longTemps },
    };
  });

  // ---- Compare with the run closest to 24 hours ago ----
  let prev = null;
  try { prev = JSON.parse(await fs.readFile(OUT, "utf8")); } catch { /* first run */ }
  const now = new Date();
  const history = (prev?.history || []).filter(h => now - new Date(h.updated) < 4 * 86400e3);

  // ---- Per-number change since the previous update (the ▲/▼ indicators) ----
  const lastRun = history.length ? history[history.length - 1] : null;
  for (const x of results) x.delta = deltaSince(x, lastRun?.resorts?.[x.name]);
  const target = now.getTime() - 24 * 3600e3;
  const base = history.length
    ? history.reduce((a, b) => Math.abs(new Date(b.updated) - target) < Math.abs(new Date(a.updated) - target) ? b : a)
    : null;

  const changes = [];
  if (base && now - new Date(base.updated) > 12 * 3600e3) {
    for (const x of results) {
      const old = base.resorts[x.name];
      if (!old) continue;
      const oldMap = Object.fromEntries(old.daily.map(d => [d.date, d.in]));
      const overlap = x.daily.filter(d => d.date in oldMap);
      if (overlap.length >= 3) {
        const a = sum(overlap.map(d => oldMap[d.date])), b = sum(overlap.map(d => d.in));
        const big = Math.max(a, b) >= 4 && (b >= 1.5 * a || b <= a / 1.5);
        if (Math.abs(b - a) >= 5 || big) {
          changes.push({ resort: x.name, dir: b > a ? "up" : "down",
            text: `${label(overlap[0].date, overlap[overlap.length - 1].date)}: ${r0(b)}" (was ${r0(a)}").` });
        }
      }
      if (x.long && old.chanceBig != null && Math.abs(x.long.chanceBig - old.chanceBig) >= 30) {
        changes.push({ resort: x.name, dir: x.long.chanceBig > old.chanceBig ? "up" : "down",
          text: `Chance of ${BIG_IN}"+ in days 8–15 now ${x.long.chanceBig}% (was ${old.chanceBig}%).` });
      }
    }
  }

  // ---- Plain-language headline from the numbers ----
  const by7 = [...results].sort((a, b) => b.next7 - a.next7);
  const top = by7[0];
  const s = [];
  if (top.next7 >= 1) {
    s.push(`Most snow in the next 7 days: ${top.name} with about ${r0(top.next7)}"` +
      (top.bigDay ? `, biggest day ${top.bigDay} (${top.bigIn}").` : ".") +
      (top.temps.week ? ` Temperatures there run ${top.temps.week.lo}°F at the summit to ${top.temps.week.hi}°F at the base.` : ""));
    const m7 = [top.short + top.medium, top.check.gfsShort + top.check.gfsMedium, top.check.ecShort + top.check.ecMedium];
    if (Math.max(...m7) >= 6 && Math.max(...m7) >= 2 * Math.max(1, Math.min(...m7)))
      s.push(`Models disagree on the size there: NBM ${m7[0]}", GFS ${m7[1]}", ECMWF ${m7[2]}".`);
  } else {
    s.push("Little or no snow in the next 7 days at any resort.");
  }
  const east = results.filter(x => x.region === "East");
  s.push(`In the East, ${east.map(x => `${x.name} ${r0(x.next7)}"`).join(" and ")} this week.`);
  const longBest = [...results].filter(x => x.long).sort((a, b) => b.long.chanceBig - a.long.chanceBig)[0];
  if (longBest) s.push(longBest.long.chanceBig >= 25
    ? `Days 8–15: best chance of ${BIG_IN}"+ is ${longBest.name} (${longBest.long.chanceBig}%).`
    : `Days 8–15 look quiet so far (no resort above 25% chance of ${BIG_IN}"+).`);

  const runs = await runTimes();
  const out = {
    updated: now.toISOString(),
    runs,
    labels: {
      short: label(dates[0], dates[2]),
      medium: label(dates[3], dates[6]),
      long: results[0].long ? label(dates[7], results[0].long.end) : "",
    },
    bigThreshold: BIG_IN,
    snowRatio: SNOW_RATIO,
    deltaSince: lastRun?.updated ?? null,   // time of the update the ▲/▼ indicators compare against
    headline: s.join(" "),
    changes,
    regions: ["East", "Utah"].map(name => ({ name, resorts: results.filter(x => x.region === name) })),
    history: [
      ...history,
      { updated: now.toISOString(),
        resorts: Object.fromEntries(results.map(x => [x.name, {
          daily: x.daily, chanceBig: x.long?.chanceBig ?? null,
          p50: x.long?.p50 ?? null, longStart: x.longStart ?? null,
        }])) },
    ].slice(-HISTORY_KEEP),
  };
  await fs.writeFile(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log(out.headline);
  const tr = t => (t ? `${t.lo}–${t.hi}°F` : "—");
  for (const x of results) console.log(`${x.name.padEnd(12)} d1-3 ${x.short}" ${tr(x.temps.short)}  d4-7 ${x.medium}" ${tr(x.temps.medium)}  d8-15 ${x.long?.p50}" (${x.long?.p10}-${x.long?.p90}, ${x.long?.chanceBig}%) ${tr(x.temps.long)}  ${x.source7}`);
}

// Run when executed directly (the workflow); importing the file (e.g. to test deltaSince) does nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
