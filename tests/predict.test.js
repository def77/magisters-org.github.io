import test from 'node:test';
import assert from 'node:assert/strict';
import { PredictApi, parsePredictCategory, predictBook, predictResult } from '../js/predict.js';
import { comparePair, matchGames, polyCost } from '../js/compare.js';
import { parseDuelEvent } from '../js/markets.js';
import { arbMessage, linkButtons } from '../js/telegram.js';

const now = Date.parse('2026-12-07T12:00:00Z');
const start = new Date(now + 3600e3).toISOString();
const sp = { id: 'cs2', profile: 'esports' };
const team = name => ({ name });
const moneyline = (id, yes, no, extra = {}) => ({
  id, status: 'REGISTERED', marketType: 'SPORTS_MONEYLINE', tradingStatus: 'OPEN', decimalPrecision: 3,
  feeRateBps: 200, outcomes: [{ indexSet: 2, name: no, onChainId: '123' }, { indexSet: 1, name: yes, onChainId: '456' }], ...extra,
});
const category = (markets, options = {}) => ({
  status: 'OPEN', marketVariant: 'ESPORTS_CS2', slug: 'alpha-bravo', title: 'Alpha vs Bravo (BO3)',
  startsAt: start, variantDetails: { sports: { teams: [team('Alpha'), team('Bravo')] } }, markets, ...options,
});

test('one Predict market takes offered outcomes by index, uses a namespaced ID and excludes ambiguous events', () => {
  const m = moneyline(25, 'Bravo', 'Alpha');
  const g = parsePredictCategory(category([m]), sp, now);
  assert.equal(g.id, 'predict:alpha-bravo');
  assert.deepEqual([...g.markets.values()][0].outs.map(x => x.token), ['predict:25:2', 'predict:25:1']);
  assert.equal(parsePredictCategory(category([m], { title: 'Alpha vs Bravo (BO2)' }), sp, now), null);
  assert.equal(parsePredictCategory(category([m, { ...m, id: 26 }]), sp, now), null);
  assert.equal(parsePredictCategory(category([m], { startsAt: new Date(now).toISOString() }), sp, now), null);
  assert.equal(parsePredictCategory(category([{ ...m, tradingStatus: 'CANCEL_ONLY' }]), sp, now), null);
});
test('separate Yes contracts are routed to their actual teams', () => {
  const market = (id, name) => moneyline(id, 'Yes', 'No', { variantDetails: { sports: { team: team(name) } } });
  const g = parsePredictCategory(category([market(25, 'Bravo'), market(26, 'Alpha')]), sp, now);
  assert.deepEqual([...g.markets.values()][0].outs.map(x => x.token), ['predict:26:1', 'predict:25:1']);
});

test('Predict No mirrors Yes bids and does not invent liquidity from an empty side', () => {
  const b = { asks: [[0.682, 5]], bids: [[0.661, 40], [0.66, 15]] };
  assert.deepEqual(predictBook(b, 2, 3, now).asks, [{ price: 0.339, size: 40 }, { price: 0.34, size: 15 }]);
  assert.deepEqual(predictBook({ ...b, bids: [] }, 2, 3, now).asks, []);
});

test('Predict fork uses net shares after fees against the correct reversed Duel team', () => {
  const g = parsePredictCategory(category([moneyline(25, 'Alpha', 'Bravo')]), sp, now);
  const d = parseDuelEvent({
    id: 'd', commence_time: start, home_team: 'Bravo', away_team: 'Alpha', bookmakers: [{
      key: 'duel', last_update: new Date(now).toISOString(), markets: [
        { key: 'm_186', outcomes: [{ name: 'Bravo', price: 2 }, { name: 'Alpha', price: 1.6 }] },
      ],
    }],
  }, now);
  const [pair] = matchGames([g], [d]).pairs;
  const [r] = comparePair(pair, new Map([['predict:25:1', { asks: [{ price: 0.40, size: 100 }] }]]), { bankroll: 100, maxAgeMin: 5 }, now);
  assert.equal(r.arb, true);
  assert.equal(r.dSide, 'Bravo');
  assert.equal(r.polyShares, 98);
  assert.equal(r.grossShares, 100);
  assert.ok(Math.abs(r.polyUsd - 40) < 1e-10);
  assert.ok(Math.abs(r.profitUsd - 9) < 1e-10);
  assert.ok(Math.abs(polyCost(0.5, { model: 'predict', rate: 0.02 }) - 50 / 98) < 1e-10);
  assert.match(arbMessage(r, { bankroll: r.spent }), /Predict.fun.*после комиссии/);
  assert.equal(linkButtons(g.url, d.url).inline_keyboard[0][0].text, 'Predict.fun ↗');
});

test('Predict API paginates with its key in the header and batches the requested books', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url);
    calls.push(u);
    assert.equal(init.headers['x-api-key'], 'fixture');
    assert.ok(init.signal instanceof AbortSignal);
    const data = u.pathname.endsWith('/orderbooks')
      ? { data: [{ marketId: 25, asks: [[0.42, 3]], bids: [[0.4, 5]] }] }
      : { data: [], cursor: u.searchParams.has('after') ? null : 'cursor 1' };
    return { ok: true, json: async () => ({ success: true, ...data }) };
  });
  const api = new PredictApi('fixture');
  assert.deepEqual(await api.categories(['ESPORTS_CS2', 'SPORTS_NBA']), []);
  assert.equal(calls[1].searchParams.get('after'), 'cursor 1');
  const g = parsePredictCategory(category([moneyline(25, 'Alpha', 'Bravo')]), sp, now);
  const books = await api.books([...g.markets.values()][0].outs);
  assert.equal(calls[2].searchParams.get('ids'), '25');
  assert.equal(books.get('predict:25:2').asks[0].price, 0.6);
});

test('Predict payout needs a resolved market and an unambiguous winner', () => {
  const m = { status: 'RESOLVED', outcomes: [{ indexSet: 1, status: 'WON' }, { indexSet: 2, status: 'LOST' }] };
  assert.equal(predictResult({ outcomeIndex: 2 }, m), 0);
  assert.equal(predictResult({ outcomeIndex: 1 }, { ...m, status: 'REGISTERED' }), null);
  assert.equal(predictResult({ outcomeIndex: 1 }, { ...m, outcomes: [{ indexSet: 1 }, { indexSet: 2 }] }), null);
});
