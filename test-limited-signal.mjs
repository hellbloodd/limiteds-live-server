// node test-limited-signal.mjs - checks the limited signal, price history and alert settings (no database)
delete process.env.SUPABASE_URL;
import assert from "node:assert/strict";
import { limitedSignal } from "./limited-signal.js";
import { addPoint, historyStats, recordLimiteds, limitedHistory } from "./limited-history.mjs";
import { setLimitedAlerts } from "./limited-alerts.mjs";

const s = { tax: 30, bonus: 0, sellAt: 100, fee: 0, target: 20, minUsd: 0 };
const base = { sell: 10000, rap: 10000, best: 10000, demand: "High", trend: "Stable", projected: false };
const sig = (o, set = s, per1k = 5) => limitedSignal({ ...base, ...o }, set, per1k);

// 10,000 R$ -> 7,000 after tax -> $35 back -> max $29.16 for 20%
assert.equal(sig({ usd: 25 }).maxUsd, 29.16);
assert.equal(sig({ usd: 25 }).signal, "BUY");
assert.equal(sig({ usd: 29.16 }).signal, "BUY");
assert.equal(sig({ usd: 29.17 }).signal, "WAIT");
assert.equal(sig({ usd: 35 }).signal, "AVOID");
assert.equal(sig({ usd: 25 }, { ...s, minUsd: 8 }).maxUsd, 27);
assert.equal(sig({ usd: 5 }).signal, "WAIT"); // too good to be true
assert.equal(sig({ usd: 20, projected: true }).signal, "AVOID");
assert.equal(sig({ usd: 20, projected: true }).maxUsd, null);
assert.equal(sig({ usd: 20, demand: "Very Low" }).signal, "AVOID");
assert.equal(sig({ usd: 20, demand: null }).signal, "WAIT");
assert.equal(sig({ usd: 20, demand: null, hist: { days: 10, usual: 10000, change7: 0, moves: 4 } }).signal, "BUY");
assert.equal(sig({ usd: 20, hist: { days: 10, usual: 5000, change7: 100, moves: 4 } }).signal, "AVOID"); // jump
assert.ok(sig({ usd: 25, trend: "Lowering" }).maxUsd < 29.16);
assert.equal(sig({ usd: 25 }, s, null), null);
assert.equal(sig({ usd: 25, value: 7000 }).signal, "AVOID"); // traders value it 30% under its RAP
assert.equal(sig({ usd: 25, value: 9800 }).maxUsd, 29.16);

// history: only changes are stored, one per 6 hours, daily after 14 days
const p = [], info = (rap, best = rap) => ({ rap, best, demand: "High", trend: "Stable" });
addPoint(p, 100, info(1000)); addPoint(p, 100, info(1100)); addPoint(p, 100.25, info(1000)); addPoint(p, 100.5, info(1200));
assert.deepEqual(p.map((x) => [x[0], x[1]]), [[100, 1000], [100.5, 1200]]);
const long = [];
for (let i = 0; i < 30 * 4; i++) addPoint(long, 100 + i / 4, info(1000 + i));
assert.ok(long.length < 80 && long.at(-1)[1] === 1119);
assert.ok(long.filter((x) => Math.floor(x[0]) === 102).length === 1);
const st = historyStats([[100, 1000, 900], [107, 800, 0], [110, 500, 0]], 110 * 86400e3);
assert.equal(st.days, 10); assert.equal(st.moves, 2);
assert.equal(st.change7, -44.4); // 900 (cheapest copy) -> 500
const now = Date.UTC(2026, 11, 26, 1);
assert.equal(await recordLimiteds({ 1: info(10) }, now), true);
assert.equal(await recordLimiteds({ 1: info(20) }, now + 3600e3), false); // same slot
assert.equal(await recordLimiteds({ 1: info(20) }, now + 6 * 3600e3), true);
assert.equal((await limitedHistory("1")).length, 2);

// alert settings: "Eldorado's cheapest" used to be dropped silently
assert.equal((await setLimitedAlerts({ src: "eldoCheap", target: 30, buyOnly: true })).settings.src, "eldoCheap");

// a $60 "recommended" Robux offer against $5 sellers is ignored, a normal one is kept
const { readEldoradoRobux, receiveCurrency, currencyPrices } = await import("./currency.mjs");
const seller = (usd, username) => ({ offer: { pricePerUnitInUSD: { amount: usd / 1000 }, quantity: 1e6, minQuantity: 1000 }, user: { username }, userOrderInfo: { ratingCount: 900, reviewScore: 99 } });
const fake = (featured) => async (path) => path.includes("predefined") ? { results: [seller(featured, "featured")] } : { totalPages: 1, results: [seller(5.2, "a"), seller(4.95, "b"), seller(5.5, "c")] };
assert.equal((await readEldoradoRobux(fake(60))).per1k.toFixed(2), "5.20");
assert.equal((await readEldoradoRobux(fake(5.55))).seller, "featured");
await receiveCurrency({ Eldorado: { robux: { per1k: 60, seller: "x", cheapest: { per1k: 4.95, seller: "b" } } } });
assert.equal(currencyPrices().prices.robux[0].per1k, 4.95);
console.log("all limited signal tests passed");
process.exit(0);
