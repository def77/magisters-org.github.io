// CLOB timestamps can be epoch seconds or milliseconds. Predict reports milliseconds.
export function epochMs(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n < 1e11 ? n * 1000 : n;
}

export function bookLevels(list, side) {
  return list.map(level => ({ price: Number(level?.price), size: Number(level?.size) }))
    .filter(({ price, size }) => price > 0 && price < 1 && Number.isFinite(size) && size > 0)
    .sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
}

// Predict timestamps describe the last change, while a CLOB timestamp dates the snapshot itself.
export function bookTime(book, venue) {
  if (!book || !Number.isFinite(book.receivedAt)) return NaN;
  return venue === 'predict' ? book.receivedAt : Math.min(book.receivedAt, book.sourceAt ?? NaN);
}

export function freshBook(book, venue, now, maxAge) {
  const time = bookTime(book, venue);
  return Number.isFinite(time) && book.receivedAt <= now && !(book.sourceAt > now)
    && now - time <= maxAge;
}
