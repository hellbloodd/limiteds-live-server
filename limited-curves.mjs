// Limiteds analysis page: the price curve and every number RoUtility has on each valued limited, with an outlook.
// The PC booster reads the curves (616 of them, slowly, inside RoUtility's limits) and sends the result here.
// RoUtility asks for a visible "Data from RoUtility" credit: it's on the page.
const DAY = 86400, N = 430;
const DEMAND = ["Very High", "High", "Normal"]; // limiteds people really trade
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const sum = (a) => a.reduce((n, x) => n + x, 0);
const pct = (r) => (r == null || !Number.isFinite(r) ? "-" : `${r >= 0 ? "+" : ""}${(r * 100).toFixed(0)}%`);
const n0 = (n) => (n == null ? "-" : Math.round(n).toLocaleString("en-US"));
const r3 = (n) => (n == null ? null : Math.round(n * 1000) / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One price per day (the last is today). Each is the median of the last 7 days, so a one-day spike doesn't count.
function curve(h, now) {
  const x = Array(N).fill(null), v = Array(N).fill(0), s = Array(N).fill(null);
  for (const [t, r, vol] of h) { const k = N - 1 - Math.floor((now - t) / DAY); if (k >= 0 && k < N) { x[k] = r; v[k] += vol; } }
  for (let k = 0; k < N; k++) { const w = x.slice(Math.max(0, k - 6), k + 1).filter((z) => z > 0); if (w.length >= 2) s[k] = median(w); }
  let p = h.filter((d) => (now - d[0]) / DAY >= N).at(-1)?.[1] ?? null; // no sale: the price stays what it was
  for (let k = 0; k < N; k++) { if (s[k] == null) s[k] = p; else p = s[k]; }
  return { s, v };
}
const ret = (s, a, b) => (a >= 0 && b < N && s[a] > 0 && s[b] > 0 ? s[b] / s[a] - 1 : null);

// h: [[time, RAP, copies sold], ...] oldest first
export function facts(h, now) {
  const { s, v } = curve(h, now), T = N - 1, year = h.filter((p) => p[0] > now - 400 * DAY), list = year.length ? year : h.slice(-1);
  const start = h.find((d, k) => h[k + 1] && h[k + 1][0] - d[0] < 5 * DAY) || h[0], y = T - 365; // the feed can hold one stray old point
  return { s, cur: s[T] ?? h.at(-1)[1], d7: ret(s, T - 7, T), d30: ret(s, T - 30, T), d90: ret(s, T - 90, T), d180: ret(s, T - 180, T), d365: ret(s, y, T),
    hi: list.reduce((a, d) => (d[1] > a[1] ? d : a)), lo: list.reduce((a, d) => (d[1] < a[1] ? d : a)), age: (now - start[0]) / DAY,
    vol7: sum(v.slice(-8, -1)), vol30: sum(v.slice(-31, -1)), volUp: (sum(v.slice(-14)) + 1) / (sum(v.slice(-42, -14)) / 2 + 1), win: [30, 60, 90].map((d) => ret(s, y, y + d)) };
}

// The signals were tested on 3,194 past cases (616 limiteds, December 2025 to November 2026): how often
// the item then beat the market over 30 days. 50% is a coin flip, so these are small edges.
export function outlook(i, f, market30, x = {}) {
  if (f.age < 60) return { tag: "new", label: "Can't tell", why: [`only ${Math.round(f.age)} days of curve (new limiteds beat the market 43% of the time)`] };
  const why = [], sells = f.vol30 >= 10, rel = f.d30 != null && market30 != null ? f.d30 - market30 : null; let p = 0;
  if (!sells) why.push(`hardly sells: ${f.vol30} sales in 30 days`);
  if (rel > 0.3) { p -= 2; why.push(`overheated: ${pct(f.d30)} in 30 days (such items beat the market 38% of the time)`); }
  else if (rel > 0.15) { p--; why.push(`already ran: ${pct(f.d30)} in 30 days (beat the market 42%)`); }
  if (sells && f.volUp < 0.7) { p--; why.push("sales are drying up (beat the market 40%)"); }
  if (sells && f.volUp > 2) { p--; why.push("sudden rush of sales (beat the market 41%)"); }
  const below = f.cur / f.hi[1] - 1;
  if (sells && below <= -0.4 && f.d30 > -0.03 && !(rel > 0.15)) { p++; why.push(`far below its high (${pct(below)}) and no longer falling (beat the market 58%)`); }
  if (f.d30 < -0.1) { p--; why.push(`falling: ${pct(f.d30)} in 30 days`); }
  if (x.paid && x.paid < i.rap * 0.93) { p--; why.push(`real sales are under RAP: ${n0(x.paid)} against ${n0(i.rap)}`); }
  if (i.projected || ["manipulated", "suspicious"].includes(i.status)) { p -= 3; why.push("RoUtility marks it projected or manipulated"); }
  if (["Low", "Very Low"].includes(i.demand)) { p--; why.push(`${i.demand} demand`); }
  if (!sells) return { tag: "thin", label: p < 0 || !i.value ? "Risky" : "Can't tell", why };
  return p > 0 ? { tag: "good", label: "Promising", why } : p < 0 ? { tag: "bad", label: "Risky", why } : { tag: "flat", label: "Follows the market", why: why.length ? why : ["nothing unusual in its curve"] };
}

// all limiteds that sell, together: the last 30 days, and what came after this date last year
export function marketOf(list) {
  const F = list.filter((f) => f.vol30 >= 10), win = (k) => F.map((f) => f.win[k]).filter((z) => z != null);
  return { d30: median(F.map((f) => f.d30)), win: [0, 1, 2].map((k) => median(win(k))), up: [0, 1, 2].map((k) => (win(k).length ? win(k).filter((z) => z > 0).length / win(k).length : null)), n: F.length };
}
export const cleanSales = (j) => (j?.sales || []).filter((s) => !s.projected && s.ts > Date.now() / 1000 - 90 * DAY).slice(0, 20);
export const readHistory = async (get, id) => ((await get(`/web/item-rap-history/${id}`))?.datapoints || []).filter((d) => d.rap > 0).map((d) => [d.ts, d.rap, d.vol || 0]);

// ---------- PC booster: reads what's old, then works everything out ----------
const FRESH_HOT = 6 * 3600e3, FRESH = 24 * 3600e3, PAUSE = 1500; // the trade reader uses the same limit (120 requests a minute)
export async function readCurves(get, saved, { save, log = () => {}, pause = PAUSE } = {}) {
  const all = (await get("/api/public/items")).items || []; if (all.length < 500) throw new Error("RoUtility: too few items");
  const list = all.filter((i) => i.value > 0), hot = (i) => DEMAND.includes(i.demand), old = list.filter((i) => Date.now() - (saved[i.id]?.at || 0) > (hot(i) ? FRESH_HOT : FRESH));
  old.sort((a, b) => hot(b) - hot(a));
  if (old.length > 20) log(`reading ${old.length} price curves, about ${Math.ceil((old.length + old.filter(hot).length) * (pause + 400) / 60e3)} min`);
  let done = 0, failed = 0;
  for (const i of old) {
    try {
      const h = await readHistory(get, i.id); await sleep(pause);
      const e = { at: Date.now(), h };
      if (hot(i)) { const s = cleanSales(await get(`/web/item-sales/${i.id}?limit=50`)); e.paid = median(s.map((k) => k.sale)); await sleep(pause); }
      saved[i.id] = e; failed = 0;
    } catch (e) { if (++failed >= 8) { log(`stopped early: ${e.message}`); break; } await sleep(pause * 3); }
    if (++done % 100 === 0) await save?.(saved);
  }
  for (const id of Object.keys(saved)) if (!list.some((i) => String(i.id) === id)) delete saved[id];
  if (old.length) await save?.(saved);
  return build(list, saved);
}

export function build(list, saved) {
  const rows = [];
  for (const i of list) { const e = saved[i.id]; if (e?.h?.length) rows.push({ i, e, f: facts(e.h, e.at / 1000) }); }
  const market = marketOf(rows.map((r) => r.f)), reads = rows.map((r) => r.e.at);
  return { v: 1, at: new Date().toISOString(), oldest: reads.length ? new Date(Math.min(...reads)).toISOString() : null, market: { d30: r3(market.d30), win: market.win.map(r3), up: market.up.map(r3), n: market.n },
    items: rows.map(({ i, e, f }) => { const o = outlook(i, f, market.d30, e); return { id: String(i.id), name: i.name, thumb: i.thumb || "", value: i.value, rap: i.rap, usd: i.usd || 0, demand: i.demand || null, trend: i.trend || null,
      best: i.bestPrice || null, paid: e.paid || null, copies: i.allCopies ?? null, active: i.activeCopies ?? null, plus: i.premiumCopies ?? null, cap: Math.round((i.copies || 0) * (i.usd || 0)),
      s7: f.vol7, s30: f.vol30, d30: r3(f.d30), d90: r3(f.d90), d365: r3(f.d365), win: f.win.map(r3), high: f.hi[1], tag: o.tag, why: o.why, t: Math.round(e.at / 1000),
      q: f.s.slice(-367).filter((_, k) => k % 3 === 0).map((z) => (z == null ? null : Math.round(z))) }; }) };
}

// ---------- server ----------
let result = { v: 1, at: null, items: [], market: null }, savedAt = 0;
const SAVE_MS = 6 * 3600e3;
const isResult = (r) => r && r.v === 1 && Array.isArray(r.items) && r.items.length >= 300 && r.items.every((i) => i && i.id && i.name && Array.isArray(i.q) && Array.isArray(i.why)) && r.market && Date.parse(r.at) > 0;
export const limitedCurves = () => (result.items.length ? result : { ...result, error: "The PC booster hasn't sent the analysis yet." });
export async function receiveCurves(body) {
  if (!isResult(body)) return { error: "bad data" };
  result = body;
  const { supabaseConfig, writeMm2Row } = await import("./mm2-values.mjs");
  if (supabaseConfig() && Date.now() - savedAt > SAVE_MS) { savedAt = Date.now(); await writeMm2Row("limited_curves", result).catch((e) => { savedAt = 0; console.warn(`Limiteds analysis not saved: ${e.message}`); }); }
  return { ok: true, items: body.items.length };
}
export async function startLimitedCurves() { // the last analysis shows straight after a restart
  const { supabaseConfig, readRow } = await import("./mm2-values.mjs");
  if (!supabaseConfig()) return;
  const s = await readRow("limited_curves").catch(() => null);
  if (isResult(s) && !result.items.length) result = s;
}
