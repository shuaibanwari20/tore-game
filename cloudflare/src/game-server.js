/**
 * game-server.js — GameServer Durable Object: the Cloudflare port of
 * ../server.js (the Node + ws original stays the reference behaviour).
 *
 * ONE GameServer instance ("global") holds ALL rooms — at this game's
 * friends-sized scale that is deliberate: one object = one consistent
 * room directory, no cross-object routing. The trade-off (a single hot
 * object caps total concurrency) is documented in README-fa.md.
 *
 * Protocol parity: the WebSocket message shapes are IDENTICAL to the
 * Node server (types: create/join/reconnect/start/leave/play/
 * arm13/chat/voice/rtc in; room/state/error/takan/declared13/
 * chat/voice/rtc/roomClosed out) so the existing client works
 * unchanged apart from the /ws path.
 *
 * Cloudflare adaptations vs the Node original:
 *  - Hibernatable WebSockets (state.acceptWebSocket); per-socket data
 *    {code, seat, token, user} lives in the socket attachment.
 *  - setTimeout/setInterval → a small scheduler on the DO's single
 *    alarm: entries {id, at, kind: 'turn'|'trick'|'round'|'sweep', …}.
 *    Alarm timing is near-second precision, so bot/trick pacing can
 *    differ by a fraction of a second from the Node build.
 *  - Room + timer state is snapshotted to DO storage after every
 *    mutation, so an eviction/hibernation wake rebuilds everything
 *    (Match/Round are plain-data classes in game.js; only their emit
 *    closures and rng are re-wired on revive). Snapshots are PER
 *    ROOM (key "tore:room:<CODE>"; timers under "tore:timers") so a
 *    single bad or oversized write can never poison the whole room
 *    directory at once, and the admission reply (the code a host
 *    shares) is sent only after the room's snapshot is durable. A
 *    legacy single-blob snapshot ("tore:v1", written by versions up
 *    to 2026-11-08) is migrated to per-room keys on first wake.
 *    Join/reconnect additionally READ-REPAIR: a room missing from
 *    memory but present in storage is revived on the spot instead of
 *    answering roomNotFound/sessionExpired.
 */

import * as G from './game.js';
import { chooseCard, plan13 } from './bots.js';
import { SocialCore } from './social-core.js';
import { TicketStore } from './tickets.js';
import { OtpStore, IdMap } from './otp.js';
import { sendPush } from './webpush.js';

// ---- Tunables (same values as ../server.js) ----
const TURN_TIMEOUT_MS = 30000;    // a stalled human seat is played by a bot
const BOT_DELAY_MS = 750;         // bot "thinking" delay (watchable pace)
const ROUND_PAUSE_MS = 8000;      // round-summary pause before next round (6s -> 8s, owner 2026-11-11; a tap dismisses the card early on the tapper's screen only)
const TRICK_PAUSE_MS = 1600;      // completed trick stays on the table before it is collected
const RECONNECT_GRACE_MS = 120000; // seat+hand kept for a reconnecting player
const COVER_DELAY_MS = 10000;     // up44: bot cover for a known-disconnected seat (lever: TORE_COVER_MS)
const FROZEN_MAX_MS = 24 * 3600 * 1000; // F35: a frozen match dissolves after 24 h
const SPECTATOR_CAP = 20;          // clubs v8: watchers per club-game room
const SWEEP_MS = 10000;           // seat-expiry sweep cadence (was setInterval)
const REMATCH_OFFER_MS = 30000;   // a rematch offer lives 30 s, then expires

const STORAGE_KEY = 'tore:v1'; // legacy single-blob snapshot (read + migrate, never written)
const ROOM_KEY_PREFIX = 'tore:room:'; // one snapshot per room: tore:room:<CODE>
const TIMERS_KEY = 'tore:timers'; // { timers, timerSeq }
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

// Profile fields (avatar + country, and the Google photo) ride along
// with create/join/reconnect — same allow-list as the Node server. The
// 'google' avatar kind carries the player's Google profile photo, which
// is validated just as strictly (short https googleusercontent URL);
// an invalid photo is dropped silently — the seat still joins.
const AVATAR_IDS = ['av1', 'av2', 'av3', 'av4', 'av5', 'av6', 'av7', 'av8', 'av9', 'av10', 'av11', 'av12'];
function cleanAvatar(av) {
  return (typeof av === 'string' && (AVATAR_IDS.includes(av) || av === 'google')) ? av : null;
}
function cleanCountry(c) {
  return String(c || '').trim().slice(0, 40);
}
function cleanPhoto(p) {
  if (typeof p !== 'string' || p.length > 300) return null;
  // F17: the player's uploaded own photo rides the same 'google'
  // kind — addressed by this exact same-origin pattern only.
  if (/^\/p-photo\/\d{6}\.jpg\?v=\d{1,6}$/.test(p)) return p;
  if (!p.startsWith('https://')) return null;
  if (!p.includes('googleusercontent.com')) return null;
  return p;
}
// Same rule as the Node server: the client's persistent player id,
// used for the seat's social identity when no account session backs
// the socket. Anything else becomes null.
function cleanPid(pid) {
  return (typeof pid === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(pid)) ? pid : null;
}
function cleanName(name) {
  const n = String(name || '').trim().slice(0, 20);
  return n || 'بازیکن';
}
// Table felts (قالین): the create frame carries the creator's felt
// (integer 1..11). Anything else — missing, fractional, out of
// range, a forged string — falls back to 11 (the default: felt 11,
// the ORIGINAL cream carpet from the game's first build). The
// felt is fixed at creation, persisted with the room snapshot, and
// stamped on every state push so the whole room (spectators too)
// plays on the creator's field.
function cleanFelt(v) {
  if (v === 'ev1') return 'ev1'; // feat3: the seasonal-event carpet
  return (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 11) ? v : 11;
}
// Card backs: the create frame carries the creator's card-back
// design (integer 1..6), validated exactly like the felt —
// anything else falls back to 1. Fixed at creation, persisted
// with the room snapshot, stamped on every state push.
function cleanBack(v) {
  return (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 7) ? v : 1;
}
// Stake tiers (up47): the create frame carries the creator's
// tier — one of the fixed ladder (0 = free), validated exactly
// like the felt/back; anything else falls back to 0 = a free
// room. The AMOUNT itself only ever comes from this ladder and
// the wallet constants in social-core.js — never from the client.
const STAKE_TIERS = [0, 100, 500, 1000, 5000];
function cleanTier(v) {
  return (typeof v === 'number' && Number.isInteger(v) && STAKE_TIERS.includes(v)) ? v : 0;
}
// Chat / voice relay — same rules as the Node server: chat is
// PRESET-ONLY (no free text): {type:'chat', kind, value} is relayed
// only when value is an exact member of the allowlist for its kind;
// anything else (including old-style {text} frames) is dropped. A
// valid message fans out to the whole room INCLUDING the sender, one
// per 800 ms per seat; RTC signaling goes to exactly one human seat
// in the same room (~16 KB cap); the audio itself is peer-to-peer.
const CHAT_PHRASES = ['سلام', 'ښه چال', 'ښه لوبه', 'هاهاها', 'مننه', 'بخښنه!', 'ژر شه!', 'شاباس!', 'اوس نه!', 'وای خدایه!', 'ښه بخت', 'بیا!',
  'ښه کار!', 'واه واه!', 'ستا وار دی', 'صبر وکړه', 'زه چمتو یم', 'یو ځل بیا!', 'نه منم!', 'مه وېرېږه', 'ټينګ اوسه!', 'ډېر ښه!', 'خدای دې مل شه', 'وروسته ګورو'];
const CHAT_EMOJIS = ['😎', '😂', '😍', '😭', '😡', '👊', '😮', '👍', '❤️', '🔥',
  '🤣', '😜', '🥳', '🙏', '👏', '💪', '🎉', '🤔', '😴', '🥺'];
const CHAT_STICKERS = ['st1', 'st2', 'st3', 'st4', 'st5', 'st6', 'st7', 'st8', 'st9', 'st10', 'st11', 'st12', 'st13', 'st14', 'st15', 'st16'];
const CHAT_EMOJIS2 = ['👑', '💎', '🦁', '🔱', '🎭', '🪩', '🦚', '🛡️']; // feat4: pack-emoji (shop)
const CHAT_STICKERS2 = ['st17', 'st18', 'st19', 'st20', 'st21', 'st22', 'st23', 'st24']; // feat4: pack-sticker (shop)
const CHAT_MIN_INTERVAL_MS = 800;
const RTC_MAX_BYTES = 16384;
function cleanChat(kind, value) {
  if (typeof value !== 'string') return null;
  if (kind === 'phrase' && CHAT_PHRASES.includes(value)) return { kind, value };
  if (kind === 'emoji' && (CHAT_EMOJIS.includes(value) || CHAT_EMOJIS2.includes(value))) return { kind, value };
  if (kind === 'sticker' && (CHAT_STICKERS.includes(value) || CHAT_STICKERS2.includes(value))) return { kind, value };
  return null;
}
/** Seat display name: the player's own profile name wins; when it is
 *  empty and the player is signed in, default to the account name. */
function displayName(msg, user) {
  const raw = String(msg.name || '').trim();
  if (raw) return cleanName(raw);
  if (user && user.name) return cleanName(user.name);
  return cleanName('');
}

function emptySeat() {
  return { kind: 'empty', name: '', avatar: null, country: '', photo: null, token: null, ws: null, connected: false, disconnectAt: null, voiceMic: false, voiceSpeaker: true, lastChatAt: 0, sid: null };
}

function send(ws, obj) {
  if (!ws) return;
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  } catch { /* socket already gone */ }
}
// Every error carries a stable machine `code` next to the Dari
// `message`: the client translates by code into the player's chosen
// language and falls back to the raw Dari text when a code is unknown.
// `extra` merges payload fields (e.g. { suit } for mustFollowSuit).
function sendError(ws, msg, code, extra) {
  send(ws, Object.assign({ type: 'error', message: msg, code }, extra || {}));
}

// ---------------------------------------------------------- snapshots
// Everything game.js keeps in Match/Round is plain JSON data, so a
// snapshot is a field copy; revive re-attaches the prototype, the emit
// closure and Math.random as rng.
function snapshotRound(r) {
  if (!r) return null;
  return {
    hands: r.hands, leader: r.leader, turn: r.turn, trick: r.trick,
    captured: r.captured, tricksPlayed: r.tricksPlayed, wonTricks: r.wonTricks,
    takanCount: r.takanCount, takanBy: r.takanBy, armed13: r.armed13, thirteen: r.thirteen,
    takanSuits: r.takanSuits, botSeats: r.botSeats,
    finished: r.finished, result: r.result,
  };
}
function reviveRound(snap, match) {
  const r = Object.create(G.Round.prototype);
  Object.assign(r, snap);
  // Legacy snapshots (pre BOT NO-REPEAT LAW) lack these — default them.
  if (!r.takanSuits) r.takanSuits = [[], [], [], []];
  if (!r.botSeats) r.botSeats = [false, false, false, false];
  // up46 snapshots: pre-«13»-rework snapshots carry declared13 instead.
  if (r.armed13 === undefined) r.armed13 = false;
  if (r.thirteen === undefined) r.thirteen = null;
  r.emit = (evt) => {
    match.emit(evt);
    if (evt.type === 'roundFinished') match.onRoundFinished(r);
  };
  return r;
}
function snapshotMatch(m) {
  if (!m) return null;
  return {
    bankedTawan: m.bankedTawan, pendingTakan: m.pendingTakan,
    pendingPenalty: m.pendingPenalty, // up143: «13»-penalty share of the pending stars (never netted by takans)
    roundNo: m.roundNo, history: m.history, finished: m.finished,
    winner: m.winner, loser: m.loser, botSeats: m.botSeats,
    round: snapshotRound(m.round),
  };
}
function reviveMatch(snap, emit) {
  const m = Object.create(G.Match.prototype);
  m.emit = emit;
  m.rng = Math.random;
  m.bankedTawan = snap.bankedTawan;
  m.pendingTakan = snap.pendingTakan;
  m.pendingPenalty = snap.pendingPenalty || [0, 0]; // up143: legacy snapshots lack it — their pending stars all count as takan stars
  m.roundNo = snap.roundNo;
  m.history = snap.history;
  m.finished = snap.finished;
  m.winner = snap.winner;
  m.loser = snap.loser;
  m.botSeats = snap.botSeats || [false, false, false, false]; // legacy snapshots lack it
  m.round = snap.round ? reviveRound(snap.round, m) : null;
  return m;
}

export class GameServer {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.rooms = new Map();
    this.timers = [];
    this.timerSeq = 0;
    this.authEnabled = env.AUTH_ENABLED === '1';
    this.social = null; // SocialCore, lazily built by _ensureSocial()
    this._pendingDeletes = new Set(); // room codes whose storage key still needs deleting
    this._reapedRooms = new Set(); // rooms mutated by a social-side reap; persisted after the message
    // Busy-flag liveness window (stale-busy fix, 2026-11-09): a
    // seat counts toward "busy" while connected or disconnected
    // inside this grace. TORE_BUSY_GRACE_MS is a test lever only;
    // production uses the reconnect grace.
    const bgv = Number(env && env.TORE_BUSY_GRACE_MS);
    this.busyGraceMs = (Number.isFinite(bgv) && bgv >= 0) ? bgv : RECONNECT_GRACE_MS;
    // F35 test lever (same pattern): production freezes last 24 h.
    const fzv = Number(env && env.TORE_FROZEN_MS);
    this.frozenMaxMs = (Number.isFinite(fzv) && fzv > 0) ? fzv : FROZEN_MAX_MS;
    // up44 test lever (same pattern): production covers a
    // known-disconnected seat after COVER_DELAY_MS.
    const cov = Number(env && env.TORE_COVER_MS);
    this.coverDelayMs = (Number.isFinite(cov) && cov >= 0) ? cov : COVER_DELAY_MS;

    state.blockConcurrencyWhile(async () => {
      // Timers (their own small key; the legacy blob carried them too).
      const meta = await state.storage.get(TIMERS_KEY).catch(() => null);
      if (meta) {
        this.timerSeq = meta.timerSeq || 0;
        this.timers = Array.isArray(meta.timers) ? meta.timers : [];
      }
      // Per-room snapshots — the current format.
      const listed = await state.storage.list({ prefix: ROOM_KEY_PREFIX }).catch(() => new Map());
      for (const snap of listed.values()) {
        if (snap && snap.code && Array.isArray(snap.seats)) {
          this.rooms.set(snap.code, this._reviveRoom(snap));
        }
      }
      // Legacy single-blob snapshot: adopt whatever it holds (rooms
      // not already loaded per-room win a per-room key), adopt its
      // timers when no timers key exists yet, then drop the blob so
      // it can never shadow newer state.
      const legacy = await state.storage.get(STORAGE_KEY).catch(() => null);
      if (legacy) {
        if (!meta && Array.isArray(legacy.timers)) {
          this.timers = legacy.timers;
          this.timerSeq = legacy.timerSeq || 0;
        }
        for (const snap of Object.values(legacy.rooms || {})) {
          if (snap && snap.code && Array.isArray(snap.seats) && !this.rooms.has(snap.code)) {
            const room = this._reviveRoom(snap);
            this.rooms.set(snap.code, room);
            await this._putRoom(room).catch(() => {});
          }
        }
        await state.storage.delete(STORAGE_KEY).catch(() => {});
      }
      // Rebind live (hibernated) sockets to their seats.
      for (const ws of state.getWebSockets()) {
        const att = this._attachment(ws);
        if (!att || !att.code) continue;
        const room = this.rooms.get(att.code);
        if (!room) continue;
        const seat = room.seats[att.seat];
        if (seat && seat.kind === 'human' && seat.token === att.token) {
          seat.ws = ws;
          seat.connected = true;
        }
      }
      this._armAlarm();
      if (this.rooms.size) this._ensureSweep();
    });
  }

  _reviveRoom(snap) {
    const room = {
      code: snap.code,
      phase: snap.phase,
      seats: snap.seats.map((s) => {
        const seat = { ...s, ws: null };
        // Voice flags were a single voiceOn before the mic/speaker
        // split: an old snapshot's voiceOn is its mic; speaker
        // defaults to on (the client's default).
        if (seat.voiceMic === undefined) seat.voiceMic = !!seat.voiceOn;
        if (seat.voiceSpeaker === undefined) seat.voiceSpeaker = true;
        delete seat.voiceOn;
        // BUSYFIX (2026-11-12): a snapshot's `connected` is a claim
        // about a socket THIS instance has not seen. A revived seat
        // starts DISCONNECTED; when the snapshot claimed it was
        // connected, disconnectAt restarts at the revive, so the
        // seat gets one fresh grace window to be re-bound. The
        // constructor's rebind pass (hibernated sockets) and the
        // reconnect frames re-mark the seats whose players are
        // really here. Without this, a seat snapshotted while
        // connected whose socket died while the DO slept revived
        // as connected=true with disconnectAt=null and counted
        // "live" FOREVER in _seatLive — its owner showed busy
        // (disabled gamepad) to every friend with no reap path at
        // all: _verifyBusy itself believed the seat was live.
        if (seat.connected) { seat.connected = false; seat.disconnectAt = Date.now(); }
        return seat;
      }),
      trickHold: snap.trickHold || null,
      frozen: !!snap.frozen, // F35: a frozen match revives frozen
      frozenAt: snap.frozenAt || null,
      club: snap.club || null, // clubs v8: {cid, name} club-game stamp (spectators are runtime-only)
      felt: cleanFelt(snap.felt), // creator's table felt; pre-felt snapshots revive as 11 (the original-carpet default)
      back: cleanBack(snap.back), // creator's card back (1..6); pre-back snapshots revive as 1
      tier: cleanTier(snap.tier), // up47: creator's stake tier; pre-money snapshots revive as 0 (free)
      matchId: snap.matchId || null, // up47: the live match's escrow id — settlement/refund must find it after a wake
      matchSeq: snap.matchSeq || 0,
      staked: !!snap.staked,
      vs: snap.vs || null, // club-vs-club stamp {a, b} (cids); team 0 = club A, team 1 = club B
      vsNames: snap.vsNames || null, // {a, b} display names for the vs stamp
      rematch: null, // runtime-only: a live rematch offer never survives a revive
      // A revived FINISHED match already had its stats recorded
      // before the snapshot was written — never record it twice.
      statsRecorded: !!(snap.match && snap.match.finished),
      spectators: new Set(),
      match: null,
    };
    room.emit = (evt) => this._onMatchEvent(room, evt);
    room.match = snap.match ? reviveMatch(snap.match, room.emit) : null;
    return room;
  }

  _roomSnapshot(room) {
    return {
      code: room.code,
      phase: room.phase,
      seats: room.seats.map((s) => ({
        kind: s.kind, name: s.name, avatar: s.avatar, country: s.country,
        photo: s.photo, sid: s.sid || null, voiceMic: !!s.voiceMic, voiceSpeaker: s.voiceSpeaker !== false,
        token: s.token, connected: s.connected, disconnectAt: s.disconnectAt,
      })),
      trickHold: room.trickHold,
      frozen: !!room.frozen, // F35
      frozenAt: room.frozenAt || null, // F35
      club: room.club || null,
      felt: room.felt || 11,
      back: room.back || 1,
      tier: room.tier || 0,
      matchId: room.matchId || null,
      matchSeq: room.matchSeq || 0,
      staked: !!room.staked,
      vs: room.vs || null,
      vsNames: room.vsNames || null,
      match: snapshotMatch(room.match),
    };
  }

  async _putRoom(room) {
    await this.state.storage.put(ROOM_KEY_PREFIX + room.code, this._roomSnapshot(room));
  }

  /** Persist one room; a failed write is logged, never thrown — the
   *  next mutation/alarm re-runs _persist() and retries every room,
   *  and join/reconnect read-repair can still find the last good
   *  snapshot. One room's bad write must not break the handler that
   *  triggered it (the old single-blob _persist threw OUT of
   *  webSocketMessage after the reply had already been sent). */
  async _persistRoom(room) {
    try { await this._putRoom(room); }
    catch (e) { console.error('tore: room persist failed', room.code, e && e.message); }
  }

  async _persist() {
    for (const room of this.rooms.values()) await this._persistRoom(room);
    // Rooms removed since the last flush lose their storage key too —
    // otherwise a later read-repair/wake would resurrect them.
    for (const code of [...this._pendingDeletes]) {
      if (this.rooms.has(code)) { this._pendingDeletes.delete(code); continue; }
      try {
        await this.state.storage.delete(ROOM_KEY_PREFIX + code);
        this._pendingDeletes.delete(code);
      } catch { /* retried on the next flush */ }
    }
    try {
      await this.state.storage.put(TIMERS_KEY, {
        timers: this.timers, timerSeq: this.timerSeq,
      });
    } catch (e) { console.error('tore: timers persist failed', e && e.message); }
  }

  /** Read-repair: a room missing from memory but present in storage
   *  (per-room key, or the legacy blob) is revived on the spot. Used
   *  by join/reconnect so a stale in-memory directory can never
   *  answer "room not found" for a room that is actually stored. */
  async _loadRoom(code) {
    // The in-memory copy is canonical: never revive a second object
    // for a room this DO already holds (duplicate-seat fix, 2026-11-09
    // — two handlers racing a read-repair could otherwise each revive
    // their own copy and seat the same identity once per copy).
    const held = this.rooms.get(code);
    if (held) return held;
    const snap = await this.state.storage.get(ROOM_KEY_PREFIX + code).catch(() => null);
    if (snap && snap.code && Array.isArray(snap.seats)) {
      const raced = this.rooms.get(code);
      if (raced) return raced;
      const room = this._reviveRoom(snap);
      this.rooms.set(code, room);
      this._ensureSweep();
      return room;
    }
    const legacy = await this.state.storage.get(STORAGE_KEY).catch(() => null);
    const lsnap = legacy && legacy.rooms ? legacy.rooms[code] : null;
    if (lsnap && Array.isArray(lsnap.seats)) {
      const raced = this.rooms.get(code);
      if (raced) return raced;
      const room = this._reviveRoom(lsnap);
      this.rooms.set(code, room);
      this._ensureSweep();
      await this._persistRoom(room); // give it its per-room key
      return room;
    }
    return null;
  }

  // ------------------------------------------------------------ alarms
  _schedule(kind, delay, data = {}) {
    const t = { id: ++this.timerSeq, at: Date.now() + delay, kind, ...data };
    this.timers.push(t);
    this._armAlarm();
    return t.id;
  }
  _cancelTimers(code, kind) {
    const before = this.timers.length;
    this.timers = this.timers.filter((t) => !(t.code === code && (kind === undefined || t.kind === kind)));
    if (this.timers.length !== before) this._armAlarm();
  }
  _armAlarm() {
    if (!this.timers.length) {
      this.state.storage.deleteAlarm().catch(() => {});
      return;
    }
    const at = Math.min(...this.timers.map((t) => t.at));
    this.state.storage.setAlarm(at).catch(() => {});
  }
  _ensureSweep() {
    if (!this.timers.some((t) => t.kind === 'sweep')) this._schedule('sweep', SWEEP_MS, {});
  }

  async alarm() {
    const now = Date.now();
    const due = this.timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at || a.id - b.id);
    this.timers = this.timers.filter((t) => t.at > now);
    for (const t of due) {
      try { this._fireTimer(t); } catch { /* one bad timer must not kill the rest */ }
    }
    this._armAlarm();
    await this._persist();
  }

  _fireTimer(t) {
    if (t.kind === 'sweep') {
      this._sweep();
      if (this.rooms.size) this._schedule('sweep', SWEEP_MS, {});
      return;
    }
    const room = this.rooms.get(t.code);
    if (!room) return;
    if (t.kind === 'turn') {
      this._botPlay(room, t.seat, t.mayDeclare);
    } else if (t.kind === 'trick') {
      room.trickHold = null;
      if (!this.rooms.has(room.code)) return;
      this._broadcastState(room);
      this._pumpTurn(room);
    } else if (t.kind === 'round') {
      if (!this.rooms.has(room.code) || room.match.finished) return;
      room.phase = 'playing';
      room.match.startRound();
      this._broadcastState(room);
      this._pumpTurn(room);
    } else if (t.kind === 'rematch') {
      // Rematch offer expiry — armed through the same alarm
      // scheduler as every other room timer (DO setTimeout is
      // not reliable across hibernation; the alarm is).
      if (room.rematch && Date.now() >= room.rematch.expires) {
        this._cancelRematch(room, 'expired');
        this._broadcastState(room);
      }
    }
  }

  /** Expire disconnected seats after the grace window — IN-MATCH ONLY.
   *  A WAITING room never expires (owner order 2026-11-07): its code
   *  stays joinable until the match starts or the host cancels it, and
   *  a lobby seat stays reserved through a disconnect of any length,
   *  so the host (or a guest) can always reconnect back into it. */
  _sweep() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      if (room.phase === 'lobby') {
        // BUSYFIX (2026-11-12): the waiting room and its reserved
        // seats persist (owner order 2026-11-07), but a seat past
        // the busy grace no longer counts its owner as in-lobby —
        // and that flip is PUSHED here, because nothing else ever
        // re-checks a lobby seat and friends repaint invite
        // buttons only on a core refresh. (The Node host's sweep
        // carries the twin of this block.) syncBusy no-ops unless
        // the state really flips.
        const deadSids = [];
        room.seats.forEach((s) => {
          if (s.kind === 'human' && s.sid && !this._seatLive(s)) deadSids.push(s.sid);
        });
        if (deadSids.length) this._syncBusyFor(null, deadSids);
        continue;
      }
      // F35: frozen matches hold their seats past the reconnect
      // grace — no bot conversion — until the freeze itself
      // expires (24 h), when the room dissolves with no stats.
      if (this._maybeFreeze(room)) this._persistRoom(room);
      if (room.frozen) {
        if (now - (room.frozenAt || now) > this.frozenMaxMs) {
          const sids = room.seats.filter((s) => s.kind === 'human' && s.sid).map((s) => s.sid);
          this._dissolveRoom(room);
          if (sids.length) this._syncBusyFor(null, sids);
        }
        continue;
      }
      // Rematch expiry backstop (the 'rematch' alarm timer is the
      // primary mechanism; the sweep catches any offer whose
      // timer was lost with an eviction).
      if (room.rematch && now >= room.rematch.expires) {
        this._cancelRematch(room, 'expired');
        this._broadcastState(room);
      }
      let changed = false;
      const goneSids = [];
      room.seats.forEach((s, i) => {
        if (s.kind === 'human' && !s.connected && s.disconnectAt &&
            now - s.disconnectAt > RECONNECT_GRACE_MS) {
          if (room.rematch) this._cancelRematch(room, 'left'); // a seat expiring kills a live offer
          if (s.sid) goneSids.push(s.sid);
          s.kind = 'bot'; // bot takes over the seat and its hand
          s.avatar = null;
          s.country = '';
          s.photo = null;
          s.sid = null;
          s.voiceMic = false;
          s.voiceSpeaker = false;
          s.connected = true;
          changed = true;
          this._pumpTurn(room);
        }
      });
      if (changed) this._broadcastState(room);
      if (goneSids.length) this._syncBusyFor(null, goneSids);
      const anyHuman = room.seats.some((s) => s.kind === 'human');
      if (!anyHuman) {
        this._refundRoomStake(room); // up47: the room dies mid-match — void, stakes refund
        this._cancelTimers(room.code);
        this._sendToSpectators(room, { type: 'roomClosed', code: 'roomCancelled' });
        this.rooms.delete(room.code);
        this._pendingDeletes.add(room.code);
        this._syncClubGame(room);
      }
    }
  }

  // ------------------------------------------------------------- fetch
  async fetch(request) {
    // Uploaded club covers are plain HTTP, not sockets: POST
    // /club-cover stores the owner's photo; GET /club-cover/<cid>
    // serves it back publicly. Everything else is a socket.
    const reqPath = new URL(request.url).pathname;
    // U60 internal login tickets — only the Worker calls these
    // (no public route proxies /internal/* to the DO).
    if (reqPath.startsWith('/internal/tickets/') && request.method === 'POST') return this._ticketRoute(reqPath, request);
    if (reqPath.startsWith('/internal/authkv/') && request.method === 'POST') return this._authKvRoute(reqPath, request);
    if (reqPath.startsWith('/internal/admin/') && request.method === 'POST') return this._adminRoute(reqPath, request);
    if (reqPath === '/club-cover' && request.method === 'POST') return this._coverUpload(request);
    if (reqPath.startsWith('/club-cover/') && request.method === 'GET') return this._coverGet(reqPath.slice('/club-cover/'.length));
    // Uploaded PROFILE photos (F17): POST /p-photo stores the
    // caller's own photo; GET /p-photo/<uid>.jpg serves it back.
    if (reqPath === '/p-photo' && request.method === 'POST') return this._pPhotoUpload(request);
    if (reqPath.startsWith('/p-photo/') && request.method === 'GET') return this._pPhotoGet(reqPath.slice('/p-photo/'.length));
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected a websocket upgrade', { status: 426 });
    }
    // The Worker verifies the session cookie and forwards the user here;
    // with AUTH on, a socket without a user is refused (defence in depth —
    // the Worker already 401s it before the upgrade reaches us).
    let user = null;
    const userHeader = request.headers.get('x-tore-user');
    if (userHeader) { try { user = JSON.parse(userHeader); } catch { user = null; } }
    if (this.authEnabled && !user) {
      return new Response('unauthorized — sign in first', { status: 401 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Friends-system sockets ride the /social path: tagged so they
    // can be found as a group, with their own attachment shape (the
    // resolved social identity `sid` is filled in by the hello).
    if (new URL(request.url).pathname === '/social') {
      this.state.acceptWebSocket(server, ['social']);
      server.serializeAttachment({ social: true, sid: null, user });
      return new Response(null, { status: 101, webSocket: client });
    }
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ code: null, seat: -1, token: null, user });
    // up92: presence follows the PLAYER, not one socket kind — a
    // signed-in game connection alone marks him online for his
    // friends, even if his social socket never made it.
    if (user && user.sub) {
      const sid = 'g:' + String(user.sub);
      this._ensureSocial().then((core) => core.reconcileOnline(sid, this._liveCountAll(sid, null))).catch(() => {});
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // ------------------------------------------------------ tickets
  // U60: one-time login tickets for the installed-app sign-in (see
  // tickets.js). The Worker creates one for the gate, the Google
  // callback completes it, and the gate's poll consumes it. All
  // state lives in this object's storage under ticket:<id>.
  async _ticketRoute(reqPath, request) {
    if (!this.tickets) this.tickets = new TicketStore(this.state.storage);
    let body = {};
    try { body = await request.json(); } catch { /* empty body */ }
    if (reqPath === '/internal/tickets/create') { const r = await this.tickets.createWithCode(); return Response.json({ ticket: r.id, code: r.code }); }
    if (reqPath === '/internal/tickets/bycode') return Response.json({ ticket: await this.tickets.lookupByCode(body.code) });
    if (reqPath === '/internal/tickets/complete') return Response.json({ ok: !!(body && body.user) && (await this.tickets.complete(body.ticket, body.user)) });
    if (reqPath === '/internal/tickets/fail') return Response.json({ ok: await this.tickets.fail(body.ticket) });
    if (reqPath === '/internal/tickets/status') return Response.json(await this.tickets.status(body.ticket));
    return new Response('not found', { status: 404 });
  }

  // U65: email sign-in codes (OtpStore) + the email→identity
  // bridge (IdMap). Internal only, like the ticket routes.
  async _authKvRoute(reqPath, request) {
    if (!this.otp) this.otp = new OtpStore(this.state.storage);
    if (!this.idmap) this.idmap = new IdMap(this.state.storage);
    let body = {};
    try { body = await request.json(); } catch { /* empty body */ }
    const email = body && typeof body.email === 'string' ? body.email : '';
    if (reqPath === '/internal/authkv/otp-start') return Response.json(await this.otp.start(email));
    if (reqPath === '/internal/authkv/otp-clear') { await this.otp.clear(email); return Response.json({ ok: true }); }
    if (reqPath === '/internal/authkv/otp-verify') return Response.json({ result: await this.otp.verify(email, body && body.code) });
    if (reqPath === '/internal/authkv/idmap-get') return Response.json({ sub: await this.idmap.get(email) });
    if (reqPath === '/internal/authkv/idmap-set') return Response.json({ sub: await this.idmap.setIfAbsent(email, body && body.sub) });
    return new Response('not found', { status: 404 });
  }

  // up111: the admin panel's data path. ONLY the Worker calls
  // these, and only after IT has verified the session and the
  // admin email (worker.js /admin/*) — the admin identity in the
  // body is therefore trusted data for the audit log, exactly as
  // the authkv/ticket bodies are trusted on their routes. All the
  // wallet work runs in the social core (adminGrant & friends),
  // so a grant is ledgered and persisted like any other credit.
  async _adminRoute(reqPath, request) {
    let body = {};
    try { body = await request.json(); } catch { /* empty body */ }
    const core = await this._ensureSocial();
    if (reqPath === '/internal/admin/player') {
      const info = core.adminPlayerInfo(body && body.uid);
      return info
        ? Response.json({ ok: true, player: info })
        : Response.json({ ok: false, error: 'notfound' }, { status: 404 });
    }
    if (reqPath === '/internal/admin/grant') {
      const r = core.adminGrant(
        { email: (body && body.adminEmail) || '', sub: (body && body.adminSub) || '' },
        body && body.uid, body && body.currency, body && body.amount);
      return Response.json(r, { status: r.ok ? 200 : (r.error === 'notfound' ? 404 : 400) });
    }
    if (reqPath === '/internal/admin/badge') {
      const r = core.adminBadge(
        { email: (body && body.adminEmail) || '', sub: (body && body.adminSub) || '' },
        body && body.uid, body && body.badge, body && body.op);
      return Response.json(r, { status: r.ok ? 200 : (r.error === 'notfound' ? 404 : 400) });
    }
    if (reqPath === '/internal/admin/grants') {
      return Response.json({ ok: true, grants: core.adminGrantsList(20) });
    }
    // up112: the separate admin panel's full-access routes.
    const adm = { email: (body && body.adminEmail) || '', sub: (body && body.adminSub) || '' };
    if (reqPath === '/internal/admin/stats') {
      return Response.json({ ok: true, stats: core.adminStats() });
    }
    if (reqPath === '/internal/admin/players') {
      return Response.json({ ok: true, ...core.adminPlayers(body || {}) });
    }
    if (reqPath === '/internal/admin/ban') {
      const r = core.adminSetBan(adm, body && body.uid, !!(body && body.banned));
      return Response.json(r, { status: r.ok ? 200 : 404 });
    }
    if (reqPath === '/internal/admin/clubs') {
      return Response.json({ ok: true, clubs: core.adminClubs() });
    }
    if (reqPath === '/internal/admin/broadcast') {
      const r = core.adminBroadcast(adm, body && body.text);
      return Response.json(r, { status: r.ok ? 200 : 400 });
    }
    if (reqPath === '/internal/admin/notice') {
      const r = core.adminNotice(adm, body && body.uid, body && body.text);
      return Response.json(r, { status: r.ok ? 200 : (r.error === 'notfound' ? 404 : 400) });
    }
    if (reqPath === '/internal/admin/log') {
      return Response.json({ ok: true, log: core.adminLogList(50) });
    }
    return new Response('not found', { status: 404 });
  }

  // ---------------------------------------------------------- social
  // The friends system (social-core.js — the same implementation the
  // Node servers run). State persists under its own storage key,
  // keyed by identity: "g:<sub>" for a signed-in account (the Worker
  // verified the session and forwarded the user), else "p:<pid>"
  // from the client's persistent player id (auth-off local runs).
  async _ensureSocial() {
    if (this.social) return this.social;
    const core = new SocialCore({
      sendTo: (id, obj) => this._socialSend(id, obj),
      persist: (data) => { this.state.storage.put('social:v1', data).catch(() => {}); },
      persistClubs: (data) => { this.state.storage.put('clubs:v1', data).catch(() => {}); },
      inviteRoomCheck: (id, code) => this._socialRoomCheck(id, code),
      // Invite source badge (2026-11-11): the room's club stamp, so
      // the core can name the inviter's role in the game's club.
      inviteRoomClub: (id, code) => this._socialRoomClub(code),
      inGameCheck: (id) => this._isInGame(id),
      inLobbyCheck: (id) => this._isInLobby(id),
      verifyBusy: (id) => this._verifyBusy(id),
      // Clubs v8: the club's live game room, scanned from the room table.
      clubGameLookup: (cid) => this._clubGameLookup(cid),
      // Friend spectate: the room a player is SEATED IN (playing /
      // roundEnd / matchEnd), so the core can route a friend to
      // watch it — {code} or null.
      watchLookup: (id) => this._watchLookup(id),
      // feat5: web push for OFFLINE players with a subscription —
      // webpush.js no-ops ('unconfigured') while the VAPID private
      // secret is unset, so this hook is safe to always supply.
      pushSend: (id, subs, notif) => { this._webPushSend(id, subs, notif).catch(() => {}); },
      // Club-vs-club: reserve a room for two clubs' chosen pairs.
      vsStartMatch: (spec) => this._vsStartMatch(spec),
      coverBlobDelete: (cid) => { this._deleteCoverBlob(cid); },
    });
    const saved = await this.state.storage.get('social:v1').catch(() => null);
    if (saved) core.load(saved);
    const savedClubs = await this.state.storage.get('clubs:v1').catch(() => null);
    if (savedClubs) core.loadClubs(savedClubs);
    // Presence is rebuilt from the live (possibly hibernated)
    // sockets — their attachments kept the resolved identities.
    const ids = [];
    for (const ws of this.state.getWebSockets()) {
      const att = this._attachment(ws);
      if (!att) continue;
      if (att.social) { if (att.sid) ids.push(att.sid); }
      // up92: a game socket also proves its owner is here — its
      // attachment carries the verified account from the upgrade.
      else if (att.user && att.user.sub) ids.push('g:' + String(att.user.sub));
    }
    core.rebuildOnline(ids);
    this.social = core;
    return core;
  }

  _socialSend(id, obj) {
    const data = JSON.stringify(obj);
    for (const ws of this.state.getWebSockets('social')) {
      const att = this._attachment(ws);
      if (att && att.sid === id) { try { ws.send(data); } catch { /* gone */ } }
    }
  }

  // feat5: deliver one stored notification by Web Push. The body
  // is worded here in Pashto (the game's default language) — the
  // push arrives while the app is closed, so there is no client
  // language context to render in; the in-app centre re-words the
  // same entry in the reader's language from its stored params.
  async _webPushSend(id, subs, notif) {
    const env = this.env || {};
    if (!env.WEBPUSH_VAPID_PRIVATE || !env.WEBPUSH_VAPID_PUBLIC) return; // his secret step — centre only until then
    const name = notif.name || 'لوبغاړی';
    let body = '52 Online';
    if (notif.kind === 'freq') body = name + ' د ملګرتیا غوښتنه درولېږله';
    else if (notif.kind === 'faccept') body = name + ' ستا د ملګرتیا غوښتنه ومنله';
    else if (notif.kind === 'gift') body = name + ' ' + (notif.amount || 0) + ' سکې ډالۍ درکړې';
    else if (notif.kind === 'invite') body = name + ' لوبې ته بلنه درکړه';
    else if (notif.kind === 'clubann') body = (notif.club || '') + ': ' + (notif.text || '');
    else if (notif.kind === 'clubinvite') body = name + ' کلب ته بلنه درکړه';
    const payload = { title: '52 Online', body: body.slice(0, 160), ts: notif.ts || Date.now() };
    const opts = {
      publicKey: env.WEBPUSH_VAPID_PUBLIC,
      privateKey: env.WEBPUSH_VAPID_PRIVATE,
      subject: env.WEBPUSH_SUBJECT || 'mailto:shuaibanwari20@gmail.com',
    };
    for (const sub of subs) {
      const r = await sendPush(sub, payload, opts).catch(() => null);
      if (r && r.gone) {
        const core = await this._ensureSocial().catch(() => null);
        if (core) core.pushDropEndpoint(sub.endpoint);
      }
    }
  }

  // ------------------------------------------ uploaded club covers
  // An owner's cover photo lives in THIS object's storage under
  // coverimg:<cid> (a small meta record) + coverimg:<cid>:<i>
  // chunks of 96 KB — one storage value stays far under the size
  // limit while the upload cap is 250 KB (at most 3 chunks).
  // Nothing else references the chunks, so dissolve / gallery
  // switch cleanup is just deleting the key family (the social
  // core calls the coverBlobDelete hook at exactly those moments;
  // a re-upload overwrites in place and drops stale tail chunks).
  async _putCoverBlob(cid, type, buf) {
    const CH = 96 * 1024;
    const u8 = new Uint8Array(buf);
    const chunks = Math.max(1, Math.ceil(u8.byteLength / CH));
    const old = await this.state.storage.get('coverimg:' + cid).catch(() => null);
    const puts = {};
    for (let i = 0; i < chunks; i++) puts['coverimg:' + cid + ':' + i] = u8.slice(i * CH, (i + 1) * CH).buffer;
    puts['coverimg:' + cid] = { type, len: u8.byteLength, chunks };
    await this.state.storage.put(puts);
    if (old && old.chunks > chunks) {
      const stale = [];
      for (let i = chunks; i < old.chunks; i++) stale.push('coverimg:' + cid + ':' + i);
      if (stale.length) await this.state.storage.delete(stale).catch(() => {});
    }
  }
  async _getCoverBlob(cid) {
    const meta = await this.state.storage.get('coverimg:' + cid).catch(() => null);
    if (!meta || !meta.chunks) return null;
    const keys = [];
    for (let i = 0; i < meta.chunks; i++) keys.push('coverimg:' + cid + ':' + i);
    const got = await this.state.storage.get(keys).catch(() => null);
    if (!got) return null;
    const out = new Uint8Array(meta.len);
    let off = 0;
    for (const k of keys) {
      const part = got.get(k);
      if (!part) return null;
      out.set(new Uint8Array(part), off);
      off += part.byteLength;
    }
    return { type: meta.type || 'image/jpeg', body: out };
  }
  async _deleteCoverBlob(cid) {
    try {
      const meta = await this.state.storage.get('coverimg:' + cid).catch(() => null);
      const keys = ['coverimg:' + cid];
      if (meta && meta.chunks) for (let i = 0; i < meta.chunks; i++) keys.push('coverimg:' + cid + ':' + i);
      await this.state.storage.delete(keys);
    } catch { /* already gone */ }
  }
  // POST /club-cover: the Worker verified the session (gate on)
  // and forwarded the user; with the gate off the client's player
  // id header is the identity, exactly like the social hello.
  // Rules: owner-only for the caller's own club, image/jpeg|png|
  // webp, at most 250 KB. The record flips through the core, so
  // every member's client re-renders with the new ?v= URL at once.
  async _coverUpload(request) {
    const json = (status, obj) => new Response(JSON.stringify(obj), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
    let user = null;
    const userHeader = request.headers.get('x-tore-user');
    if (userHeader) { try { user = JSON.parse(userHeader); } catch { user = null; } }
    if (this.authEnabled && !user) return json(401, { error: 'unauthorized' });
    let identity = null;
    if (user && user.sub) identity = 'g:' + user.sub;
    else {
      const pid = request.headers.get('x-tore-pid');
      if (typeof pid === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(pid)) identity = 'p:' + pid;
    }
    if (!identity) return json(401, { error: 'unauthorized' });
    const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return json(415, { error: 'coverBadType' });
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json(400, { error: 'coverEmpty' });
    if (buf.byteLength > 250 * 1024) return json(413, { error: 'coverTooBig' });
    const core = await this._ensureSocial();
    const club = core.ownedClub(identity);
    if (!club) return json(403, { error: 'clubNoPerm' });
    await this._putCoverBlob(club.cid, type, buf);
    const out = core.setCustomCover(identity);
    if (!out) { await this._deleteCoverBlob(club.cid); return json(403, { error: 'clubNoPerm' }); }
    return json(200, { ok: true, cid: out.cid, v: out.v });
  }
  // GET /club-cover/<cid>: public read, versioned by the client's
  // ?v=<coverV> — immutable caching is safe.
  async _coverGet(cid) {
    if (!/^\d{6}$/.test(cid)) return new Response('not found', { status: 404 });
    const blob = await this._getCoverBlob(cid);
    if (!blob) return new Response('not found', { status: 404 });
    return new Response(blob.body, {
      headers: { 'Content-Type': blob.type, 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
  }

  // --------------------------------------- uploaded profile photos
  // A player's own photo (F17) lives under pimg:<uid> with the
  // same chunked shape as the covers (96 KB chunks; the 200 KB
  // cap needs at most 3). A re-upload overwrites in place and
  // drops stale tail chunks. Nothing deletes a photo blob: the
  // directory record simply stops pointing at it when the player
  // switches back to a portrait/Google photo.
  async _putPhotoBlob(uid, type, buf) {
    const CH = 96 * 1024;
    const u8 = new Uint8Array(buf);
    const chunks = Math.max(1, Math.ceil(u8.byteLength / CH));
    const old = await this.state.storage.get('pimg:' + uid).catch(() => null);
    const puts = {};
    for (let i = 0; i < chunks; i++) puts['pimg:' + uid + ':' + i] = u8.slice(i * CH, (i + 1) * CH).buffer;
    puts['pimg:' + uid] = { type, len: u8.byteLength, chunks };
    await this.state.storage.put(puts);
    if (old && old.chunks > chunks) {
      const stale = [];
      for (let i = chunks; i < old.chunks; i++) stale.push('pimg:' + uid + ':' + i);
      if (stale.length) await this.state.storage.delete(stale).catch(() => {});
    }
  }
  async _getPhotoBlob(uid) {
    const meta = await this.state.storage.get('pimg:' + uid).catch(() => null);
    if (!meta || !meta.chunks) return null;
    const keys = [];
    for (let i = 0; i < meta.chunks; i++) keys.push('pimg:' + uid + ':' + i);
    const got = await this.state.storage.get(keys).catch(() => null);
    if (!got) return null;
    const out = new Uint8Array(meta.len);
    let off = 0;
    for (const k of keys) {
      const part = got.get(k);
      if (!part) return null;
      out.set(new Uint8Array(part), off);
      off += part.byteLength;
    }
    return { type: meta.type || 'image/jpeg', body: out };
  }
  // POST /p-photo: identity exactly like _coverUpload (verified
  // session with the gate on; the pid header with it off). The
  // record flips through the core, so the new photo fans out to
  // every friends list at once. Rules: JPEG only (magic bytes
  // checked — the client always sends canvas JPEG), ≤ 512 KB
  // (up38: photos are stored at up to 1024×1024 so the large
  // viewer shows near-original quality).
  async _pPhotoUpload(request) {
    const json = (status, obj) => new Response(JSON.stringify(obj), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
    let user = null;
    const userHeader = request.headers.get('x-tore-user');
    if (userHeader) { try { user = JSON.parse(userHeader); } catch { user = null; } }
    if (this.authEnabled && !user) return json(401, { error: 'unauthorized' });
    let identity = null;
    if (user && user.sub) identity = 'g:' + user.sub;
    else {
      const pid = request.headers.get('x-tore-pid');
      if (typeof pid === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(pid)) identity = 'p:' + pid;
    }
    if (!identity) return json(401, { error: 'unauthorized' });
    const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type !== 'image/jpeg') return json(415, { error: 'photoBadType' });
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json(400, { error: 'photoEmpty' });
    if (buf.byteLength > 512 * 1024) return json(413, { error: 'photoTooBig' });
    const u8 = new Uint8Array(buf);
    if (u8.length < 3 || u8[0] !== 0xFF || u8[1] !== 0xD8 || u8[2] !== 0xFF) {
      return json(415, { error: 'photoBadType' });
    }
    const core = await this._ensureSocial();
    const uid = core.uidOf(identity);
    if (!uid) return json(403, { error: 'photoNoPerm' });
    await this._putPhotoBlob(uid, 'image/jpeg', buf);
    const out = core.setUploadedPhoto(identity);
    if (!out) return json(403, { error: 'photoNoPerm' });
    return json(200, { ok: true, uid: out.uid, v: out.v, photo: out.photo });
  }
  // GET /p-photo/<uid>.jpg: public read; the ?v=<photoV> query
  // versions the URL, so a day of cache is plenty.
  async _pPhotoGet(rest) {
    const m = /^(\d{6})\.jpg$/.exec(rest);
    if (!m) return new Response('not found', { status: 404 });
    const blob = await this._getPhotoBlob(m[1]);
    if (!blob) return new Response('not found', { status: 404 });
    return new Response(blob.body, {
      headers: { 'Content-Type': blob.type, 'Cache-Control': 'public, max-age=86400' },
    });
  }

  // Busy-flag liveness (stale-busy fix, 2026-11-09): a seat counts
  // toward "busy" only while its player is actually there —
  // connected, or disconnected inside the busy grace (a transient
  // drop; the client auto-reconnects within seconds). A lobby seat
  // stays RESERVED past that (the sweep never expires a waiting
  // room, so the player can always reconnect back into it), but a
  // long-dead seat must not report its owner busy forever.
  _seatLive(s) {
    return s.connected || (!!s.disconnectAt && Date.now() - s.disconnectAt <= this.busyGraceMs);
  }

  _isInGame(id) {
    if (!id) return false;
    for (const room of this.rooms.values()) {
      if (room.phase === 'lobby') continue;
      if (room.seats.some((s) => s.kind === 'human' && s.sid === id && this._seatLive(s))) return true;
    }
    return false;
  }

  // A seat in a WAITING room: lobby-sitters are uninvitable too
  // (owner order 2026-11-09) — the social core reports them socialBusy.
  _isInLobby(id) {
    if (!id) return false;
    for (const room of this.rooms.values()) {
      if (room.phase !== 'lobby') continue;
      if (room.seats.some((s) => s.kind === 'human' && s.sid === id && this._seatLive(s))) return true;
    }
    return false;
  }

  // Invite-time verification (stale-busy fix, 2026-11-09): re-check
  // the busy claim against live room state. Every seat of this
  // identity that is NOT live (socket dead past the busy grace —
  // the app was closed without leaving) is reaped on the spot: a
  // lobby seat is freed (the first remaining human becomes host,
  // exactly like a guest leaving; a lobby left with no humans is
  // deleted), an in-match seat gets the sweep's bot conversion.
  // The corrected presence is pushed via _syncBusyFor, and the
  // VERIFIED state is returned: 'match' | 'lobby' | ''. Live seats
  // verify unchanged. Mutated rooms are queued in _reapedRooms —
  // _socialMessage persists them once the core call returns.
  _verifyBusy(id) {
    if (!id) return '';
    let state = '';
    for (const room of [...this.rooms.values()]) {
      let changed = false;
      room.seats.forEach((s, i) => {
        if (s.kind !== 'human' || s.sid !== id) return;
        if (this._seatLive(s)) {
          if (room.phase !== 'lobby') state = 'match';
          else if (!state) state = 'lobby';
          return;
        }
        if (room.phase === 'lobby') {
          room.seats[i] = emptySeat();
        } else {
          s.kind = 'bot'; // bot takes over the seat and its hand
          s.avatar = null;
          s.country = '';
          s.photo = null;
          s.sid = null;
          s.voiceMic = false;
          s.voiceSpeaker = false;
          s.connected = true;
          s.disconnectAt = null;
          this._pumpTurn(room);
        }
        changed = true;
      });
      if (changed) {
        this._reapedRooms.add(room.code);
        if (room.rematch) this._cancelRematch(room, 'left'); // a reaped seat kills a live offer
        this._broadcastState(room);
        const anyHuman = room.seats.some((s) => s.kind === 'human');
        if (!anyHuman) {
          this._refundRoomStake(room); // up47: the room dies mid-match — void, stakes refund
          this._cancelTimers(room.code);
          this._sendToSpectators(room, { type: 'roomClosed', code: 'roomCancelled' });
          this.rooms.delete(room.code);
          this._pendingDeletes.add(room.code);
          this._syncClubGame(room);
        }
      }
    }
    this._syncBusyFor(null, [id]);
    return state;
  }

  _syncBusyFor(room, extraSids) {
    if (!this.social) return;
    const ids = new Set(extraSids || []);
    if (room) room.seats.forEach((s) => { if (s.sid) ids.add(s.sid); });
    ids.forEach((id) => { try { this.social.syncBusy(id); } catch { /* social never breaks the game */ } });
  }

  _socialRoomClub(code) {
    const room = this.rooms.get(code);
    if (!room || !room.club) return null;
    return { cid: room.club.cid, name: room.club.name };
  }
  _socialRoomCheck(id, code) {
    const room = this.rooms.get(code);
    if (!room || room.phase !== 'lobby') return false;
    if (id.startsWith('g:')) {
      // Exact check (social and game state live in this same
      // object): a seat of this room whose game socket belongs to
      // the same signed-in account.
      for (const seat of room.seats) {
        if (seat.kind !== 'human' || !seat.ws) continue;
        const att = this._attachment(seat.ws);
        if (att && att.user && ('g:' + String(att.user.sub)) === id) return true;
      }
      return false;
    }
    return true; // p:<pid> seats carry no account link — spec fallback
  }

  async _socialMessage(ws, att, msg) {
    const core = await this._ensureSocial();
    if (msg.type === 's-hello') {
      const prof = (msg.profile && typeof msg.profile === 'object') ? msg.profile : {};
      let sid = att.sid || null;
      let helloProfile = prof;
      if (att.user && att.user.sub) {
        // Signed-in account wins: identity, name and photo come
        // from the session the Worker verified — never from the
        // client's hello (only the country is the player's own).
        sid = 'g:' + String(att.user.sub);
        helloProfile = {
          name: att.user.name || prof.name,
          avatar: att.user.picture ? 'google' : prof.avatar,
          photo: att.user.picture || '',
          country: prof.country,
        };
      } else if (!sid) {
        const pid = (typeof msg.pid === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(msg.pid))
          ? msg.pid : ('x' + randomHex(6));
        sid = 'p:' + pid;
      }
      if (att.sid !== sid) {
        att.sid = sid;
        this._saveAttachment(ws, att);
      }
      // up89: presence follows the LIVE socket set, not blind
      // increments — every hello reconciles this identity's count
      // with the sockets the runtime actually holds for it.
      core.reconcileOnline(sid, this._liveCountAll(sid, null));
      // up114: the verified session email rides as a separate
      // argument (never inside the client-controlled profile).
      core.hello(sid, helloProfile, (att.user && att.user.email) || '');
      // feat5: the hello frame also carries the profile/settings/
      // favorites sync snapshot (the core applies it per section,
      // last-writer-wins — the session-owned fields above are not
      // part of it).
      if (msg.sync) { try { core.profileSync(sid, msg.sync); } catch (e) { /* a bad snapshot never breaks the hello */ } }
      return;
    }
    if (!att.sid) return; // hello first
    // up112: a banned player keeps his hello (presence and lastSeen
    // stay truthful for the admin panel) but every social ACTION —
    // friends, clubs, chat, gifts, invites — is dropped here.
    if (core.isBanned(att.sid)) return;
    core.handleMessage(att.sid, msg);
    // An invite may have reaped stale seats (see _verifyBusy): the
    // social path returns before webSocketMessage's trailing
    // persist, so flush the mutated rooms (and any room deletion)
    // here — a reap must survive a DO eviction like any mutation.
    if (this._reapedRooms.size) {
      this._reapedRooms.clear();
      await this._persist();
    }
  }

  // up89: how many sockets are ACTUALLY live for this identity
  // right now (the closing one excluded by reference). up92: BOTH
  // socket kinds count — social sockets by their resolved sid,
  // game sockets by the verified account in their attachment. A
  // player whose social socket died but who is sitting in a game
  // is online, full stop (owner report 2026-11-14: a friend shown
  // offline while seated in the reporter's own lobby).
  _liveCountAll(sid, exceptWs) {
    let n = 0;
    for (const ws of this.state.getWebSockets()) {
      if (ws === exceptWs) continue;
      const a = this._attachment(ws);
      if (!a) continue;
      if (a.social) { if (a.sid === sid) n++; }
      else if (a.user && a.user.sub && ('g:' + String(a.user.sub)) === sid) n++;
    }
    return n;
  }

  async _socialDisconnect(ws) {
    const att = this._attachment(ws);
    if (!att || !att.sid) return;
    // up89: never drop a close just because the core has not been
    // built yet in this DO instance (a close can be the wake event).
    const core = this.social || await this._ensureSocial().catch(() => null);
    if (!core) return;
    core.socketClosed(att.sid, this._liveCountAll(att.sid, ws));
  }

  // ------------------------------------------------------------ club games (v8)
  // A room stamped as a club game (room.club = {cid, name},
  // granted ONLY by SocialCore.clubGameClub at create time) is
  // findable by its club while it waits or plays — the club
  // room's game button badges it and routes member spectators.
  _clubGameLookup(cid) {
    for (const room of this.rooms.values()) {
      if (room.club && room.club.cid === cid &&
          (room.phase === 'lobby' || room.phase === 'playing' || room.phase === 'roundEnd')) {
        return { code: room.code, phase: room.phase };
      }
    }
    return null;
  }

  _syncClubGame(room) {
    if (room && room.club && this.social) {
      try { this.social.clubGameChanged(room.club.cid); } catch { /* social never breaks the game */ }
    }
  }

  // ------------------------------------------ friend spectate lookup
  // Social hook (watchLookup): the room this identity is SEATED
  // in as a human while a match is on the table (playing /
  // roundEnd / matchEnd) — {code} or null. The core pairs it
  // with its friendship graph (canWatch) to admit friend
  // spectators; the host only reports the seat.
  _watchLookup(id) {
    if (!id) return null;
    for (const room of this.rooms.values()) {
      if (room.phase !== 'playing' && room.phase !== 'roundEnd' && room.phase !== 'matchEnd') continue;
      if (room.seats.some((s) => s.kind === 'human' && s.sid === id)) return { code: room.code };
    }
    return null;
  }

  // ------------------------------------------ club-vs-club (feature 11)
  // Display name for a vs club stamp. The core's public summary
  // (clubSummary) takes the club RECORD, not a cid, and the core
  // exposes no cid→record getter — so resolve through the record
  // when the in-process core instance exposes it, else fall back
  // to the cid itself as the display name.
  _vsClubName(core, cid, viewerId) {
    try {
      if (core && typeof core.clubSummary === 'function') {
        let rec = null;
        if (core.clubs && typeof core.clubs.get === 'function') rec = core.clubs.get(String(cid));
        if (!rec && viewerId && typeof core.ownedClub === 'function') {
          const own = core.ownedClub(viewerId);
          if (own && String(own.cid) === String(cid)) rec = own;
        }
        if (rec) {
          const s = core.clubSummary(rec, viewerId);
          if (s && s.name) return s.name;
          if (rec.name) return rec.name;
        }
      }
    } catch { /* fall through to the cid */ }
    return String(cid);
  }

  // Social hook (vsStartMatch): create a room reserved for two
  // clubs' chosen pairs — seat0/seat2 = playersA (team 0 = club
  // A), seat1/seat3 = playersB (team 1 = club B). Every one of
  // the four ids must currently be FREE (not seated in any room;
  // a reserved lobby seat counts as busy) or the whole request
  // fails with null and no room is created. Reserved seats are
  // kind 'human' with their sid set and connected=false; the
  // join handler attaches each player to his reserved seat and
  // rejects anyone else ('vsOnly'). The match auto-starts when
  // all four reserved seats are connected (see _maybeStartVs).
  _vsStartMatch(spec) {
    try {
      if (!spec || typeof spec !== 'object') return null;
      const clubA = spec.clubA, clubB = spec.clubB;
      const playersA = Array.isArray(spec.playersA) ? spec.playersA : [];
      const playersB = Array.isArray(spec.playersB) ? spec.playersB : [];
      if (!clubA || !clubB || playersA.length !== 2 || playersB.length !== 2) return null;
      const ids = [...playersA, ...playersB];
      if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== 4) return null;
      for (const id of ids) {
        for (const r of this.rooms.values()) {
          if (r.seats.some((s) => s.kind === 'human' && s.sid === id)) return null;
        }
      }
      const core = this.social || null;
      const room = this._createRoom();
      room.club = null; // a vs room is NOT a club game — it carries the vs stamp instead
      room.vs = { a: clubA, b: clubB };
      room.vsNames = {
        a: this._vsClubName(core, clubA, playersA[0]),
        b: this._vsClubName(core, clubB, playersB[0]),
      };
      const order = [playersA[0], playersB[0], playersA[1], playersB[1]];
      order.forEach((pid, idx) => {
        const seat = room.seats[idx];
        seat.kind = 'human';
        seat.sid = pid;
        seat.connected = false;
        seat.disconnectAt = null;
        seat.token = randomHex(8);
        // Name/profile from the social directory when the player
        // has one; otherwise the name stays '' and the join fills it.
        if (core && typeof core.person === 'function') {
          try {
            const p = core.person(pid);
            if (p) {
              if (p.name) seat.name = cleanName(p.name);
              seat.avatar = cleanAvatar(p.avatar);
              seat.country = cleanCountry(p.country);
              seat.photo = seat.avatar === 'google' ? cleanPhoto(p.photo) : null;
            }
          } catch { /* directory is best-effort */ }
        }
      });
      this._persistRoom(room); // durable before the core can hand the code out
      this._syncBusyFor(room);
      return { code: room.code };
    } catch { return null; }
  }

  // A vs room starts itself the moment all four reserved seats
  // are connected — checked after every join/reconnect.
  _maybeStartVs(room) {
    if (!room || !room.vs || room.phase !== 'lobby') return;
    if (room.seats.every((s) => s.kind === 'human' && s.connected)) this._startMatch(room);
  }

  // ------------------------------------------------ rematch (feature 4)
  _rematchHumans(room) {
    const out = [];
    room.seats.forEach((s, i) => { if (s.kind === 'human' && s.sid) out.push({ sid: s.sid, seat: i }); });
    return out;
  }
  // Cancel a live offer: drop it, disarm its alarm timer, and
  // tell every seat + spectator exactly once. Callers push the
  // fresh state (every cancel site already broadcasts).
  _cancelRematch(room, reason) {
    if (!room || !room.rematch) return false;
    room.rematch = null;
    this._cancelTimers(room.code, 'rematch');
    this._broadcastEvent(room, { type: 'rematch-cancelled', reason });
    return true;
  }
  _expireRematchIfNeeded(room) {
    if (room && room.rematch && Date.now() >= room.rematch.expires) {
      this._cancelRematch(room, 'expired');
      this._broadcastState(room);
      return true;
    }
    return false;
  }

  // --------------------------------- stats + vs result (features 5 + 11)
  // Called ONCE per finished match from the matchFinished event
  // (room.statsRecorded is the guard; _startMatch clears it).
  // Entries: one per human seat — won = the seat's team is the
  // match winner (game.js: winner is the WINNING team index,
  // the team that did NOT reach 210; team of a seat = seat % 2).
  // For a vs room the winning team's club also scores the vs
  // result (team 0 = club A, team 1 = club B). The core methods
  // are called defensively (they land in a parallel workstream);
  // on the DO the core may need its lazy async build, so the call
  // is fire-and-forget.
  _recordMatchStats(room) {
    if (room.statsRecorded) return;
    room.statsRecorded = true;
    const m = room.match;
    if (!m || !m.finished || (m.winner !== 0 && m.winner !== 1)) return;
    const entries = [];
    room.seats.forEach((s, i) => {
      if (s.kind === 'human' && s.sid) entries.push({ id: s.sid, won: (i % 2) === m.winner });
    });
    const apply = (core) => {
      if (!core) return;
      try {
        if (entries.length && typeof core.recordMatchEnd === 'function') {
          const r = core.recordMatchEnd(entries);
          if (r && typeof r.catch === 'function') r.catch(() => {});
        }
      } catch { /* social never breaks the game */ }
      try {
        if (room.vs && typeof core.recordVsResult === 'function') {
          const winnerCid = m.winner === 0 ? room.vs.a : room.vs.b;
          const r = core.recordVsResult(room.vs.a, room.vs.b, winnerCid);
          if (r && typeof r.catch === 'function') r.catch(() => {});
        }
      } catch { /* social never breaks the game */ }
      // up47: settle the match's stake escrow from the SERVER's
      // own result. The core's escrow record is the idempotency
      // key — this can never pay twice.
      try {
        if (room.matchId && typeof core.walletSettle === 'function') {
          core.walletSettle(room.matchId, m.winner);
        }
      } catch { /* social never breaks the game */ }
    };
    if (this.social) apply(this.social);
    else this._ensureSocial().then(apply).catch(() => {});
  }

  _attachment(ws) {
    try { return ws.deserializeAttachment(); } catch { return null; }
  }
  _saveAttachment(ws, att) {
    try { ws.serializeAttachment(att); } catch { /* ignore */ }
  }

  // ------------------------------------------------------ ws handlers
  async webSocketMessage(ws, message) {
    let msg;
    try { msg = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); }
    catch { return; }
    const att = this._attachment(ws) || { code: null, seat: -1, token: null, user: null };
    if (att.social) {
      try { await this._socialMessage(ws, att, msg); } catch { /* social errors never touch the game */ }
      return;
    }
    try { await this._handleMessage(ws, att, msg); }
    catch { sendError(ws, 'خطای سرور', 'serverError'); }
    await this._persist();
  }

  async webSocketClose(ws) {
    const att = this._attachment(ws);
    if (att && att.social) { await this._socialDisconnect(ws); return; }
    this._onDisconnect(ws);
    // up92: if that was his last socket of either kind, he is
    // offline now — tell his friends (see _liveCountAll).
    if (att && att.user && att.user.sub) {
      const sid = 'g:' + String(att.user.sub);
      const core = this.social || await this._ensureSocial().catch(() => null);
      if (core) core.socketClosed(sid, this._liveCountAll(sid, ws));
    }
    await this._persist();
  }

  async webSocketError(ws) {
    const att = this._attachment(ws);
    if (att && att.social) { await this._socialDisconnect(ws); return; }
    this._onDisconnect(ws);
    // up92: if that was his last socket of either kind, he is
    // offline now — tell his friends (see _liveCountAll).
    if (att && att.user && att.user.sub) {
      const sid = 'g:' + String(att.user.sub);
      const core = this.social || await this._ensureSocial().catch(() => null);
      if (core) core.socketClosed(sid, this._liveCountAll(sid, ws));
    }
    await this._persist();
  }

  _onDisconnect(ws) {
    const att = this._attachment(ws);
    if (!att) return;
    // Clubs v8: a spectator holds no seat — just leave the watch list.
    if (att.spectator) {
      const sroom = this.rooms.get(att.code);
      if (sroom && sroom.spectators) sroom.spectators.delete(ws);
      return;
    }
    if (!att.code) return;
    const room = this.rooms.get(att.code);
    if (!room) return;
    const seat = room.seats[att.seat];
    if (!seat || seat.ws !== ws) return;
    seat.ws = null;
    seat.connected = false;
    seat.disconnectAt = Date.now();
    // F35: if that was the last connected human, the match
    // freezes here (the sweep backstops any path that misses it).
    this._maybeFreeze(room);
    if (seat.voiceMic) {
      seat.voiceMic = false;
      this._broadcastEvent(room, { type: 'voice', seat: att.seat, mic: false, speaker: seat.voiceSpeaker !== false, on: false });
    }
    this._broadcastState(room);
    // up44: re-arm the turn — if the drop is the player to move,
    // his cover clock starts from the drop (coverDelayMs), not
    // from whenever his turn began. _pumpTurn defers to a freeze.
    this._pumpTurn(room);
  }

  // ------------------------------------------------------------ rooms
  _newCode() {
    let code;
    do {
      code = Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    } while (this.rooms.has(code));
    return code;
  }

  _createRoom() {
    const room = {
      code: this._newCode(),
      seats: [emptySeat(), emptySeat(), emptySeat(), emptySeat()],
      phase: 'lobby', // lobby | playing | roundEnd | matchEnd
      match: null,
      trickHold: null, // { plays: [{seat, card}...], winnerSeat } while a finished trick is displayed
      club: null, // clubs v8: {cid, name} when a club manager created this room as a club game
      felt: 11, // the creator's table felt (1..11) — set from the create frame, fixed for the room's life
      back: 1, // the creator's card back (1..6) — set from the create frame, fixed for the room's life
      tier: 0, // up47: the creator's stake tier (0/100/500/1000/5000) — set from the create frame, fixed for the room's life
      matchId: null, // up47: the live match's wallet-escrow id (set by _startMatch)
      matchSeq: 0, // up47: per-room match counter (a rematch is a NEW match with a NEW escrow)
      staked: false, // up47: the live match's stakes were actually escrowed
      vs: null, // club-vs-club stamp {a, b} (cids) — only the social core's vsStartMatch hook sets it
      vsNames: null, // {a, b} display names for the vs stamp
      rematch: null, // runtime-only rematch offer {bySid, bySeat, expires, accepts:Set<sid>}
      frozen: false, // F35: true while every human is unintentionally gone (timers disarmed)
      frozenAt: null, // F35: when the freeze began (24 h dissolve clock)
      statsRecorded: false, // match-end stats guard: set when recorded, cleared when a new match starts
      spectators: new Set(), // clubs v8: receive-only sockets watching the public state
    };
    room.emit = (evt) => this._onMatchEvent(room, evt);
    this.rooms.set(room.code, room);
    this._ensureSweep();
    return room;
  }

  // ------------------------------------------------------------ F35 freeze / resume
  // An UNINTENTIONALLY interrupted match (every human's socket
  // died without a leave frame) FREEZES instead of playing out
  // under bots: timers disarm, seats stay reserved, and the home
  // Continue entry reattaches a returning player, which unfreezes
  // play. An explicit leave is untouched — it frees the seat at
  // once and bots play on, exactly as before. Club games and
  // club-vs rooms are team events and never freeze. A frozen
  // match dissolves after frozenMaxMs (24 h) with no stats — and
  // a player holds at most ONE frozen match: seating himself
  // into a different room dissolves the frozen one (see
  // _dissolveFrozenFor at the create/join funnels).
  _freezable(room) {
    return !!room && room.phase !== 'lobby' && room.phase !== 'matchEnd' && !room.club && !room.vs;
  }
  _maybeFreeze(room) {
    if (!this._freezable(room) || room.frozen) return false;
    if (room.seats.some((s) => s.kind === 'human' && s.connected)) return false;
    if (!room.seats.some((s) => s.kind === 'human')) return false;
    room.frozen = true;
    room.frozenAt = Date.now();
    this._cancelTimers(room.code, 'turn');
    this._cancelTimers(room.code, 'trick');
    this._cancelTimers(room.code, 'round');
    return true;
  }
  _maybeUnfreeze(room) {
    if (!room || !room.frozen) return;
    room.frozen = false;
    room.frozenAt = null;
    this._broadcastState(room);
    if (room.phase === 'roundEnd') {
      this._cancelTimers(room.code, 'round');
      this._schedule('round', ROUND_PAUSE_MS, { code: room.code });
    } else if (room.trickHold) {
      // Froze mid trick-hold: its timer was cancelled too, and
      // _pumpTurn defers to it — re-arm it or the match stalls.
      this._cancelTimers(room.code, 'trick');
      this._schedule('trick', TRICK_PAUSE_MS, { code: room.code });
    } else {
      this._pumpTurn(room);
    }
  }
  // ---------------------------------------------------------- up47 wallet
  // The DO never touches a balance: it announces lifecycle
  // moments to the social core's wallet (escrow at match start,
  // settle at match end, forfeit on an explicit leave, refund
  // when a staked match dies without a result). The core is
  // lazily built, so the call rides the same sync-if-present /
  // ensure-then pattern as _recordMatchStats.
  _walletCall(fn) {
    const apply = (core) => {
      if (!core) return;
      try { fn(core); } catch { /* social never breaks the game */ }
    };
    if (this.social) apply(this.social);
    else this._ensureSocial().then(apply).catch(() => {});
  }
  _refundRoomStake(room) {
    if (!room || !room.matchId) return;
    const matchId = room.matchId;
    this._walletCall((core) => {
      if (typeof core.walletRefund === 'function') core.walletRefund(matchId);
    });
  }
  _escrowRoomStake(room) {
    if (!room || !(room.tier > 0) || !room.matchId) return;
    if (!room.seats.every((s) => s.kind === 'human' && s.sid)) return;
    const stakes = room.seats.map((s, i) => ({ id: s.sid, seat: i }));
    const matchId = room.matchId, tier = room.tier;
    this._walletCall((core) => {
      if (typeof core.walletEscrow !== 'function') return;
      const ok = !!core.walletEscrow(matchId, tier, stakes);
      if (ok && !room.staked) {
        room.staked = true;
        // A cold core resolves after _startMatch's own push —
        // re-push so the table learns the match is staked.
        if (room.phase === 'playing' && this.rooms.get(room.code) === room) this._broadcastState(room);
      }
    });
  }

  _dissolveRoom(room) {
    this._refundRoomStake(room); // up47: a dissolved staked match is void — stakes refund
    this._cancelTimers(room.code);
    this._sendToSpectators(room, { type: 'roomClosed', code: 'roomCancelled' });
    this.rooms.delete(room.code);
    this._pendingDeletes.add(room.code);
    this._syncClubGame(room);
  }
  _dissolveFrozenFor(sid, exceptCode) {
    if (!sid) return;
    for (const room of [...this.rooms.values()]) {
      if (!room.frozen || room.code === exceptCode) continue;
      if (room.seats.some((s) => s.kind === 'human' && s.sid === sid)) {
        const sids = room.seats.filter((s) => s.kind === 'human' && s.sid).map((s) => s.sid);
        this._dissolveRoom(room);
        if (sids.length) this._syncBusyFor(null, sids);
      }
    }
  }

  _hostSeat(room) {
    const i = room.seats.findIndex((s) => s.kind === 'human');
    return i === -1 ? 0 : i;
  }

  // -------------------------------------------------------- state push
  _stateFor(room, seatIdx) {
    const round = room.match ? room.match.round : null;
    const last = room.match && room.match.history.length
      ? room.match.history[room.match.history.length - 1] : null;
    return {
      type: 'state',
      phase: room.phase,
      code: room.code,
      club: room.club ? { cid: room.club.cid, name: room.club.name } : null,
      felt: room.felt || 11,
      back: room.back || 1,
      tier: room.tier || 0, // up47: the room's stake tier (the lobby shows it before the start)
      staked: !!room.staked, // up47: this match's stakes really were escrowed
      vs: room.vs ? {
        a: { cid: room.vs.a, name: (room.vsNames && room.vsNames.a) || room.vs.a },
        b: { cid: room.vs.b, name: (room.vsNames && room.vsNames.b) || room.vs.b },
      } : null,
      mySeat: seatIdx,
      hostSeat: this._hostSeat(room),
      target: G.BANK_LOSE_TARGET,
      seats: room.seats.map((s, i) => ({
        name: s.name, kind: s.kind, connected: s.connected,
        avatar: s.avatar, country: s.country, photo: s.photo, sid: s.sid || null,
        // feat3 (#19): frame + chat style from the social directory
        frame: s.sid && this.social ? (this.social.person(s.sid) || {}).frame || '' : '',
        chatStyle: s.sid && this.social ? (this.social.person(s.sid) || {}).chatStyle || '' : '',
        // The seat's permanent player ID, resolved from the social
        // directory (never client-supplied); null until the player
        // has a directory record (their /social hello creates one).
        uid: s.sid && this.social ? this.social.uidOf(s.sid) : null,
        voice: { mic: !!s.voiceMic, speaker: s.voiceSpeaker !== false },
        cards: round ? round.hands[i].length : 0,
      })),
      hand: round ? round.hands[seatIdx].slice() : [],
      trick: room.trickHold
        ? room.trickHold.plays.map((p) => ({ seat: p.seat, card: p.card }))
        : round ? round.trick.map((p) => ({ seat: p.seat, card: p.card })) : [],
      trickWinner: room.trickHold ? room.trickHold.winnerSeat : null,
      turn: round && !round.finished ? round.turn : null,
      legal: round ? round.legalMovesFor(seatIdx) : [],
      bankedTawan: room.match ? room.match.bankedTawan.slice() : [0, 0],
      roundTawan: round
        ? [G.tawanOf(round.captured[0]), G.tawanOf(round.captured[1])] : [0, 0],
      takanCount: round ? round.takanCount.slice() : [0, 0],
      pendingTakan: room.match ? room.match.pendingTakan.slice() : [0, 0],
      piles: round ? round.wonTricks.slice() : [0, 0, 0, 0],
      canArm13: round && !room.trickHold ? round.canArm13(seatIdx) : false,
      armed13: round ? !!round.armed13 : false,
      roundNo: room.match ? room.match.roundNo : 0,
      roundResult: (room.phase === 'roundEnd' || room.phase === 'matchEnd') ? last : null,
      matchWinner: room.match && room.match.finished ? room.match.winner : null,
      matchLoser: room.match && room.match.finished ? room.match.loser : null,
      rematch: room.rematch ? {
        bySeat: room.rematch.bySeat,
        expiresIn: Math.max(0, Math.ceil((room.rematch.expires - Date.now()) / 1000)),
        acceptedSeats: room.seats
          .map((s, i) => (s.kind === 'human' && s.sid && room.rematch.accepts.has(s.sid)) ? i : -1)
          .filter((i) => i >= 0),
        totalHumans: room.seats.filter((s) => s.kind === 'human' && s.sid).length,
      } : null,
    };
  }

  // Clubs v8 — the SPECTATOR state: the full public table (seats,
  // badges, trick, won piles, scores, turn) with every hand
  // stripped. Built from a seat's push with the private fields
  // blanked — hand [], legal [], no arm-13, mySeat -1. The
  // roundResult rides along: game.js history carries only round
  // aggregates (tawan/banked counts), never a card in hand.
  _publicStateFor(room) {
    const st = this._stateFor(room, 0);
    st.mySeat = -1;
    st.spectator = true;
    st.hand = [];
    st.legal = [];
    st.canArm13 = false;
    return st;
  }

  _sendToSpectators(room, obj) {
    if (!room.spectators || !room.spectators.size) return;
    for (const sws of [...room.spectators]) {
      try { sws.send(JSON.stringify(obj)); }
      catch { room.spectators.delete(sws); }
    }
  }

  _broadcastState(room) {
    room.seats.forEach((s, i) => {
      if (s.kind === 'human' && s.connected && s.ws) send(s.ws, this._stateFor(room, i));
    });
    this._sendToSpectators(room, this._publicStateFor(room));
    this._syncBusyFor(room);
  }
  _broadcastEvent(room, obj) {
    room.seats.forEach((s) => {
      if (s.kind === 'human' && s.connected && s.ws) send(s.ws, obj);
    });
    // Public table events (takan, declared 13, preset chat, voice
    // flags) are part of what a spectator watches — hands never
    // ride events, so the fan-out is safe as-is.
    this._sendToSpectators(room, obj);
  }

  // ---------------------------------------------------------- game flow
  _onMatchEvent(room, evt) {
    if (evt.type === 'takan') {
      this._broadcastEvent(room, { type: 'takan', seat: evt.seat, team: evt.team, count: evt.count });
    } else if (evt.type === 'declared13') {
      // up46: the declaration RESOLVED at the lead — carry the outcome.
      this._broadcastEvent(room, {
        type: 'declared13', seat: evt.seat, suit: evt.suit,
        card: evt.card, count: evt.count, clean: evt.clean,
      });
    }
    if (evt.type === 'roundFinished') {
      room.phase = 'roundEnd';
      this._cancelTimers(room.code, 'turn');
      this._broadcastState(room);
      this._cancelTimers(room.code, 'round');
      this._schedule('round', ROUND_PAUSE_MS, { code: room.code });
    } else if (evt.type === 'matchFinished') {
      room.phase = 'matchEnd';
      this._cancelTimers(room.code, 'turn');
      this._cancelTimers(room.code, 'round');
      this._recordMatchStats(room); // features 5+11: player stats + vs result, once per match
      this._broadcastState(room);
      this._syncClubGame(room); // clubs v8: the club game ended — the button badge clears
    }
    // cardPlayed / trickWon need no immediate push: state is pushed after
    // every completed play() call in _doPlay().
  }

  _doPlay(room, seat, card) {
    const round = room.match && room.match.round;
    if (!round) return false;
    if (room.trickHold) return false; // finished trick still on display — plays wait for the pause
    const tricksBefore = round.tricksPlayed;
    const trickBefore = round.trick.slice();
    // BOT NO-REPEAT LAW: keep the engine's bot-seat flags current — a
    // seat can convert to a bot mid-match (leave/disconnect takeover).
    round.botSeats = room.seats.map((s) => s.kind === 'bot');
    try {
      round.play(seat, card);
    } catch {
      return false; // illegal — caller decides how to complain
    }
    if (round.tricksPlayed > tricksBefore) {
      // Trick just completed. Rules-wise it is already scored and collected in
      // game.js; presentation-wise we hold all 4 cards on the table for
      // TRICK_PAUSE_MS so everyone can see the last card and who won, and only
      // then show the empty table and arm the winner's lead.
      room.trickHold = {
        plays: trickBefore.concat([{ seat, card }]),
        winnerSeat: round.turn, // play() leaves turn on the trick winner
      };
      this._cancelTimers(room.code, 'turn');
      this._broadcastState(room);
      this._cancelTimers(room.code, 'trick');
      this._schedule('trick', TRICK_PAUSE_MS, { code: room.code });
      return true;
    }
    this._broadcastState(room);
    this._pumpTurn(room);
    return true;
  }

  /**
   * Play a seat by bot logic. `mayDeclare` is true only for real bot seats:
   * a bot declares «13» (up46) ONLY on a provably-clean call that is not
   * worse for its team (see bots.plan13) — it arms the declaration and
   * leads the planned card at once, which resolves it and ends the round.
   * A human seat auto-played by the turn timer plays WITHOUT declaring.
   */
  _botPlay(room, seat, mayDeclare) {
    const round = room.match && room.match.round;
    if (room.frozen) return; // F35: frozen matches never advance (stale-timer guard)
    if (!round || round.finished || round.turn !== seat) return;
    if (room.trickHold) return;
    if (mayDeclare) {
      const plan = plan13(round, seat);
      if (plan) {
        round.arm13(seat);          // arm the «13» declaration…
        this._doPlay(room, seat, plan); // …the lead resolves it — the round ends
        return;
      }
    }
    let card;
    try { card = chooseCard(round, seat); } catch { return; }
    this._doPlay(room, seat, card);
  }

  /** (Re)arm the action for whoever is on turn: bot → quick, human → 30 s. */
  _pumpTurn(room) {
    if (room.frozen) return; // F35: a frozen match never advances
    this._cancelTimers(room.code, 'turn');
    if (room.trickHold) return; // the trick-pause timer re-arms the turn when it fires
    if (room.phase !== 'playing' || !room.match || !room.match.round) return;
    const round = room.match.round;
    if (round.finished) return;
    const seat = round.turn;
    const info = room.seats[seat];
    // up44: a CONNECTED human keeps the full 30 s to think; a seat
    // the server knows is disconnected is covered after the short
    // coverDelayMs instead, so the table barely notices the drop.
    const delay = info.kind === 'bot' ? BOT_DELAY_MS
      : info.connected ? TURN_TIMEOUT_MS : this.coverDelayMs;
    this._schedule('turn', delay, { code: room.code, seat, mayDeclare: info.kind === 'bot' });
  }

  _startMatch(room) {
    this._cancelTimers(room.code, 'trick');
    this._cancelTimers(room.code, 'rematch');
    room.trickHold = null;
    room.rematch = null; // a fresh match (lobby start OR an accepted rematch) spends any offer
    room.statsRecorded = false; // the new match earns its own stats record at its end
    const botDigits = ['1', '2', '3'];
    let botNo = 0;
    room.seats.forEach((s) => {
      if (s.kind === 'empty') {
        s.kind = 'bot';
        s.name = 'ربات ' + (botDigits[botNo] || String(botNo + 1));
        botNo++;
        s.connected = true;
        s.voiceMic = false; // bots never talk and never listen
        s.voiceSpeaker = false;
      }
    });
    // up47: a fresh match id per match (a rematch escrows anew).
    // Escrow happens ONLY when the tier is real AND all four
    // seats stayed human — a bot match never touches a wallet.
    // The core judges affordability across the whole table:
    // anyone short → the match runs free and NO wallet moves.
    room.matchSeq = (room.matchSeq || 0) + 1;
    room.matchId = room.code + ':' + room.matchSeq + ':' + Date.now().toString(36);
    room.staked = false;
    this._escrowRoomStake(room);
    room.match = new G.Match(room.emit);
    room.match.botSeats = room.seats.map((s) => s.kind === 'bot');
    room.phase = 'playing';
    room.match.startRound();
    this._broadcastState(room);
    this._pumpTurn(room);
  }

  // ------------------------------------------------------- seat lifecycle
  _attachPlayer(ws, att, room, seatIdx, name, prof) {
    const seat = room.seats[seatIdx];
    const prevSid = seat.sid; // feat4: a NEW identity here = a fresh entrance (a reconnect keeps its sid)
    seat.kind = 'human';
    seat.name = name;
    seat.avatar = cleanAvatar(prof && prof.avatar);
    seat.country = cleanCountry(prof && prof.country);
    seat.photo = seat.avatar === 'google' ? cleanPhoto(prof && prof.photo) : null;
    // Social identity for the lobby player menu: a signed-in
    // account WINS — the Worker verified the session cookie and
    // forwarded the user to this DO as the x-tore-user header (the
    // exact handoff /social uses), and fetch() stored it in this
    // socket's attachment. Otherwise the persistent player id the
    // client sent, exactly like the Node servers.
    if (att.user && att.user.sub) seat.sid = 'g:' + String(att.user.sub);
    else { const pid0 = cleanPid(prof && prof.pid); seat.sid = pid0 ? 'p:' + pid0 : null; }
    seat.token = randomHex(8);
    seat.ws = ws;
    seat.connected = true;
    seat.disconnectAt = null;
    att.code = room.code;
    att.seat = seatIdx;
    att.token = seat.token;
    this._saveAttachment(ws, att);
    if (seat.sid && prevSid !== seat.sid) this._broadcastEvent(room, { type: 'entered', seat: seatIdx, name: seat.name, avatar: seat.avatar, photo: seat.photo, country: seat.country }); // feat4: dramatic entrance
    this._maybeUnfreeze(room); // F35: a live seat wakes the match
    // The caller sends the room reply AFTER persisting the room
    // (_sendRoomReply) — a code is never announced before it is
    // durable, so a shared code can never point at a memory-only room.
  }

  // The identity a join carries: the signed-in account ('g:<sub>',
  // from the Worker-verified attachment) wins; otherwise the
  // persistent player id the client sent ('p:<pid>') — the same two
  // identities the seats store as `sid` (see _attachPlayer).
  _joinSid(att, msg) {
    if (att.user && att.user.sub) return 'g:' + String(att.user.sub);
    const pid0 = cleanPid(msg && msg.pid);
    return pid0 ? 'p:' + pid0 : null;
  }

  // Reattach an EXISTING seat to a (possibly new) socket — the
  // 'reconnect' case's semantics, reached from 'join' when the
  // joiner's identity already holds a seat in the room (duplicate-
  // seat fix, 2026-11-09): the seat, its hand and its TOKEN are
  // kept; only the connection and the profile fields refresh.
  // Synchronous on purpose: the caller runs it in the same tick as
  // the identity check, so no second join can slip between them.
  _reattachSeat(ws, att, room, seatIdx, msg) {
    const seat = room.seats[seatIdx];
    if (seat.ws && seat.ws !== ws) { try { seat.ws.close(1012, 'replaced'); } catch { /* ignore */ } }
    if (msg && String(msg.name || '').trim()) seat.name = cleanName(msg.name);
    const av = cleanAvatar(msg.avatar); if (av) seat.avatar = av;
    const co = cleanCountry(msg.country); if (co) seat.country = co;
    if (att.user && att.user.sub) seat.sid = 'g:' + String(att.user.sub);
    else { const pid = cleanPid(msg.pid); if (pid) seat.sid = 'p:' + pid; }
    if (seat.avatar === 'google') {
      const ph = cleanPhoto(msg.photo); if (ph) seat.photo = ph;
    } else {
      seat.photo = null; // the photo belongs to the 'google' avatar only
    }
    seat.ws = ws;
    seat.connected = true;
    seat.disconnectAt = null;
    att.code = room.code;
    att.seat = seatIdx;
    att.token = seat.token;
    this._saveAttachment(ws, att);
    this._maybeUnfreeze(room); // F35: reattaching resumes a frozen match
    this._pumpTurn(room); // up44: a reclaimed seat gets its full turn clock back
  }

  _sendRoomReply(ws, room, seatIdx) {
    const seat = room.seats[seatIdx];
    send(ws, {
      type: 'room', code: room.code, seat: seatIdx, token: seat.token,
      isHost: seatIdx === this._hostSeat(room),
    });
  }

  async _handleMessage(ws, att, msg) {
    // Auth gate: with AUTH on, room actions need the signed-in user the
    // Worker verified from the session cookie (carried in the attachment).
    const needsAuth = msg.type === 'create' || msg.type === 'join' || msg.type === 'reconnect' || msg.type === 'spectate';
    if (this.authEnabled && needsAuth && !att.user) {
      return sendError(ws, 'اول با گوگل یا فیسبوک وارد شو', 'signInFirst');
    }
    // up112: a player banned from the admin panel cannot create,
    // join, reconnect to or spectate a game.
    if (needsAuth && att.user && att.user.sub) {
      const core = await this._ensureSocial();
      if (core.isBanned('g:' + String(att.user.sub))) {
        return sendError(ws, 'حساب تو توسط مدیریت بسته شده است', 'banned');
      }
    }
    // Clubs v8: a SPECTATOR attachment is receive-only. It may
    // leave; every other frame (play, chat, rtc, start, …) is
    // dropped here so a spectator can never act on the room.
    if (att.spectator) {
      if (msg.type === 'leave') {
        const room = this.rooms.get(att.code);
        if (room && room.spectators) room.spectators.delete(ws);
        att.spectator = false;
        att.code = null;
        this._saveAttachment(ws, att);
        try { ws.close(1000, 'spectator left'); } catch { /* ignore */ }
      }
      return;
    }
    switch (msg.type) {
      case 'ping': {
        // up44 heartbeat: the client's watchdog stamps every
        // inbound frame; the pong is how it tells a live path
        // from a dead one.
        send(ws, { type: 'pong' });
        break;
      }
      case 'create': {
        // F35: one frozen match per player — a fresh create
        // dissolves his frozen match (never the one being made).
        this._dissolveFrozenFor(this._joinSid(att, msg), null);
        const room = this._createRoom();
        room.felt = cleanFelt(msg.felt); // creator's felt, validated; fixed at creation, persisted below
        room.back = cleanBack(msg.back); // creator's card back, validated the same way
        room.tier = cleanTier(msg.tier); // up47: creator's stake tier, validated the same way
        // up47: a LOCKED cosmetic never reaches a table — when
        // the creator HAS a wallet record and does not own the
        // felt / back he named, the room falls back to the free
        // defaults (felt 11 / back 1). Judged on the SEAT identity
        // _attachPlayer is about to store (the signed-in account
        // wins over the client pid, exactly as there).
        if (room.felt !== 11 || room.back !== 1) {
          const csid = att.user && att.user.sub ? 'g:' + String(att.user.sub) : this._joinSid(att, msg);
          if (csid) {
            const core = await this._ensureSocial();
            try {
              if (core && typeof core.walletView === 'function' && core.walletView(csid) &&
                  typeof core.ownsCosmetic === 'function') {
                if (!core.ownsCosmetic(csid, room.felt === 'ev1' ? 'felt-ev1' : 'felt' + room.felt)) room.felt = 11;
                if (!core.ownsCosmetic(csid, 'back' + room.back)) room.back = 1;
              }
            } catch { /* social never breaks the game */ }
          }
        }
        this._attachPlayer(ws, att, room, 0, displayName(msg, att.user), msg);
        // Clubs v8: a club stamp is granted ONLY by the social
        // core, which verifies the creator is a manager of that
        // club — a forged club id in the create frame earns
        // nothing. Set before the persist so the stamp is durable.
        if (msg.club) {
          const core = await this._ensureSocial();
          const cg = core.clubGameClub(room.seats[0].sid, msg.club);
          if (cg) room.club = cg;
        }
        await this._persistRoom(room); // durable before the code is announced
        this._sendRoomReply(ws, room, 0);
        this._broadcastState(room);
        this._syncClubGame(room);
        break;
      }
      case 'spectate': {
        // Clubs v8 — spectating is a CLUB feature: the room must
        // be a club game and the watcher a member of that club
        // (the core verifies from social state). Spectators hold
        // no seat, never count as busy, are capped per room, and
        // only ever receive the public state (_publicStateFor).
        // Friend spectate (feature 3): a watcher the core vouches
        // for — canWatch(watcher, the room's seated human ids),
        // i.e. a friend of a seated player — is ALSO admitted,
        // club room or not. canWatch lands in a parallel
        // workstream: absent = false, called defensively.
        const code = String(msg.code || '').toUpperCase().trim();
        let room = this.rooms.get(code);
        if (!room) room = await this._loadRoom(code); // read-repair from storage
        if (!room) return sendError(ws, 'اتاق پیدا نشد — کد را بررسی کن', 'roomNotFound');
        room = this.rooms.get(code) || room;
        const core = await this._ensureSocial();
        const sid = this._joinSid(att, msg);
        let admitted = !!(room.club && sid && core.clubMembership(sid, room.club.cid));
        if (!admitted && sid && typeof core.canWatch === 'function') {
          const humanSeatSids = room.seats.filter((s) => s.kind === 'human' && s.sid).map((s) => s.sid);
          try { admitted = !!core.canWatch(sid, humanSeatSids); } catch { admitted = false; }
        }
        if (!admitted) {
          return sendError(ws, 'تماشای این بازی فقط برای اعضای کلب است', 'spectateDenied');
        }
        if (!room.spectators) room.spectators = new Set();
        if (!room.spectators.has(ws) && room.spectators.size >= SPECTATOR_CAP) {
          return sendError(ws, 'تعداد تماشاچیان پر است', 'spectatorFull');
        }
        room.spectators.add(ws);
        att.spectator = true;
        att.code = room.code;
        att.seat = -1;
        this._saveAttachment(ws, att);
        send(ws, { type: 'spectating', code: room.code });
        send(ws, this._publicStateFor(room));
        break;
      }
      case 'join': {
        const code = String(msg.code || '').toUpperCase().trim();
        let room = this.rooms.get(code);
        if (!room) room = await this._loadRoom(code); // read-repair from storage
        if (!room) return sendError(ws, 'اتاق پیدا نشد — کد را بررسی کن', 'roomNotFound');
        // Duplicate-seat fix (2026-11-09): one identity holds AT
        // MOST one seat per room. If this join's identity is already
        // seated here — any phase, lobby or mid-match — the join
        // REATTACHES to that seat instead of taking a new one,
        // however often it is repeated and from whichever socket it
        // arrives. (The client's join flow opens a fresh socket per
        // call, so every repeated tap / invite re-accept used to
        // mint another seat.) Everything from the canonical
        // re-resolve below to the seat mutation is SYNCHRONOUS, so
        // a concurrent join for the same identity cannot slip
        // between the check and the attach.
        room = this.rooms.get(code) || room;
        const sid = this._joinSid(att, msg);
        const mine = sid ? room.seats.findIndex((s) => s.kind === 'human' && s.sid === sid) : -1;
        if (mine !== -1) {
          this._reattachSeat(ws, att, room, mine, msg);
          await this._persistRoom(room);
          this._sendRoomReply(ws, room, mine);
          this._broadcastState(room);
          this._maybeStartVs(room); // a vs room starts when its 4th reserved seat connects
          if (room.phase === 'playing') this._pumpTurn(room);
          break;
        }
        // Club-vs-club rooms seat ONLY their four reserved
        // players — anyone else is refused outright.
        if (room.vs) return sendError(ws, 'این بازی فقط برای بازیکنان دو کلب است', 'vsOnly');
        if (room.phase !== 'lobby') return sendError(ws, 'بازی این اتاق شروع شده است', 'gameStarted');
        const idx = room.seats.findIndex((s) => s.kind === 'empty');
        if (idx === -1) return sendError(ws, 'اتاق پر است', 'roomFull');
        // F35: taking a seat in a DIFFERENT room dissolves his
        // frozen match (joining the frozen room itself reattaches
        // above and never reaches here).
        this._dissolveFrozenFor(sid, room.code);
        this._attachPlayer(ws, att, room, idx, displayName(msg, att.user), msg);
        await this._persistRoom(room);
        this._sendRoomReply(ws, room, idx);
        this._broadcastState(room);
        break;
      }
      case 'reconnect': {
        const code = String(msg.code || '').toUpperCase().trim();
        let room = this.rooms.get(code);
        if (!room) room = await this._loadRoom(code); // read-repair from storage
        if (!room) return sendError(ws, 'نشست منقضی شده است — اتاق تازه بساز', 'sessionExpired');
        const idx = room.seats.findIndex((s) => s.kind === 'human' && s.token === msg.token);
        if (idx === -1) return sendError(ws, 'نشست منقضی شده است — اتاق تازه بساز', 'sessionExpired');
        const seat = room.seats[idx];
        if (seat.ws && seat.ws !== ws) { try { seat.ws.close(1012, 'replaced'); } catch { /* ignore */ } }
        // A reconnect may carry the player's current profile — refresh it.
        const av = cleanAvatar(msg.avatar); if (av) seat.avatar = av;
        const co = cleanCountry(msg.country); if (co) seat.country = co;
        if (att.user && att.user.sub) seat.sid = 'g:' + String(att.user.sub);
        else { const pid = cleanPid(msg.pid); if (pid) seat.sid = 'p:' + pid; }
        if (seat.avatar === 'google') {
          const ph = cleanPhoto(msg.photo); if (ph) seat.photo = ph;
        } else {
          seat.photo = null; // the photo belongs to the 'google' avatar only
        }
        seat.ws = ws;
        seat.connected = true;
        seat.disconnectAt = null;
        att.code = room.code;
        att.seat = idx;
        att.token = seat.token;
        this._saveAttachment(ws, att);
        await this._persistRoom(room);
        this._sendRoomReply(ws, room, idx);
        this._broadcastState(room);
        this._maybeStartVs(room); // a token reconnect can be a vs room's 4th connection
        // F35: the Continue flow lands here — a frozen match
        // resumes (this also re-arms the turn, below).
        this._maybeUnfreeze(room);
        // A read-repaired in-match room may have lost its turn timer
        // with the in-memory state — re-arm it (cancels any duplicate).
        if (room.phase === 'playing') this._pumpTurn(room);
        break;
      }
      case 'start': {
        const room = this.rooms.get(att.code);
        if (!room || room.phase !== 'lobby') return;
        if (att.seat !== this._hostSeat(room)) return sendError(ws, 'فقط میزبان می‌تواند بازی را شروع کند', 'hostOnly');
        // A vs room starts ONLY when all four reserved seats are
        // connected (it auto-starts then — see _maybeStartVs).
        if (room.vs && !room.seats.every((s) => s.kind === 'human' && s.connected)) return;
        this._startMatch(room);
        this._syncClubGame(room); // clubs v8: the club game is now in progress
        break;
      }
      case 'seatswap': {
        // up52: the HOST arranges the teams in the lobby — twin of
        // the Node host's seat swap (see server.js 'seatswap' for
        // the full rationale). The two seat RECORDS trade places
        // whole (identity + live connection ride together); the
        // fix-up here is each moved socket's ATTACHMENT seat,
        // re-pointed at its new index and saved. Same gates, all
        // silent: lobby phase, not a club-vs room (reserved
        // seats), sender is the host (the _hostSeat test 'start'
        // uses), a != b, indices in 0..3, at least one seat
        // non-empty. The room snapshot serializes seats by value
        // and webSocketMessage's trailing _persist() stores the
        // new order, so a hibernated room revives swapped.
        const room = this.rooms.get(att.code);
        if (!room || room.phase !== 'lobby' || room.vs) return;
        if (att.seat !== this._hostSeat(room)) return;
        const a = msg.a, b = msg.b;
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || a > 3 || b < 0 || b > 3 || a === b) return;
        const sa = room.seats[a], sb = room.seats[b];
        if (sa.kind === 'empty' && sb.kind === 'empty') return;
        room.seats[a] = sb;
        room.seats[b] = sa;
        for (const [rec, idx] of [[sa, b], [sb, a]]) {
          if (rec.ws) {
            const ra = this._attachment(rec.ws);
            if (ra) { ra.seat = idx; this._saveAttachment(rec.ws, ra); }
          }
        }
        this._broadcastState(room);
        break;
      }
      case 'leave': {
        // Leaving the WAITING room (the match has not started): a
        // guest's seat is freed at once; the HOST leaving cancels the
        // room for everyone — the remaining players get a coded
        // roomClosed notice and their clients return to the main menu.
        // Leaving MID-MATCH (playing / roundEnd / matchEnd): the seat
        // is handed to a bot at once — the same conversion the
        // disconnect grace expiry performs (kind bot, profile cleared,
        // voice off, bot name) — and the match plays on for the others.
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human') return;
        if (room.rematch) this._cancelRematch(room, 'left'); // a human leaving kills a live offer
        const leavingSid = seat.sid || null;
        const roomSids = room.seats.map((s) => s.sid).filter(Boolean);
        if (room.phase === 'lobby') {
          if (att.seat === this._hostSeat(room)) {
            room.seats.forEach((s, i) => {
              if (i !== att.seat && s.kind === 'human' && s.connected && s.ws) {
                send(s.ws, { type: 'roomClosed', code: 'roomCancelled' });
              }
            });
            this._sendToSpectators(room, { type: 'roomClosed', code: 'roomCancelled' });
            this._cancelTimers(room.code);
            this.rooms.delete(room.code);
            this._pendingDeletes.add(room.code);
            this._syncClubGame(room); // clubs v8: the club game dissolved — badge clears
            this._syncBusyFor(null, roomSids);
          } else {
            room.seats[att.seat] = emptySeat();
            this._broadcastState(room);
            if (leavingSid) this._syncBusyFor(null, [leavingSid]);
          }
        } else {
          // up47: an EXPLICIT mid-match leave forfeits the stake
          // — his would-be payout share burns at settlement. (A
          // disconnect never reaches this frame: the up44 cover /
          // freeze path is NOT a forfeit.)
          if (room.matchId && leavingSid) {
            const matchId = room.matchId;
            this._walletCall((core) => {
              if (typeof core.walletForfeit === 'function') core.walletForfeit(matchId, leavingSid);
            });
          }
          const botNo = room.seats.filter((s) => s.kind === 'bot').length;
          seat.kind = 'bot'; // bot takes over the seat and its hand
          seat.name = 'ربات ' + (botNo + 1);
          seat.avatar = null;
          seat.country = '';
          seat.photo = null;
          seat.sid = null;
          seat.voiceMic = false;
          seat.voiceSpeaker = false;
          seat.ws = null;
          seat.connected = true;
          seat.disconnectAt = null;
          this._broadcastState(room);
          if (leavingSid) this._syncBusyFor(null, [leavingSid]);
          this._pumpTurn(room);
        }
        att.code = null;
        att.seat = -1;
        att.token = null;
        this._saveAttachment(ws, att);
        break;
      }
      case 'arm13': {
        // up46: toggle the «13» arm for the pending lead (leader only —
        // the engine enforces turn + empty trick); the declaration
        // resolves when the leader plays his lead card.
        const room = this.rooms.get(att.code);
        if (!room || room.phase !== 'playing') return;
        if (room.trickHold) { send(ws, this._stateFor(room, att.seat)); return; } // trick on display — resync silently
        const round = room.match && room.match.round;
        if (!round) return;
        try {
          round.arm13(att.seat);
          this._broadcastState(room);
        } catch {
          sendError(ws, 'الآن نمی‌توانی «13» را فعال کنی', 'cannotArm13');
          send(ws, this._stateFor(room, att.seat));
        }
        break;
      }
      case 'rematch': {
        // Feature 4: a seated human offers a rematch while the
        // match-end screen is up. The initiator auto-accepts; a
        // lone human restarts at once (nobody to wait for).
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human' || !seat.sid) return;
        this._expireRematchIfNeeded(room);
        if (room.phase !== 'matchEnd' || room.rematch) return;
        const humans = this._rematchHumans(room);
        if (!humans.length) return;
        if (humans.length === 1) { this._startMatch(room); break; }
        room.rematch = {
          bySid: seat.sid, bySeat: att.seat,
          expires: Date.now() + REMATCH_OFFER_MS,
          accepts: new Set([seat.sid]),
        };
        this._cancelTimers(room.code, 'rematch');
        this._schedule('rematch', REMATCH_OFFER_MS, { code: room.code });
        this._broadcastState(room);
        break;
      }
      case 'rematch-reply': {
        // Accept joins the offer (the last accept starts the new
        // match in this same room, via the normal _startMatch
        // path — seats/teams/names/felt/back/club/vs all kept,
        // scores reset with the fresh Match). ANY decline cancels.
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human' || !seat.sid) return;
        this._expireRematchIfNeeded(room);
        if (!room.rematch) return;
        if (seat.sid === room.rematch.bySid) return; // the initiator already auto-accepted
        if (!this._rematchHumans(room).some((h) => h.sid === seat.sid)) return;
        if (msg.accept) {
          room.rematch.accepts.add(seat.sid);
          const humans = this._rematchHumans(room);
          if (humans.length && humans.every((h) => room.rematch.accepts.has(h.sid))) {
            this._startMatch(room); // clears the offer + its timer, pushes state, arms the turn
          } else {
            this._broadcastState(room);
          }
        } else {
          this._cancelRematch(room, 'declined');
          this._broadcastState(room);
        }
        break;
      }
      case 'play': {
        const room = this.rooms.get(att.code);
        if (!room || room.phase !== 'playing') return;
        if (room.trickHold) { send(ws, this._stateFor(room, att.seat)); return; } // trick on display — resync silently, no error
        if (!this._doPlay(room, att.seat, String(msg.card || ''))) {
          // Illegal move: explain (Dari text + machine code) and resync.
          const round = room.match.round;
          let why = 'این ورق را نمی‌توانی بازی کنی', whyCode = 'cannotPlay', whyExtra = null;
          if (round && round.turn !== att.seat) { why = 'نوبت تو نیست'; whyCode = 'notYourTurn'; }
          else if (round && !round.hands[att.seat].includes(msg.card)) { why = 'این ورق در دستت نیست'; whyCode = 'cardNotInHand'; }
          else if (round) {
            const suit = round.ledSuit();
            why = 'باید از رنگِ ورقِ اول (' + G.SUIT_NAMES[suit] + ') بیایی';
            whyCode = 'mustFollowSuit'; whyExtra = { suit };
          }
          sendError(ws, why, whyCode, whyExtra);
          send(ws, this._stateFor(room, att.seat));
        }
        break;
      }
      case 'chat': {
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human') return;
        const c = cleanChat(msg.kind, msg.value);
        if (!c) return; // not on the preset allowlists — drop silently
        const now = Date.now();
        if (seat.lastChatAt && now - seat.lastChatAt < CHAT_MIN_INTERVAL_MS) return; // too fast — drop silently
        seat.lastChatAt = now;
        // feat4: premium pack content relays only for its owner
        const packSku = c.kind === 'emoji' && CHAT_EMOJIS2.includes(c.value) ? 'pack-emoji'
          : c.kind === 'sticker' && CHAT_STICKERS2.includes(c.value) ? 'pack-sticker' : null;
        const ev = { type: 'chat', seat: att.seat, name: seat.name, kind: c.kind, value: c.value, ts: now };
        if (!packSku) this._broadcastEvent(room, ev);
        else this._walletCall((core) => { if (seat.sid && typeof core.ownsCosmetic === 'function' && core.ownsCosmetic(seat.sid, packSku)) this._broadcastEvent(room, ev); });
        break;
      }
      case 'voice': {
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human') return;
        // Mic and speaker are independent flags; they ride together
        // in one message. A legacy client sends only `on` (= mic) —
        // its speaker flag is then left as-is.
        const mic = msg.mic !== undefined ? !!msg.mic : !!msg.on;
        const speaker = msg.speaker !== undefined ? !!msg.speaker : seat.voiceSpeaker !== false;
        if (seat.voiceMic === mic && (seat.voiceSpeaker !== false) === speaker) return;
        seat.voiceMic = mic;
        seat.voiceSpeaker = speaker;
        this._broadcastEvent(room, { type: 'voice', seat: att.seat, mic, speaker, on: mic });
        break;
      }
      case 'rtc': {
        // WebRTC signaling: relay `data` to exactly one other human
        // seat in the same room; the audio itself is peer-to-peer.
        const room = this.rooms.get(att.code);
        if (!room) return;
        const seat = room.seats[att.seat];
        if (!seat || seat.kind !== 'human') return;
        const to = msg.to;
        if (!Number.isInteger(to) || to < 0 || to > 3 || to === att.seat) return;
        const target = room.seats[to];
        if (!target || target.kind !== 'human' || !target.connected || !target.ws) return;
        let raw;
        try { raw = JSON.stringify(msg.data); } catch { return; }
        if (raw === undefined || raw.length > RTC_MAX_BYTES) return;
        send(target.ws, { type: 'rtc', from: att.seat, data: msg.data });
        break;
      }
    }
  }
}
