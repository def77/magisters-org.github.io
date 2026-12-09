// Arb calculator: Polymarket shares on one side, a Duel stake on the other.
import { polyCost, receivedFraction } from './compare.js';

export function bookResult(row) {
  if (!row?.arb) return null;
  return {
    shares: row.polyShares, grossShares: row.grossShares, price: row.averagePrice,
    polyUsd: row.polyUsd, duelStake: row.duelStake, feeUsd: row.feeUsd,
    total: row.spent, worst: row.profitUsd, worstPct: row.profitPct,
    winPoly: row.polyShares - row.spent, winDuel: row.duelStake * row.duelLeg.price - row.spent,
  };
}

/**
 * input: { price, fee, extraPct, odds, mode: 'bank'|'poly'|'duel', amount, roundDuel }
 *   mode 'bank': amount = total money for both legs
 *   mode 'poly': amount = dollars to spend on Polymarket (fee included)
 *   mode 'duel': amount = Duel stake
 *   roundDuel: round the Duel stake to this step ($1, $5...), then fit Polymarket to it
 * Polymarket shares are rounded down to 0.01.
 */
export function calcArb({ price, fee = null, extraPct = 0, odds, mode = 'bank', amount = 100, roundDuel = 0 }) {
  const q1 = polyCost(price, fee, extraPct), q2 = 1 / odds;
  if (![price, odds, amount, q1, roundDuel, extraPct].every(Number.isFinite)
      || !(price > 0 && price < 1 && odds > 1 && amount > 0 && q1 > 0)
      || extraPct < 0 || roundDuel < 0 || !['bank', 'poly', 'duel'].includes(mode)) return null;
  let shares;
  if (mode === 'bank') shares = amount / (q1 + q2);
  else if (mode === 'poly') shares = amount / q1;
  else shares = amount * odds;
  let duelStake = shares * q2;
  if (roundDuel > 0) {
    duelStake = Math.floor(duelStake / roundDuel + Number.EPSILON) * roundDuel;
    shares = duelStake * odds; // same payout on both sides
  }
  shares = Math.floor(shares * 100) / 100;
  if (!(shares > 0 && duelStake > 0) || !Number.isFinite(shares)) return null;
  if (roundDuel === 0 && mode !== 'duel') duelStake = shares * q2;
  const polyUsd = shares * q1, feeUsd = shares * (q1 - price);
  const total = polyUsd + duelStake;
  const winPoly = shares - total, winDuel = duelStake * odds - total;
  return {
    q1, q2, sum: q1 + q2, shares, grossShares: shares / receivedFraction(price, fee), polyUsd, feeUsd, duelStake, total,
    winPoly, winDuel, worst: Math.min(winPoly, winDuel), worstPct: Math.min(winPoly, winDuel) / total * 100,
  };
}
