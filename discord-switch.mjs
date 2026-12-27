// Two on/off switches for Discord only (Status page, owner only): "items" = the four games' alerts,
// "limiteds" = limited alerts. Phone notifications and the site itself are never touched by them.
// Saved in the Supabase row "discord_switches", so they survive a restart.
import { readRow, writeMm2Row, supabaseConfig } from "./mm2-values.mjs";

const KINDS = ["items", "limiteds"];
let state = { items: true, limiteds: true }, loading = null;

function load() {
  return (loading ||= (async () => {
    if (!supabaseConfig()) return;
    const saved = await readRow("discord_switches");
    for (const k of KINDS) if (typeof saved?.[k] === "boolean") state[k] = saved[k];
  })().catch((e) => { loading = null; console.warn(`Discord switches not read: ${e.message}`); })); // tried again next time
}

export async function discordSwitches() { await load(); return { ...state }; }
export async function discordOn(kind) { await load(); return state[kind] !== false; }

// Only counts as changed once it is saved, so the button never shows a setting a restart would undo.
export async function setDiscordSwitch(kind, on) {
  if (!KINDS.includes(kind)) throw new Error("Unknown switch.");
  await load();
  const next = { ...state, [kind]: !!on };
  if (supabaseConfig()) await writeMm2Row("discord_switches", next);
  state = next;
  return { ...state };
}
