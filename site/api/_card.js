// Full remaining-day vFootball card, over GET.
// option=1 (and the WAP highlight feed) is a ~10-game window.
// option=2 on each virtual league is the rest of today.
import { WANTED, isUpcoming } from "./_shape.js";

export const BASE = "https://www.sportybet.com/api/ng/factsCenter";
export const FOOTBALL_BASE = "https://www.football.com/api/ng/factsCenter";
export const SPORT = "sr:sport:202120001";
const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";
const MARKET_IDS = "1,10,60,63";

export const LEAGUES = [
  ["sv:league:1", "England"],
  ["sv:league:2", "Spain"],
  ["sv:league:3", "Italy"],
  ["sv:league:4", "Germany"],
  ["sv:league:5", "France"],
];

async function getJson(path, params, base = BASE) {
  const q = new URLSearchParams(params);
  const r = await fetch(`${base}/${path}?${q}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = await r.json();
  if (body.bizCode !== 10000) throw new Error(`bizCode ${body.bizCode}`);
  return body.data;
}

async function fetchLeague([tid, fallback], base = BASE) {
  const found = [];
  const seen = new Set();
  for (let page = 1; page <= 6; page++) {
    const data = await getJson("pcUpcomingEvents", {
      sportId: SPORT, tournamentId: tid, marketId: MARKET_IDS,
      option: "2", timeline: "168", pageSize: "100", pageNum: String(page),
    }, base);
    const batch = collectTournaments(data, fallback);
    let added = 0;
    for (const ev of batch) {
      const id = String(ev.gameId);
      if (seen.has(id)) continue;
      seen.add(id);
      found.push(ev);
      added++;
    }
    if (batch.length < 100) break;
  }
  return found;
}

export function collectTournaments(data, fallback) {
  const found = [];
  for (const t of data?.tournaments || []) {
    const league = [t.categoryName || fallback, t.name].filter(Boolean).join(" · ");
    for (const ev of t.events || []) {
      if (ev?.gameId && ev.homeTeamName) found.push({ ...ev, _league: league });
    }
  }
  return found;
}

export function collect(node, found = []) {
  if (Array.isArray(node)) { for (const n of node) collect(n, found); return found; }
  if (!node || typeof node !== "object") return found;
  if (node.gameId && node.homeTeamName) found.push(node);
  for (const v of Object.values(node)) collect(v, found);
  return found;
}

export async function fetchCard(base = BASE) {
  const results = await Promise.allSettled(LEAGUES.map((lg) => fetchLeague(lg, base)));
  const events = [];
  const errors = [];
  results.forEach((r) => {
    if (r.status === "fulfilled") events.push(...r.value);
    else errors.push(String(r.reason?.message || r.reason));
  });
  return { events, errors };
}

// One request returns every virtual league in play (asking once per league returned the
// same games five times, labelled with the wrong league, and used 5x the rate limit).
export async function fetchLive(base = BASE) {
  const data = await getJson("configurableLiveOrPrematchEvents", {
    sportId: SPORT, tournamentId: LEAGUES[0][0], marketId: MARKET_IDS,
    pageSize: "100", pageNum: "1",
  }, base);
  const seen = new Set();
  return collect(data).filter((ev) => { const k = ev.eventId || ev.gameId; if (seen.has(k)) return false; seen.add(k); return true; });
}

export async function fetchEvent(eventId, extra = {}, base = BASE) {
  if (!eventId) return null;
  try {
    return await getJson("event", { eventId, marketId: MARKET_IDS, ...extra }, base);
  } catch {
    return null;
  }
}

// Event reads are shared: every leg of a slip, every open page and the poller ask for the
// same few games, and each separate request counts against SportyBet's rate limit
// (bizCode 19411), which is what made the slip say "could not be checked". Answers are
// kept 20 s and shared between concurrent callers; when SportyBet is busy the last good
// answer is used if it is recent enough for what the caller is doing.
const evCache = new Map();
const evFlight = new Map();
const EV_FRESH_MS = 20000;

/** Like fetchEvent, but says whether an empty answer means "SportyBet is busy"
 *  (failed: true) or a real "no such market" (ev null, failed false).
 *  opts.maxStaleMs: when busy, accept an answer up to this old (stale: true in the result). */
export async function fetchEventChecked(eventId, extra = {}, base = BASE, opts = {}) {
  if (!eventId) return { ev: null, failed: false };
  const key = base + "|" + eventId + "|" + JSON.stringify(extra);
  const hit = evCache.get(key);
  // A game in play has prices that move in seconds: share its answer for 4 s only.
  const inPlay = hit && /^(H1|H2|HT|LIVE)/i.test(String(hit.ev?.matchStatus || ""));
  if (hit && Date.now() - hit.at < (inPlay ? 4000 : EV_FRESH_MS)) return { ev: hit.ev, failed: false };
  if (evFlight.has(key)) return evFlight.get(key);
  const run = (async () => {
    const waits = [1200, 2500];
    for (let i = 0; i <= waits.length; i++) {
      try {
        const ev = await getJson("event", { eventId, marketId: MARKET_IDS, ...extra }, base);
        evCache.set(key, { ev, at: Date.now() });
        if (evCache.size > 400) for (const k of evCache.keys()) { evCache.delete(k); if (evCache.size < 300) break; }
        return { ev, failed: false };
      } catch (e) {
        const busy = /19411|429|HTTP 5\d\d|fetch failed|timeout|ECONN|network|socket/i.test(String(e?.message || e));
        if (busy && i < waits.length) { await new Promise((r) => setTimeout(r, waits[i])); continue; }
        if (busy && hit && opts.maxStaleMs && Date.now() - hit.at < opts.maxStaleMs) return { ev: hit.ev, failed: false, stale: true };
        return { ev: null, failed: busy };
      }
    }
    return { ev: null, failed: true };
  })();
  evFlight.set(key, run);
  try { return await run; } finally { evFlight.delete(key); }
}

// A live event carries two copies of each market: the live one (product 1,
// status 0, an availableScore and a fresh lastOddsChangeTime) and a frozen
// pre-match copy (product 3). Pick the live copy — freshest odds win — so the
// price reflects the game in play, not the opening line.
function pickMarket(list) {
  return list.slice().sort((a, b) => {
    const la = a.product === 1 ? 1 : 0, lb = b.product === 1 ? 1 : 0;
    if (la !== lb) return lb - la;
    return (Number(b.lastOddsChangeTime) || 0) - (Number(a.lastOddsChangeTime) || 0);
  })[0];
}

function pricesOf(ev) {
  const bySlot = {};
  for (const m of ev.markets || []) {
    const slot = WANTED[m.desc];
    if (slot) (bySlot[slot] = bySlot[slot] || []).push(m);
  }
  const ft = bySlot.ft ? legs(pickMarket(bySlot.ft)) : {};
  const dc = bySlot.dc ? legs(pickMarket(bySlot.dc)) : {};
  return {
    "1": ft.Home ?? null,
    X: ft.Draw ?? null,
    "2": ft.Away ?? null,
    "1X": dc["Home or Draw"] ?? null,
    "12": dc["Home or Away"] ?? null,
    X2: dc["Draw or Away"] ?? null,
  };
}

export function parseScore(s) {
  if (s == null) return null;
  const m = String(s).trim().match(/^(\d+)\s*[:\-]\s*(\d+)$/);
  if (!m) return null;
  return { home: Number(m[1]), away: Number(m[2]) };
}

function ttWinnerPrices(ev) {
  const cands = (ev.markets || []).filter((m) => /^winner$/i.test(String(m.desc || "")));
  if (!cands.length) return {};
  cands.sort((a, b) => ((b.product === 1) - (a.product === 1)));
  const w = {};
  for (const o of cands[0].outcomes || []) {
    const p = parseFloat(o.odds);
    if (!isFinite(p) || p <= 1) continue;
    const d = String(o.desc || "");
    const id = String(o.id || o.outcomeId || "");
    if (/^home$/i.test(d) || id === "4") w["1"] = p;
    else if (/^away$/i.test(d) || id === "5") w["2"] = p;
  }
  return w;
}

function currentPoints(ev, setScore) {
  const gs = Array.isArray(ev.gameScore) ? ev.gameScore : [];
  if (!gs.length) return null;
  const done = setScore ? setScore.home + setScore.away : 0;
  const idx = gs.length > done ? gs.length - 1 : (done === 0 ? 0 : -1);
  if (idx < 0) return null;
  return parseScore(gs[idx]);
}

export function scoreOf(ev) {
  if (!ev) return null;
  const ft = parseScore(ev.setScore);
  const ht = Array.isArray(ev.gameScore) && ev.gameScore[0] ? parseScore(ev.gameScore[0]) : null;
  const status = ev.matchStatus || "";
  const sportId = String((ev.sport && ev.sport.id) || "");
  const isTT = sportId === "sr:sport:20" || /^set\s*\d/i.test(status);
  const live = isTT
    ? /^(set\s*\d|Playing|LIVE)/i.test(status)
    : /^(H1|H2|HT|1H|2H|LIVE|Q[1-4]|OT|Overtime)/i.test(status);
  const pts = isTT && live ? currentPoints(ev, ft) : null;
  const prices = isTT ? { ...pricesOf(ev), ...ttWinnerPrices(ev) } : pricesOf(ev);
  return {
    gameId: String(ev.gameId),
    eventId: ev.eventId || null,
    home: ev.homeTeamName || "",
    away: ev.awayTeamName || "",
    status,
    played: pts ? (pts.home + ":" + pts.away) : (ev.playedSeconds || ""),
    setScore: ev.setScore || "",
    gameScore: Array.isArray(ev.gameScore) ? ev.gameScore.filter((x) => /^\d+:\d+$/.test(String(x))).join(" ") : "",
    ftHome: ft ? ft.home : null,
    ftAway: ft ? ft.away : null,
    htHome: ht ? ht.home : null,
    htAway: ht ? ht.away : null,
    ended: /^(end|finish|retir|walkover|abandon|closed|cancel)/i.test(status),
    live,
    prices,
  };
}

function legs(market) {
  const by = {};
  for (const o of market.outcomes || []) {
    const p = parseFloat(o.odds);
    if (isFinite(p)) by[o.desc] = p;
  }
  return by;
}

function refs(market) {
  const by = {};
  for (const o of market.outcomes || []) {
    const id = String(o.id || o.outcomeId || "");
    const p = parseFloat(o.odds);
    if (!id || !isFinite(p)) continue;
    by[o.desc] = {
      marketId: String(market.id || market.marketId || ""),
      outcomeId: id,
      odds: p,
      probability: o.probability != null ? String(o.probability) : "",
    };
  }
  return by;
}

/** A game in play, in the same shape as a card game (ft / dc / ht / htdc prices, selectionRefs),
 *  with the live score and minute. Only prices that are open to bet right now are filled in. */
export function normaliseLiveGame(ev) {
  if ((ev.sport || {}).id !== SPORT) return null;
  if (isUpcoming(ev.matchStatus, ev.estimateStartTime)) return null;
  if (/^(end|finish|closed|cancel)/i.test(String(ev.matchStatus || ""))) return null;
  const slots = {};
  for (const m of ev.markets || []) {
    const slot = WANTED[m.desc];
    if (slot) (slots[slot] = slots[slot] || []).push(m);
  }
  const open = (m) => m && Number(m.status) === 0 && Number(m.product) === 1;
  const ref = (m, desc) => {
    if (!open(m)) return null;
    const o = (m.outcomes || []).find((x) => x.desc === desc);
    const odds = parseFloat(o && o.odds);
    if (!o || !(odds > 1) || o.isActive === 0) return null;
    return { odds, marketId: String(m.id), outcomeId: String(o.id || o.outcomeId || ""), probability: o.probability != null ? String(o.probability) : "" };
  };
  const mk = (slot) => (slots[slot] ? pickMarket(slots[slot]) : null);
  const ft = mk("ft"), dc = mk("dc"), ht = mk("ht"), htdc = mk("htdc");
  const R = { "1": ref(ft, "Home"), X: ref(ft, "Draw"), "2": ref(ft, "Away"),
    "1X": ref(dc, "Home or Draw"), "12": ref(dc, "Home or Away"), X2: ref(dc, "Draw or Away") };
  const H = { home: ref(ht, "Home"), draw: ref(ht, "Draw"), away: ref(ht, "Away") };
  const HD = { home_draw: ref(htdc, "Home or Draw"), home_away: ref(htdc, "Home or Away"), draw_away: ref(htdc, "Draw or Away") };
  const o = (r) => (r ? r.odds : null);
  const sc = scoreOf(ev) || {};
  const cat = (ev.sport || {}).category || {};
  return {
    id: String(ev.gameId), eventId: ev.eventId || null,
    home: ev.homeTeamName || "?", away: ev.awayTeamName || "?",
    // The feed returns every league on each league's query, so the label comes from the event itself.
    league: [cat.name, (cat.tournament || {}).name].filter(Boolean).join(" · ") || ev._league || "",
    kickoff: ev.estimateStartTime || null,
    status: ev.matchStatus || "", played: ev.playedSeconds || "",
    score: sc.ftHome != null ? sc.ftHome + ":" + sc.ftAway : "0:0",
    live: true,
    ft: { home: o(R["1"]), draw: o(R.X), away: o(R["2"]) },
    dc: R["1X"] || R["12"] || R.X2 ? { home_draw: o(R["1X"]), home_away: o(R["12"]), draw_away: o(R.X2) } : null,
    ht: H.home || H.draw || H.away ? { home: o(H.home), draw: o(H.draw), away: o(H.away) } : null,
    htdc: HD.home_draw || HD.home_away || HD.draw_away ? { home_draw: o(HD.home_draw), home_away: o(HD.home_away), draw_away: o(HD.draw_away) } : null,
    prices: Object.fromEntries(Object.entries(R).map(([k, v]) => [k, v ? v.odds : null])),
    selectionRefs: Object.fromEntries(Object.entries(R).map(([k, v]) => [k, v ? { marketId: v.marketId, outcomeId: v.outcomeId, probability: v.probability } : null])),
    open: Object.values(R).some(Boolean),
  };
}

export function normalise(ev) {
  if ((ev.sport || {}).id !== SPORT) return null;
  const got = {};
  for (const m of ev.markets || []) {
    const slot = WANTED[m.desc];
    if (slot && !got[slot]) got[slot] = legs(m);
  }
  const ft = got.ft;
  if (!ft || ft.Home == null || ft.Draw == null || ft.Away == null) return null;
  const dc = got.dc, ht = got.ht, htdc = got.htdc;
  const marketRefs = {};
  for (const m of ev.markets || []) {
    const slot = WANTED[m.desc];
    if (!slot || marketRefs[slot]) continue;
    marketRefs[slot] = refs(m);
  }
  const cat = (ev.sport || {}).category || {};
  const tour = cat.tournament || {};
  return {
    id: String(ev.gameId),
    eventId: ev.eventId || null,
    home: ev.homeTeamName || "?",
    away: ev.awayTeamName || "?",
    league: ev._league || [cat.name, tour.name].filter(Boolean).join(" · ") || "",
    kickoff: ev.estimateStartTime || null,
    status: ev.matchStatus || "",
    upcoming: isUpcoming(ev.matchStatus, ev.estimateStartTime),
    ft: { home: ft.Home, draw: ft.Draw, away: ft.Away },
    dc: dc && dc["Home or Draw"] != null
      ? { home_draw: dc["Home or Draw"], home_away: dc["Home or Away"], draw_away: dc["Draw or Away"] }
      : null,
    ht: ht && ht.Home != null ? { home: ht.Home, draw: ht.Draw, away: ht.Away } : null,
    htdc: htdc && htdc["Home or Draw"] != null
      ? { home_draw: htdc["Home or Draw"], home_away: htdc["Home or Away"], draw_away: htdc["Draw or Away"] }
      : null,
    selectionRefs: {
      "1": marketRefs.ft?.Home || null,
      X: marketRefs.ft?.Draw || null,
      "2": marketRefs.ft?.Away || null,
      "1X": marketRefs.dc?.["Home or Draw"] || null,
      "12": marketRefs.dc?.["Home or Away"] || null,
      X2: marketRefs.dc?.["Draw or Away"] || null,
    },
  };
}
