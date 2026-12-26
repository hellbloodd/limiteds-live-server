// LimitedsMarket (limitedsmarket.com): limiteds every 3 minutes, the rest every 15. Adurite's limiteds
// are merged in too (read by the PC booster, see adurite-scan.mjs).
// - Roblox limiteds for sale (price in USD + Value/RAP in Robux) for the Limiteds page, which works out
//   whether buying one, selling it on Roblox and selling the Robux on Eldorado gives back more dollars;
// - in-game items (MM2, Adopt Me, Steal a Brainrot): cheapest offer per item, as another marketplace on
//   the item cards and in the Flip Finder;
// - Robux: the cheapest seller per 1,000, on the Currency page.
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";
import { registerMarket, words } from "./markets.mjs";
import { putCurrency } from "./currency.mjs";
import { recordLimiteds, limitedStats } from "./limited-history.mjs";

const SITE = "https://limitedsmarket.com";
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", Accept: "application/json,text/html" };
const EVERY_MS = 15 * 60 * 1000;      // in-game items + Robux
const LIMITEDS_MS = 3 * 60 * 1000;    // limiteds (good ones sell fast, and alerts need them quickly)
const GAMES = { "MM2": "murder-mystery-2", "Adopt Me": "adopt-me", "Steal a Brainrot": "steal-a-brainrot" };
let data = { v: 1, at: null, limiteds: [], items: {}, robux: null, adurite: null };
// LimitedsMarket's own listings from the last refresh; Adurite's come from the PC booster
// (data.adurite = { at, list }) and are only used while under 30 minutes old.
let lmList = null;
const ADURITE_MAX_AGE = 30 * 60 * 1000;
let savedAt = 0;

const getJson = async (path) => {
  const r = await fetch(SITE + path, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`limitedsmarket ${r.status}`);
  return r.json();
};

// live RAP (recent average price) of every Roblox limited: Rolimons, or RoUtility if Rolimons fails.
// LimitedsMarket's "Value/RAP" is the Rolimons *value*, which can be far above what it actually sells for.
// LimitedsMarket lists some faces under their "Head" version's id, which no RAP site knows: those are
// matched by name instead (only names that belong to a single limited).
let rapCache = { at: 0, map: {}, names: {}, source: null };
const nameKey = (n) => String(n || "").trim().toLowerCase();
function addName(names, name, rap) { const k = nameKey(name); names[k] = k in names ? null : rap; }
async function fetchRap() {
  if (Date.now() - rapCache.at < 10 * 60 * 1000 && Object.keys(rapCache.map).length) return rapCache;
  try {
    const r = await fetch("https://api.rolimons.com/items/v2/itemdetails", { headers: UA, signal: AbortSignal.timeout(30000) });
    const j = r.ok ? await r.json() : null;
    if (!j?.success || !j.items) throw new Error(`rolimons ${r.status}`);
    const map = {}, names = {};
    for (const [id, a] of Object.entries(j.items)) if (a[2] > 0) { map[id] = a[2]; addName(names, a[0], a[2]); } // [name, acronym, rap, value, ...]
    if (Object.keys(map).length < 500) throw new Error("rolimons: too few items");
    rapCache = { at: Date.now(), map, names, source: "Rolimons" };
  } catch (e) {
    console.warn(`RAP from Rolimons failed (${e.message}), trying RoUtility`);
    const r = await fetch("https://routility.io/api/public/items", { headers: UA, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`routility ${r.status}`);
    const map = {}, names = {};
    for (const it of (await r.json()).items || []) if (it.rap > 0) { map[it.id] = it.rap; addName(names, it.name, it.rap); }
    if (Object.keys(map).length < 500) throw new Error("routility: too few items");
    rapCache = { at: Date.now(), map, names, source: "RoUtility" };
  }
  return rapCache;
}

// What a limited really sells for right now, from RoUtility: the cheapest copy for sale on Roblox
// ("bestPrice") and how wanted it is ("demand"). RAP is an average of past sales, so a few big sales
// can lift it above what anyone pays today; the Limiteds page sells at the lower of the two.
let marketCache = { at: 0, map: {}, names: {} };
async function fetchMarketInfo() {
  if (Date.now() - marketCache.at < 10 * 60 * 1000 && Object.keys(marketCache.map).length) return marketCache;
  const r = await fetch("https://routility.io/api/public/items", { headers: UA, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`routility ${r.status}`);
  const map = {}, names = {};
  for (const it of (await r.json()).items || []) {
    const info = { rap: it.rap > 0 ? it.rap : null, best: it.bestPrice > 0 ? it.bestPrice : null, demand: it.demand || null, trend: it.trend || null, projected: !!it.projected };
    map[it.id] = info;
    const k = nameKey(it.name); names[k] = k in names ? null : info;
  }
  if (Object.keys(map).length < 500) throw new Error("routility: too few items");
  return (marketCache = { at: Date.now(), map, names });
}
// Robux you'd get selling the limited: the lower of RAP and the cheapest copy on sale right now
export function sellPrice(l) {
  if (!(l.rap > 0)) return null;
  return l.best > 0 && l.best < l.rap ? l.best : l.rap;
}

// every limited listed (200 or so), cheapest first
async function fetchLimiteds() {
  const out = [];
  for (let page = 1, pages = 1; page <= pages && page <= 20; page++) {
    const j = await getJson(`/api/listings?sort=price_asc&market=limiteds&page=${page}&limit=100`);
    pages = j.totalPages || 1;
    for (const l of j.listings || []) {
      if (l.status !== "active" || !(l.price_usd > 0)) continue;
      out.push({ id: l.id, assetId: l.asset_id, name: l.item_name, category: l.category, image: l.thumbnail_url, value: l.rap || 0, usd: l.price_usd,
        projected: !!l.is_projected, serial: l.serial_number ?? null, verified: !!l.is_verified_seller, bot: !!l.is_bot_owned, seller: l.seller_code || "",
        at: l.created_at, url: `${SITE}/listing/${l.id}`, rap: null, best: null, demand: null, sell: null });
    }
  }
  return out;
}

// in-game items: { game: { "words of name": { usd, offers, stock, url } } }
async function fetchItems() {
  const out = {};
  for (const [game, slug] of Object.entries(GAMES)) {
    const g = {};
    for (let page = 1; page <= 30; page++) {
      const j = await getJson(`/api/items-market/items?game=${slug}&page=${page}`);
      for (const it of j.items || []) {
        if (!(it.fromBuyerCents > 0) || !(it.offers > 0)) continue;
        const key = words(it.name);
        const usd = it.fromBuyerCents / 100 / (it.priceUnit || 1);
        if (!g[key] || usd < g[key].usd) g[key] = { usd: Math.round(usd * 100) / 100, offers: it.offers, stock: it.stock ?? null, url: `${SITE}/items/${it.gameSlug}/${it.slug}` };
      }
      if (!j.hasMore) break;
    }
    out[game] = g;
  }
  return out;
}

// Robux sellers are embedded in the /market/robux page (Next.js payload), not served by an API
async function fetchRobux() {
  const r = await fetch(`${SITE}/market/robux`, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`limitedsmarket robux ${r.status}`);
  const html = await r.text();
  let txt = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) { try { txt += JSON.parse(`"${m[1]}"`); } catch { /* skip chunk */ } }
  const at = txt.indexOf('"listings":[');
  if (at < 0) throw new Error("limitedsmarket robux: no listings in the page");
  let i = txt.indexOf("[", at), depth = 0, j = i;
  for (; j < txt.length; j++) {
    const c = txt[j];
    if (c === "[") depth++;
    else if (c === "]") { if (!--depth) break; }
    else if (c === '"') { for (j++; txt[j] !== '"'; j++) if (txt[j] === "\\") j++; }
  }
  const offers = JSON.parse(txt.slice(i, j + 1)).filter((o) => o.buyerPerThousandCents > 0 && o.quantityAvailable >= (o.minQuantity || 0))
    .map((o) => ({ per1k: o.buyerPerThousandCents / 100, seller: o.seller?.displayName || "", rating: o.seller?.positivePct ?? null, reviews: o.seller?.reviewCount ?? 0,
      min: o.minQuantity || 0, stock: o.quantityAvailable || 0, method: o.method || "" }))
    .sort((a, b) => a.per1k - b.per1k);
  // the cheapest seller with a few reviews (a brand-new seller at the bottom is the usual scam spot)
  const best = offers.find((o) => o.reviews >= 3) || offers[0];
  return best ? { ...best, offers: offers.length, url: `${SITE}/market/robux` } : null;
}

// called with the fresh limiteds after each refresh (the limited alerts)
const listeners = [];
export const onLimiteds = (fn) => listeners.push(fn);

async function refreshLimiteds() {
  const fresh = await fetchLimiteds().catch((e) => { console.warn(`LimitedsMarket limiteds failed: ${e.message}`); return null; });
  if (fresh) lmList = fresh.map((l) => ({ ...l, market: "LimitedsMarket" }));
  await rebuild();
}
// From the booster: Adurite's cheapest copy of each limited
export async function receiveAduriteLimiteds(list) {
  const clean = list.filter((l) => l && l.assetId && l.usd > 0 && l.name).slice(0, 5000).map((l) => ({
    id: String(l.id), assetId: String(l.assetId), name: String(l.name), category: l.category || "", image: l.image || "", value: Number(l.value) || 0,
    usd: Number(l.usd), cardUsd: Number(l.cardUsd) > 0 ? Number(l.cardUsd) : null, projected: false, serial: null, verified: !!l.verified, bot: false,
    seller: String(l.seller || ""), at: null, url: String(l.url || ""), copies: Number(l.copies) || 1, market: "Adurite", rap: null, best: null, demand: null, sell: null }));
  data.adurite = { at: new Date().toISOString(), list: clean };
  await rebuild();
  if (Date.now() - savedAt > 15 * 60 * 1000) { savedAt = Date.now(); await save(); } // it's big: saved every 15 min, not every 3
  return { ok: true, limiteds: clean.length };
}
// LimitedsMarket + Adurite listings, with live RAP / cheapest copy / demand, then the limited alerts
async function rebuild() {
  if (!lmList) lmList = (data.limiteds || []).filter((l) => (l.market || "LimitedsMarket") === "LimitedsMarket");
  const adu = data.adurite && Date.now() - Date.parse(data.adurite.at) < ADURITE_MAX_AGE ? data.adurite.list.map((l) => ({ ...l })) : [];
  const limiteds = [...lmList.map((l) => ({ ...l })), ...adu];
  const [rap, info] = await Promise.all([
    fetchRap().catch((e) => { console.warn(`Limiteds RAP failed: ${e.message}`); return null; }),
    fetchMarketInfo().catch((e) => { console.warn(`Limiteds sale prices (RoUtility) failed: ${e.message}`); return null; }),
  ]);
  if (info) await recordLimiteds(info.map).catch((e) => console.warn(`Limited history failed: ${e.message}`));
  for (const l of limiteds) {
    if (rap) l.rap = rap.map[l.assetId] ?? rap.names[nameKey(l.name)] ?? null;
    const m = info && (info.map[l.assetId] ?? info.names[nameKey(l.name)]);
    // Adurite never says when an item is projected, so RoUtility's flag counts for every marketplace
    if (m) { l.best = m.best; l.demand = m.demand; l.trend = m.trend; l.projected = l.projected || m.projected; }
    l.hist = limitedStats(l.assetId);
    l.sell = sellPrice(l);
  }
  // Adurite limiteds without a RAP can't be priced (there are thousands), so they're left out
  const priced = limiteds.filter((l) => l.market !== "Adurite" || l.sell > 0);
  data = { ...data, v: 1, at: new Date().toISOString(), limiteds: priced, rapSource: rap?.source || data.rapSource || null };
  for (const fn of listeners) await Promise.resolve(fn(priced)).catch((e) => console.warn(`Limited alerts failed: ${e.message}`));
}
async function refreshOthers() {
  const [items, robux] = await Promise.all([
    fetchItems().catch((e) => { console.warn(`LimitedsMarket items failed: ${e.message}`); return null; }),
    fetchRobux().catch((e) => { console.warn(`LimitedsMarket robux failed: ${e.message}`); return null; }),
  ]);
  data = { ...data, items: items || data.items, robux: robux || data.robux, othersAt: new Date().toISOString() };
  if (robux) putCurrency("LimitedsMarket", "robux", { per1k: robux.per1k, url: robux.url, seller: robux.seller, rating: robux.rating, note: `cheapest of ${robux.offers} sellers (3+ reviews)` });
}
const save = () => (supabaseConfig() ? writeMm2Row("limitedsmarket", data).catch(() => {}) : Promise.resolve());
export async function refreshLimitedsMarket() {
  await Promise.all([refreshLimiteds(), refreshOthers()]);
  await save();
}

// item cards / Flip Finder: LimitedsMarket doesn't say which Adopt Me version a pet is, so Adopt Me
// pets only match when no particular version is asked for
function lmPrice(game, name, code = "") {
  if (game === "Adopt Me" && code && code !== "none") return null;
  const hit = data.items[game]?.[words(String(name).replace(/ \([^)]*\)$/, ""))];
  return hit ? { usd: hit.usd, offers: hit.offers, url: hit.url } : null;
}

export const limitedsMarket = () => ({ at: data.at, aduriteAt: data.adurite?.at || null, limiteds: data.limiteds, robux: data.robux, rapSource: data.rapSource });
export const limitedsMarketRobux = () => data.robux;

export function startLimitedsMarket() {
  registerMarket("LimitedsMarket", lmPrice);
  (async () => {
    if (supabaseConfig()) { const saved = await readRow("limitedsmarket").catch(() => null); if (saved?.v === 1) data = saved; }
    await refreshLimiteds().catch(() => {});
    if (Date.now() - (Date.parse(data.othersAt) || 0) > EVERY_MS) await refreshOthers().catch(() => {});
    await save();
  })();
  setInterval(() => refreshLimiteds().catch(() => {}), LIMITEDS_MS).unref();
  setInterval(() => refreshOthers().then(save).catch(() => {}), EVERY_MS).unref();
}
