import test from 'node:test';
import assert from 'node:assert/strict';
import { alertRows, createScanner, readConfig } from '../scripts/scan-alerts.js';
import { verifyQuote } from '../js/verify.js';
import { freshBook } from '../js/books.js';

const at = Date.parse('2026-12-07T12:00:00Z');
const start = new Date(at + 3600e3).toISOString();
const fixture = { id: 'd', home_team: 'Bravo', away_team: 'Alpha', commence_time: start };
const odds = { ...fixture, bookmakers: [{
  key: 'duel', last_update: new Date(at).toISOString(), markets: [
    { key: 'm_186', outcomes: [{ name: 'Bravo', price: 2 }, { name: 'Alpha', price: 1.5 }] },
  ],
}] };
const event = { id: 'poly', slug: 'alpha-bravo', title: 'Alpha vs Bravo (BO3)', startTime: start, markets: [
  { id: 'm', sportsMarketType: 'moneyline', outcomes: ['Alpha', 'Bravo'], clobTokenIds: ['yes', 'no'], feesEnabled: false },
] };
const category = {
  status: 'OPEN', marketVariant: 'ESPORTS_CS2', slug: 'alpha-bravo', title: 'Alpha vs Bravo (BO3)', startsAt: start,
  teams: [{ name: 'Alpha' }, { name: 'Bravo' }], markets: [
    { id: 25, status: 'REGISTERED', marketType: 'SPORTS_MONEYLINE', tradingStatus: 'OPEN', decimalPrecision: 3, feeRateBps: 200,
      outcomes: [{ indexSet: 1, name: 'Alpha', onChainId: '456' }, { indexSet: 2, name: 'Bravo', onChainId: '123' }] },
  ],
};
const depth = () => ({ sourceAt: at, receivedAt: at, asks: [{ price: 0.4, size: 20 }] });
function setup(options = {}) {
  const calls = { schedules: 0, quotes: 0 };
  const scanner = createScanner({
    config: readConfig({ DUEL_MAX_MATCHES: '1' }),
    duel: {
      sports: async () => [{ title: 'Counter-Strike', key: 'cs', events: 1 }],
      events: async () => { calls.schedules++; return [fixture]; },
      oddsFor: async (_, ids) => { calls.quotes++; assert.deepEqual(ids, ['d']); return [odds]; },
    },
    predict: { categories: async () => [category], books: async () => new Map([['predict:25:1', depth()]]) },
    getPolyEvents: async () => [event], getPolyBooks: async () => new Map([['yes', depth()]]),
    now: () => at, log: () => {}, ...options,
  });
  return { scanner, calls };
}

test('standalone scanner matches both venues and requests one Duel fixture per cycle', async () => {
  const { scanner, calls } = setup();
  const rows = await scanner();
  assert.deepEqual(rows.map(r => [r.poly.src, r.dSide]), [['poly', 'Bravo'], ['predict', 'Bravo']]);
  assert.ok(rows.every(r => r.profitUsd > 0));
  await scanner();
  assert.deepEqual(calls, { schedules: 1, quotes: 2 });
});

test('one venue outage leaves the other venue available', async () => {
  const { scanner } = setup({ getPolyBooks: async () => { throw new Error('unavailable'); } });
  assert.deepEqual((await scanner()).map(r => r.poly.src), ['predict']);
});

test('Magic vs 33 Team uses the CS2 feed even without an event count', async () => {
  const game = { ...fixture, id: '2742218521990696971', home_team: 'Magic', away_team: '33 Team' };
  const { scanner } = setup({
    predict: null,
    duel: {
      sports: async () => [{ key: 'other', title: 'Counter-Strike', events: 3 }, { key: 'cs2', title: 'Counter-Strike 2' }],
      events: async key => { assert.equal(key, 'cs2'); return [game]; },
      oddsFor: async (key, ids) => {
        assert.deepEqual([key, ids], ['cs2', [game.id]]);
        const [book] = odds.bookmakers;
        return [{ ...game, bookmakers: [{ ...book, markets: [{ key: 'm_186',
          outcomes: [{ name: 'Magic', price: 1.5 }, { name: '33 Team', price: 2 }] }] }] }];
      },
    },
    getPolyEvents: async () => [{ ...event, slug: 'cs2-mgc-331-2026-12-09', title: 'magic vs 33 (BO3)',
      markets: [{ ...event.markets[0], outcomes: ['magic', '33'] }] }],
  });
  const [row] = await scanner();
  assert.equal(row.duel.id, game.id);
  assert.equal(row.duelLeg.label, '33 Team');
});

test('background sends only current alerts and awaits persistent deduplication', async () => {
  const { scanner } = setup();
  const rows = await scanner(), alerted = new Map(), sent = [], saved = [];
  let now = at;
  const settings = {
    maxAgeMin: 5, now: () => now, pause: async () => {}, verify: async row => ({ status: 'ready', row }),
    send: async (_, buttons) => sent.push(buttons.inline_keyboard[0][0].text),
    persist: async map => { await Promise.resolve(); saved.push([...map.keys()]); },
  };
  await alertRows([{ ...rows[0], bookAt: at - 90_000 }, rows[1]], alerted, settings);
  await alertRows(rows.slice(1), alerted, settings);
  assert.deepEqual(sent, ['Predict.fun ↗']);
  assert.deepEqual(saved, [[rows[1].id]]);
  now += 60_001;
  await alertRows(rows, new Map(), settings);
  assert.equal(sent.length, 1);
});

test('background defaults to two minutes and validates deployment configuration', () => {
  assert.equal(readConfig({}).interval, 120_000);
  assert.throws(() => readConfig({ SCAN_SECONDS: '0' }), /SCAN_SECONDS/);
  assert.throws(() => readConfig({ SCAN_SPORTS: 'unknown' }), /SCAN_SPORTS/);
});

test('background rejects an old CLOB snapshot even when the response just arrived', async () => {
  const { scanner } = setup({ getPolyBooks: async () => new Map([['yes', { ...depth(), sourceAt: at - 600000 }]]) });
  assert.deepEqual((await scanner()).map(row => row.poly.src), ['predict']);
  assert.equal(freshBook({ receivedAt: at }, 'poly', at, 60_000), false);
  assert.equal(freshBook({ receivedAt: at, sourceAt: at + 1 }, 'poly', at, 60_000), false);
});

test('USD minimum is applied before the paid recheck and again to its result', async () => {
  const { scanner } = setup();
  const [row] = await scanner();
  let rechecks = 0, deliveries = 0;
  const options = { minProfit: 1, minUsd: 2, maxAgeMin: 5, now: () => at, pause: async () => {},
    send: () => { deliveries++; }, persist: () => {},
    verify: async r => { rechecks++; return { status: 'ready', row: { ...r, profitUsd: 1.99 } }; } };
  const history = new Map();
  await alertRows([{ ...row, profitUsd: 1.99 }], history, options);
  assert.equal(rechecks, 0);
  await alertRows([{ ...row, profitUsd: 2 }], history, options);
  assert.equal(rechecks, 1);
  assert.equal(deliveries, 0);
  assert.equal(history.size, 0);
  assert.equal(readConfig({ SCAN_MIN_PROFIT_USD: '2.25' }).minUsd, 2.25);
  assert.throws(() => readConfig({ SCAN_MIN_PROFIT_USD: '-1' }), /SCAN_MIN_PROFIT_USD/);
});

test('targeted Predict verification checks the category, selected book, and selected Duel fixture', async () => {
  const { scanner } = setup();
  const row = (await scanner()).find(r => r.poly.src === 'predict');
  let open = true;
  const settings = { sport: 'cs', settings: readConfig({}), maxBookAge: 60000, now: () => at,
    duel: { oddsFor: async (sport, ids, order) => { assert.deepEqual([sport, ids, order], ['cs', ['d'], []]); return [odds]; } },
    predict: { category: async slug => { assert.equal(slug, category.slug); return { ...category, status: open ? 'OPEN' : 'CLOSED' }; },
      books: async legs => { assert.deepEqual(legs.map(l => l.token), [row.polyLeg.token]); return new Map([[row.polyLeg.token, depth()]]); } } };
  assert.equal((await verifyQuote(row, settings)).status, 'ready');
  open = false;
  assert.equal((await verifyQuote(row, settings)).status, 'gone');
});
