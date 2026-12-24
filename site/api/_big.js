// "Big" virtual teams: the ones the prices rate highest in their own league.
// Strength = a team's average de-vigged win chance over its recent finished games;
// big = at least one standard deviation above its league's average (owner, 24 Dec:
// when two big teams meet among the selected games, colour the card differently,
// to test whether that kind of game behaves differently from a normal big v small).
import { sql } from "./_db.js";
import { leagueBucket } from "./_shape.js";

const TTL_MS = 60 * 60 * 1000;
let cache = null;
let at = 0;

const key = (league, team) => leagueBucket({ league }) + "|" + String(team || "").toUpperCase();

export async function bigTeams() {
  if (cache && Date.now() - at < TTL_MS) return cache;
  const rows = await sql`
    SELECT league, home, away, ft_home, ft_draw, ft_away FROM (
      SELECT league, home, away, ft_home, ft_draw, ft_away, kickoff FROM games
        WHERE league LIKE ${"%Virtual%"} AND ft_home > 1 AND ft_draw > 1 AND ft_away > 1
      UNION ALL
      SELECT league, home, away, ft_home, ft_draw, ft_away, kickoff FROM games_hist
        WHERE league LIKE ${"%Virtual%"} AND ft_home > 1 AND ft_draw > 1 AND ft_away > 1
    ) g ORDER BY kickoff DESC NULLS LAST LIMIT 12000`;
  const t = new Map();
  for (const r of rows) {
    const ih = 1 / r.ft_home, id = 1 / r.ft_draw, ia = 1 / r.ft_away, s = ih + id + ia;
    for (const [team, p] of [[r.home, ih / s], [r.away, ia / s]]) {
      const k = key(r.league, team);
      const v = t.get(k) || [0, 0];
      v[0] += 1; v[1] += p; t.set(k, v);
    }
  }
  const byLeague = new Map();
  for (const [k, [n, sum]] of t) {
    if (n < 60) continue;
    const lg = k.split("|")[0];
    (byLeague.get(lg) || byLeague.set(lg, []).get(lg)).push([k, sum / n]);
  }
  const big = new Set();
  for (const list of byLeague.values()) {
    if (list.length < 8) continue;
    const mean = list.reduce((a, [, v]) => a + v, 0) / list.length;
    const sd = Math.sqrt(list.reduce((a, [, v]) => a + (v - mean) ** 2, 0) / list.length);
    for (const [k, v] of list) if (v >= mean + sd) big.add(k);
  }
  cache = big; at = Date.now();
  return big;
}

/** Marks each game {bigVsBig} when both teams are big and {smallVsSmall} when neither is. Never throws. */
export async function tagBigVsBig(games) {
  try {
    const big = await bigTeams();
    for (const g of games || []) {
      const virtual = !!g.league && /virtual/i.test(g.league) && big.size > 0;
      const h = virtual && big.has(key(g.league, g.home));
      const a = virtual && big.has(key(g.league, g.away));
      g.bigVsBig = h && a;
      g.smallVsSmall = virtual && !h && !a;
    }
  } catch { /* the flags are optional */ }
  return games;
}
