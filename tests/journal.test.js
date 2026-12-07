import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resultFromMarket, entryPnl, entryClv, journalStats, toCSV, arbEntry, valueEntry, migrateEntry } from '../js/journal.js';

const { markets } = JSON.parse(readFileSync(new URL('./fixtures/resolved.json', import.meta.url)));
const balkan = markets['7062943'], forze = markets['7075600'];
const tok = m => JSON.parse(m.clobTokenIds);

const arb = (token, extra = {}) => ({
  kind: 'arb', token, marketId: '7062943', title: 'Balkan Outlaws vs WRAITH PCIFIC', label: 'Победа в матче', ts: 0, start: 0,
  poly: { side: 'Balkan Outlaws', price: 0.4, shares: 102, usd: 41.5 }, duel: { side: 'WRAITH PCIFIC', label: 'WRAITH PCIFIC', odds: 1.75, stake: 58.3 },
  result: null, ...extra,
});

test('Polymarket returns the token payout after final resolution', () => {
  const [balkanTok, wraithTok] = tok(balkan);
  assert.equal(resultFromMarket(arb(balkanTok), balkan), 1);
  assert.equal(resultFromMarket(arb(wraithTok), balkan), 0);
  assert.equal(resultFromMarket({ kind: 'value', token: wraithTok }, balkan), 0);
  assert.equal(resultFromMarket(arb(tok(forze)[0]), forze), null);
  assert.equal(resultFromMarket(arb(balkanTok), { ...balkan, outcomePrices: '["0.5","0.5"]' }), 0.5);
  assert.equal(resultFromMarket(arb(tok(forze)[0]), balkan), null);
  for (const override of [
    { umaResolutionStatus: null }, { umaResolutionStatus: 'proposed' },
    { outcomePrices: '[null,1]' }, { outcomePrices: '[1,1]' }, { outcomePrices: 'broken JSON' },
  ]) assert.equal(resultFromMarket(arb(balkanTok), { ...balkan, ...override }), null);
});

test('profit of an arb on each outcome, and partial refunds', () => {
  const e = { ...arb('t'), manual: true };
  const total = 41.5 + 58.3;
  assert.ok(Math.abs(entryPnl(migrateEntry({ ...e, result: 'poly' })) - (102 - total)) < 1e-9);
  assert.ok(Math.abs(entryPnl(migrateEntry({ ...e, result: 'duel' })) - (58.3 * 1.75 - total)) < 1e-9);
  assert.ok(Math.abs(entryPnl(migrateEntry({ ...e, result: 'duel-void-poly-won' })) - (102 - 41.5)) < 1e-9);
  assert.equal(entryPnl(migrateEntry({ ...e, result: 'duel-void-poly-lost' })), -41.5);
  assert.equal(entryPnl(migrateEntry({ ...e, result: 'void' })), 0);
  assert.equal(entryPnl(migrateEntry({ ...e, result: null })), null);
  assert.equal(entryPnl(migrateEntry({ ...e, result: 'half' })), null);
});

test('value bets: profit, CLV against the fair line at the start, stats', () => {
  const v = { kind: 'value', duel: { odds: 2.6, stake: 20, label: 'x' }, poly: null, close: { fairP: 0.42 }, duelResult: 'won', ts: 0, start: 0, title: 't', label: 'l' };
  assert.ok(Math.abs(entryPnl(v) - 32) < 1e-9);
  assert.ok(Math.abs(entryClv(v) - (2.6 * 0.42 - 1) * 100) < 1e-9); // +9.2%
  const lost = { ...v, duelResult: 'lost', close: { fairP: 0.35 } };
  const st = journalStats([v, lost, { ...v, duelResult: null }, { ...arb('t'), polyResult: 1, duelResult: 'lost' }]);
  assert.equal(st.value.count, 3);
  assert.equal(st.value.open, 1);
  assert.ok(Math.abs(st.value.pnl - (32 - 20)) < 1e-9);
  assert.ok(Math.abs(st.value.roi - 12 / 40 * 100) < 1e-9);
  assert.equal(st.arb.settled, 1);
  const csv = toCSV([v]);
  assert.match(csv.split('\n')[0], /Polymarket результат токена.*Duel результат ставки/);
  assert.match(csv.split('\n')[1], /валуйка.*выигрыш/);
});

test('entries keep the token of the right side', () => {
  const pm = { outs: [{ token: 'A', marketId: 'm' }, { token: 'B', marketId: 'm' }], key: 'win|match|maps|0' };
  const row = { poly: { title: 't', start: new Date(0), id: 'p', url: 'u', sport: 'cs2' }, duel: { url: 'd' }, label: 'l', market: pm, pi: 0, pSide: 'A', dSide: 'B',
    polyLeg: { token: 'A', marketId: 'm', price: 0.3 }, duelLeg: { label: 'B', price: 1.6 }, polyShares: 10, polyUsd: 3.1, duelStake: 6.25 };
  const a = arbEntry(row);
  assert.equal(a.token, 'A'); assert.equal(a.duelIdx, 1); assert.equal(a.tokenIsDuelSide, false);
  const v = valueEntry({ poly: row.poly, duel: row.duel, label: 'l', market: pm, i: 1, side: 'B', duelLeg: { label: 'B', price: 2.9 }, stake: 12, p: 0.4 });
  assert.equal(v.token, 'B'); assert.equal(v.duelIdx, 1); assert.equal(v.duel.stake, 12);
});

test('Polymarket resolution alone never settles a Duel bet or the whole arb', () => {
  const payout = resultFromMarket(arb(tok(balkan)[0]), balkan);
  assert.equal(payout, 1);
  assert.equal(entryPnl({ ...arb('t'), polyResult: payout, duelResult: null }), null);
  const stats = journalStats([{ ...arb('t'), polyResult: payout, duelResult: null }]);
  assert.equal(stats.arb.settled, 0);
});

test('half payout on Polymarket and a Duel refund use independent cash returns', () => {
  const e = { ...arb('t'), polyResult: 0.5, duelResult: 'void' };
  assert.equal(entryPnl(e), 51 - 41.5);
  assert.ok(Math.abs(entryPnl({ ...e, duelResult: 'won' }) - (51 + 58.3 * 1.75 - 41.5 - 58.3)) < 1e-9);
});

test('journal migration preserves manually settled records and reopens inferred Duel results', () => {
  const old = { ...arb('t'), result: 'duel-void-poly-won' };
  const migrated = migrateEntry({ ...old, manual: true });
  assert.equal(migrated.polyResult, 1);
  assert.equal(migrated.duelResult, 'void');
  assert.equal(migrated.polyManual, true);
  assert.equal(migrateEntry(migrated), migrated);
  assert.equal(entryPnl(migrateEntry({ ...old, result: 'poly', manual: false })), null);
  assert.equal(entryPnl(migrateEntry({ kind: 'value', duel: { stake: 5 }, result: 'lost', manual: true })), -5);
});
