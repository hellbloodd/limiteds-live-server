// Limited alerts: after each LimitedsMarket refresh (every 3 minutes), any new listing that pays back
// enough (sell on Roblox at the lower of RAP and the cheapest copy for sale, pay Roblox's tax, sell the
// Robux) goes to Discord and the phone. Each listing is announced once. Settings are the owner's, saved in
// Supabase row "limited_alerts" and changed from the Limiteds page.
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";
import { onLimiteds } from "./limitedsmarket.mjs";
import { currencyPrices } from "./currency.mjs";
import { post, SITE } from "./deals.mjs";
import { notifyPhones } from "./push.mjs";
import { limitedSignal, demandRank } from "./limited-signal.js";

export const DEFAULTS = { on: true, minPct: 20, minUsd: 2, maxPrice: 300, tax: 30, bonus: 20, fee: 0, sellAt: 100, src: "Eldorado", custom: 4.3,
  skipProjected: true, minDemand: "any", target: 20, buyOnly: false };
const DEMAND = ["Low", "Normal", "High", "Very High"]; // choices for "min demand"
const MAX_PER_ROUND = 5; // never flood Discord
let state = null; // { settings, fired: { listingId: timestamp }, seeded }

async function load() {
  if (state) return state;
  const saved = supabaseConfig() ? await readRow("limited_alerts").catch(() => null) : null;
  state = { settings: { ...DEFAULTS, ...(saved?.settings || {}) }, fired: saved?.fired || {}, seeded: !!saved?.seeded, markets: saved?.markets || null };
  return state;
}
const save = () => (supabaseConfig() ? writeMm2Row("limited_alerts", state).catch(() => {}) : Promise.resolve());

export function robuxPer1k(s) {
  if (s.src === "custom") return Number(s.custom) || null;
  const list = currencyPrices().prices.robux || [];
  const eld = list.find((r) => r.market === "Eldorado");
  if (s.src === "Eldorado" && eld) return eld.per1k;
  if (s.src === "eldoCheap" && eld) return eld.cheapest?.per1k ?? eld.per1k;
  const all = [...list.map((r) => r.per1k), eld?.cheapest?.per1k].filter((v) => v > 0); // "lowest": every marketplace
  return all.length ? Math.min(...all) : null;
}
// same maths as the Limiteds page
export function payback(l, s, per1k) {
  if (!(l.sell > 0) || !(per1k > 0)) return null;
  const robux = l.sell * s.sellAt / 100 * (1 - s.tax / 100) * (1 + s.bonus / 100);
  const back = robux / 1000 * per1k * (1 - s.fee / 100);
  return { robux, back, profit: back - l.usd, pct: (back - l.usd) / l.usd * 100 };
}
const demandOk = (l, s) => s.minDemand === "any" || demandRank(l.demand) >= demandRank(s.minDemand);
export function isGood(l, s, per1k) {
  const p = payback(l, s, per1k);
  return !!p && l.usd <= s.maxPrice && p.pct >= s.minPct && p.profit >= s.minUsd && !(s.skipProjected && l.projected) && demandOk(l, s) ? p : null;
}

async function check(limiteds) {
  await load();
  const s = state.settings, per1k = robuxPer1k(s);
  const live = new Set(limiteds.map((l) => l.id));
  for (const id of Object.keys(state.fired)) if (!live.has(id) && Date.now() - state.fired[id] > 7 * 86400e3) delete state.fired[id];
  // the very first round only remembers what's already listed (those are on the Limiteds page)
  if (!state.seeded) { for (const l of limiteds) state.fired[l.id] = Date.now(); state.seeded = true; state.markets = [...new Set(limiteds.map((l) => l.market || "LimitedsMarket"))]; await save(); return; }
  // same for a marketplace seen for the first time (Adurite was added later): no burst of old listings
  state.markets ||= ["LimitedsMarket"];
  const newMarkets = [...new Set(limiteds.map((l) => l.market || "LimitedsMarket"))].filter((m) => !state.markets.includes(m));
  if (newMarkets.length) { for (const l of limiteds) if (newMarkets.includes(l.market)) state.fired[l.id] = Date.now(); state.markets.push(...newMarkets); await save(); }
  if (!s.on || !per1k) return;
  const hits = limiteds.filter((l) => !state.fired[l.id]).map((l) => ({ l, p: isGood(l, s, per1k), sig: limitedSignal(l, s, per1k) }))
    .filter((x) => x.p && (!s.buyOnly || x.sig?.signal === "BUY"))
    .sort((a, b) => b.p.profit - a.p.profit);
  for (const { l } of hits) state.fired[l.id] = Date.now();
  for (const { l, p, sig } of hits.slice(0, MAX_PER_ROUND)) {
    const sold = l.sell === l.best && l.best < l.rap ? `cheapest copy on sale ${fmtR(l.best)} (RAP ${fmtR(l.rap)})` : `RAP ${fmtR(l.rap)}`;
    await post({
      username: "Agony Values limited alert",
      embeds: [{
        title: `🎩 ${l.name} — $${l.usd.toFixed(2)} → about $${p.back.toFixed(2)} back (+$${p.profit.toFixed(2)}, ${Math.round(p.pct)}%)`,
        url: l.url, color: 0x22c55e, thumbnail: l.image ? { url: l.image } : undefined,
        fields: [
          { name: "Price", value: `$${l.usd.toFixed(2)} on ${l.market || "LimitedsMarket"}${l.cardUsd && l.cardUsd > l.usd ? ` (card $${l.cardUsd.toFixed(2)})` : ""}`, inline: true },
          { name: "Sells for", value: sold, inline: true },
          { name: "Demand", value: l.demand || "—", inline: true },
          ...(sig ? [{ name: "Signal", value: `${ICON[sig.signal]} **${sig.signal}**${sig.maxUsd > 0 ? ` · pay at most $${sig.maxUsd.toFixed(2)}` : ""}\n${sig.reasons.join(" · ")}`, inline: false }] : []),
          { name: "How it pays", value: `${fmtR(l.sell * s.sellAt / 100)} R$ → ${fmtR(p.robux)} R$ to sell after ${s.tax}% tax, +${s.bonus}% gamepass → $${per1k.toFixed(2)}/1k`, inline: false },
          { name: "Links", value: `[Buy on ${l.market || "LimitedsMarket"}](${l.url}) · [All limiteds](${SITE}/limiteds)`, inline: false },
        ],
        timestamp: new Date().toISOString(),
      }],
    }, "limiteds").catch(() => {});
    notifyPhones({ title: `${sig ? `${ICON[sig.signal]} ${sig.signal}` : "🎩"} ${l.name} — +$${p.profit.toFixed(2)} (${Math.round(p.pct)}%)`, body: `$${l.usd.toFixed(2)} on ${l.market || "LimitedsMarket"} → about $${p.back.toFixed(2)} back${sig?.maxUsd > 0 ? ` · max $${sig.maxUsd.toFixed(2)}` : ""}`,
      url: l.url, image: l.image, tag: `limited-${l.id}` }).catch(() => {});
  }
  if (hits.length || !state.seeded) await save();
}
const ICON = { BUY: "🟢", WAIT: "🟡", AVOID: "🔴" };
const fmtR = (n) => Math.round(n).toLocaleString("en-US");

export async function getLimitedAlerts() { await load(); return { settings: state.settings, defaults: DEFAULTS, alerted: Object.keys(state.fired).length }; }
export async function setLimitedAlerts(b) {
  await load();
  const s = { ...state.settings };
  for (const k of ["minPct", "minUsd", "maxPrice", "tax", "bonus", "fee", "sellAt", "custom", "target"]) if (b?.[k] != null && Number.isFinite(Number(b[k]))) s[k] = Math.max(0, Number(b[k]));
  for (const k of ["on", "skipProjected", "buyOnly"]) if (typeof b?.[k] === "boolean") s[k] = b[k];
  if (["Eldorado", "eldoCheap", "lowest", "custom"].includes(b?.src)) s.src = b.src;
  if (b?.minDemand === "any" || DEMAND.includes(b?.minDemand)) s.minDemand = b.minDemand;
  state.settings = s;
  await save();
  return getLimitedAlerts();
}

export function startLimitedAlerts() { onLimiteds((limiteds) => check(limiteds)); }
