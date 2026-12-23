// Runs on the PC booster: Adurite (adurite.com) sits behind a Cloudflare check that refuses the
// server, so one hidden Chrome tab stays open on it and reads Adurite's own JSON API from inside it.
// - limiteds: every limited for sale, the cheapest copy of each (for the Limiteds page);
// - in-game items (MM2, Adopt Me, Steal a Brainrot): the cheapest offer per item, keyed like the
//   other booster marketplaces so the item cards / Flip Finder can show Adurite.
import { existsSync } from "node:fs";
import { words } from "./markets.mjs";

const SITE = "https://adurite.com";
const BROWSERS = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"];
export const ADURITE_GAMES = { "MM2": "mm2", "Adopt Me": "adopt-me", "Steal a Brainrot": "steal-a-brainrot" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (v) => Number(v) || 0;

let browser = null, page = null;
async function tab() {
  if (page && !page.isClosed() && browser?.isConnected()) return page;
  await browser?.close().catch(() => {});
  const { chromium } = await import("playwright-core");
  const exe = BROWSERS.find((p) => existsSync(p));
  if (!exe) throw new Error("Google Chrome or Microsoft Edge is needed for Adurite");
  browser = await chromium.launch({ executablePath: exe, headless: false,
    args: ["--window-position=-32000,-32000", "--window-size=1200,900", "--disable-blink-features=AutomationControlled", "--mute-audio"] });
  page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
  await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 60000 });
  for (let i = 0; i < 30; i++) { // wait for the Cloudflare check to let the tab through
    if (await page.evaluate(() => fetch("/api/exchange-rates").then((r) => r.ok).catch(() => false)).catch(() => false)) return page;
    await sleep(2000);
  }
  page = null;
  throw new Error("Adurite: the Cloudflare check didn't let the browser through");
}
async function get(path) {
  const p = await tab();
  let r;
  for (let tries = 0; ; tries++) { // 429 = too many requests: wait and try again
    r = await p.evaluate(async (u) => { const x = await fetch(u); return { s: x.status, t: x.ok ? await x.text() : "" }; }, path);
    if (r.s !== 429 || tries >= 4) break;
    await sleep(8000 * (tries + 1));
  }
  if (r.s === 403) { page = null; throw new Error(`Adurite ${path}: blocked (403)`); } // a fresh tab next time
  if (r.s !== 200) throw new Error(`Adurite ${path}: HTTP ${r.s}`);
  return JSON.parse(r.t);
}
export async function closeAdurite() { await browser?.close().catch(() => {}); browser = page = null; }

// Each limited's cheapest copy. "usd" is the cheapest way to pay (often Adurite balance / crypto);
// "cardUsd" is the cheapest card / PayPal option, which goes through a reseller and costs more.
export async function aduriteLimiteds() {
  const j = await get("/api/market/limiteds");
  const best = {};
  for (const l of j.items || []) {
    if (l.type !== "limited" || l.trade_only || !l.item?.limited_id) continue;
    const opts = (l.purchase_options || []).filter((o) => n(o.total) > 0);
    if (!opts.length) continue;
    const usd = Math.min(...opts.map((o) => n(o.total)));
    const cards = opts.filter((o) => (o.providers || []).some((p) => /stripe|paypal|card|apple|adurite_pay/i.test(p)));
    const cardUsd = cards.length ? Math.min(...cards.map((o) => n(o.total))) : null;
    const id = String(l.item.limited_id);
    const prev = best[id];
    if (prev && prev.usd <= usd) { prev.copies++; continue; }
    best[id] = { id: `adu-${l.listing_id}`, assetId: id, name: l.item.name, category: l.item.category || "", image: l.item.thumbnail || "",
      value: l.item.value > 0 ? l.item.value : 0, usd, cardUsd, seller: l.seller?.name || "", verified: !!l.seller?.reputable,
      url: `${SITE}/item/${id}`, copies: (prev?.copies || 0) + 1 };
  }
  return Object.values(best);
}

// { game: { key: { usd, offers, url } } } - key is words(name), plus "|version" for Adopt Me pets
// (Adurite lists each pet once; its offers say neon/mega and fly/ride, so every version is read).
export async function aduriteItems(log = console.log) {
  const out = {};
  for (const [game, slug] of Object.entries(ADURITE_GAMES)) {
    const g = {};
    try {
      const list = [];
      for (let page = 1; page <= 20; page++) {
        const j = await get(`/api/market/ingame/${slug}?sort=price_desc&per_page=100&page=${page}`);
        list.push(...(j.items || []));
        if (!j.items?.length || list.length >= (j.total || 0)) break;
      }
      for (const it of list) {
        if (!(it.offer_count > 0) || !(n(it.unit_price_usd) > 0) || it.sale_type !== "item") continue;
        const url = `${SITE}/market/ingame/${slug}/${it.slug}`;
        if (game !== "Adopt Me") { g[words(it.name)] = { usd: n(it.unit_price_usd), offers: it.offer_count, url }; continue; }
        await sleep(900);
        const d = await get(`/api/market/ingame/${slug}/${it.slug}`).catch(() => null);
        for (const o of d?.offers || []) {
          if (!(n(o.unit_price_usd) > 0) || !(o.available_units > 0)) continue;
          const a = o.attributes || {};
          const code = (a.form === "neon" ? "n" : a.form === "mega" ? "m" : "") + (a.fly ? "f" : "") + (a.ride ? "r" : "") || "none";
          const k = `${words(it.name)}|${code}`, usd = n(o.unit_price_usd);
          if (!g[k] || usd < g[k].usd) g[k] = { usd, offers: 0, url };
          g[k].offers++;
        }
      }
      out[game] = g;
      await sleep(3000);
      log(`Adurite ${game}: ${Object.keys(g).length} items`);
    } catch (e) { log(`Adurite ${game} failed: ${e.message.slice(0, 120)}`); }
  }
  return out;
}
