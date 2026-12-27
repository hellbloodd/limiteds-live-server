// Trade alerts: every few minutes, reads which valued limiteds the owner has (RoUtility inventory) and the
// fresh RoUtility ads from people who want one of them. For each poster it looks for a trade that raises both
// the value and the $ price, made only of items they still own and can trade now, with a sound price history.
// Goes to Discord (the "limiteds" switch) and the phone. Settings and what was already sent: Supabase "trade_alerts".
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";
import { routility, limitedsTrade } from "./limiteds-trade.mjs";
import { post, SITE } from "./deals.mjs";
import { notifyPhones } from "./push.mjs";

const DEFAULTS = { on: true, robloxId: "399781686", minValuePct: 5, minUsdPct: 3 };
const ROUND_MS = 5 * 60e3, AD_MAX_AGE = 2 * 3600, DAY = 86400;
const MAX_POSTERS = 10, MAX_SENT = 3;   // per round: easy on RoUtility, no flood on Discord
const ASK_MAX = 1.13;                   // a counter-offer above this is hardly ever accepted
const EXACT_MAX = 1.3;                  // an exact offer above this is a mistake or a trap
const pct = (r) => `${r >= 0 ? "+" : "−"}${Math.abs(r * 100).toFixed(1)}%`;
const num = (n) => Math.round(n).toLocaleString("en-US");
const mid = (l) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[(s.length - 1) >> 1] : null; };

let state = null; // { settings, sent: { key: ms }, recent: [] }
async function load() {
  if (state) return state;
  const s = supabaseConfig() ? await readRow("trade_alerts") : null; // fails = no round, rather than sending old ones again
  return (state = { settings: { ...DEFAULTS, ...(s?.settings || {}) }, sent: s?.sent || {}, recent: s?.recent || [] });
}
const save = async () => { if (supabaseConfig()) await writeMm2Row("trade_alerts", state); };

let items = {}, itemsAt = 0;
async function refreshItems() {
  if (Date.now() - itemsAt < 20 * 60e3) return;
  const list = (await routility("/api/public/items")).items || [];
  if (list.length < 500) throw new Error("too few items");
  items = Object.fromEntries(list.map((i) => [String(i.id), { id: String(i.id), name: String(i.name).trim(), thumb: i.thumb || "", value: i.value || 0, rap: i.rap || 0, usd: i.usd > 0 ? i.usd : 0,
    demand: i.demand || "", trend: i.trend || "", bad: !!i.projected || ["manipulated", "suspicious"].includes(i.status) }]));
  itemsAt = Date.now();
}
// what someone can trade right now: [{ id, n }]
export const tradable = (inv) => (inv?.assetsField || []).map((x) => ({ id: String(x.asset_id), n: (x.amount || 1) - (x.uaids || []).filter((u) => u.on_hold).length })).filter((x) => x.n > 0);

// RoUtility's first look at a player can mark free items as on hold; it's corrected a few seconds later
async function inventory(id) {
  const inv = await routility(`/web/inventory/${id}`);
  if (!inv?.assetsField?.some((x) => x.uaids?.some((u) => u.on_hold))) return inv;
  await new Promise((r) => setTimeout(r, 5000));
  return routility(`/web/inventory/${id}`).catch(() => inv);
}

// price history: too new, falling, spiked or hardly sold = not something to trade a good limited for
const histories = new Map();
export function judge(points, item, now = Date.now() / 1000) {
  const h = points.filter((d) => d.rap > 0), start = h.find((d, k) => h[k + 1] && h[k + 1].ts - d.ts < 5 * DAY);
  const cur = mid(h.slice(-5).map((d) => d.rap)), near = (days) => mid(h.filter((d) => Math.abs(d.ts - (now - days * DAY)) <= 4 * DAY).map((d) => d.rap));
  const d30 = near(30) ? cur / near(30) - 1 : null, d90 = near(90) ? cur / near(90) - 1 : null;
  const sold = h.filter((d) => d.ts > now - 8 * DAY).slice(0, -1).reduce((n, d) => n + (d.vol || 0), 0);
  const why = !start || now - start.ts < 60 * DAY ? "too new" : d30 != null && d30 < -0.1 ? "falling" : item.rap > cur * 1.25 ? "price spike" : sold < 10 && item.value < 50000 ? "hardly sells" : null;
  return { ok: !why, why, cur, d30, d90, sold };
}
async function history(item) {
  const c = histories.get(item.id);
  if (c && Date.now() - c.at < 6 * 3600e3) return c.v;
  const v = judge((await routility(`/web/item-rap-history/${item.id}`))?.datapoints || [], item);
  histories.set(item.id, { at: Date.now(), v });
  if (histories.size > 800) histories.delete(histories.keys().next().value);
  return v;
}

// Trades worth asking for: 1 to 3 items the poster owns, best first. Without tags the ad is an exact offer.
export function proposals(mine, ad, owned, all, s) {
  const worth = (i) => i.value || i.rap, has = new Map(owned.map((x) => [x.id, x.n]));
  const offered = (ad.offering || []).map((x) => String(x.asset_id || "")).filter((id) => all[id]);
  const exact = (ad.looking_for || []).length === 1 && String(ad.looking_for[0].asset_id) === mine.id && !ad.looking_robux && !ad.offering_robux && offered.length === (ad.offering || []).length;
  const rate = (list, isExact) => {
    const value = list.reduce((n, i) => n + worth(i), 0) / worth(mine), dollars = list.reduce((n, i) => n + i.usd, 0) / mine.usd;
    if (value - 1 < s.minValuePct / 100 || dollars - 1 < s.minUsdPct / 100 || value > (isExact ? EXACT_MAX : ASK_MAX)) return null;
    if (list.some((i) => i.bad || !i.usd || !worth(i) || i.id === mine.id || i.trend === "Lowering" || /low/i.test(i.demand))) return null;
    if (list.reduce((n, i) => n + i.value, 0) / list.reduce((n, i) => n + worth(i), 0) < 0.75) return null; // mostly items without a value
    return { list, exact: isExact, value: value - 1, usd: dollars - 1, score: value + dollars - list.length * 0.01 + (isExact ? 0.1 : 0) };
  };
  const out = [];
  if (exact) {
    const need = {}; for (const id of offered) need[id] = (need[id] || 0) + 1;
    if (offered.length && Object.entries(need).every(([id, n]) => (has.get(id) || 0) >= n)) { const r = rate(offered.map((id) => all[id]), true); if (r) out.push(r); }
  }
  // the main item must be one they're advertising; the rest can be anything else they own
  const pool = owned.filter((x) => all[x.id]).flatMap((x) => Array(Math.min(x.n, 2)).fill(all[x.id])).filter((i) => worth(i) >= worth(mine) * 0.03 && worth(i) <= worth(mine) * ASK_MAX).sort((a, b) => worth(b) - worth(a)).slice(0, 40);
  const ask = (l) => { if (offered.includes(l[0].id)) { const r = rate(l, false); if (r) out.push(r); } };
  pool.forEach((a, x) => { ask([a]); for (let y = x + 1; y < pool.length; y++) { ask([a, pool[y]]); for (let z = y + 1; z < pool.length; z++) ask([a, pool[y], pool[z]]); } });
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score).filter((p) => { const k = p.list.map((i) => i.id).sort().join(); return !seen.has(k) && seen.add(k); });
}

const checked = new Map(); // "uid|my item" -> ms, posters repost the same ad all day
let last = { at: null, note: "Not checked yet", mine: [] }, busy = false;
async function round() {
  if (busy) return;
  busy = true;
  try {
    await load();
    const s = state.settings;
    if (!s.on) { last = { ...last, note: "Off" }; return; }
    await refreshItems();
    const mine = tradable(await inventory(s.robloxId)).map((x) => items[x.id]).filter((i) => i?.value > 0 && i.usd > 0);
    let posters = 0, sent = 0, ads = 0;
    for (const [k, at] of checked) if (Date.now() - at > 3600e3) checked.delete(k);
    for (const [k, at] of Object.entries(state.sent)) if (Date.now() - at > 2 * DAY * 1000) delete state.sent[k];
    for (const m of mine.sort((a, b) => b.value - a.value).slice(0, 8)) {
      const list = ((await routility(`/api/ads?item_id=${m.id}&side=looking&page=0`))?.ads || []).filter((a) => a.created_at > Date.now() / 1000 - AD_MAX_AGE);
      ads += list.length;
      for (const ad of list) {
        const uid = String(ad.roblox_id || ""), key = `${uid}|${m.id}`;
        if (!/^\d+$/.test(uid) || uid === s.robloxId || checked.has(key) || posters >= MAX_POSTERS || sent >= MAX_SENT) continue;
        posters++; checked.set(key, Date.now());
        try {
          const best = await firstSound(proposals(m, ad, tradable(await inventory(uid)), items, s));
          const tag = best && `${key}|${best.list.map((i) => i.id).sort()}`;
          if (!best || state.sent[tag]) continue;
          state.sent[tag] = Date.now(); sent++;
          await announce(m, ad, uid, best);
        } catch (e) { if (/ 40[34]$/.test(e.message)) continue; checked.delete(key); console.warn(`Trade alerts: ${e.message}`); } // 403: private inventory
      }
    }
    if (sent) await save();
    last = { at: new Date().toISOString(), note: mine.length ? `${ads} fresh ad${ads === 1 ? "" : "s"} for your limiteds` : "No tradable limited with a value in this inventory", mine: mine.map((i) => i.name) };
  } catch (e) { last = { ...last, note: `Last check failed: ${e.message}` }; console.warn(`Trade alerts failed: ${e.message}`); }
  finally { busy = false; }
}
async function firstSound(list) {
  const refused = new Set(); let reads = 0;
  for (const p of list) {
    if (p.list.some((i) => refused.has(i.id))) continue;
    const h = [];
    for (const i of p.list) { if (!histories.has(i.id) && ++reads > 12) return null; const v = await history(i); if (!v.ok) { refused.add(i.id); break; } h.push(v); }
    if (h.length === p.list.length) return { ...p, h };
  }
  return null;
}

export function message(m, ad, uid, p, usual) {
  const user = String(ad.roblox_username || ad.poster_name || "?"), sum = (f) => p.list.reduce((n, i) => n + f(i), 0);
  const long = (v) => v.d90 != null ? `${pct(v.d90)} in 90 days` : v.d30 != null ? `${pct(v.d30)} in 30 days` : "short history";
  const extra = [ad.looking_robux > 0 ? `asks for ${num(ad.looking_robux)} Robux on top: don't add it` : "", ...(ad.looking_for || []).filter((x) => !x.asset_id && x.tag).map((x) => `tag: ${x.tag}`)].filter(Boolean);
  const url = `https://www.roblox.com/users/${uid}/trade`;
  return { url, title: `🔁 ${m.name} → ${p.list.map((i) => i.name).join(" + ")}`.slice(0, 250), body: `Value ${pct(p.value)} · $ ${pct(p.usd)} · with ${user}`, embed: {
    username: "Agony Values trades", embeds: [{
      title: `🔁 ${m.name} → ${p.list.map((i) => i.name).join(" + ")}`.slice(0, 250), url, color: 0x22c55e, thumbnail: p.list[0].thumb ? { url: p.list[0].thumb } : undefined,
      description: p.exact ? `**${user}** offers exactly this.` : `Counter-offer to send to **${user}**, who wants your ${m.name}. They haven't agreed to it yet.`,
      fields: [
        { name: "Value", value: `${num(m.value)} → ${num(sum((i) => i.value || i.rap))} (**${pct(p.value)}**)`, inline: true },
        { name: "$ price", value: `$${m.usd.toFixed(2)} → ${p.list.some((i) => !i.value) ? "≈" : ""}$${sum((i) => i.usd).toFixed(2)} (**${pct(p.usd)}**)`, inline: true },
        { name: "You get", value: p.list.map((i, k) => `**${i.name}** ${num(i.value || i.rap)}${i.value ? ` · ${i.demand || "no"} demand` : " RAP, no official value"} · ${long(p.h[k])} · ${p.h[k].sold} sold in 7 days`).join("\n").slice(0, 1000), inline: false },
        ...(usual ? [{ name: "Usual for yours", value: `${pct(usual.mid - 1)} against several items (${usual.n} real trades)`, inline: false }] : []),
        ...(extra.length ? [{ name: "Their ad", value: extra.join(" · ").slice(0, 500), inline: false }] : []),
        { name: "Links", value: `[Send trade](${url}) · [Their items](https://routility.io/player/${uid}) · [Trade page](${SITE}/limiteds-trade)`, inline: false },
      ],
      footer: { text: "Data from RoUtility · owned and not on hold when checked" }, timestamp: new Date().toISOString(),
    }] } };
}
async function announce(m, ad, uid, p) {
  const msg = message(m, ad, uid, p, p.list.length > 1 ? limitedsTrade().items.find((i) => i.id === m.id)?.p : null);
  state.recent.unshift({ at: Date.now(), title: msg.title, body: msg.body, url: msg.url });
  state.recent.length = Math.min(state.recent.length, 20);
  await post(msg.embed, "limiteds").catch((e) => console.warn(`Trade alert not posted: ${e.message}`));
  notifyPhones({ title: msg.title, body: msg.body, url: msg.url, image: p.list[0].thumb, tag: `trade-${uid}-${m.id}` }).catch(() => {});
}

export async function getTradeAlerts() { await load(); return { settings: state.settings, last, recent: state.recent }; }
export async function setTradeAlerts(b) {
  await load();
  const s = { ...state.settings };
  if (typeof b?.on === "boolean") s.on = b.on;
  if (b?.robloxId != null) { const id = String(b.robloxId).match(/^\s*(?:https:\/\/\S*?\/)?(\d{1,15})(?:\/\S*)?\s*$/)?.[1]; if (!id) throw new Error("Paste your Roblox user id or profile link."); s.robloxId = id; }
  for (const k of ["minValuePct", "minUsdPct"]) if (b?.[k] != null && b[k] !== "" && Number.isFinite(Number(b[k]))) s[k] = Math.min(100, Math.max(0, Number(b[k])));
  const before = state.settings;
  state.settings = s;
  try { await save(); } catch (e) { state.settings = before; throw e; }
  if (JSON.stringify(before) !== JSON.stringify(s)) checked.clear();
  return getTradeAlerts();
}
export const tradeAlertRound = round;
export function startTradeAlerts() { setTimeout(round, 2 * 60e3).unref(); setInterval(round, ROUND_MS).unref(); }
