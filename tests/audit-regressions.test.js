import test from 'node:test';
import assert from 'node:assert/strict';
import { matchGames, comparePair, valueBets, isStale, polyCost } from '../js/compare.js';
import { parseDuelEvent, parsePolyEvent, mergePolyGames } from '../js/markets.js';
import { teamScore } from '../js/names.js';
import { calcArb } from '../js/calc.js';

const now = Date.parse('2026-12-07T12:00:00Z');
const start = new Date(now + 3600e3);
const event = (id, teams = ['Alpha', 'Bravo']) => ({ id, teams, start });

test('DreamLeague: Dota abbreviations pair with the full Duel names in either order', () => {
  const poly = { ...event('dota2-ty-konca-2026-12-09', ['TY', 'KONCA']), sport: 'dota2' };
  const duel = event('2741834692465565711', ['DO KONCA', 'Team Yandex']);
  assert.deepEqual(matchGames([poly], [duel]).pairs[0]?.perm, [1, 0]);
  assert.equal(matchGames([{ ...poly, sport: 'cs2' }], [duel]).pairs.length, 0);
  assert.equal(teamScore('TY Academy', 'Team Yandex', 'dota2'), 0);
});
const key = 'win|match|maps|0';
const pair = {
  poly: { ...event('p'), markets: new Map([[key, { key, kind: 'win', scope: 'match', outs: [{ token: 'a', minSize: 5, fee: { rate: 0.05 } }, { token: 'b' }] }]]) },
  duel: { ...event('d'), markets: new Map([[key, { key, kind: 'win', scope: 'match', outs: [{ price: 2 }, { price: 2 }] }]]) },
  perm: [0, 1],
};
const quotes = (...levels) => new Map([['a', levels.map(([price, size]) => ({ price, size }))]]);

test('three competing events do not remove an unrelated pair', () => {
  const unrelated = event('other', ['Charlie', 'Delta']);
  const result = matchGames([event('1'), unrelated, event('2'), event('3')], [event('d'), unrelated]);
  assert.deepEqual(result.pairs.map(p => p.poly.id), ['other']);
  assert.deepEqual(result.doubt.map(p => p.poly.id), ['1', '2', '3']);
});

test('missing kickoff and ambiguous team permutations cannot confirm a match', () => {
  assert.equal(matchGames([{ ...event('p'), start: new Date(NaN) }], [event('d')]).pairs.length, 0);
  assert.equal(matchGames([event('p', ['NAVI', 'Natus Vincere'])], [event('d', ['NAVI', 'Natus Vincere'])]).pairs.length, 0);
});

test('team normalization preserves Unicode letters and roster boundaries', () => {
  assert.equal(teamScore('Динамо 2', 'Спартак 2'), 0);
  assert.equal(teamScore('Alpha B', 'AlphaB'), 0);
  assert.doesNotThrow(() => teamScore('constructor', 'Constructor'));
});

test('multi-level fill charges fees at each price and uses the actual spent amount', () => {
  const [r] = comparePair(pair, quotes([0.45, 50], [0.30, 2]), { bankroll: 100 }, now);
  const spend = 2 * polyCost(0.30, { rate: 0.05 }) + 50 * polyCost(0.45, { rate: 0.05 });
  assert.equal(r.polyShares, 52);
  assert.equal(r.duelStake, 26);
  assert.ok(Math.abs(r.polyUsd - spend) < 1e-10);
  assert.ok(Math.abs(r.profitPct - (52 / (spend + 26) - 1) * 100) < 1e-10);
  assert.equal(r.bankTooBig, true);
});

test('insufficient minimum fill or unknown enabled fee prevents an arb', () => {
  assert.equal(comparePair(pair, quotes([0.30, 2]), {}, now)[0].arb, false);
  const p = parsePolyEvent({ id: 1, startTime: start.toISOString(), markets: [
    { id: 1, sportsMarketType: 'moneyline', outcomes: ['Alpha', 'Bravo'], clobTokenIds: ['a', 'b'], feesEnabled: true },
  ] }, 'cs2', now);
  assert.equal(comparePair({ ...pair, poly: p }, quotes([0.30, 50]), {}, now)[0].arb, false);
});

test('Duel age limit rejects missing, malformed, old and far-future timestamps', () => {
  for (const date of [null, 'bad', now - 11 * 60e3, now + 60e3]) assert.equal(isStale(date, 10, now), true);
  assert.equal(isStale(now - 60e3, 10, now), false);
  assert.equal(isStale(null, 0, now), false);
});

test('Duel parsing requires its own bookmaker and prefers an outcome timestamp', () => {
  const raw = { id: 1, commence_time: start.toISOString(), home_team: 'Alpha', away_team: 'Bravo' };
  const market = { key: 'm_186', last_update: new Date(now).toISOString(), outcomes: [
    { name: 'Alpha', price: 2, last_update: new Date(now - 60e3).toISOString() }, { name: 'Bravo', price: 2 },
  ] };
  assert.ok(parseDuelEvent({ ...raw, bookmakers: [{ key: 'other', markets: [market] }] }, now).skip);
  const d = parseDuelEvent({ ...raw, bookmakers: [{ key: 'duel', markets: [market] }] }, now);
  assert.equal(d.markets.get(key).outs[0].updated, market.outcomes[0].last_update);
});

test('calculator rounding respects the requested cap and rejects nonfinite inputs', () => {
  const r = calcArb({ price: 0.30, odds: 1.5, amount: 100, roundDuel: 5 });
  assert.ok(r.total <= 100);
  assert.equal(calcArb({ price: 0.30, odds: Infinity, amount: 100 }), null);
  assert.equal(calcArb({ price: 0.30, odds: 1.5, amount: 1, roundDuel: 5 }), null);
});

test('CLOB minimum size and settlement mismatch both suppress trade signals', () => {
  const book = new Map([['a', { asks: [{ price: 0.30, size: 12 }], minSize: 20 }]]);
  const [small] = comparePair(pair, book, {}, now);
  assert.equal(small.arb, false);
  assert.equal(small.belowMin, 20);
  const [risk] = comparePair(pair, quotes([0.30, 50]), { settlementRisk: 'разный порядок расчёта' }, now);
  assert.equal(risk.arb, false);
  assert.deepEqual(risk.problems, ['разный порядок расчёта']);
});

test('exact team names do not confirm a match when kickoffs are an hour apart', () => {
  const d = { ...event('d'), start: new Date(+start + 60 * 60e3) };
  const result = matchGames([event('p')], [d]);
  assert.equal(result.pairs.length, 0);
  assert.match(result.doubt[0].why, /начал/);
});

test('one close kickoff and a nearby repeat go to manual review', () => {
  const repeated = { ...event('repeat'), start: new Date(+start + 50 * 60e3) };
  const result = matchGames([event('p')], [event('d'), repeated]);
  assert.equal(result.pairs.length, 0);
  assert.equal(result.doubt.length, 1);
});

test('a partial team name requires a nonempty matching competition or a known alias', () => {
  const p = { ...event('p', ['Liverpool', 'Nacional']), tournament: 'League A' };
  const d = { ...event('d', ['Liverpool Montevideo', 'Nacional']), tournament: 'League B' };
  for (const tournament of ['League B', '', undefined]) {
    const result = matchGames([p], [{ ...d, tournament }]);
    assert.equal(result.pairs.length, 0);
    assert.match(result.doubt[0].why, /турнир/);
  }
  assert.equal(matchGames([p], [{ ...d, tournament: ' LEAGUE  A ' }]).pairs.length, 1);
  assert.equal(matchGames([event('p', ['NAVI', 'Bravo'])], [event('d', ['Natus Vincere', 'Bravo'])]).pairs.length, 1);
});

test('unrelated Polymarket pages with the same teams and kickoff stay separate', () => {
  const a = { ...event('p1'), profile: 'soccer', sport: 'epl', slug: 'first-event', markets: new Map() };
  const b = { ...a, id: 'p2', slug: 'other-event' };
  const extra = { ...a, id: 'p3', slug: 'first-event-more-markets' };
  assert.deepEqual(mergePolyGames([extra, b, a]).map(g => g.id), ['p1', 'p2']);
  assert.equal(mergePolyGames([{ ...a, profile: 'esports' }, { ...extra, profile: 'esports' }]).length, 2);
});

const polyWinner = (id, tokens, fields = {}) => ({
  id, sportsMarketType: 'moneyline', outcomes: ['Alpha', 'Bravo'], clobTokenIds: tokens, feesEnabled: false, ...fields,
});
const polyMatch = (title, markets) => parsePolyEvent({ id: 'p', title, startTime: start.toISOString(), markets }, 'cs2', now);
const duelMatch = markets => parseDuelEvent({
  id: 'd', commence_time: start.toISOString(), home_team: 'Alpha', away_team: 'Bravo',
  bookmakers: [{ key: 'duel', markets }],
}, now);
const duelWinner = (key = 'm_186', price = 2) => ({
  key, outcomes: [{ name: 'Alpha', price }, { name: 'Bravo', price }],
});

test('different Polymarket contracts sharing a key are excluded in both input orders', () => {
  const a = polyWinner('m1', ['a', 'b']), b = polyWinner('m2', ['c', 'd']);
  for (const markets of [[a, b], [b, a], [a, b, a]]) {
    assert.equal(polyMatch('Alpha vs Bravo', markets).markets.has(key), false);
  }
  assert.equal(polyMatch('Alpha vs Bravo', [a, a]).markets.has(key), true);
});

test('Duel rejects duplicate incompatible quotes and unsupported market specifiers', () => {
  assert.ok(duelMatch([duelWinner(), duelWinner('m_186', 3)]).skip);
  assert.ok(duelMatch([duelWinner('m_186_period=1')]).skip);
  assert.ok(duelMatch([duelWinner('m_330_mapnr=1|mapnr=2')]).skip);
  assert.ok(duelMatch([duelWinner('m_330_mapnr=0')]).skip);
  assert.ok(duelMatch([duelWinner(), duelWinner()]).markets.has(key));
});

test('optional maps do not produce signals and scheduled maps still do', () => {
  const winner = polyWinner('match', ['c', 'd']);
  const map = n => polyWinner('map' + n, ['a', 'b'], {
    sportsMarketType: 'child_moneyline', groupItemTitle: 'Map ' + n + ' Winner',
  });
  const bidsAndAsks = new Map([
    ['a', { asks: [{ price: 0.4, size: 100 }], bids: [{ price: 0.38, size: 100 }] }],
  ]);
  const check = (title, n, eligible) => {
    const poly = polyMatch(title, [winner, map(n)]);
    const duel = duelMatch([duelWinner('m_330_mapnr=' + n, 4)]);
    const p = { poly, duel, perm: [0, 1] };
    const [arb] = comparePair(p, bidsAndAsks, {}, now);
    const value = valueBets(p, bidsAndAsks, {}, now).find(row => row.i === 0);
    assert.equal(arb.arb, eligible);
    assert.equal(value.value, eligible);
    if (!eligible) assert.match(arb.problems.join(), /карт/);
  };
  check('Alpha vs Bravo (BO3)', 2, true);
  check('Alpha vs Bravo (BO3)', 3, false);
  check('Alpha vs Bravo', 2, false);
  check('Alpha vs Bravo (BO5)', 3, true);
});

test('Polymarket never uses an over/under whose outcome label disagrees with the line', () => {
  const match = polyWinner('match', ['c', 'd']);
  const total = polyWinner('total', ['a', 'b'], {
    question: 'Games Total: O/U 2.5', sportsMarketType: 'totals', line: 2.5,
    outcomes: ['Over 3.5', 'Under 3.5'],
  });
  const totalKey = 'total|match|maps|2.5';
  assert.equal(polyMatch('Alpha vs Bravo (BO3)', [match, total]).markets.has(totalKey), false);
  assert.equal(polyMatch('Alpha vs Bravo (BO3)', [match, { ...total, outcomes: ['Under 2.5', 'Over 2.5'] }]).markets.get(totalKey).outs[0].token, 'b');
});

test('a Polymarket market conflict stays excluded when soccer companion pages are merged', () => {
  const match = polyWinner('a', ['yes', 'no'], { outcomes: ['Yes', 'No'], groupItemTitle: 'Alpha' });
  const page = (id, suffix, markets) => parsePolyEvent({
    id, slug: 'alpha-bravo' + suffix, title: 'Alpha vs Bravo', startTime: start.toISOString(), markets,
  }, { id: 'epl', profile: 'soccer' }, now);
  const related = page('sub', '-more-markets', [match]);
  const duplicate = page('main', '', [match, { ...match, id: 'b', clobTokenIds: ['yes2', 'no2'] }]);
  assert.equal(mergePolyGames([related, duplicate])[0].markets.size, 0);
  assert.equal(mergePolyGames([duplicate, related])[0].markets.size, 0);
});
