// Whole-card results. Settles finished games in the games table (not just
// picks), so any band set can be backtested over real outcomes.
import { sql } from "./_db.js";
import { fetchEvent, fetchEventChecked, scoreOf } from "./_card.js";

/** Fetch and store results for finished games that don't have one yet.
 *  A virtual match takes about 30 real minutes, so only games that kicked off 31+ minutes
 *  ago can be over; the newest of those go first (the old backlog can't be settled any more
 *  and used to block the queue when it was taken oldest-first). */
export async function settleGames(limit = 80, windowMs = 6 * 3600 * 1000, gapMs = 1200, budgetMs = 14000) {
  const t0 = Date.now();
  const now = Date.now();
  const due = await sql`
    SELECT game_id, event_id FROM games
    WHERE r_status IS NULL AND event_id IS NOT NULL
      AND kickoff IS NOT NULL AND kickoff < ${now - 31 * 60000}
      AND kickoff > ${now - windowMs}
    ORDER BY kickoff DESC LIMIT ${limit}`;
  if (!due.length) return { checked: 0, settled: 0 };

  // Gently: SportyBet's rate limit (bizCode 19411) trips after only a handful of quick
  // requests, and it also blocked the page and the slip when this asked for 60 at once.
  // One at a time with a pause, newest first, and stop the moment it says it is busy.
  const snaps = [];
  let stopped = false;
  for (let i = 0; i < due.length; i++) {
    if (Date.now() - t0 > budgetMs) stopped = true;   // stay inside the function time limit
    if (stopped) { snaps.push(null); continue; }
    try {
      const r = await fetchEventChecked(due[i].event_id);
      if (r.failed) stopped = true;
      snaps.push(scoreOf(r.ev));
    } catch { snaps.push(null); }
    if (i + 1 < due.length && !stopped) await new Promise((r) => setTimeout(r, gapMs));
  }

  let settled = 0;
  for (let i = 0; i < due.length; i++) {
    const snap = snaps[i];
    if (!snap || snap.ftHome == null) continue;
    // Live snapshots carry the running score; only bank a result once it's over,
    // otherwise we'd freeze a 0–0 at kick-off.
    if (!snap.ended) continue;
    await sql`
      UPDATE games SET
        r_hg = ${snap.ftHome}, r_ag = ${snap.ftAway},
        r_hthg = ${snap.htHome}, r_htag = ${snap.htAway},
        r_status = ${snap.status}, settled_at = now()
      WHERE game_id = ${due[i].game_id}`;
    settled += 1;
  }
  return { checked: due.length, settled };
}

/** Bank any live events that already show an ended score — they drop off the list fast. */
export async function settleFromEvents(events) {
  let settled = 0;
  for (const ev of events || []) {
    const snap = scoreOf(ev);
    if (!snap || !snap.ended || snap.ftHome == null) continue;
    const id = snap.eventId || null;
    const gid = snap.gameId || null;
    if (id) {
      const r = await sql`
        UPDATE games SET
          r_hg = ${snap.ftHome}, r_ag = ${snap.ftAway},
          r_hthg = ${snap.htHome}, r_htag = ${snap.htAway},
          r_status = ${snap.status || "ended"}, settled_at = now()
        WHERE r_status IS NULL AND event_id = ${id}
        RETURNING game_id`;
      settled += r.length;
    } else if (gid) {
      const r = await sql`
        UPDATE games SET
          r_hg = ${snap.ftHome}, r_ag = ${snap.ftAway},
          r_hthg = ${snap.htHome}, r_htag = ${snap.htAway},
          r_status = ${snap.status || "ended"}, settled_at = now()
        WHERE r_status IS NULL AND game_id = ${gid}
        RETURNING game_id`;
      settled += r.length;
    }
  }
  return settled;
}

/** Settled games with odds + result, compact, for the Lab to analyse. */
export async function settledGames(limit = 8000) {
  await sql`CREATE TABLE IF NOT EXISTS games_hist (LIKE games INCLUDING DEFAULTS)`;
  const rows = await sql`
    SELECT game_id, home, away, league, kickoff,
           ft_home, ft_draw, ft_away, dc_1x, dc_12, dc_x2,
           ht_home, ht_draw, ht_away, r_hg, r_ag, r_hthg, r_htag
    FROM (SELECT game_id, home, away, league, kickoff, ft_home, ft_draw, ft_away, dc_1x, dc_12, dc_x2, ht_home, ht_draw, ht_away, r_hg, r_ag, r_hthg, r_htag, r_status, first_seen FROM games
          UNION ALL SELECT game_id, home, away, league, kickoff, ft_home, ft_draw, ft_away, dc_1x, dc_12, dc_x2, ht_home, ht_draw, ht_away, r_hg, r_ag, r_hthg, r_htag, r_status, first_seen FROM games_hist) g
    WHERE r_status IS NOT NULL
      -- Rows from before 7 Nov whose id was reused carry another match's
      -- odds (first seen long before kickoff); leave them out.
      AND NOT (league ILIKE '%Virtual%' AND kickoff - EXTRACT(EPOCH FROM first_seen) * 1000 > 6 * 3600 * 1000)
    ORDER BY kickoff DESC LIMIT ${limit}`;
  return rows.map((r) => ({
    id: r.game_id,
    home: r.home || "", away: r.away || "",
    league: r.league || "", kickoff: r.kickoff ? Number(r.kickoff) : null,
    ft: { home: r.ft_home, draw: r.ft_draw, away: r.ft_away },
    dc: r.dc_1x == null ? null : { home_draw: r.dc_1x, home_away: r.dc_12, draw_away: r.dc_x2 },
    ht: r.ht_home == null ? null : { home: r.ht_home, draw: r.ht_draw, away: r.ht_away },
    res: { hg: r.r_hg, ag: r.r_ag, hthg: r.r_hthg, htag: r.r_htag },
  }));
}

export async function countsVF() {
  const rows = await sql`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE r_status IS NOT NULL) AS settled
    FROM games`;
  const r = rows[0] || {};
  return { total: Number(r.total || 0), settled: Number(r.settled || 0) };
}
