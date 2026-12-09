// Match Polymarket games with Duel events and look for arbs between them.
import { teamScore } from './names.js';
import { marketKey, marketLabel, signed } from './markets.js';

/* ------------------------------ fees & math ------------------------------ */

/**
 * Polymarket taker fee per share: rate * (p * (1 - p)) ^ exponent (USDC, on top of the price).
 * Sports at rate 0.05: $1.25 per 100 shares at p = 0.50.
 */
// Predict.fun withholds outcome shares on a taker buy.
export const receivedFraction = (p, fee) => fee?.model === 'predict' ? 1 - fee.rate * Math.min(p, 1 - p) / p : 1;
export const polyFee = (p, fee) => fee?.model === 'predict' ? p / receivedFraction(p, fee) - p
  : fee?.rate ? fee.rate * Math.pow(p * (1 - p), fee.exponent ?? 1) : 0;
/** Cost of one net share that pays $1, fee included. */
export const polyCost = (p, fee, extraPct = 0) => p + polyFee(p, fee) + p * extraPct / (100 * receivedFraction(p, fee));

/* -------------------------------- matching -------------------------------- */

/**
 * Pair each Polymarket game with at most one Duel event.
 * Both teams must match; start times must be close. Anything less than certain goes to `doubt`.
 * Returns { pairs:[{ poly, duel, perm, score, dtMin }], doubt:[{ poly, duel, why }], unmatched:[poly] }
 *   perm[i] = Polymarket index of Duel team i
 */
const tournamentName = name => String(name || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

export function matchGames(polyGames, duelEvents, { maxHours = 3, looseMinutes = 20, exactMinutes = 30 } = {}) {
  const pairs = [], doubt = [], unmatched = [];
  const claims = new Map(); // Duel id -> every plausible confirmed claim
  for (const p of polyGames) {
    const cands = [];
    for (const d of duelEvents) {
      if (p.start == null || d.start == null) continue;
      const dtMin = Math.abs(p.start - d.start) / 60e3;
      if (!Number.isFinite(dtMin) || dtMin > maxHours * 60) continue;
      const straight = [teamScore(p.teams[0], d.teams[0], p.sport), teamScore(p.teams[1], d.teams[1], p.sport)];
      const crossed = [teamScore(p.teams[0], d.teams[1], p.sport), teamScore(p.teams[1], d.teams[0], p.sport)];
      const s = Math.min(...straight), c = Math.min(...crossed);
      if (Math.max(s, c) < 0.85) continue;
      cands.push({ duel: d, perm: s >= c ? [0, 1] : [1, 0], score: Math.max(s, c), ambiguous: Math.min(s, c) >= 0.85, dtMin });
    }
    if (!cands.length) { unmatched.push(p); continue; }
    cands.sort((a, b) => b.score - a.score || a.dtMin - b.dtMin);
    const best = cands[0];
    const timeLimit = best.score >= 0.98 ? exactMinutes : looseMinutes;
    const sure = best.dtMin <= timeLimit;
    const rival = cands[1] && cands[1].score >= 0.85;
    const tournament = tournamentName(p.tournament);
    const partial = best.score < 0.98 && (!tournament || tournament !== tournamentName(best.duel.tournament));
    if (!sure || rival || best.ambiguous || partial) {
      let why = 'разное время начала';
      if (partial) why = 'частичное название команды, турнир не подтверждён';
      if (best.ambiguous) why = 'неоднозначный порядок команд';
      if (rival) why = 'несколько похожих матчей на Duel';
      doubt.push({ poly: p, ...best, why });
      continue;
    }
    const group = claims.get(best.duel.id) || [];
    group.push({ poly: p, ...best });
    claims.set(best.duel.id, group);
  }
  for (const group of claims.values()) {
    if (group.length === 1) pairs.push(group[0]);
    else for (const pair of group) doubt.push({ ...pair, why: 'на один матч Duel претендуют несколько матчей Polymarket' });
  }
  return { pairs, doubt, unmatched };
}

/** A Duel market rewritten in Polymarket team order (perm from matchGames). */
export function toPolyFrame(m, perm) {
  if (m.kind === 'total' || perm[0] === 0) return m;
  if (m.kind === 'x') { // three-way result: team 0 <-> team 1, the draw stays; sides are "happens / not"
    const line = 2 - m.line;
    return { ...m, line, key: marketKey(m.kind, m.scope, m.unit, line) };
  }
  // Duel team 0 is Polymarket team 1: swap sides; handicap of Polymarket team 0 = handicap of Duel team 1
  const line = m.kind === 'hcp' ? -m.line : m.line;
  return { ...m, line, key: marketKey(m.kind, m.scope, m.unit, line), outs: [m.outs[1], m.outs[0]] };
}

/* ---------------------------------- arbs ---------------------------------- */

const levelsOf = list => (list || []).map(a => ({ price: +a.price, size: +a.size })).filter(a => a.price > 0 && a.price < 1 && Number.isFinite(a.size) && a.size > 0);
/** books: Map(token -> { asks, bids }) — a bare asks array is accepted too. */
const sideOf = (books, token, side) => { const b = books?.get(token); return !b ? null : Array.isArray(b) ? (side === 'asks' ? b : null) : b[side]; };

/**
 * Best ask and the book on the way up for one Polymarket token.
 * Falls back to the Gamma top of book (no depth) when the order book is missing.
 */
function askOf(leg, books) {
  const asks = sideOf(books, leg.token, 'asks');
  if (asks) {
    const levels = levelsOf(asks).sort((a, b) => a.price - b.price);
    return levels.length ? { price: levels[0].price, levels, fromBook: true } : null;
  }
  return leg.gammaAsk > 0 && leg.gammaAsk < 1 ? { price: leg.gammaAsk, levels: null, fromBook: false } : null;
}

function mapSettlementRisk(game, market) {
  if (game.profile !== 'esports' || !market.scope.startsWith('map')) return null;
  const map = +market.scope.slice(3);
  const knownFormat = Number.isSafeInteger(game.bestOf) && game.bestOf > 0 && game.bestOf % 2 === 1;
  if (!knownFormat && map > 1) return 'формат серии не подтверждён: карта может не сыграть';
  if (knownFormat && map > (game.bestOf + 1) / 2) return 'карта может не сыграть: проверьте правила расчёта';
  return null;
}

const sideLabel = (m, teams, i) => {
  if (m.kind === 'x') { const name = [teams[0], 'Ничья', teams[1]][m.line]; return i === 0 ? name : `не ${m.line === 1 ? 'ничья' : name}`; }
  if (m.kind === 'win') return teams[i];
  if (m.kind === 'hcp') return `${teams[i]} ${signed(i === 0 ? m.line : -m.line)}`;
  return i === 0 ? `Больше ${m.line}` : `Меньше ${m.line}`;
};

/**
 * Compare one matched pair. For every market both sites have, try both ways:
 * Polymarket side i + Duel side 1-i. Returns every comparison; `arb` is true when the sum is below 1.
 */
export function comparePair(pair, books, s = {}, now = Date.now()) {
  const { poly, duel, perm } = pair;
  const minPrice = s.minPrice ?? 0.03, maxPrice = s.maxPrice ?? 0.97;
  const duelMarkets = new Map([...duel.markets.values()].map(m => toPolyFrame(m, perm)).map(m => [m.key, m]));
  const out = [];
  for (const pm of poly.markets.values()) {
    const dm = duelMarkets.get(pm.key);
    if (!dm) continue;
    const risk = mapSettlementRisk(poly, pm);
    for (const i of [0, 1]) {
      const pLeg = pm.outs[i], dLeg = dm.outs[1 - i];
      if (!pLeg || !dLeg || !Number.isFinite(dLeg.price) || dLeg.price <= 1) continue;
      const ask = askOf(pLeg, books);
      if (!ask) continue;
      const row = {
        id: `${poly.id}|${pm.key}|${i}`, pi: i, poly, duel, market: pm, label: marketLabel(pm), score: pair.score,
        pSide: sideLabel(pm, poly.teams, i), dSide: sideLabel(pm, poly.teams, 1 - i),
        polyLeg: { ...pLeg, price: ask.price, fromBook: ask.fromBook, minSize: Math.max(pLeg.minSize || 0, books?.get(pLeg.token)?.minSize || 0) },
        duelLeg: { ...dLeg },
        qPoly: polyCost(ask.price, pLeg.fee, s.extraPolyPct), qDuel: 1 / dLeg.price,
      };
      const stale = isStale(dLeg.updated ?? duel.updated, s.maxAgeMin, now);
      row.sum = row.qPoly + row.qDuel;
      row.profitPct = (1 / row.sum - 1) * 100;
      row.problems = [];
      if (ask.price < minPrice || ask.price > maxPrice) row.problems.push(`цена Polymarket ${ask.price} — рынок почти решён`);
      if (stale) row.problems.push('нет свежей отметки времени коэффициента Duel');
      if (pLeg.feeUnknown) row.problems.push('неизвестна комиссия площадки');
      if (s.settlementRisk) row.problems.push(s.settlementRisk);
      if (risk) row.problems.push(risk);
      if (!ask.fromBook) row.problems.push('нет стакана, цена из Gamma');
      if (row.sum < 1 && !row.problems.length) {
        Object.assign(row, sizing(row, ask.levels, s));
        if (!row.polyShares || row.belowMin) row.problems.push('недостаточно акций в пределах порога доходности и минимума заявки');
        if (row.grossPremium < (pLeg.minOrderValue ?? 0)) row.problems.push('сумма заявки меньше минимума площадки');
        if (row.spent) row.profitPct = row.profitUsd / row.spent * 100;
      }
      row.arb = row.profitPct > 0 && row.profitPct >= (s.minProfit ?? 0) && !row.problems.length;
      row.suspicious = row.arb && row.profitPct > (s.maxProfit ?? 8);
      out.push(row);
    }
  }
  return out;
}

/**
 * Stakes for a bankroll, and how much the Polymarket book takes while the arb still gives `minProfit`.
 * Buying N shares on Polymarket pays N if that side wins; the Duel stake is N / odds.
 */
export const quoteTime = updated => {
  if (typeof updated === 'number') return updated;
  return typeof updated === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(updated) ? Date.parse(updated) : NaN;
};

export function isStale(updated, maxAgeMin, now = Date.now()) {
  if (!(maxAgeMin > 0)) return false;
  const ts = quoteTime(updated);
  return !Number.isFinite(ts) || ts > now || now - ts > maxAgeMin * 60e3;
}

/* ------------------------------- value bets -------------------------------- */

/**
 * Fair probability of each side of a Polymarket market: the middle of the book, fee left out.
 * Side 1 is the mirror of side 0 (buying side 1 = selling side 0), so both mids are averaged.
 * Returns { p:[p0,p1], spread, bid, ask } or null when there is no two-sided book.
 */
export function fairFromBooks(pm, books) {
  const top = i => {
    const asks = levelsOf(sideOf(books, pm.outs[i].token, 'asks')), bids = levelsOf(sideOf(books, pm.outs[i].token, 'bids'));
    if (!asks.length || !bids.length) return null;
    const ask = Math.min(...asks.map(a => a.price)), bid = Math.max(...bids.map(b => b.price));
    const depth = Math.min(asks.find(a => a.price === ask).size * ask, bids.find(b => b.price === bid).size * bid);
    return ask > bid ? { ask, bid, mid: (ask + bid) / 2, spread: ask - bid, depth } : null;
  };
  const t0 = top(0), t1 = top(1);
  const c = [t0 && t0.mid, t1 && 1 - t1.mid].filter(x => x != null);
  if (!c.length) return null;
  const p0 = c.reduce((a, b) => a + b, 0) / c.length;
  const spread = Math.max(...[t0, t1].filter(Boolean).map(t => t.spread));
  const depth = Math.min(...[t0, t1].filter(Boolean).map(t => t.depth)); // weakest book used in the estimate
  // bid / ask of each side; a side without its own book is the mirror of the other one
  const quote = i => { const t = i ? t1 : t0, o = i ? t0 : t1; return t ? { bid: t.bid, ask: t.ask } : { bid: 1 - o.ask, ask: 1 - o.bid }; };
  return { p: [p0, 1 - p0], spread, depth, tops: [t0, t1], quote: [quote(0), quote(1)] };
}

/**
 * Duel bets priced above Polymarket's fair line. EV = p * odds - 1; stake = fractional Kelly of the bank.
 * Problems (wide spread, near-resolved market, stale odds) keep a row out of the list but visible.
 */
export function valueBets(pair, books, s = {}, now = Date.now()) {
  const { poly, duel, perm } = pair;
  const maxSpread = s.maxSpread ?? 0.04, minP = s.minFairP ?? 0.05;
  const duelMarkets = new Map([...duel.markets.values()].map(m => toPolyFrame(m, perm)).map(m => [m.key, m]));
  const out = [];
  for (const pm of poly.markets.values()) {
    const dm = duelMarkets.get(pm.key);
    if (!dm) continue;
    const fair = fairFromBooks(pm, books);
    const risk = mapSettlementRisk(poly, pm);
    for (const i of [0, 1]) {
      const dLeg = dm.outs[i];
      if (!dLeg || !Number.isFinite(dLeg.price) || dLeg.price <= 1) continue;
      const row = {
        id: `v|${poly.id}|${pm.key}|${i}`, poly, duel, market: pm, label: marketLabel(pm),
        i, side: sideLabel(pm, poly.teams, i), duelLeg: { ...dLeg }, fair, problems: [],
      };
      if (risk) row.problems.push(risk);
      if (!fair) { row.problems.push('нет двустороннего стакана'); out.push(row); continue; }
      row.p = fair.p[i];
      row.fairOdds = 1 / row.p;
      row.ev = row.p * dLeg.price - 1;
      row.evPct = row.ev * 100;
      if (fair.spread > maxSpread) row.problems.push(`спред стакана ${fair.spread.toFixed(3)} — цена ненадёжна`);
      const minDepth = s.minDepthUsd ?? 20;
      if (fair.depth < minDepth) row.problems.push(`в стакане у лучших цен меньше ${minDepth} $`);
      if (row.p < minP || row.p > 1 - minP) row.problems.push('рынок почти решён');
      if (isStale(dLeg.updated ?? duel.updated, s.maxAgeMin, now)) row.problems.push('нет свежей отметки времени коэффициента Duel');
      const kelly = row.ev > 0 ? row.ev / (dLeg.price - 1) : 0;
      row.kelly = kelly;
      row.stake = (s.valueBank ?? 1000) * (s.kellyFraction ?? 0.25) * kelly;
      row.value = row.ev > 0 && row.evPct >= (s.minEV ?? 3) && !row.problems.length;
      out.push(row);
    }
  }
  return out;
}

export function sizing(row, levels, s = {}) {
  const bank = s.bankroll ?? 100;
  const limit = 1 / (1 + (s.minProfit ?? 0) / 100);
  let plannedSpend = 0, maxShares = 0, maxBank = 0;
  const costs = [];
  for (const level of levels) {
    if (level.price > (s.maxPrice ?? 0.97)) break;
    const q = polyCost(level.price, row.polyLeg.fee, s.extraPolyPct);
    const combined = q + row.qDuel;
    if (combined > limit || combined >= 1) break;
    const fraction = receivedFraction(level.price, row.polyLeg.fee);
    const netSize = level.size * fraction;
    maxShares += netSize;
    maxBank += netSize * combined;
    const budgetCost = s.budgetMode === 'poly' ? q : s.budgetMode === 'duel' ? row.qDuel : combined;
    const fill = Math.min(netSize, Math.max(0, bank - plannedSpend) / budgetCost);
    costs.push({ size: fill, price: level.price, q, fraction });
    plannedSpend += fill * budgetCost;
  }
  let shares = costs.reduce((sum, level) => sum + level.size, 0);
  let duelStake;
  if (s.roundDuel > 0) {
    duelStake = Math.floor(shares * row.qDuel / s.roundDuel + 1e-12) * s.roundDuel;
    shares = Math.min(shares, duelStake * row.duelLeg.price);
  }
  const polyShares = Math.floor(shares * 100) / 100;
  let remaining = polyShares, polyUsd = 0, feeUsd = 0, grossPremium = 0, grossShares = 0;
  for (const level of costs) {
    const fill = Math.min(remaining, level.size);
    remaining -= fill;
    polyUsd += fill * level.q;
    grossShares += fill / level.fraction;
    grossPremium += fill / level.fraction * level.price;
    feeUsd += fill * (level.q - level.price);
  }
  duelStake ??= Math.floor(polyShares * row.qDuel * 100) / 100;
  const payout = Math.min(polyShares, duelStake * row.duelLeg.price);
  const spent = polyUsd + duelStake;
  return {
    payout, polyShares, polyUsd, feeUsd, duelStake, spent,
    grossShares, grossPremium, averagePrice: grossShares ? grossPremium / grossShares : null,
    profitUsd: payout - spent, maxShares, maxBank, bankTooBig: bank > maxBank,
    belowMin: polyShares < (row.polyLeg.minSize ?? 0) ? row.polyLeg.minSize : null,
  };
}

/** One event per venue may claim a Duel fixture, even across different series. */
export function partitionVenueClaims(pairs) {
  const groups = new Map(), accepted = [], conflicts = [];
  for (const pair of pairs) {
    const key = JSON.stringify([pair.poly.src, pair.dSport, pair.duel.id]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pair);
  }
  for (const list of groups.values()) {
    if (list.length === 1) accepted.push(list[0]);
    else conflicts.push(...list);
  }
  return { accepted, conflicts };
}
