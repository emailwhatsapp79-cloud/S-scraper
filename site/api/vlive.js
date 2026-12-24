// Virtual games in play right now: live score, minute and the live prices that can
// be booked. Cached for 15 s in the function so many open pages make one SportyBet read.
import { guard } from "./_gate.js";
import { fetchLive, normaliseLiveGame } from "./_card.js";

let cache = { at: 0, games: [], error: null };

export default async function handler(req, res) {
  if (guard(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  const force = new URL(req.url, "http://x").searchParams.get("force") === "1";
  if (Date.now() - cache.at > (force ? 8000 : 15000)) {
    try {
      const events = await fetchLive();
      const seen = new Set();
      const games = events.map(normaliseLiveGame).filter(Boolean)
        .filter((g) => { const k = g.eventId || g.id; if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => String(a.league).localeCompare(String(b.league)) || (a.kickoff || 0) - (b.kickoff || 0));
      cache = { at: Date.now(), games, error: events.length ? null : "SportyBet gave no live games (it may be busy)" };
    } catch (e) {
      cache = { ...cache, at: Date.now() - 9000, error: String(e?.message || e) };
    }
  }
  res.status(200).json({ ok: true, at: new Date(cache.at).toISOString(), count: cache.games.length, games: cache.games, error: cache.error });
}
