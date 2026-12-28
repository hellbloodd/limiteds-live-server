// Agony Values PC booster. Run it on your own PC (start-booster.bat): it takes half of the
// sniper's items and checks them on Eldorado from your home IP - Eldorado limits requests per IP,
// so this roughly doubles how fast new listings are caught. Close it any time; the server takes
// all the items back within ~90 seconds.
//
// Needs: SITE (default https://agony-values.onrender.com) and OWNER_KEY (same as on Render).
import { listingsFor } from "./sniper.mjs";
import { fetchAmEldoradoPrices } from "./am-values.mjs";
import { scrapeBbValues } from "./bb-values.mjs";
import { scrapeMm2Values } from "./mm2-values.mjs";

// GameBoost + Itemku in a hidden Chrome every 30 minutes (they block plain requests).
const MARKETS_EVERY_MS = Number(process.env.BOOSTER_MARKETS_MIN || 30) * 60 * 1000;
let scanOffSaid = false;
let marketsRunning = false, marketsAt = Date.now() - MARKETS_EVERY_MS + 2 * 60 * 1000; // first run ~2 min after start
// Blade Ball tokens + Robux on U7BUY / GameBoost / Itemku: one hidden tab, a few pages. Still runs when
// the big GameBoost / Itemku scan is switched off, so the Currency page keeps every marketplace.
let currencyAt = Date.now() - MARKETS_EVERY_MS + 2 * 60 * 1000;
async function runCurrency() {
  currencyAt = Date.now();
  const { scanCurrency } = await import("./browser-markets.mjs");
  const markets = await scanCurrency((m) => console.log(`  ${m}`)).catch((e) => { console.log(`  currency failed: ${e.message}`); return {}; });
  // Eldorado's recommended Robux offer depends on the visitor's country: read it from this PC
  try {
    const { readEldoradoRobux } = await import("./currency.mjs");
    const get = (path) => fetch("https://www.eldorado.gg" + path, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36", Accept: "application/json" }, signal: AbortSignal.timeout(20000) }).then((r) => (r.ok ? r.json() : null));
    const robux = await readEldoradoRobux(get);
    if (robux) markets.Eldorado = { robux };
  } catch (e) { console.log(`  Eldorado Robux failed: ${e.message}`); }
  await api("/api/booster/currency", { markets }).catch((e) => console.log(`  currency failed: ${e.message}`));
}
async function runMarkets() {
  marketsRunning = true; marketsAt = Date.now();
  try {
    const { scanBrowserMarkets } = await import("./browser-markets.mjs");
    const items = {};
    for (const [g, path] of [["MM2", "/api/mm2"], ["Blade Ball", "/api/bladeball"], ["Adopt Me", "/api/adoptme"], ["Steal a Brainrot", "/api/stealabrainrot"]])
      items[g] = (await (await fetch(SITE + path, { signal: AbortSignal.timeout(60000) })).json()).items || [];
    console.log(`
${new Date().toLocaleTimeString()}  Reading GameBoost and Itemku...`);
    const result = await scanBrowserMarkets(items, (m) => console.log(`  ${m}`));
    for (const [market, games] of Object.entries(result)) if (Object.keys(games).length) await api("/api/booster/market", { market, games });
    await runCurrency(); // Blade Ball tokens + Robux on U7BUY / GameBoost / Itemku
    console.log(`${new Date().toLocaleTimeString()}  GameBoost / Itemku prices sent.`);
  } catch (e) { console.log(`
GameBoost / Itemku scan failed: ${e.message}`); }
  finally { marketsRunning = false; }
}

// Adurite (limiteds + MM2 / Adopt Me / Steal a Brainrot items): one hidden Chrome tab kept open on
// adurite.com, which blocks the server. Limiteds every 3 minutes, items every 15.
const ADU_LIM_MS = 3 * 60 * 1000, ADU_ITEMS_MS = 15 * 60 * 1000;
let aduRunning = false, aduLimAt = 0, aduItemsAt = Date.now() - ADU_ITEMS_MS + 60 * 1000, aduFails = 0;
async function runAdurite() {
  aduRunning = true;
  try {
    const { aduriteLimiteds, aduriteItems } = await import("./adurite-scan.mjs");
    const body = {};
    if (Date.now() - aduLimAt >= ADU_LIM_MS) { aduLimAt = Date.now(); body.limiteds = await aduriteLimiteds(); }
    if (Date.now() - aduItemsAt >= ADU_ITEMS_MS) { aduItemsAt = Date.now(); body.games = await aduriteItems((m) => console.log(`  ${m}`)); }
    if (body.limiteds || body.games) await api("/api/booster/adurite", body);
    aduFails = 0;
    if (body.games) console.log(`\n${new Date().toLocaleTimeString()}  Adurite: ${body.limiteds?.length ?? "-"} limiteds, items sent.`);
  } catch (e) {
    if (++aduFails <= 3 || aduFails % 20 === 0) console.log(`\nAdurite failed: ${e.message}`);
    if (aduFails % 5 === 0) (await import("./adurite-scan.mjs")).closeAdurite(); // start over with a fresh browser
  } finally { aduRunning = false; }
}

const FULL = {
  "Adopt Me": (items) => fetchAmEldoradoPrices(items),
  "Blade Ball values": async () => (await scrapeBbValues()).items, // when bbvalues.uk blocks the server
  "MM2 values": () => scrapeMm2Values(), // when Supreme Values blocks the server
  // robloxtools.net (Blade Ball second value source) refuses the server's address, not a home connection
  "Blade Ball second values": async () => {
    const r = await fetch("https://www.robloxtools.net/values/blade-ball", { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" } });
    if (!r.ok) throw new Error(`robloxtools ${r.status}`);
    return { html: await r.text() };
  },
};
let fullRunning = false;
// A whole game's price refresh handed over by the server (runs alongside the item checks).
// RoUtility: confirmed trades, trade ads and prices for the Limiteds trade page (plain requests, no browser)
const ROU_MS = 5 * 60 * 1000;
let rouRunning = false, rouAt = 0, rouFails = 0, rouSent = 0;
async function runRoutility() {
  rouRunning = true; rouAt = Date.now();
  try {
    const { readLimitedsTrade } = await import("./limiteds-trade.mjs");
    const r = await readLimitedsTrade({ withSales: true });
    if (r) {
      const out = await api("/api/booster/routility", r);
      if (out?.error) throw new Error(out.error);
      if (rouSent++ % 12 === 0) console.log(`\n${new Date().toLocaleTimeString()}  RoUtility: ${r.trades} confirmed trades, ${r.adsRead} ads read, ${r.ads.length} good ones sent, sales known for ${r.items.filter((i) => i.e).length} limiteds.`);
    }
    rouFails = 0;
  } catch (e) { if (++rouFails <= 3 || rouFails % 20 === 0) console.log(`\nRoUtility failed: ${e.message}`); }
  finally { rouRunning = false; }
}

// Limiteds analysis page: the price curve of every valued limited. What was read is kept in a file next to
// the booster, so a restart doesn't read it all again. In-demand limiteds every 6 hours, the others daily.
const CURVES_MS = 60 * 60 * 1000, CURVES_FILE = new URL("./limited-curves-cache.json", import.meta.url);
let curvesRunning = false, curvesAt = Date.now() - CURVES_MS + 3 * 60 * 1000, curvesFails = 0; // first run ~3 min after start
async function runCurves() {
  curvesRunning = true; curvesAt = Date.now();
  try {
    const { readFile, writeFile, rename } = await import("node:fs/promises");
    const { readCurves } = await import("./limited-curves.mjs"), { routility } = await import("./limiteds-trade.mjs");
    const saved = await readFile(CURVES_FILE, "utf8").then(JSON.parse).catch(() => ({}));
    const tmp = new URL("./limited-curves-cache.tmp", import.meta.url);
    const r = await readCurves(routility, saved, { log: (m) => console.log(`\n${new Date().toLocaleTimeString()}  Limiteds analysis: ${m}`), save: async (s) => { await writeFile(tmp, JSON.stringify(s)); await rename(tmp, CURVES_FILE); } });
    const out = await api("/api/booster/curves", r);
    if (out?.error) throw new Error(`${out.error} (${r.items.length} limiteds)`);
    curvesFails = 0; console.log(`\n${new Date().toLocaleTimeString()}  Limiteds analysis: ${r.items.length} limiteds sent, ${r.items.filter((i) => i.tag === "good").length} promising.`);
  } catch (e) { curvesAt = Date.now() - CURVES_MS + 5 * 60 * 1000; if (++curvesFails <= 3 || curvesFails % 12 === 0) console.log(`\nLimiteds analysis failed: ${e.message}`); }
  finally { curvesRunning = false; }
}

async function runFull() {
  fullRunning = true;
  try {
    const job = await api("/api/booster/full");
    if (!job.game || !FULL[job.game]) return;
    const t0 = Date.now();
    console.log(`
${new Date().toLocaleTimeString()}  Fetching ${job.game} for the server...`);
    const prices = await FULL[job.game](job.items);
    const r = await api("/api/booster/full", { game: job.game, prices });
    console.log(`${new Date().toLocaleTimeString()}  ${job.game}: ${r.priced ?? 0} sent in ${Math.round((Date.now() - t0) / 1000)} s.`);
  } catch (e) { console.log(`
Full refresh failed: ${e.message}`); }
  finally { fullRunning = false; }
}

const SITE = (process.env.SITE || "https://agony-values.onrender.com").replace(/\/$/, "");
const KEY = String(process.env.OWNER_KEY || "").trim();
const PARALLEL = Number(process.env.BOOSTER_PARALLEL || 4); // Eldorado allows ~4 at a time per IP
if (!KEY) { console.error("OWNER_KEY is missing - start the booster with start-booster.bat."); process.exit(1); }

const H = { "x-owner-key": KEY, "Content-Type": "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = 0;
const started = Date.now();

async function api(path, body) {
  const r = await fetch(SITE + path, { method: body ? "POST" : "GET", headers: H, body: body && JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  if (r.status === 401) { console.error("The site refused the owner key - check OWNER_KEY in booster-key.txt."); process.exit(1); }
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

console.log(`Agony Values booster - helping ${SITE} (${PARALLEL} at a time). Leave this window open; close it to stop.`);
// Everything that isn't an item check runs on its own clock: when Eldorado limits this PC, a round of
// checks can take many minutes, and the limiteds and marketplace jobs must not wait for it.
let lastWork = null; // the site's last answer: switches and requests
setInterval(() => {
  const work = lastWork; if (!work) return;
  if (work.full && !fullRunning) { work.full = false; runFull(); }
  if (!rouRunning && Date.now() - rouAt >= ROU_MS) runRoutility();
  if (!curvesRunning && Date.now() - curvesAt >= CURVES_MS) runCurves();
  if (!aduRunning && (Date.now() - aduLimAt >= ADU_LIM_MS || Date.now() - aduItemsAt >= ADU_ITEMS_MS)) runAdurite();
  // browserScan: the on/off switch on the site's Status page (off = no Chrome pages at all)
  if (work.browserScan === false) {
    if (!scanOffSaid) console.log("\nGameBoost / Itemku item scan is switched off on the site (Status page) - currency prices are still read."); scanOffSaid = true;
    if (!marketsRunning && Date.now() - currencyAt > MARKETS_EVERY_MS) { marketsRunning = true; runCurrency().catch((e) => console.log(`  currency failed: ${e.message}`)).finally(() => { marketsRunning = false; }); }
  }
  else if (!marketsRunning && (work.scanMarkets || Date.now() - marketsAt > MARKETS_EVERY_MS)) { scanOffSaid = false; work.scanMarkets = false; runMarkets(); } // scanMarkets: "Refresh now" on the site
}, 5000);
for (;;) {
  let work;
  try { work = await api(`/api/booster/work?max=${PARALLEL * 6}`); }
  catch (e) { console.log(`Can't reach the site (${e.message}) - retrying in 15 s.`); await sleep(15000); continue; }
  lastWork = work;
  if (!work.items?.length) { await sleep(3000); continue; }

  const queue = [...work.items], results = [];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let job; (job = queue.shift());) {
      const listings = await listingsFor(job.game, job.item).catch(() => null);
      results.push({ game: job.game, key: job.item.key, listings });
    }
  }));
  try {
    await api("/api/booster/results", { results });
    total += results.length;
  } catch (e) { console.log(`Couldn't send results (${e.message}).`); }
  const mins = (Date.now() - started) / 60000;
  process.stdout.write(`\r${new Date().toLocaleTimeString()}  checked ${total} items (${Math.round(total / Math.max(mins, 1))}/min)   `);
}
