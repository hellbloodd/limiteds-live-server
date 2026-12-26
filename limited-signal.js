// BUY / WAIT / AVOID for a limited, with the most you should pay. Used by both the Limiteds page and
// the limited alerts, so they always agree.
//
// 1. Start from what it sells for now (the lower of RAP and the cheapest copy on Roblox), or its usual
//    price over the last 14 days or the traders' value if those are lower - a sudden jump doesn't count
//    until it holds.
// 2. Take a safety cut off that for each risk (weak or unknown demand, falling / unstable price...).
// 3. Turn it into dollars with the calculator's settings (tax, bonus, fee, Robux price).
// 4. Max price = what leaves the wanted profit after all that.
// These are rules of thumb, not a guarantee; the weights below are the place to tune them.

// RoUtility's demand words, worst to best
const DEMAND_RANK = { "Terrible": 0, "Very Low": 0, "Low": 1, "Low Demand Rare": 1, "Normal": 2, "Rare": 2, "High": 3, "Demand Rare": 3, "Very High": 4 };
export const demandRank = (d) => DEMAND_RANK[d] ?? -1; // -1: unknown

const CUT = { lowDemand: 12, unknownDemand: 10, normalDemand: 3, lowering: 10, unstable: 10, falling: 10, noCopies: 5 };
const MAX_CUT = 40;
const FALL_PCT = -8;        // down this much in 7 days = falling
const SPIKE = 1.3;          // this far above its usual price = a jump that may not hold
const MOVES_OK = 3;         // RAP only moves when a copy sells: this many moves in 14 days = it does sell
const TOO_GOOD_ROI = 100;   // more than doubling your money usually means something is wrong

// l: { usd, sell, rap, value, best, demand, trend, projected, hist: { days, usual, change7, moves } }
// s: { tax, bonus, sellAt, fee, target, minUsd }; per1k: $ per 1,000 Robux
export function limitedSignal(l, s, per1k) {
  if (!(l.sell > 0) || !(per1k > 0) || !(l.usd > 0)) return null;
  const h = l.hist || null, demand = demandRank(l.demand);
  const reasons = [], red = [];
  let cut = 0;
  const risk = (pct, why) => { cut += pct; reasons.push(why); };

  if (l.projected) red.push("projected: its RAP was pushed up by odd sales");
  if (demand === 0) red.push("very low demand: hard to resell");

  let base = l.sell;
  if (h?.usual > 0 && h.days >= 7) {
    if (l.sell > h.usual * SPIKE) red.push(`price jumped ${Math.round((l.sell / h.usual - 1) * 100)}% above its usual ${Math.round(h.usual).toLocaleString("en-US")} R$`);
    base = Math.min(base, h.usual);
  }
  // traders put it well under its RAP: the RAP may be inflated, so count on their value instead
  if (l.value > 0 && l.value < base * 0.95) { base = l.value; reasons.push("traders value it below its RAP"); }
  if (demand === 1) risk(CUT.lowDemand, "low demand");
  else if (demand === 2) cut += CUT.normalDemand;
  const sells = h?.days >= 7 && h.moves >= MOVES_OK;
  if (demand < 0) risk(CUT.unknownDemand, sells ? "no demand rating, but it does sell" : "no demand rating");
  if (l.trend === "Lowering") risk(CUT.lowering, "price trend is down");
  else if (l.trend === "Unstable") risk(CUT.unstable, "unstable price");
  if (h?.change7 != null && h.change7 <= FALL_PCT) risk(CUT.falling, `down ${Math.abs(Math.round(h.change7))}% in 7 days`);
  if (!(l.best > 0)) risk(CUT.noCopies, "no copy for sale to compare with");
  cut = Math.min(cut, MAX_CUT);

  const sellFor = base * (1 - cut / 100);
  const back = sellFor * (s.sellAt / 100) * (1 - s.tax / 100) * (1 + s.bonus / 100) / 1000 * per1k * (1 - s.fee / 100);
  // the wanted % and the wanted $ both have to be met; rounded down so the profit is never short
  const maxUsd = Math.max(0, Math.floor(Math.min(back / (1 + s.target / 100), back - (s.minUsd || 0)) * 100) / 100);
  const roi = (back / l.usd - 1) * 100;
  const out = { cut, sellFor: Math.round(sellFor), back, maxUsd: red.length ? null : maxUsd, roi };

  if (red.length) return { ...out, signal: "AVOID", reasons: [...red, ...reasons] };
  if (back <= l.usd) return { ...out, signal: "AVOID", reasons: ["would lose money at this price", ...reasons] };
  if (l.usd > maxUsd) return { ...out, signal: "WAIT", reasons: ["too little profit at this price", ...reasons] };
  if (demand < 0 && !sells) return { ...out, signal: "WAIT", reasons: ["price is fine, but nothing shows yet that it sells", ...reasons.filter((r) => r !== "no demand rating")] };
  if (roi > TOO_GOOD_ROI) return { ...out, signal: "WAIT", reasons: ["looks too good: check the listing and its sales first", ...reasons] };
  return { ...out, signal: "BUY", reasons: reasons.length ? reasons : ["demand and trend look fine"] };
}
