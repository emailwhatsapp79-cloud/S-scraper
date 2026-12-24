// Football.com account: one login, place a vFootball slip, gone after a day.
// The password is hashed in memory for the login call and never stored.
import { createHash, randomBytes, createCipheriv, createDecipheriv, createPublicKey, publicEncrypt, constants } from "crypto";
import { fetchEvent, fetchEventChecked, FOOTBALL_BASE, BASE } from "./_card.js";
import { sql } from "./_db.js";
import { liveGames } from "./_vlive.js";

export const HOST = "https://www.football.com";
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SPORT_ID = "sr:sport:202120001";
export const TT_SPORT = "sr:sport:20";
export const EB_SPORT = "sr:sport:153";

export const SPORTY = {
  book: "sporty",
  host: "https://www.sportybet.com",
  operId: "2",
  label: "SportyBet",
};

function brandOf(book) {
  return book === "sporty" ? SPORTY : { book: "football", host: HOST, operId: "8", label: "Football.com" };
}

function labelOf(session) {
  return session && session.book === "sporty" ? "SportyBet" : "Football.com";
}

function origin(session, brand) {
  return (brand && brand.host) || (session && session.host) || HOST;
}

const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36";

const WANT = {
  "1": ["1X2", "Home"],
  X: ["1X2", "Draw"],
  "2": ["1X2", "Away"],
  "1X": ["Double Chance", "Home or Draw"],
  "12": ["Double Chance", "Home or Away"],
  X2: ["Double Chance", "Draw or Away"],
};

const LOGIN_MSG = {
  11601: "Password is incorrect.",
  11602: "That Football.com account is locked.",
  11603: "Football.com did not accept that phone or password.",
  11010: "Password is incorrect.",
  11613: "That email is not verified on Football.com.",
  12400: "Football.com is asking for a text code. Turn off two-factor there, then connect again.",
  19000: "Football.com rejected that phone or password.",
};

const ORDER_MSG = {
  4100: "That stake is outside what Football.com allows.",
  4200: "Not enough money on Football.com for this stake.",
  4210: "That gift cannot be used on this bet.",
  4300: "Football.com refused the bet.",
  4510: "The price changed. Refresh, then place again.",
  4650: "A market just closed. Refresh the card.",
  19000: "Football.com refused the shape of this bet.",
  19999: "Football.com could not read the bet. Try again.",
};

// Their place-bet call is RSA-wrapped. Plain JSON is refused once you are logged in.
const ORDER_RSA_N = "c207d6f2db3fa03c7545b7e73d97550f30ef5c3019c4ba5f303fe7b1d2059c22eebde8a8cbd87310e91f84f7ecf697d365dfdb7ad5522b6fb185ea33281cf456ed845320a2e59cbaf507b1741554a478f7c21e06996018a20f00b0baffc65aeeb3b36193f6992b0f240ce84bce3bc07a4187d5ba5c5543884a6b624aab0507cf";

export function md5(s) {
  return createHash("md5").update(String(s)).digest("hex");
}

// Football.com refuses a login that has no deviceId cookie (bizCode 19000).
export function deviceUuid() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Football.com logs in with the local number, no leading 0 and no 234.
export function normalisePhone(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("234") && d.length > 10) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  if (!/^([789]\d{9})$/.test(d)) {
    throw new Error("Use the phone, like 0803… or 803…");
  }
  return d;
}

export function maskPhone(phone) {
  const d = String(phone || "");
  if (d.length < 6) return "connected";
  return "0" + d.slice(0, 3) + "···" + d.slice(-3);
}

export function sessionAlive(session, now = Date.now()) {
  if (!session || !session.cookie || !session.expiresAt) return false;
  return Number(session.expiresAt) > now;
}

export function fcMatchUrl(g) {
  if (!g || !g.eventId) return "";
  const league = String(g.league || "");
  const cat = (league.split("·")[0] || league.split("-")[0] || "England").trim() || "England";
  const home = String(g.home || "Home").trim();
  const away = String(g.away || "Away").trim();
  const seg = (s) => encodeURIComponent(s).replace(/%2D/gi, "-");
  return `${HOST}/ng/m/n/sport/vFootball/${seg(cat)}/Virtual/${seg(home)}-vs-${seg(away)}/${g.eventId}`;
}

export function sharePageUrl(code) {
  return `${HOST}/ng/m?shareCode=${encodeURIComponent(code)}`;
}

export function selectionId(product, sportId, marketId, outcomeId) {
  return `uof:${product}/${sportId}/${marketId}/${outcomeId}`;
}

export function betslipKey(sportId, eventId, marketId, outcomeId) {
  return `${sportId}_${eventId}_${marketId}_${outcomeId}`;
}

// Naira in the app. Football.com moves money in 1/10000 of a naira.
export function units(naira) {
  return Math.round(Number(naira) * 10000);
}

export function fromUnits(n) {
  const v = Number(n);
  if (!isFinite(v)) return null;
  if (Math.abs(v) >= 10000) return Math.round(v) / 10000;
  return v;
}

export function movedTooFar(booked, live) {
  const a = Number(booked);
  const b = Number(live);
  if (!(a > 1) || !(b > 1)) return true;
  return b < a - 0.06 && (a - b) / a > 0.08;
}

function headers(session, extra = {}, brand) {
  const host = origin(session, brand);
  const operId = (brand && brand.operId) || (session && session.operId) || "8";
  return {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    Origin: host,
    Referer: `${host}/ng/m/`,
    Platform: "wap",
    ClientId: "wap",
    OperId: operId,
    ...(session && session.cookie ? { Cookie: session.cookie } : {}),
    ...extra,
  };
}

function readSetCookie(res) {
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const one = res.headers.get("set-cookie");
  return one ? [one] : [];
}

function cookieJar(setCookies, extras) {
  const jar = {};
  for (const line of setCookies || []) {
    const pair = String(line).split(";")[0];
    const i = pair.indexOf("=");
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  for (const [k, v] of Object.entries(extras || {})) {
    if (v != null && v !== "") jar[k] = String(v);
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { message: text.slice(0, 180) }; }
}

function failMessage(body, fallback, table, label) {
  const code = Number(body && body.bizCode);
  let msg;
  if (table && table[code]) msg = table[code];
  else if (LOGIN_MSG[code]) msg = LOGIN_MSG[code];
  else msg = (body && (body.message || body.innerMsg)) || fallback;
  return label ? String(msg).replaceAll("Football.com", label) : msg;
}

function orderKey() {
  const n = Buffer.from(ORDER_RSA_N, "hex");
  return createPublicKey({
    key: { kty: "RSA", n: n.toString("base64url"), e: Buffer.from([1, 0, 1]).toString("base64url") },
    format: "jwk",
  });
}

// Prematch is 1, live is 2, a mix is 3. Same split Football.com uses.
export function orderSubBiz(legs) {
  let live = 0;
  let pre = 0;
  for (const l of legs || []) {
    if (Number(l.product) === 1) live = 2;
    else pre = 1;
  }
  return live + pre || 1;
}

function aesEncrypt(plain, key) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return Buffer.concat([iv, ct]).toString("base64");
}

function aesDecrypt(payload, key) {
  const raw = Buffer.from(String(payload || "").trim(), "base64");
  if (raw.length < 32) throw new Error("short");
  const decipher = createDecipheriv("aes-128-cbc", key, raw.subarray(0, 16));
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
}

async function patronKey(brand) {
  const res = await fetch(`${brand.host}/api/ng/patron/cipher`, {
    method: "POST",
    headers: headers(null, {}, brand),
  });
  const body = await readJson(res);
  if (body.bizCode !== 10000 || !body.data?.password || !body.data?.ursId) {
    throw new Error(`${brand.label} did not open a login channel`);
  }
  return { ursId: body.data.ursId, key: Buffer.from(body.data.password, "base64") };
}

export async function login(phone, password, book) {
  const brand = brandOf(book);
  const username = normalisePhone(phone);
  const deviceId = deviceUuid();
  const fingerprint = randomBytes(16).toString("hex");
  const { ursId, key } = await patronKey(brand);
  const form = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(md5(password))}&keepSignedIn=false`;
  const res = await fetch(`${brand.host}/api/ng/patron/accessToken`, {
    method: "POST",
    headers: headers(null, {
      "Content-Type": "text/plain",
      "encryption-type": "1",
      ursId,
      Fingerprint: fingerprint,
      Cookie: `deviceId=${deviceId}`,
    }, brand),
    body: aesEncrypt(form, key),
  });
  const raw = await res.text();
  let body = {};
  try { body = JSON.parse(aesDecrypt(raw, key)); }
  catch { try { body = JSON.parse(raw); } catch { body = { message: raw.slice(0, 180) }; } }
  if (body.bizCode !== 10000) {
    throw new Error(failMessage(body, `${brand.label} did not accept that login`, null, brand.label));
  }
  const data = body.data || {};
  const accessToken = data.accessToken || data.token || "";
  const refreshToken = data.refreshToken || "";
  const userId = String(data.userId || data.userID || "");
  const cookie = cookieJar(readSetCookie(res), {
    accessToken, refreshToken, userId, deviceId,
  });
  if (!cookie || (!accessToken && !cookie.includes("accessToken="))) {
    throw new Error(`${brand.label} signed in but did not return a session`);
  }
  const loggedInAt = Date.now();
  return {
    book: brand.book,
    host: brand.host,
    operId: brand.operId,
    loggedInAt,
    expiresAt: loggedInAt + DAY_MS,
    phone: username,
    userId,
    accessToken,
    refreshToken,
    deviceId,
    cookie,
  };
}

export async function logoutRemote(session) {
  if (!session || !session.cookie) return;
  try {
    await fetch(`${origin(session)}/api/ng/patron/accessToken/delete`, {
      method: "DELETE",
      headers: headers(session),
    });
  } catch { /* local logout still stands */ }
}

async function authed(session, path, opts = {}) {
  const res = await fetch(`${origin(session)}${path}`, {
    method: opts.method || "GET",
    headers: headers(session, opts.headers || {}),
    body: opts.body,
  });
  const body = await readJson(res);
  return { status: res.status, body, res };
}

function authDead(status, body) {
  if (status === 401 || status === 403) return true;
  const code = Number(body && body.bizCode);
  return code === 401 || code === 403 || code === 43001;
}

export async function refreshSession(session) {
  if (!sessionAlive(session)) throw new Error(`${labelOf(session)} signed out after one day`);
  const res = await fetch(`${origin(session)}/api/ng/patron/refreshToken`, {
    method: "PUT",
    headers: headers(session, { "Content-Type": "application/x-www-form-urlencoded" }),
    body: "keepSignedIn=false",
  });
  const body = await readJson(res);
  if (body.bizCode !== 10000) throw new Error(`${labelOf(session)} session ended. Connect again.`);
  const data = body.data || {};
  const accessToken = data.accessToken || session.accessToken;
  const refreshToken = data.refreshToken || session.refreshToken;
  const userId = String(data.userId || session.userId || "");
  const cookie = cookieJar(readSetCookie(res), {
    accessToken, refreshToken, userId, deviceId: session.deviceId,
  }) || session.cookie;
  return {
    ...session,
    accessToken,
    refreshToken,
    userId,
    cookie,
    // The day starts at login. A refresh must not stretch it.
    expiresAt: session.expiresAt,
    loggedInAt: session.loggedInAt,
  };
}

export async function withSession(session, path, opts) {
  let current = session;
  let hit = await authed(current, path, opts);
  if (authDead(hit.status, hit.body)) {
    current = await refreshSession(current);
    hit = await authed(current, path, opts);
    hit.session = current;
  }
  return hit;
}

function walkBalance(node, depth = 0) {
  if (!node || depth > 5) return null;
  if (Array.isArray(node)) {
    for (const x of node) {
      const n = walkBalance(x, depth + 1);
      if (n != null) return n;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  for (const k of ["avlBal", "availableBalance", "balance", "avlAmount", "cashBalance"]) {
    if (node[k] != null && isFinite(Number(node[k]))) return fromUnits(node[k]);
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === "object") {
      const n = walkBalance(v, depth + 1);
      if (n != null) return n;
    }
  }
  return null;
}

export async function loadBalance(session) {
  const paths = [
    "/api/ng/pocket/v1/wallet/assets",
    "/api/ng/pocket/v1/finAccs/finAcc/userBal",
  ];
  let current = session;
  for (const path of paths) {
    const hit = await withSession(current, path);
    current = hit.session || current;
    if (hit.body && hit.body.bizCode === 10000) {
      const n = walkBalance(hit.body.data);
      if (n != null) return { session: current, balance: Math.round(n * 100) / 100 };
    }
  }
  return { session: current, balance: null };
}

function giftAmount(g) {
  if (g.curBal != null) return fromUnits(g.curBal);
  if (g.currentBalance != null) return fromUnits(g.currentBalance);
  return null;
}

function giftLeast(g) {
  const n = Number(g.leastOrderAmount);
  if (!isFinite(n) || n <= 0) return 0;
  return n >= 100000 ? n / 10000 : n;
}

export async function loadGifts(session) {
  const q = new URLSearchParams({
    _t: String(Date.now()),
    betType: "0",
    deviceCh: "3",
    bizType: "1",
  });
  const hit = await withSession(session, `/api/ng/promotion/v1/gifts/groupQuery?${q}`);
  const gifts = [];
  const groups = hit.body && hit.body.bizCode === 10000 ? (hit.body.data || []) : [];
  for (const group of groups) {
    for (const g of group.gifts || []) {
      if (g.bvnVerified === false) continue;
      const status = Number(g.status);
      if (status === 40 || status === 90) continue;
      const amount = giftAmount(g);
      if (!(amount > 0)) continue;
      gifts.push({
        id: String(g.giftId || g.id || ""),
        name: g.displayTitle || g.title || g.displayName || "Gift",
        amount: Math.round(amount * 100) / 100,
        least: giftLeast(g),
        expire: g.expireTime || g.expireAt || null,
      });
    }
  }
  gifts.sort((a, b) => b.amount - a.amount);
  return { session: hit.session || session, gifts: gifts.filter((g) => g.id) };
}

function isTableLeg(leg) {
  if (!leg) return false;
  if (leg.sport === "tn" || String(leg.marketId || "") === "199") return false;
  if (leg.sport === "tt" || String(leg.marketId || "") === "186") return true;
  return /setka|elite series|liga pro|tt cup|challenger series|table tennis/i.test(String(leg.league || ""));
}

function marketOpen(m) {
  return !m || m.status == null || m.status === "" || Number(m.status) === 0;
}

function isTableEvent(ev) {
  if (!ev) return false;
  const sportId = ev.sport && ev.sport.id;
  if (sportId === "sr:sport:5") return false;
  if (sportId === TT_SPORT) return true;
  return (ev.markets || []).some((m) => String(m.id) === "186" || /^winner$/i.test(String(m.desc || "")));
}

function quoteScore(ev, sel, hint = {}) {
  const markets = (ev.markets || []).filter((m) => String(m.id) === "199" || /correct score/i.test(String(m.desc || "")));
  const started = /^(1st set|2nd set|3rd set|set\s|Playing|LIVE)/i.test(String(ev.matchStatus || ""));
  const open = markets.filter(marketOpen);
  open.sort((a, b) => {
    const liveA = Number(a.product) === 1 ? 1 : 0;
    const liveB = Number(b.product) === 1 ? 1 : 0;
    if (liveA !== liveB) return started ? liveB - liveA : liveA - liveB;
    return (Number(b.lastOddsChangeTime) || 0) - (Number(a.lastOddsChangeTime) || 0);
  });
  const wantId = hint.outcomeId ? String(hint.outcomeId) : "";
  const rows = [];
  for (const m of open) {
    for (const o of m.outcomes || []) {
      const desc = String(o.desc || "").replace("-", ":");
      const id = String(o.id || "");
      if (wantId ? id !== wantId : desc !== sel) continue;
      const odds = Number(o.odds);
      if (!(odds > 1) || o.isActive === 0) continue;
      rows.push({ m, o, odds });
    }
  }
  // The tapped outcome is the only one that may be booked. A suspended copy
  // at another price must not take its place.
  if (wantId && !rows.length) return null;
  const hit = rows[0];
  if (!hit) return null;
  return {
    eventId: String(ev.eventId),
    sportId: (ev.sport && ev.sport.id) || (hint.sport === "tn" ? "sr:sport:5" : "sr:sport:5"),
    marketId: String(hit.m.id || "199"),
    outcomeId: String(hit.o.id || ""),
    specifier: String(hit.m.specifier || ""),
    product: String(hit.m.product ?? 3),
    odds: hit.odds,
    probability: hit.o.probability != null ? String(hit.o.probability) : "",
  };
}

function quoteGoalLine(ev, gl, hint = {}) {
  const [, half, side, ou, line] = gl;
  const id = half ? (side === "H" ? "69" : side === "A" ? "70" : "68") : (side === "H" ? "19" : side === "A" ? "20" : "18");
  const outcome = `${ou === "O" ? "Over" : "Under"} ${line}`;
  const wantId = hint.outcomeId ? String(hint.outcomeId) : "";
  const started = /^(H1|H2|HT|LIVE|Playing)/i.test(String(ev.matchStatus || ""));
  const markets = (ev.markets || []).filter((m) => marketOpen(m) && String(m.id) === id &&
    String(m.specifier || "").split("|").includes(`total=${line}`));
  markets.sort((a, b) => {
    const liveA = Number(a.product) === 1 ? 1 : 0, liveB = Number(b.product) === 1 ? 1 : 0;
    return started ? liveB - liveA : liveA - liveB;
  });
  for (const m of markets) {
    const o = (m.outcomes || []).find((x) => wantId ? String(x.id || "") === wantId : String(x.desc || "") === outcome);
    const odds = Number(o && o.odds);
    if (!o || !(odds > 1) || o.isActive === 0) continue;
    return {
      eventId: String(ev.eventId),
      sportId: (ev.sport && ev.sport.id) || SPORT_ID,
      marketId: String(m.id),
      outcomeId: String(o.id || ""),
      specifier: String(m.specifier || ""),
      product: String(m.product ?? 3),
      odds,
      probability: o.probability != null ? String(o.probability) : "",
    };
  }
  return null;
}

export function quote(ev, selection, hint = {}) {
  const sel = String(selection || "");
  if (/^\d+:\d+$/.test(sel)) return ev ? quoteScore(ev, sel, hint) : null;
  const tennis = hint.sport === "tn" || (ev && ev.sport && ev.sport.id === "sr:sport:5");
  const eb = !tennis && (hint.sport === "eb" || (ev && ev.sport && ev.sport.id === EB_SPORT));
  const tt = !tennis && !eb && isTableEvent(ev);
  const want = (tt || eb)
    ? (sel === "1" ? ["Winner", "Home"] : sel === "2" ? ["Winner", "Away"] : null)
    : WANT[sel];
  // Football goal lines (the picker's slips): U4.5 / O1.5 total, HU2.5 / AO0.5
  // one team, a leading 1 for the first half. SportyBet market ids: 18 total,
  // 19 home, 20 away; 68 / 69 / 70 the same for the first half.
  const gl = !tt && !eb && !tennis && sel.match(/^(1)?(H|A)?(O|U)(\d+(?:\.\d+)?)$/);
  if (gl) return ev ? quoteGoalLine(ev, gl, hint) : null;
  if (!ev || !want) return null;
  const [desc, outcome] = want;
  const markets = (ev.markets || []).filter((m) => marketOpen(m) && (
    eb
      ? String(m.id) === "219"
      : tt
      ? (String(m.id) === "186" || /^winner$/i.test(String(m.desc || "")))
      : tennis
        ? (String(m.id) === "186" || /^winner$/i.test(String(m.desc || "")))
        : String(m.desc || "") === desc
  ));
  const started = /^(H1|H2|HT|LIVE|Playing|1st set|2nd set|3rd set|set\s)/i.test(String(ev.matchStatus || ""));
  markets.sort((a, b) => {
    const liveA = Number(a.product) === 1 ? 1 : 0;
    const liveB = Number(b.product) === 1 ? 1 : 0;
    if (liveA !== liveB) return started ? liveB - liveA : liveA - liveB;
    return (Number(b.lastOddsChangeTime) || 0) - (Number(a.lastOddsChangeTime) || 0);
  });
  const wantId = hint.outcomeId ? String(hint.outcomeId) : "";
  const rows = [];
  for (const m of markets) {
    const o = (m.outcomes || []).find((x) => {
      const id = String(x.id || x.outcomeId || "");
      if (wantId) return id === wantId;
      if (tt || tennis || eb) {
        if (outcome === "Home") return /^home$/i.test(String(x.desc || "")) || id === "4";
        if (outcome === "Away") return /^away$/i.test(String(x.desc || "")) || id === "5";
      }
      return String(x.desc || "") === outcome;
    });
    const odds = Number(o && o.odds);
    if (!o || !(odds > 1) || o.isActive === 0) continue;
    rows.push({ m, o, odds });
  }
  if (wantId && !rows.length) return null;
  const hit = rows[0];
  if (!hit) return null;
  const sportId = tennis
    ? "sr:sport:5"
    : eb ? EB_SPORT : ((ev.sport && ev.sport.id) || (tt ? TT_SPORT : SPORT_ID));
  return {
    eventId: String(ev.eventId),
    sportId,
    marketId: String(hit.m.id || hit.m.marketId),
    outcomeId: String(hit.o.id || hit.o.outcomeId),
    specifier: String(hit.m.specifier || ""),
    product: String(hit.m.product ?? 3),
    odds: hit.odds,
    probability: hit.o.probability != null ? String(hit.o.probability) : "",
  };
}

const tennisLeg = (leg) => leg.sport === "tn";

/** The price the collector saved for a virtual game that has not started, in the shape priceLeg returns. */
async function savedPrice(leg) {
  try {
    if (!leg.marketId || !leg.outcomeId || !(leg.gameId || leg.eventId)) return null;
    const col = { "1": "ft_home", X: "ft_draw", "2": "ft_away", "1X": "dc_1x", "12": "dc_12", X2: "dc_x2" }[leg.selection];
    if (!col) return null;
    const rows = await sql`SELECT event_id, ft_home, ft_draw, ft_away, dc_1x, dc_12, dc_x2, last_seen FROM games
      WHERE (game_id = ${String(leg.gameId || "")} OR event_id = ${String(leg.eventId || "")})
        AND kickoff > ${Date.now() + 60000} AND last_seen > now() - interval '15 minutes' LIMIT 1`;
    const price = Number(rows[0] && rows[0][col]);
    if (!(price > 1)) return null;
    return { ...leg, eventId: rows[0].event_id || leg.eventId, sportId: SPORT_ID, marketId: String(leg.marketId), outcomeId: String(leg.outcomeId),
      specifier: leg.specifier || "", product: "3", price, probability: leg.probability || "", fromSaved: true };
  } catch { return null; }
}

/** Price of a virtual game that is in play, from the shared live list (one SportyBet read serves every leg). */
async function livePrice(leg) {
  try {
    const sel = leg.selection;
    if (!["1", "X", "2", "1X", "12", "X2"].includes(sel)) return null;
    const d = await liveGames(false);
    const g = (d.games || []).find((x) => x.eventId && x.eventId === leg.eventId);
    const ref = g && g.selectionRefs && g.selectionRefs[sel];
    const price = Number(g && g.prices && g.prices[sel]);
    if (!ref || !(price > 1)) return null;
    return { ...leg, eventId: g.eventId, sportId: SPORT_ID, marketId: ref.marketId, outcomeId: ref.outcomeId,
      specifier: "", product: "1", price, probability: ref.probability || "", fromLive: true };
  } catch { return null; }
}

export async function priceLeg(leg, book, opts = {}) {
  const sporty = book === "sporty";
  const label = sporty ? "SportyBet" : "Football.com";
  const base = sporty ? BASE : FOOTBALL_BASE;
  const score = /^\d+:\d+$/.test(String(leg.selection || ""));
  const eb = leg.sport === "eb";
  const tt = !score && !eb && (isTableLeg(leg) || leg.sport === "tn");
  const goal = !score && !eb && !tt && /^(1)?(H|A)?(O|U)\d+(\.\d+)?$/.test(String(leg.selection || ""));
  // A check that could not be made (SportyBet busy or rate-limited) is not the same as a
  // suspended market: the slip used to call every failed check "suspended".
  let couldNotCheck = false;
  // A game in play: the shared live list answers for every leg with one read, which is
  // what keeps a slip full of live games from tripping SportyBet's rate limit.
  if (sporty && !tt && !eb && !score && !goal && !tennisLeg(leg) && leg.kickoff && Number(leg.kickoff) < Date.now() + 30000) {
    const lp = await livePrice(leg);
    if (lp) return lp;
  }
  const get = async (extra) => {
    // A price check (quote) may use an answer up to 3 minutes old when SportyBet is busy;
    // placing needs one within a minute.
    const r = await fetchEventChecked(leg.eventId, extra, base, { maxStaleMs: opts.keep ? 180000 : 60000 });
    if (r.failed) couldNotCheck = true;
    return r.ev;
  };
  let ev = await get(eb ? { marketId: "219" } : tt ? { marketId: "186" } : score ? { marketId: "199" } : goal ? { marketId: "18,19,20,68,69,70" } : {});
  let q = quote(ev, leg.selection, { outcomeId: leg.outcomeId, sport: leg.sport });
  if (!q && sporty && score) {
    ev = await get({ marketId: "199" });
    q = quote(ev, leg.selection, { outcomeId: leg.outcomeId, sport: leg.sport });
  }
  if (!q && sporty && !tt && !eb && !score && (leg.selection === "1" || leg.selection === "2")) {
    ev = await get({ marketId: "186" });
    q = quote(ev, leg.selection, { outcomeId: leg.outcomeId, sport: leg.sport });
  }
  if (!q && couldNotCheck && opts.keep && sporty && !tt && !eb && !score && !goal && !tennisLeg(leg)) {
    // SportyBet is busy: for a game that has not started, the price the collector saved a
    // few minutes ago is good enough to show on the slip (placing still checks live).
    const saved = await savedPrice(leg);
    if (saved) return saved;
  }
  if (!q && sporty && !tt && !eb && !score && !tennisLeg(leg) && leg.kickoff && Date.now() - Number(leg.kickoff) > 36 * 60000) {
    throw new Error(`${leg.home} v ${leg.away} has already finished. Take it off the slip.`);
  }
  if (!q && couldNotCheck) {
    throw Object.assign(new Error(`${leg.home} v ${leg.away} could not be checked right now (${label} is busy). Try again in a minute.`), { busy: true });
  }
  if (!q) {
    throw new Error(`${leg.home} v ${leg.away} is suspended or not open. Take it off the slip.`);
  }
  if (!opts.keep && movedTooFar(leg.price, q.odds)) {
    throw new Error(
      `${leg.home} v ${leg.away} moved from ${Number(leg.price).toFixed(2)} to ${q.odds.toFixed(2)}. Refresh prices, then place again.`,
    );
  }
  return {
    ...leg,
    eventId: q.eventId,
    sportId: q.sportId,
    marketId: q.marketId,
    outcomeId: q.outcomeId,
    specifier: q.specifier || "",
    product: q.product,
    price: q.odds,
    probability: q.probability,
  };
}

export async function quoteLegs(legs, book) {
  const out = [];
  for (const leg of legs || []) {
    try {
      const q = await priceLeg(leg, book, { keep: true });
      out.push({
        price: q.price,
        marketId: q.marketId,
        outcomeId: q.outcomeId,
        specifier: q.specifier || "",
        probability: q.probability || "",
        product: q.product,
        sportId: q.sportId,
      });
    } catch (e) {
      out.push({ error: String(e?.message || e), busy: !!e?.busy });
    }
  }
  return out;
}

export function buildOrder(legs, stake, gift, shareCode) {
  const list = legs || [];
  if (!list.length) throw new Error("Nothing to place");
  const naira = Number(stake);
  if (!(naira > 0)) throw new Error("Stake has to be above 0");
  const selections = list.map((l, i) => {
    const product = String(l.product || "3");
    const sportId = l.sportId || (
      l.sport === "tn" || String(l.marketId) === "199" ? "sr:sport:5"
        : (l.sport === "tt" || String(l.marketId) === "186" ? TT_SPORT : SPORT_ID)
    );
    const marketId = String(l.marketId);
    const outcomeId = String(l.outcomeId);
    const id = selectionId(product, sportId, marketId, outcomeId) + (l.specifier ? `?${l.specifier}` : "");
    const row = {
      eventId: String(l.eventId),
      id,
      odds: Number(l.price).toFixed(2),
      probability: l.probability ? String(l.probability) : "",
      banker: false,
      betPosition: i,
      sportId,
    };
    if (l.specifier) row.specifier = String(l.specifier);
    return row;
  });
  const multiple = selections.length > 1;
  const stakeUnits = units(naira);
  const bets = multiple
    ? [{ selectedSystems: [selections.length], stake: { value: stakeUnits } }]
    : [{ selectedSystems: [1], stake: { value: stakeUnits }, selectionRefs: [{ selectionIndex: 0 }] }];
  let payUnits = stakeUnits;
  let favor;
  if (gift && gift.id) {
    const cover = Math.min(naira, Number(gift.amount) || 0);
    if (!(cover > 0)) throw new Error("That gift has nothing left on it");
    if (gift.least > naira) throw new Error(`That gift needs a stake of at least ₦${gift.least}`);
    payUnits = units(Math.max(naira - cover, 0));
    favor = { favorInfo: [{ giftId: String(gift.id) }] };
  }
  const order = {
    bizType: 1,
    orderType: multiple ? 2 : 1,
    subBizType: orderSubBiz(list),
    paymentType: 0,
    actualPayAmount: payUnits,
    isBonusFactor: false,
    ticket: { selections, bets },
  };
  if (favor) order.favor = favor;
  if (shareCode) {
    order.loadingShareCode = String(shareCode);
    order.codeSource = 0;
  }
  return order;
}

async function orderChannel(session) {
  const aes = randomBytes(16);
  const plain = `password=${encodeURIComponent(aes.toString("base64"))}`;
  const wrapped = publicEncrypt(
    { key: orderKey(), padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(plain),
  );
  const res = await fetch(`${origin(session)}/api/ng/base/cipher`, {
    method: "POST",
    headers: headers(session, { "Content-Type": "text/plain" }),
    body: wrapped.toString("base64"),
  });
  const body = await readJson(res);
  if (body.bizCode !== 10000 || !body.data?.transId) {
    throw new Error(`${labelOf(session)} did not open a bet channel`);
  }
  return { transId: String(body.data.transId), key: aes };
}

function readOrderBody(text, key) {
  try { return JSON.parse(aesDecrypt(text, key)); }
  catch { try { return JSON.parse(text); } catch { return { message: String(text || "").slice(0, 180) }; } }
}

async function postOrder(session, order) {
  let current = session;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { transId, key } = await orderChannel(current);
    const res = await fetch(`${origin(current)}/api/ng/orders/order`, {
      method: "POST",
      headers: headers(current, {
        "Content-Type": "application/json;charset=UTF-8",
        "encryption-type": "2",
        transId,
      }),
      body: aesEncrypt(JSON.stringify(order), key),
    });
    const body = readOrderBody(await res.text(), key);
    if (attempt === 0 && authDead(res.status, body)) {
      current = await refreshSession(current);
      continue;
    }
    return { session: current, status: res.status, body };
  }
  return { session: current, status: 401, body: { message: `${labelOf(current)} signed out. Connect again.` } };
}

// The same encrypted channel as placing a bet, for SportyBet's other
// "type 2" calls (cashOut/data, cashOut). Returns the decrypted reply.
export async function postSecure(session, path, payload) {
  let current = session;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { transId, key } = await orderChannel(current);
    const res = await fetch(`${origin(current)}${path}`, {
      method: "POST",
      headers: headers(current, {
        "Content-Type": "application/json;charset=UTF-8",
        "encryption-type": "2",
        transId,
      }),
      body: aesEncrypt(JSON.stringify(payload), key),
    });
    const body = readOrderBody(await res.text(), key);
    if (attempt === 0 && authDead(res.status, body)) {
      current = await refreshSession(current);
      continue;
    }
    return { session: current, status: res.status, body };
  }
  return { session: current, status: 401, body: { message: `${labelOf(current)} signed out. Connect again.` } };
}

export async function placeOrder(session, legs, stake, gift) {
  const priced = [];
  for (const leg of legs) priced.push(await priceLeg(leg, session && session.book));
  const sports = new Set(priced.map((l) => l.sportId).filter(Boolean));
  let shareCode = "";
  if (sports.size > 1) {
    const { shareSelections } = await import("./_share.js");
    const shared = await shareSelections(priced, session && session.book === "sporty" ? "sporty" : "football");
    shareCode = shared.shareCode || "";
  }
  const order = buildOrder(priced, stake, gift, shareCode);
  const hit = await postOrder(session, order);
  const body = hit.body || {};
  if (body.bizCode !== 10000) {
    throw new Error(failMessage(body, `${labelOf(session)} refused the bet`, ORDER_MSG, labelOf(session)));
  }
  const data = body.data || {};
  const orderId = String(data.orderId || data.shortId || data.ticketId || "");
  if (!orderId) throw new Error(`${labelOf(session)} did not return a bet number`);
  return {
    session: hit.session || session,
    orderId,
    shortId: data.shortId ? String(data.shortId) : "",
    legs: priced,
  };
}
