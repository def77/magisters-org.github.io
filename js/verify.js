import { polyBooks } from './api.js';
import { freshBook } from './books.js';
import { comparePair, isStale, matchGames } from './compare.js';
import { parseDuelEvent } from './markets.js';
import { parsePredictCategory } from './predict.js';

export function needsVerification(row, book, now, maxAge) {
  return row.suspicious || (row.poly.src === 'predict' && (!book?.sourceAt || now - book.sourceAt > maxAge));
}

// Re-read just the selected fixture and contract. The two legs must still cover the same outcomes.
export async function verifyQuote(previous, { duel, predict, sport, settings, maxBookAge, now = Date.now, getBooks = polyBooks }) {
  const leg = previous.polyLeg;
  const isPredict = previous.poly.src === 'predict';
  const [odds, books, category] = await Promise.all([
    duel.oddsFor(sport, [previous.duel.id], []),
    isPredict ? predict.books([leg]) : getBooks([leg.token]),
    isPredict ? predict.category(previous.poly.slug) : null,
  ]);
  const at = now();
  const book = books.get(leg.token);
  const poly = isPredict ? category && parsePredictCategory(category, { id: previous.poly.sport, profile: previous.poly.profile }, at) : previous.poly;
  const raw = odds.find(e => String(e.id) === previous.duel.id);
  const d = raw && parseDuelEvent(raw, at, previous.duel.profile);
  if (!poly || poly.id !== previous.poly.id || !d || d.skip || Math.min(poly.start, d.start) <= at
      || poly.teams.some((name, i) => previous.poly.teams[i] !== name)) return { status: 'gone' };
  const pair = matchGames([poly], [d]).pairs[0];
  if (!pair || poly.markets.get(previous.market.key)?.outs[previous.pi]?.token !== leg.token) return { status: 'gone' };
  if (!freshBook(book, poly.src, at, maxBookAge)) return { status: 'unavailable', pair };
  const row = comparePair(pair, books, settings, at).find(r => r.id === previous.id && r.polyLeg.token === leg.token);
  if (row && isStale(row.duelLeg.updated ?? d.updated, settings.maxAgeMin, at)) return { status: 'unavailable', pair, book };
  return { status: row?.arb ? 'ready' : 'gone', row, pair, book };
}
