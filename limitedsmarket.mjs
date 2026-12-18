// LimitedsMarket (limitedsmarket.com), every 15 minutes:
// - Roblox limiteds for sale (price in USD + Value/RAP in Robux) for the Limiteds page, which works out
//   whether buying one, selling it on Roblox and selling the Robux on Eldorado gives back more dollars;
// - in-game items (MM2, Adopt Me, Steal a Brainrot): cheapest offer per item, as another marketplace on
//   the item cards and in the Flip Finder;
// - Robux: the cheapest seller per 1,000, on the Currency page.
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";
import { registerMarket, words } from "./markets.mjs";
import { putCurrency } from "./currency.mjs";

const SITE = "https://limitedsmarket.com";
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", Accept: "application/json,text/html" };
const EVERY_MS = 15 * 60 * 1000;
const GAMES = { "MM2": "murder-mystery-2", "Adopt Me": "adopt-me", "Steal a Brainrot": "steal-a-brainrot" };
let data = { v: 1, at: null, limiteds: [], items: {}, robux: null };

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
        at: l.created_at, url: `${SITE}/listing/${l.id}`, rap: null });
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

export async function refreshLimitedsMarket() {
  const [limiteds, items, robux] = await Promise.all([
    fetchLimiteds().catch((e) => { console.warn(`LimitedsMarket limiteds failed: ${e.message}`); return null; }),
    fetchItems().catch((e) => { console.warn(`LimitedsMarket items failed: ${e.message}`); return null; }),
    fetchRobux().catch((e) => { console.warn(`LimitedsMarket robux failed: ${e.message}`); return null; }),
  ]);
  const rap = await fetchRap().catch((e) => { console.warn(`Limiteds RAP failed: ${e.message}`); return null; });
  if (limiteds && rap) for (const l of limiteds) l.rap = rap.map[l.assetId] ?? rap.names[nameKey(l.name)] ?? null;
  data = { v: 1, at: new Date().toISOString(), limiteds: limiteds || data.limiteds, items: items || data.items, robux: robux || data.robux, rapSource: rap?.source || data.rapSource || null };
  if (robux) putCurrency("LimitedsMarket", "robux", { per1k: robux.per1k, url: robux.url, seller: robux.seller, rating: robux.rating, note: `cheapest of ${robux.offers} sellers (3+ reviews)` });
  if (supabaseConfig()) await writeMm2Row("limitedsmarket", data).catch(() => {});
}

// item cards / Flip Finder: LimitedsMarket doesn't say which Adopt Me version a pet is, so Adopt Me
// pets only match when no particular version is asked for
function lmPrice(game, name, code = "") {
  if (game === "Adopt Me" && code && code !== "none") return null;
  const hit = data.items[game]?.[words(String(name).replace(/ \([^)]*\)$/, ""))];
  return hit ? { usd: hit.usd, offers: hit.offers, url: hit.url } : null;
}

export const limitedsMarket = () => ({ at: data.at, limiteds: data.limiteds, robux: data.robux, rapSource: data.rapSource });
export const limitedsMarketRobux = () => data.robux;

export function startLimitedsMarket() {
  registerMarket("LimitedsMarket", lmPrice);
  (async () => {
    if (supabaseConfig()) { const saved = await readRow("limitedsmarket").catch(() => null); if (saved?.v === 1) data = saved; }
    if (!data.rapSource || Date.now() - (Date.parse(data.at) || 0) > EVERY_MS) await refreshLimitedsMarket().catch(() => {});
  })();
  setInterval(() => refreshLimitedsMarket().catch(() => {}), EVERY_MS).unref();
}
