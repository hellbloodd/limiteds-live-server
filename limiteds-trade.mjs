// Limiteds trading (item for item), from RoUtility's public API (https://routility.io/api/docs, free,
// needs a visible "Data from RoUtility" credit - it's on the page):
// - confirmed trades of the last 7 days -> what people really give for each limited;
// - live trade ads -> the ones that beat those real trades;
// - every valued limited, for the "my items" ideas (worked out in the page).
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";

const SITE = "https://routility.io";
const HEADERS = { "User-Agent": "limiteds-trade-reader/1.0", Accept: "application/json" };
const DAY = 86400, WINDOW = 7 * DAY;
const ITEMS_MS = 30 * 60e3, TRADES_MS = 20 * 60e3, ADS_MS = 5 * 60e3;
const AD_MAX_AGE = 12 * 3600;          // older ads are usually gone
const MIN_VALUE = 12000, MIN_TRADES = 8; // trades are read from 10,000 up, so cheaper items would look better than they are
const TYPICAL = 1.05;                  // items without enough trades: the usual result over all trades
const TOO_GOOD = 0.2;                  // an ad this far above real trades is a list of choices or a mistake

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(path) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(SITE + path, { headers: HEADERS, signal: AbortSignal.timeout(60000) });
    if (r.ok) return r.json();
    if ((r.status !== 429 && r.status < 500) || tries >= 5) throw new Error(`RoUtility ${r.status}`);
    await sleep(1000 * Math.min(60, Number(r.headers.get("retry-after")) || 20));
  }
}

export { get as routility };

let items = {};             // id -> { id, name, thumb, value, rap, demand, trend, projected }
const trades = new Map();   // trade id -> { ts, a: [[id, worth, valued]], b }
let weekRead = false;       // the whole week has been read once
const ads = new Map();      // ad id -> raw ad (compact)
let boostedAt = 0;          // when the PC booster last sent a reading
let premiums = {};          // id -> { mid, lo, hi, n, ex }
let result = { v: 1, at: null, tradesAt: null, trades: 0, overall: null, items: [], ads: [] };

const quantile = (list, p) => { const s = [...list].sort((a, b) => a - b); return s[Math.floor((s.length - 1) * p)]; };
const total = (side) => side.reduce((n, x) => n + x[1], 0);
// most of a side must be items with a real value: RAP alone is easy to push up
const mostlyValued = (side) => side.reduce((n, x) => n + (x[2] ? x[1] : 0), 0) / total(side) > 0.7;
const round3 = (n) => Math.round(n * 1000) / 1000;

async function refreshItems() {
  const list = (await get("/api/public/items")).items || [];
  if (list.length < 500) throw new Error("RoUtility: too few items");
  items = Object.fromEntries(list.map((i) => [String(i.id), { id: String(i.id), name: i.name, thumb: i.thumb || "", value: i.value || 0, rap: i.rap || 0,
    usd: i.usd > 0 ? i.usd : 0, est: !(i.value > 0) && i.priceBasis !== "usd", // est: no value, so RoUtility only multiplies the RAP (valued ones match real listings)
   
    demand: i.demand || null, trend: i.trend || null, projected: !!i.projected || i.status === "manipulated" || i.status === "suspicious" }]));
}

// first time: the whole week (about 40 requests); after that only what's new
async function refreshTrades() {
  const side = (s) => (s || []).map((x) => { const v = x.value_then > 0; return [String(x.asset_id), v ? x.value_then : x.rap || 0, v]; });
  const full = !weekRead;
  for (const tier of ["big", "mid", "small"]) {
    let before = "";
    for (let page = 0; page < 60; page++) {
      const j = await get(`/web/trades/recent?kind=trade&range=${full ? "7d" : "1d"}&tier=${tier}&limit=200${before ? `&before=${encodeURIComponent(before)}` : ""}`);
      let known = 0;
      for (const t of j.trades || []) {
        if (trades.has(t.trade_id)) { known++; continue; }
        trades.set(t.trade_id, { ts: t.ts, a: side(t.side_a_items), b: side(t.side_b_items) });
      }
      if (!j.next_before || !j.trades?.length || (!full && known > 20)) break;
      before = j.next_before;
      await sleep(1000);
    }
  }
  weekRead = true;
  const old = Date.now() / 1000 - WINDOW;
  for (const [id, t] of trades) if (t.ts < old) trades.delete(id);
  result.tradesAt = new Date().toISOString();
}

// What one limited gets when it's given alone for several smaller ones ("downgrade"), in value:
// 1.08 = people gave 8% more value than the item has. One-for-one trades are even (median 0%).
function workOutPremiums() {
  const by = {}, every = [];
  for (const t of trades.values()) {
    if (!t.a.length || !t.b.length || !mostlyValued(t.a) || !mostlyValued(t.b)) continue;
    for (const [one, many] of [[t.a, t.b], [t.b, t.a]]) {
      if (one.length !== 1 || many.length < 2) continue;
      const r = total(many) / total(one);
      if (!(r > 0.6 && r < 1.67)) continue; // Robux or money was added outside the trade
      (by[one[0][0]] ||= []).push({ r, ts: t.ts, got: many.map((x) => x[0]) });
      every.push(r);
    }
  }
  premiums = {};
  for (const [id, list] of Object.entries(by)) {
    if (list.length < MIN_TRADES || !(items[id]?.value >= MIN_VALUE)) continue;
    const r = list.map((x) => x.r);
    premiums[id] = { mid: round3(quantile(r, 0.5)), lo: round3(quantile(r, 0.25)), hi: round3(quantile(r, 0.75)), n: r.length,
      ex: list.sort((a, b) => b.ts - a.ts).slice(0, 3).map((x) => ({ ts: x.ts, r: round3(x.r), got: x.got.map((i) => items[i]?.name || "?") })) };
  }
  return every.length ? { mid: round3(quantile(every, 0.5)), n: every.length } : null;
}

async function refreshAds() {
  const pages = ads.size ? 4 : 40;
  for (let page = 0; page < pages; page++) {
    const j = await get(`/api/ads?page=${page}`);
    for (const a of j.ads || []) ads.set(a.id, { id: a.id, user: a.roblox_username || a.poster_name || "?", uid: String(a.roblox_id || ""), ts: a.created_at, note: String(a.note || "").slice(0, 120),
      offer: a.offering || [], want: a.looking_for || [], offerRobux: a.offering_robux || 0, wantRobux: a.looking_robux || 0 });
    if (!j.ads?.length) break;
    await sleep(800);
  }
  const old = Date.now() / 1000 - AD_MAX_AGE;
  for (const [id, a] of ads) if (a.ts < old) ads.delete(id);
}

// Proof that a limited really moves (PC booster only, it's about 200 requests): copies sold on Roblox per day
// (read every 6 hours) and what buyers paid compared with its RAP over the last 24 hours.
const HISTORY_MS = 6 * 3600e3;
const sales = new Map(); // sale id -> { ts, id, r } - r: paid / RAP before the sale
let evidence = {}, historyAt = 0, evidenceAt = 0;
async function refreshSales() {
  const full = !sales.size;
  for (let page = 1; page <= 50; page++) {
    const j = await get(`/web/sales/recent?limit=100&page=${page}`);
    let known = 0;
    for (const s of j.sales || []) { if (sales.has(s.id)) known++; else if (s.old_rap > 0 && s.sale > 0) sales.set(s.id, { ts: s.ts, id: String(s.asset_id), r: s.sale / s.old_rap }); }
    if (!j.sales?.length || page >= (j.pages || 50) || (!full && known > 20)) break;
    await sleep(900);
  }
  const old = Date.now() / 1000 - DAY;
  for (const [id, s] of sales) if (s.ts < old) sales.delete(id);
  if (Date.now() - historyAt > HISTORY_MS) {
    const list = Object.values(items).filter((i) => i.value >= 4000 && !i.projected && ["Very High", "High", "Normal"].includes(i.demand));
    let ok = 0;
    for (const i of list) {
      const j = await get(`/web/item-rap-history/${i.id}`).catch(() => null);
      const days = (j?.datapoints || []).slice(0, -1).filter((d) => d.ts > Date.now() / 1000 - 8.5 * DAY).slice(-7); // the last day isn't over
      const start = days.slice(0, 3).map((d) => d.rap).filter((r) => r > 0); // one day alone jumps around too much
      if (days.length >= 5) { ok++; evidence[i.id] = { ...evidence[i.id], sold7: days.reduce((n, d) => n + (d.vol || 0), 0), rap7: start.length ? round3(i.rap / quantile(start, 0.5) - 1) : null }; }
      await sleep(900);
    }
    if (ok > list.length / 2) historyAt = Date.now();
  }
  const by = {};
  for (const s of sales.values()) (by[s.id] ||= []).push(s.r);
  for (const [id, e] of Object.entries(evidence)) { const r = by[id] || []; evidence[id] = { ...e, sold1: r.length, paid: r.length >= 3 ? round3(quantile(r, 0.5)) : null }; }
  evidenceAt = Date.now();
}

// Ads with a tag ("any", "adds", "upgrade"...) name examples or want something extra on top, so their
// numbers look great and mean nothing: only ads asking for exact items are scored.
export function scoreAd(a, items, premiums) {
  if (!a.offer.length || !a.want.length || !a.uid || a.want.some((x) => !x.asset_id) || a.offer.some((x) => !x.asset_id)) return null;
  const give = a.want.map((x) => items[String(x.asset_id)]), get = a.offer.map((x) => items[String(x.asset_id)]);
  if ([...give, ...get].some((x) => !x || x.projected || !(x.value || x.rap))) return null;
  const worth = (l) => l.reduce((n, x) => n + (x.value || x.rap), 0);
  const giveWorth = worth(give) + a.wantRobux, getWorth = worth(get) + a.offerRobux * 0.7; // Roblox keeps 30% of Robux in a trade
  if (get.reduce((n, x) => n + x.value, 0) < getWorth * 0.7) return null; // mostly items without a real value
  const normal = give.length === 1 && get.length > 1 ? premiums[give[0].id]?.mid ?? TYPICAL
    : give.length > 1 && get.length === 1 ? 1 / (premiums[get[0].id]?.mid ?? TYPICAL) : 1;
  const dollars = (l) => l.reduce((n, x) => n + x.usd, 0);
  const giveUsd = dollars(give), getUsd = dollars(get);
  const usdKnown = !a.wantRobux && !a.offerRobux && [...give, ...get].every((x) => x.usd > 0 && !(x.value && x.est));
  const ratio = getWorth / giveWorth, edge = ratio / normal - 1;
  return { id: a.id, user: a.user, uid: a.uid, ts: a.ts, note: a.note, give: give.map((x) => x.id), get: get.map((x) => x.id), giveRobux: a.wantRobux, getRobux: a.offerRobux,
    giveWorth: Math.round(giveWorth), getWorth: Math.round(getWorth), ratio: round3(ratio), normal: round3(normal), edge: round3(edge),
    usdRatio: usdKnown ? round3(getUsd / giveUsd) : null };
}

function build(overall) {
  if (Date.now() - boostedAt < 15 * 60e3) return;
  const seen = new Set(), good = [];
  for (const a of [...ads.values()].sort((x, y) => y.ts - x.ts)) {
    const s = scoreAd(a, items, premiums);
    if (!s || s.edge > TOO_GOOD || (s.edge < -0.03 && !(s.usdRatio >= 1.02))) continue; // good in value, or in $
    const key = `${s.uid}|${[...s.give].sort()}|${[...s.get].sort()}`; // the same ad gets reposted all day
    if (seen.has(key)) continue;
    seen.add(key); good.push(s);
  }
  good.sort((a, b) => b.edge - a.edge);
  const traded = {}; // confirmed trades of the week with this limited in them
  for (const t of trades.values()) for (const id of new Set([...t.a, ...t.b].map((x) => x[0]))) traded[id] = (traded[id] || 0) + 1;
  const used = new Set(good.flatMap((a) => [...a.give, ...a.get]));
  result = { ...result, v: 1, at: new Date().toISOString(), trades: weekRead ? trades.size : result.trades, overall: overall || result.overall, adsRead: ads.size, ads: good.slice(0, 150),
    items: Object.values(items).filter((i) => i.value > 0 || used.has(i.id)).map((i) => ({ ...i, p: premiums[i.id] || null, tr: traded[i.id] || 0, e: evidence[i.id] || null })) };
}

export const limitedsTrade = () => result;

const isResult = (r) => r && r.v === 1 && Array.isArray(r.items) && r.items.length > 300 && Array.isArray(r.ads) && r.trades > 1000 && Date.parse(r.at) > 0;
let savedAt = 0;
async function save() {
  if (!supabaseConfig() || Date.now() - savedAt < TRADES_MS) return; // enough for a restart
  savedAt = Date.now();
  await writeMm2Row("limiteds_trade", { ...result, premiums }).catch(() => {});
}
// the PC booster reads RoUtility too and sends what it worked out
export async function receiveLimitedsTrade(body) {
  if (!isResult(body)) return { error: "bad data" };
  premiums = Object.fromEntries(body.items.filter((i) => i.p).map((i) => [i.id, i.p]));
  // right after the booster starts it has no sales yet: keep the last ones, up to two days
  const fresh = body.items.some((i) => i.e);
  if (fresh) { evidence = Object.fromEntries(body.items.filter((i) => i.e).map((i) => [i.id, i.e])); evidenceAt = Date.now(); }
  else if (Date.now() - evidenceAt < 2 * DAY * 1000) for (const i of body.items) i.e = evidence[i.id] || null;
  result = { ...body, salesAt: evidenceAt ? new Date(evidenceAt).toISOString() : null, from: "PC booster" }; boostedAt = Date.now();
  await save();
  return { ok: true, trades: body.trades, ads: body.ads.length };
}

// one reading: items and trades when they're old enough, the ads every time
let overall = null, busy = false, itemsAt = 0, tradesAt = 0;
export async function readLimitedsTrade({ withSales = false } = {}) {
  if (busy) return null;
  busy = true;
  const run = async (what, fn) => { try { await fn(); return true; } catch (e) { console.warn(`Limiteds trade (${what}) failed: ${e.message}`); return false; } };
  try {
    if (Date.now() - itemsAt > ITEMS_MS && await run("items", refreshItems)) itemsAt = Date.now();
    if (!Object.keys(items).length) return null;
    const first = !weekRead;
    if (Date.now() - tradesAt > TRADES_MS && await run("trades", refreshTrades)) { tradesAt = Date.now(); overall = workOutPremiums(); }
    await run("ads", refreshAds);
    if (withSales && !first) await run("sales", refreshSales); // not on the first round, so the page fills sooner
    build(overall);
    return weekRead ? result : null;
  } finally { busy = false; }
}

export function startLimitedsTrade() {
  const tick = async () => {
    if (Date.now() - boostedAt < 15 * 60e3) return; // the booster does it: no need to ask RoUtility twice
    if (await readLimitedsTrade()) await save();
  };
  (async () => {
    // the last saved answer shows straight after a restart, while the week of trades is read again
    if (supabaseConfig()) { const s = await readRow("limiteds_trade").catch(() => null); if (s?.v === 1) { premiums = s.premiums || {}; delete s.premiums; result = s;
      evidence = Object.fromEntries((s.items || []).filter((i) => i.e).map((i) => [i.id, i.e])); evidenceAt = Date.parse(s.salesAt) || 0; } }
    setTimeout(tick, 90e3).unref(); // leaves the booster time to answer first
  })();
  setInterval(tick, ADS_MS).unref();
}
