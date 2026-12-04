'use strict';
/**
 * TORE (توره) — shared rules engine.
 * Used by BOTH server.js (authoritative) and sim.js (acceptance tests).
 * Spec: TORE-PROMPT.md — do not substitute rules from other games.
 */

// ---- Spec constants (DEFAULTs live here, change in one line) ----
const BANK_LOSE_TARGET = 210;  // a team whose BANKED tawan (جمع‌شده) reaches this LOSES the match — there are no match points
const TAKAN_CLAIM_AMOUNT = 30; // تکان معلق: one takan claim moves exactly this much BANKED tawan
const TAKAN_CLAIM_MIN_BANK = 30; // a pending claim executes only while the VICTIM's banked tawan (جمع‌شده) is at least this
const PLAYERS = 4;
const CARDS_PER_PLAYER = 13;

const SUITS = ['H', 'D', 'C', 'S']; // ♥ لال · ♦ خشت · ♣ پشه · ♠ قره
const RANK_CHARS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const RANK_VALUE = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 };

// Kandahari names (for UI / logs)
const SUIT_NAMES = { H: 'لال', D: 'خشت', C: 'پشه', S: 'قره' };
const RANK_NAMES = { A: 'آس', K: 'شاه', Q: 'ماتکه', J: 'غلام', T: '10', '9': '9', '8': '8', '7': '7', '6': '6', '5': '5', '4': '4', '3': '3', '2': '2' };

const suitOf = (card) => card[card.length - 1];
const rankOf = (card) => RANK_VALUE[card.slice(0, -1)];
const teamOf = (seat) => seat % 2; // seats 0&2 = team 0, seats 1&3 = team 1
const partnerOf = (seat) => (seat + 2) % 4;

function cardName(card) {
  return RANK_NAMES[card.slice(0, -1)] + ' ' + SUIT_NAMES[suitOf(card)];
}

/** Scoring value (تاوان) of a single card — exactly per spec. */
function cardPoints(card) {
  if (suitOf(card) === 'H') return 1;   // every لال (hearts) card = 1
  if (card === 'JC') return 5;          // غلام پشه — Jack of clubs
  if (card === 'QS') return 9;          // ماتکه کالا — Queen of spades
  if (card === 'TD') return 3;          // ده خشت — 10 of diamonds
  return 0;
}

function makeDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANK_CHARS) deck.push(r + s);
  return deck;
}

// The whole deck's tawan MUST total 30 — asserted here and in sim.js.
const TOTAL_TAWAN = makeDeck().reduce((sum, c) => sum + cardPoints(c), 0);
if (TOTAL_TAWAN !== 30) throw new Error('Scoring table broken: deck tawan = ' + TOTAL_TAWAN);

function shuffle(deck, rng = Math.random) {
  const a = deck.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Deal a shuffled deck into 4 hands of 13. Returns hands[seat] = [cards]. */
function deal(rng = Math.random) {
  const deck = shuffle(makeDeck(), rng);
  const hands = [[], [], [], []];
  deck.forEach((card, i) => hands[i % 4].push(card));
  return hands;
}

/** Cards in `hand` that may legally be played given the led suit (null = leading). */
function legalPlays(hand, ledSuit) {
  if (!ledSuit) return hand.slice();
  const follow = hand.filter((c) => suitOf(c) === ledSuit);
  return follow.length ? follow : hand.slice();
}

/** trick = [{seat, card}, ...] in play order. Returns winning seat. No trump. */
function trickWinnerSeat(trick) {
  const led = suitOf(trick[0].card);
  let best = trick[0];
  for (const play of trick) {
    if (suitOf(play.card) === led && rankOf(play.card) > rankOf(best.card)) best = play;
  }
  return best.seat;
}

function tawanOf(cards) {
  return cards.reduce((sum, c) => sum + cardPoints(c), 0);
}

/**
 * Round scoring — the Tore rule (تاوان is a PENALTY: FEWER is better).
 * Input: cardTawan = tawan from captured cards ONLY. A takan adds NO
 * round tawan (user's clarified model, 2026-11-06): it only creates a
 * PENDING claim on the other team's BANK, executed by Match (تکان
 * معلق — see Match.onRoundFinished). In a FULL round the two teams'
 * card tawan sums to exactly 30; a round ended early by a «۱۳»
 * declaration (up46) adds the unplayed cards' tawan to the DECLARING
 * team (up142), so every tawan card is accounted for there too (bar
 * the declaration lead itself, which leaves play uncaptured). The FINAL round tawan IS the card tawan —
 * nothing rewrites it (the old >21→30 "bump" is gone; the tens-banding
 * in bankAmount now happens at BANK time, in Match).
 * There are NO match points (removed at the user's explicit order,
 * 2026-11-05): a round only produces the final tawan, which banks in
 * Match (see bankAmount) toward BANK_LOSE_TARGET.
 * Returns { tawan (final) }.
 */
function scoreRound(cardTawan) {
  return { tawan: cardTawan.slice() };
}

/**
 * Banking bands — «بندهای ده‌تایی» (user rule, confirmed 2026-11-06
 * with his correction «از 16 تا 20 → 20؛ اگر 21 شد یعنی 30»): a round's
 * FINAL tawan banks into جمع‌شده only in whole tens —
 *   0–9 → 0 · 10–15 → 10 · 16–20 → 20 · 21–30 → 30 (21 counts as 30).
 * A final can never exceed 30 (the card pool is 30 and a takan adds
 * nothing), so the top band covers everything from 21 up.
 * TIE 15–15 exactly: the team that captured ماتکه کالا (Q♠) banks 20
 * instead of 10 and the other team banks 10 — applied in
 * Match.onRoundFinished, which knows qsTeam.
 */
function bankAmount(finalTawan) {
  if (finalTawan <= 9) return 0;
  if (finalTawan <= 15) return 10;
  if (finalTawan <= 20) return 20;
  return 30;
}

/**
 * Match decision after a round, from the BANKED tawan totals (جمع‌شده).
 * The team whose banked total reaches BANK_LOSE_TARGET LOSES the match.
 * Returns the LOSING team, or null to keep playing: nobody at target
 * yet, or BOTH teams at/above target with EXACTLY equal totals (no
 * loser yet → one more round). If both are at/above target and the
 * totals differ, the HIGHER total loses.
 */
function decideMatchLoser(bankedTawan) {
  const [a, b] = bankedTawan;
  if (a < BANK_LOSE_TARGET && b < BANK_LOSE_TARGET) return null;
  if (a === b) return null; // both across but exactly equal → another round
  return a > b ? 0 : 1;
}

/**
 * One round (13 tricks). Authoritative state machine.
 * emit(evt) receives: cardPlayed, trickWon, takan, declared13, roundFinished.
 */
class Round {
  constructor(firstLeader, emit = () => {}, rng = Math.random) {
    this.hands = deal(rng);
    this.emit = emit;
    this.leader = firstLeader;
    this.turn = firstLeader;
    this.trick = [];                       // [{seat, card}]
    this.captured = [[], []];              // captured cards per team
    this.tricksPlayed = 0;
    this.wonTricks = [0, 0, 0, 0];         // won-trick pile size per seat
    this.takanCount = [0, 0];              // تکان events per team this round
    this.takanBy = [[], []];               // seats that gave each تکان, per team
    this.takanSuits = [[], [], [], []];    // suits each SEAT has takan'd this round (bots.js reads this to steer leads)
    this.botSeats = [false, false, false, false]; // seats held by bots (hosts set this; Match copies its own in startRound) — a BOT seat's takan NEVER creates a claim (BOT NO-TAKAN LAW)
    this.armed13 = false;                  // up46: the leader ARMED «13» for the pending lead (see arm13/play)
    this.thirteen = null;                  // up46: a resolved «13»: { seat, team, suit, card, count } — count = that suit in the other three hands (partner included)
    this.finished = false;
    this.result = null;                    // see finish()
  }

  ledSuit() {
    return this.trick.length ? suitOf(this.trick[0].card) : null;
  }

  /** True if NO other player currently holds `suit` (checked pre-play). */
  othersVoidIn(suit, seat) {
    return [0, 1, 2, 3].every(
      (s) => s === seat || !this.hands[s].some((c) => suitOf(c) === suit)
    );
  }

  /**
   * up46 — the NEW «۱۳» rule (owner-locked 2026-11-12; replaces the
   * old final-trick-only declaration): available on EVERY lead; only
   * the current leader (his turn, trick empty) may arm it. arm13
   * TOGGLES; play() resolves the declaration (see there).
   */
  canArm13(seat) {
    return !this.finished && seat === this.turn && this.trick.length === 0;
  }

  arm13(seat) {
    if (!this.canArm13(seat)) throw new Error('cannot arm 13 now');
    this.armed13 = !this.armed13;
    return this.armed13;
  }

  legalMovesFor(seat) {
    if (this.finished || seat !== this.turn) return [];
    return legalPlays(this.hands[seat], this.ledSuit());
  }

  /** Play a card. Throws Error with a plain message on any illegal move. */
  play(seat, card) {
    if (this.finished) throw new Error('round is finished');
    if (seat !== this.turn) throw new Error('not your turn');
    const hand = this.hands[seat];
    const idx = hand.indexOf(card);
    if (idx === -1) throw new Error('card not in hand');
    if (!legalPlays(hand, this.ledSuit()).includes(card)) {
      throw new Error('must follow suit (' + SUIT_NAMES[this.ledSuit()] + ')');
    }

    // «۱۳» DECLARATION (up46; full text in TORE-PROMPT.md): the leader
    // armed «13» for THIS lead — the round ENDS IMMEDIATELY either
    // way; the lead card forms no trick, captured by nobody. The suit
    // is counted in the OTHER THREE hands (partner included): 0 →
    // CLEAN, nothing created; N > 0 → N pending claims AGAINST the
    // declaring team (Match level, no cancellation). Earlier captured
    // tawan banks normally; the unplayed remainder's TAWAN goes to
    // the DECLARING team (up142 — see finish()).
    if (this.trick.length === 0 && this.armed13) {
      this.armed13 = false;
      const suit = suitOf(card);
      let held = 0;
      for (const s of [0, 1, 2, 3]) {
        if (s === seat) continue;
        for (const c of this.hands[s]) if (suitOf(c) === suit) held++;
      }
      hand.splice(idx, 1); // the card is played — but it forms no trick
      this.thirteen = { seat, team: teamOf(seat), suit, card, count: held };
      this.emit({
        type: 'declared13', seat, suit, card, count: held, clean: held === 0,
      });
      this.finish();
      return;
    }

    // TAKAN (تکان): leading a suit NONE of the other three players currently
    // holds (checked now, before the card leaves the leader's hand). A takan
    // adds NO round tawan — it only counts toward a pending BANK claim at
    // Match level (تکان معلق).
    if (this.trick.length === 0) {
      if (this.othersVoidIn(suitOf(card), seat)) {
        const suit = suitOf(card);
        // Per-seat takan history: every takan lead is remembered
        // per seat+suit (bots.js reads it to steer its leads).
        // BOT NO-TAKAN LAW (owner order 2026-11-23: «بات‌ها باید
        // هیچ وقت تکان نکنن» — supersedes the 2026-11-09 no-repeat
        // law): a BOT seat's takan NEVER counts — first or repeat,
        // every bot takan lead is suppressed silently here (no
        // count, no claim, no event; the card still plays as a
        // normal lead). Human seats are untouched: every human
        // takan counts, exactly as before.
        if (!this.takanSuits) this.takanSuits = [[], [], [], []]; // revived legacy state
        const repeat = this.takanSuits[seat].includes(suit);
        if (!repeat) this.takanSuits[seat].push(suit);
        const suppressed = !!(this.botSeats && this.botSeats[seat]);
        if (!suppressed) {
          const team = teamOf(seat);
          this.takanCount[team]++;
          this.takanBy[team].push(seat);
          this.emit({
            type: 'takan', seat, team, card,
            count: this.takanCount[team],
          });
        }
      }
    }

    hand.splice(idx, 1);
    this.trick.push({ seat, card });
    this.emit({ type: 'cardPlayed', seat, card });

    if (this.trick.length < PLAYERS) {
      this.turn = (seat + 1) % PLAYERS;
      return;
    }
    // Trick complete.
    const winnerSeat = trickWinnerSeat(this.trick);
    const wonCards = this.trick.map((p) => p.card);
    this.captured[teamOf(winnerSeat)].push(...wonCards);
    this.wonTricks[winnerSeat]++;
    this.emit({
      type: 'trickWon', winnerSeat, cards: wonCards,
      tawan: tawanOf(wonCards), trickNo: this.tricksPlayed + 1,
    });
    this.trick = [];
    this.tricksPlayed++;
    this.leader = winnerSeat;
    this.turn = winnerSeat;

    if (this.tricksPlayed === CARDS_PER_PLAYER) this.finish();
  }

  finish() {
    const cardTawan = [tawanOf(this.captured[0]), tawanOf(this.captured[1])];
    let qsTeam = this.captured[0].includes('QS') ? 0 : 1;
    // up142 — LEFTOVER-TAWAN LAW (owner order 2026-12-03): when a «13»
    // ended the round, the tawan still sitting in the UNPLAYED cards
    // (all four hands — the declarer's lead card is already out of his
    // hand and forms no trick, so it is NOT counted) is added to the
    // DECLARING team's card tawan, so a «13» round's cardTawan again
    // accounts for every tawan card except the declaration lead
    // itself (it forms no trick and leaves play uncaptured), and the
    // banding in Match sees the real totals. If Q♠ sits among the leftovers, its tawan landed on the
    // declaring team, so that team counts as the Q♠ team for the
    // 15–15 bank boost.
    let leftoverTawan = 0;
    let leftoverCards = 0;
    if (this.thirteen) {
      const rest = [];
      for (const h of this.hands) rest.push(...h);
      leftoverCards = rest.length;
      leftoverTawan = tawanOf(rest);
      if (leftoverTawan > 0) cardTawan[this.thirteen.team] += leftoverTawan;
      if (rest.includes('QS')) qsTeam = this.thirteen.team;
    }
    const s = scoreRound(cardTawan);
    this.result = {
      cardTawan,                                  // tawan per team: captured cards + (on a «13») the leftover tawan for the declaring team — sums to 30 minus the declaration lead's own tawan
      leftoverTawan,                              // up142: tawan from the unplayed cards given to the declaring team (0 unless a «13» ended the round)
      leftoverCards,                              // up142: how many cards were still unplayed when the round ended (0 in a full round)
      thirteen: this.thirteen ? { ...this.thirteen } : null, // up46: the resolved «13», or null
      takanCount: this.takanCount.slice(),        // تکان count per team this round (claims only — no round tawan)
      takanBy: [this.takanBy[0].slice(), this.takanBy[1].slice()], // seats that gave the takans
      tawan: s.tawan,                             // FINAL round tawan per team (= card tawan; nothing rewrites it)
      qsTeam,                                     // team that captured Q♠ — on an exact 15–15 tie it earns the bank boost (see Match)
    };
    this.finished = true;
    this.emit({ type: 'roundFinished', ...this.result });
  }
}

/**
 * A full match: rounds until one team's BANKED tawan reaches
 * BANK_LOSE_TARGET — that team LOSES and the other team wins. There
 * are no match points; banked tawan (جمع‌شده) decides everything.
 * First leader rotates each round (round index % 4).
 * emit(evt) receives everything Round emits, plus matchFinished
 * ({ winner, loser, bankedTawan }).
 */
class Match {
  constructor(emit = () => {}, rng = Math.random) {
    this.emit = emit;
    this.rng = rng;
    this.bankedTawan = [0, 0];   // match-long tawan bank: each round's final tawan banks by the ten-bands (see bankAmount)
    this.pendingTakan = [0, 0];  // تکان معلق: pending claims per team — each claim takes TAKAN_CLAIM_AMOUNT from the OTHER team's bank once it reaches TAKAN_CLAIM_MIN_BANK
    this.pendingPenalty = [0, 0]; // up143: of pendingTakan[t], how many are «13»-PENALTY stars — those NEVER pay off against takans (pinned up46 rule); the rest are takan stars, which a later opposing takan pays off one-for-one
    this.botSeats = [false, false, false, false]; // seats held by bots — hosts set this; copied into every new Round (BOT NO-TAKAN LAW)
    this.roundNo = 0;
    this.history = [];   // per-round: {roundNo, cardTawan, thirteen, thirteenPenalty, takanCount, takanBy, tawan, banked, qsTieBoost, takanCancelled, claimsCreated, claimsExecuted, pendingTakan, bankedTawan, qsTeam}
    this.finished = false;
    this.winner = null;   // the team that did NOT cross the target
    this.loser = null;    // the team whose banked tawan reached BANK_LOSE_TARGET
    this.round = null;
  }

  firstLeader() {
    return this.roundNo % PLAYERS;
  }

  startRound() {
    if (this.finished) throw new Error('match is finished');
    this.roundNo++;
    const round = new Round(this.firstLeader(), (evt) => {
      this.emit(evt);
      if (evt.type === 'roundFinished') this.onRoundFinished(round);
    }, this.rng);
    round.botSeats = this.botSeats.slice();
    this.round = round;
    return round;
  }

  onRoundFinished(round) {
    const r = round.result;
    // Tawan bank (user rule «بندهای ده‌تایی», 2026-11-06): the round's
    // FINAL tawan banks into the team's match-long bank in whole tens
    // via bankAmount — 0–9 → 0, 10–15 → 10, 16–20 → 20, 21–30 → 30.
    // TIE 15–15 exactly (the only possible tie — the card pool is 30):
    // the team that captured ماتکه کالا (Q♠, r.qsTeam) banks 20 instead
    // of 10; the other team banks the normal 10.
    const qsTieBoost = (r.tawan[0] === 15 && r.tawan[1] === 15) ? r.qsTeam : -1;
    const banked = r.tawan.map((t, i) => (i === qsTieBoost ? 20 : bankAmount(t)));
    this.bankedTawan[0] += banked[0];
    this.bankedTawan[1] += banked[1];

    // PENDING TAKAN (تکان معلق — user rules, 2026-11-05 + 2026-11-06):
    // each takan is a pending claim of exactly TAKAN_CLAIM_AMOUNT banked
    // tawan against the other (victim) team — BUT takans first cancel
    // PAIRWISE across the two teams («تکان با تکان ادا می‌شود»): one
    // takan from each team annihilate each other with no accounting, so
    // a team only creates claims for its SURPLUS takans:
    // claimsCreated[t] = max(0, takanCount[t] − takanCount[1−t]).
    // (Equal counts → no claims.) up143: the surplus then pays off
    // the OTHER team's outstanding pending TAKAN stars one-for-one
    // (their «13»-penalty stars are exempt); only the rest is added
    // as new claims. Then — AFTER this
    // round's banking — pending claims execute: while a team holds
    // claims and the VICTIM's banked tawan is ≥ TAKAN_CLAIM_MIN_BANK,
    // one claim moves exactly TAKAN_CLAIM_AMOUNT from the victim's bank
    // to the claim holder's bank. A claim earned this round can execute
    // this same round; an unexecuted claim stays pending (its ★ stays
    // on the board) into later rounds. Team 0's claims are processed
    // before team 1's, so the order is deterministic when both teams
    // hold claims.
    const takanCancelled = Math.min(r.takanCount[0], r.takanCount[1]);
    const claimsCreated = [
      r.takanCount[0] - takanCancelled,
      r.takanCount[1] - takanCancelled,
    ];
    // up143 — TAKAN PAYS TAKAN, ACROSS ROUNDS TOO (owner order
    // 2026-12-03: «تکان تیم مقابل با تکان ما ادا میشه»): a team's
    // SURPLUS takans first pay off the OTHER team's outstanding
    // pending TAKAN stars (earned in earlier rounds, not yet
    // executed) one-for-one; only what remains becomes a new pending
    // claim. The other team's «13»-PENALTY stars are NOT payable
    // this way (a penalty never cancels against takans — up46), so
    // only (pendingTakan − pendingPenalty) of theirs can be paid.
    const claimsNetted = [0, 0];
    for (const t of [0, 1]) {
      if (!claimsCreated[t]) continue;
      const o = 1 - t;
      const payable = Math.max(0, (this.pendingTakan[o] || 0) - (this.pendingPenalty[o] || 0));
      claimsNetted[t] = Math.min(claimsCreated[t], payable);
      if (claimsNetted[t] > 0) {
        this.pendingTakan[o] -= claimsNetted[t];
        claimsCreated[t] -= claimsNetted[t];
      }
    }
    this.pendingTakan[0] += claimsCreated[0];
    this.pendingTakan[1] += claimsCreated[1];

    // «۱۳» PENALTY (up46): a WRONG «13» creates count pending claims
    // ON THE DECLARING TEAM ITSELF («برای تیم من اضافه میشه» — the
    // stars sit beside the declarer; holding claims is the burden,
    // banked tawan loses at 210). NO pairwise cancellation; they join
    // before the execution loop and can execute this same round.
    let thirteenPenalty = 0;
    if (r.thirteen && r.thirteen.count > 0) {
      thirteenPenalty = r.thirteen.count;
      this.pendingTakan[r.thirteen.team] += thirteenPenalty;
      this.pendingPenalty[r.thirteen.team] += thirteenPenalty; // up143: tracked apart — never paid off by takans
    }
    const claimsExecuted = [0, 0];
    for (const t of [0, 1]) {
      const victim = 1 - t;
      while (this.pendingTakan[t] > 0 &&
             this.bankedTawan[victim] >= TAKAN_CLAIM_MIN_BANK) {
        this.bankedTawan[victim] -= TAKAN_CLAIM_AMOUNT;
        this.bankedTawan[t] += TAKAN_CLAIM_AMOUNT;
        this.pendingTakan[t]--;
        if (this.pendingPenalty[t] > 0) this.pendingPenalty[t]--; // up143: penalty stars execute first, so takan stars stay in the pool where a later opposing takan can pay them off
        claimsExecuted[t]++;
      }
    }

    this.history.push({
      roundNo: this.roundNo, cardTawan: r.cardTawan.slice(),
      leftoverTawan: r.leftoverTawan || 0, // up142: unplayed cards' tawan given to the declaring team on a «13» (0 otherwise)
      thirteen: r.thirteen ? { ...r.thirteen } : null, // up46: the resolved «13», or null
      thirteenPenalty,                                 // up46: penalty claims a wrong «13» put on the declaring team itself (0 when clean/none)
      takanCount: r.takanCount.slice(),
      takanBy: r.takanBy ? r.takanBy.map((a) => a.slice()) : [[], []],
      tawan: r.tawan.slice(), banked: banked.slice(),
      qsTieBoost,                                     // team that got the 15–15 Q♠ bank boost, or -1
      takanCancelled,                                 // takans annihilated pairwise this round (تکان با تکان ادا شد)
      claimsNetted,                                   // up143: of the OTHER team's pending takan stars, how many this team's surplus takans paid off
      claimsCreated, claimsExecuted,
      pendingTakan: this.pendingTakan.slice(),
      pendingPenalty: this.pendingPenalty.slice(),    // up143: pending stars that are «13»-penalty stars (never netted)
      bankedTawan: this.bankedTawan.slice(), qsTeam: r.qsTeam,
    });
    // Match end (user rule) — checked AFTER the pending executions
    // above: the team whose banked tawan (جمع‌شده) has reached
    // BANK_LOSE_TARGET LOSES; the other team wins. Both across in the
    // same round → the higher total loses; exactly equal → the match
    // continues with another round (see decideMatchLoser).
    const loser = decideMatchLoser(this.bankedTawan);
    if (loser !== null) {
      this.finished = true;
      this.loser = loser;
      this.winner = 1 - loser;
      this.emit({
        type: 'matchFinished', winner: this.winner, loser,
        bankedTawan: this.bankedTawan.slice(),
      });
    }
  }
}

/** Deterministic RNG (mulberry32) — for reproducible simulations. */
function seededRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = {
  BANK_LOSE_TARGET, TAKAN_CLAIM_AMOUNT, TAKAN_CLAIM_MIN_BANK, PLAYERS, CARDS_PER_PLAYER,
  SUITS, SUIT_NAMES, RANK_NAMES, TOTAL_TAWAN,
  suitOf, rankOf, teamOf, partnerOf, cardName, cardPoints,
  makeDeck, shuffle, deal, legalPlays, trickWinnerSeat, tawanOf,
  scoreRound, bankAmount, decideMatchLoser, Round, Match, seededRng,
};
