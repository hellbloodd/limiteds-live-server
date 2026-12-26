// Price history of every Roblox limited (RoUtility's list, about 2,600 items), for the BUY / WAIT / AVOID
// signal and later the forecasts. One sample every 6 hours, and only when something changed:
//   { assetId: [[day, rap, best, demand, trend], ...] }   day = days since 1970, in quarters
// 6-hour samples for 14 days, then one a day, up to 180 points. Saved in the sharded Supabase row
// "limited_history", so a save only rewrites the parts that changed.
import { readRow, writeChangedRows, supabaseConfig } from "./mm2-values.mjs";

const DAY = 86400e3;
const FINE_DAYS = 14;
const MAX_POINTS = 180;
const slotOf = (now) => Math.floor(now / (DAY / 4)) / 4;

let hist = null, loading = null, lastSlot = 0, retryAt = 0;

// A failed read must never look like "no history yet": the next save would wipe what's stored.
async function load() {
  if (hist) return hist;
  if (Date.now() < retryAt) return null;
  loading ||= (async () => {
    try {
      const saved = supabaseConfig() ? await readRow("limited_history") : null;
      hist = saved || {};
      for (const p of Object.values(hist)) lastSlot = Math.max(lastSlot, p[p.length - 1]?.[0] || 0);
    } catch (e) {
      retryAt = Date.now() + 5 * 60e3;
      console.warn(`Limited history couldn't be read, trying again in 5 minutes: ${e.message}`);
    } finally { loading = null; }
  })();
  await loading;
  return hist;
}

export function addPoint(points, slot, info) {
  const next = [slot, info.rap, info.best || 0, info.demand || "", info.trend || ""];
  const last = points[points.length - 1];
  if (last && (last[0] >= slot || next.every((v, i) => i === 0 || v === last[i]))) return;
  points.push(next);
  const fineFrom = slot - FINE_DAYS;
  if (points[0][0] < fineFrom) { // older than 14 days: keep each day's last sample
    const kept = [];
    for (const p of points) {
      const prev = kept[kept.length - 1];
      if (prev && p[0] < fineFrom && Math.floor(prev[0]) === Math.floor(p[0])) kept[kept.length - 1] = p; else kept.push(p);
    }
    points.splice(0, points.length, ...kept);
  }
  if (points.length > MAX_POINTS) points.splice(0, points.length - MAX_POINTS);
}

// info: { assetId: { rap, best, demand, trend } }. Does nothing if this 6-hour slot is already saved.
export async function recordLimiteds(info, now = Date.now()) {
  if (!(await load())) return false;
  const slot = slotOf(now);
  if (slot <= lastSlot) return false;
  for (const [id, i] of Object.entries(info)) if (i.rap > 0) addPoint((hist[id] ||= []), slot, i);
  lastSlot = slot;
  if (supabaseConfig()) await writeChangedRows("", { limited_history: hist }).catch((e) => console.warn(`Limited history save failed: ${e.message}`));
  return true;
}

const sellOf = (p) => (p[2] > 0 && p[2] < p[1] ? p[2] : p[1]); // the lower of cheapest copy and RAP
const at = (points, day) => { let hit = null; for (const p of points) { if (p[0] > day) break; hit = p; } return hit; };

// What the signal needs: days followed, usual (median) selling price over 14 days, change over 7 days (%),
// and how many times its RAP moved in 14 days (it only moves when a copy sells).
export function historyStats(points, now = Date.now()) {
  if (!points?.length) return null;
  const today = slotOf(now), days = today - points[0][0];
  const prices = [];
  for (let d = Math.max(points[0][0], today - 14); d <= today; d += 0.25) prices.push(sellOf(at(points, d)));
  prices.sort((a, b) => a - b);
  const week = days >= 7 ? at(points, today - 7) : null;
  let moves = 0;
  for (let i = 1; i < points.length; i++) if (points[i][0] >= today - 14 && points[i][1] !== points[i - 1][1]) moves++;
  return { days, usual: prices[prices.length >> 1], moves,
    change7: week ? Math.round((sellOf(points[points.length - 1]) / sellOf(week) - 1) * 1000) / 10 : null };
}
export const limitedStats = (assetId) => historyStats(hist?.[assetId]);

// one limited's points, for a chart / the forecasts
export async function limitedHistory(assetId) { return (await load())?.[assetId] || []; }
export const limitedHistoryStatus = () => ({ ready: !!hist, items: hist ? Object.keys(hist).length : 0, lastSampleAt: lastSlot ? new Date(lastSlot * DAY).toISOString() : null });
