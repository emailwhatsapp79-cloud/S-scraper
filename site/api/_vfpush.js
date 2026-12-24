// vFootball data collected by the GitHub runner (a different network address from Vercel,
// which SportyBet keeps rate-limiting) and handed to the app, so the page and the slip
// rarely need to call SportyBet themselves.
import { sql } from "./_db.js";
import { store } from "./_store.js";
import { normalise, collect, collectTournaments } from "./_card.js";
import { settleFromEvents } from "./_results.js";
import { touchHealth } from "./_health.js";

/** Event ids of games that should be over (31 min to 6 h after kick-off) and have no result. */
export async function dueResults(limit = 40) {
  const now = Date.now();
  const rows = await sql`
    SELECT event_id FROM games
    WHERE r_status IS NULL AND event_id IS NOT NULL AND league LIKE ${"%Virtual%"}
      AND kickoff < ${now - 31 * 60000} AND kickoff > ${now - 6 * 3600e3}
    ORDER BY kickoff DESC LIMIT ${limit}`;
  return rows.map((r) => r.event_id);
}

export async function ingestVF(body) {
  const b = body || {};
  const card = (Array.isArray(b.cards) ? b.cards : []).flatMap((c) => collectTournaments(c && c.data, (c && c.fallback) || ""));
  const live = (Array.isArray(b.live) ? b.live : []).flatMap((d) => collect(d));
  const results = (Array.isArray(b.results) ? b.results : []).filter((e) => e && e.gameId);
  const games = [];
  for (const ev of [...card, ...live]) { const g = normalise(ev); if (g) games.push(g); }
  const saved = games.length ? await store(games) : 0;
  const settled = await settleFromEvents([...live, ...results]);
  const out = { ok: true, card: card.length, live: live.length, results: results.length, saved, settled };
  await touchHealth("vf_push", out);
  // The 9-minute server collector gate treats this as a collection too.
  await touchHealth("vf", { saved, liveN: live.length, settled, via: "github" });
  return out;
}
