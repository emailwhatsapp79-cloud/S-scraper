// Page reader. Hits SportyBet at most once every couple of minutes;
// otherwise the stored remaining-day card is returned immediately.
import { tagBigVsBig } from "./_big.js";
import { sql, rowToGame, logErr } from "./_db.js";
import { store } from "./_store.js";
import { recordPicks } from "./_screen.js";
import { fetchCard, normalise, FOOTBALL_BASE } from "./_card.js";
import { guard } from "./_gate.js";
import { liveGames } from "./_vlive.js";
import { touchHealth } from "./_health.js";
import { isUpcoming, dropClashes } from "./_shape.js";

// SportyBet answers "rate limit" (bizCode 19411) when it is asked too often, and the page
// then showed 0 games. So: reads are cached for 5 minutes (a forced refresh waits 45 s),
// a rate limit is remembered for 5 minutes, and while the live feed is unavailable the
// last saved card (up to 6 hours old) is shown, marked as saved prices.
const CACHE_MS = 300000;
const FORCE_MIN_MS = 45000;
const BACKOFF_MS = 5 * 60 * 1000;
const STALE_MS = 6 * 60 * 60 * 1000;

function keyOf(g) {
  return g.eventId || g.id;
}

function merge(into, game, live) {
  const key = keyOf(game);
  const prev = into.get(key) || into.get(game.id);
  if (!prev) {
    const copy = { ...game };
    if (live) copy.lastSeen = copy.lastSeen || new Date().toISOString();
    into.set(key, copy);
    return;
  }
  if (live) {
    prev.home = game.home || prev.home;
    prev.away = game.away || prev.away;
    prev.ft = game.ft;
    prev.status = game.status;
    prev.eventId = game.eventId || prev.eventId;
    prev.id = game.id || prev.id;
    if (game.kickoff) prev.kickoff = game.kickoff;
    prev.upcoming = isUpcoming(game.status, prev.kickoff);
    prev.lastSeen = new Date().toISOString();
  }
  prev.dc = live ? (game.dc || prev.dc) : (prev.dc || game.dc);
  prev.ht = live ? (game.ht || prev.ht) : (prev.ht || game.ht);
  prev.htdc = live ? (game.htdc || prev.htdc) : (prev.htdc || game.htdc);
  prev.league = game.league || prev.league;
}

function seenMs(row) {
  if (!row?.last_seen && !row?.lastSeen) return 0;
  const t = new Date(row.last_seen || row.lastSeen).getTime();
  return isFinite(t) ? t : 0;
}

export default async function handler(req, res) {
  if (guard(req, res)) return;

  const started = Date.now();
  const url = new URL(req.url, "http://x");
  if (url.searchParams.get("vlive") === "1") {
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json(await liveGames(url.searchParams.get("force") === "1"));
  }
  if (url.searchParams.get("book") === "football") {
    const card = await fetchCard(FOOTBALL_BASE);
    let games = [];
    for (const ev of card.events || []) {
      const g = normalise(ev);
      if (g) {
        g.source = "football";
        games.push(g);
      }
    }
    games = dropClashes(games).filter((g) => g.upcoming);
    games.sort((a, b) => (Number(a.kickoff) || Infinity) - (Number(b.kickoff) || Infinity));
    await tagBigVsBig(games);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      ok: true,
      book: "football",
      cached: false,
      fetchedAt: Date.now(),
      tookMs: Date.now() - started,
      fromLiveFeeds: games.length,
      feedErrors: card.errors && card.errors.length ? card.errors : null,
      count: games.length,
      upcoming: games.length,
      screenable: games.filter((g) => g.dc && g.ht).length,
      games,
    });
  }
  const includeLive = url.searchParams.get("live") === "1";
  const force = url.searchParams.get("force") === "1";
  const cutoff = Date.now() - 2 * 60 * 1000;
  const seenSince = new Date(Date.now() - 12 * 60 * 1000).toISOString();

  let storedRows = [];
  let dbError = null;
  try {
    storedRows = await sql`
      SELECT * FROM games
      WHERE (kickoff IS NULL OR kickoff > ${cutoff})
        AND last_seen > ${seenSince}
      ORDER BY kickoff ASC NULLS LAST
      LIMIT 800`;
  } catch (e) {
    dbError = String(e?.message || e);
    storedRows = [];
  }

  const newest = storedRows.reduce((t, r) => Math.max(t, seenMs(r)), 0);
  const age = newest ? Date.now() - newest : Infinity;
  // The GitHub collector (a different network address, not rate-limited) saves the card
  // every few minutes; while its last save is recent the page uses that and does not ask
  // SportyBet from Vercel at all.
  let limitedAt = 0, pushedAt = 0;
  try {
    const h = await sql`SELECT k, at FROM health WHERE k IN ('vf_limited', 'vf_push')`;
    for (const r of h) {
      const t = r.at ? new Date(r.at).getTime() : 0;
      if (r.k === "vf_limited") limitedAt = t; else pushedAt = t;
    }
  } catch { /* no health table yet */ }
  const pushFresh = Date.now() - pushedAt < 9 * 60 * 1000;
  const cached = storedRows.length > 0 && (pushFresh || age < (force ? FORCE_MIN_MS : CACHE_MS));
  const backingOff = Date.now() - limitedAt < BACKOFF_MS;

  const byId = new Map();
  const fresh = [];
  let feedErrors = [];
  let stale = false, staleMins = 0;

  if (cached) {
    for (const row of storedRows) merge(byId, rowToGame(row), false);
  } else {
    if (!backingOff) {
      const card = await Promise.allSettled([fetchCard()]).then((r) => r[0]);
      if (card.status === "fulfilled") {
        feedErrors = card.value.errors || [];
        for (const ev of card.value.events) {
          const g = normalise(ev);
          if (g) { merge(byId, g, true); fresh.push(g); }
        }
      } else {
        feedErrors = [String(card.reason?.message || card.reason)];
      }
      if (!fresh.length && feedErrors.some((e) => /19411|rate limit/i.test(e))) {
        await touchHealth("vf_limited", { errors: feedErrors.length });
      }
    } else {
      feedErrors = ["SportyBet rate limit (bizCode 19411), waiting a few minutes before asking again"];
    }
    if (!fresh.length) {
      let rows = storedRows;
      if (!rows.length) {
        try {
          rows = await sql`
            SELECT * FROM games
            WHERE kickoff > ${cutoff} AND league LIKE ${"%Virtual%"}
              AND last_seen > ${new Date(Date.now() - STALE_MS).toISOString()}
            ORDER BY kickoff ASC NULLS LAST
            LIMIT 800`;
        } catch (e) { dbError = String(e?.message || e); rows = []; }
        if (rows.length) {
          stale = true;
          const newest2 = rows.reduce((t, r) => Math.max(t, seenMs(r)), 0);
          staleMins = Math.round((Date.now() - newest2) / 60000);
        }
      }
      for (const row of rows) merge(byId, rowToGame(row), false);
    }
  }
  if (stale) {
    // One plain line instead of the raw per-league errors.
    feedErrors = ["Live feed busy (SportyBet rate limit): showing prices saved " + staleMins + " min ago"];
  } else if (feedErrors.length > 1) {
    feedErrors = [...new Set(feedErrors)];
  }

  let games = dropClashes([...byId.values()]);
  if (!includeLive) games = games.filter((g) => g.upcoming);
  games.sort((a, b) => (Number(a.kickoff) || Infinity) - (Number(b.kickoff) || Infinity));

  let saved = 0, saveError = null;
  if (fresh.length) {
    try { saved = await store(fresh); }
    catch (e) { saveError = String(e?.message || e); }
  }

  await tagBigVsBig(games);
  try { await recordPicks(games); } catch (e) { logErr("games.picks", e); }

  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    ok: true,
    cached,
    cacheAgeMs: Number.isFinite(age) ? age : null,
    fetchedAt: Date.now(),
    tookMs: Date.now() - started,
    storedInDb: storedRows.length,
    stale,
    fromLiveFeeds: fresh.length,
    savedThisVisit: saved,
    saveError,
    feedErrors: feedErrors.length ? feedErrors : null,
    dbError,
    count: games.length,
    upcoming: games.filter((g) => g.upcoming).length,
    liveSeen: fresh.filter((g) => !g.upcoming).length,
    screenable: games.filter((g) => g.upcoming && g.dc && g.ht).length,
    games,
  });
}
