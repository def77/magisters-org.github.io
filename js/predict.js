import { getJSON } from './api.js';
import { epochMs } from './books.js';
import { marketKey, parseDate } from './markets.js';
import { teamScore } from './names.js';

const API = 'https://api.predict.fun/v1';
export const PREDICT_VARIANTS = { cs2: 'ESPORTS_CS2', dota2: 'ESPORTS_DOTA2', lol: 'ESPORTS_LOL', nba: 'SPORTS_NBA' };

const teamIndex = (teams, name) => {
  const matches = teams.flatMap((team, i) => teamScore(team, name) === 1 ? [i] : []);
  return matches.length === 1 ? matches[0] : -1;
};

export function parsePredictCategory(category, sport, now = Date.now()) {
  if (!Object.hasOwn(PREDICT_VARIANTS, sport.id) || PREDICT_VARIANTS[sport.id] !== category.marketVariant
      || !['OPEN', 'ACTIVE'].includes(category.status) || category.isVisible === false
      || !/^[a-z0-9][a-z0-9-]*$/i.test(category.slug || '')) return null;
  const sports = category.variantDetails?.sports;
  const start = parseDate(category.startsAt);
  const teams = (sports?.teams?.length ? sports.teams : category.teams || []).map(team => String(team.name || '').trim());
  if (!start || +start <= now || teams.length !== 2 || !teams.every(Boolean)
      || teamScore(...teams) >= 0.85 || sports?.scoreboard?.isLive || sports?.scoreboard?.finished) return null;
  const bestOf = sports?.scoreboard?.bestOf || Number(/\(BO(\d+)\)/i.exec(category.title || '')?.[1]);
  if (sport.profile === 'esports' && (!Number.isSafeInteger(bestOf) || bestOf < 1 || bestOf % 2 === 0)) return null;

  // A verified, binary match-winner contract supplies both opposite sides from a single book.
  const candidates = [];
  for (const market of category.markets || []) {
    const details = market.variantDetails?.sports;
    if (market.marketType !== 'SPORTS_MONEYLINE' || market.tradingStatus !== 'OPEN'
        || market.status !== 'REGISTERED' || market.isVisible === false
        || !Number.isSafeInteger(market.id) || market.id <= 0
        || ![2, 3].includes(market.decimalPrecision)
        || market.outcomes?.length !== 2
        || (details?.gameNumber != null && details.gameNumber !== 0)) continue;
    const yes = market.outcomes.find(o => o.indexSet === 1), no = market.outcomes.find(o => o.indexSet === 2);
    if (!yes?.onChainId || !no?.onChainId || yes.onChainId === no.onChainId) continue;
    const declaredYes = details?.team?.name || market.team?.name || yes.variantDetails?.sports?.team?.name || yes.team?.name;
    const i = teamIndex(teams, declaredYes || yes.name);
    if (i < 0 || (declaredYes && !/^yes$/i.test(yes.name) && teamIndex(teams, yes.name) !== i)
        || (!/^no$/i.test(no.name) && teamIndex(teams, no.name) !== 1 - i)) continue;
    const rate = market.feeRateBps;
    const feeUnknown = !Number.isInteger(rate) || rate < 0 || rate > 1000;
    const outs = [];
    for (const [team, outcome] of [[i, yes], [1 - i, no]]) {
      outs[team] = {
        token: `predict:${market.id}:${outcome.indexSet}`, outcomeIndex: outcome.indexSet, marketId: market.id,
        label: teams[team], fee: feeUnknown ? null : { model: 'predict', rate: rate / 1e4 }, feeUnknown,
        minOrderValue: 1, decimalPrecision: market.decimalPrecision,
      };
    }
    candidates.push({ i, marketId: market.id, outs });
  }
  if (!candidates.length || new Set(candidates.map(c => c.i)).size !== candidates.length) return null;
  // With two separate team questions use each team's direct Yes token.
  const outs = candidates.length === 1 ? candidates[0].outs : teams.map((_, i) => candidates.find(c => c.i === i).outs[i]);
  const unit = sport.profile === 'esports' ? 'maps' : '-';
  const key = marketKey('win', 'match', unit, 0);
  return {
    src: 'predict', id: `predict:${category.slug}`, slug: category.slug, title: category.title || teams.join(' vs '),
    sport: sport.id, profile: sport.profile, bestOf, teams, start, tournament: sport.id === 'nba' ? 'NBA' : '',
    url: `https://predict.fun/market/${encodeURIComponent(category.slug)}`,
    markets: new Map([[key, { key, kind: 'win', scope: 'match', line: 0, unit, outs }]]),
  };
}

export function predictBook(book, index, decimals, receivedAt) {
  if (!book || !Array.isArray(book.asks) || !Array.isArray(book.bids)) return null;
  const factor = 10 ** decimals;
  const levels = side => side.filter(level => Array.isArray(level) && level.length === 2
      && level[0] > 0 && level[0] < 1 && Number.isFinite(level[1]) && level[1] > 0)
    .map(([price, size]) => ({ price: index === 1 ? price : (factor - Math.round(price * factor)) / factor, size }));
  return {
    asks: levels(index === 1 ? book.asks : book.bids).sort((a, b) => a.price - b.price),
    bids: levels(index === 1 ? book.bids : book.asks).sort((a, b) => b.price - a.price),
    receivedAt, sourceAt: epochMs(book.updateTimestampMs),
  };
}

export class PredictApi {
  constructor(key) { this.key = key; }

  async get(path, params = {}) {
    const qs = new URLSearchParams(params);
    const response = await getJSON(`${API}${path}?${qs}`, { headers: { 'x-api-key': this.key } });
    if (response?.success !== true) throw new Error('Predict.fun: неожиданный ответ API');
    return response;
  }

  async categories(variants) {
    if (!variants.length) return [];
    const categories = [], cursors = new Set();
    let after;
    do {
      const page = await this.get('/categories', {
        status: 'OPEN', marketVariants: variants.join(','), first: 100, ...(after ? { after } : {}),
      });
      if (!Array.isArray(page.data)) throw new Error('Predict.fun: неверный список событий');
      categories.push(...page.data);
      after = page.cursor;
      if (after && (cursors.has(after) || cursors.size >= 49)) throw new Error('Predict.fun: не удалось завершить разбиение списка на страницы');
      cursors.add(after);
    } while (after);
    return categories;
  }

  async books(legs) {
    const byId = new Map(), out = new Map();
    for (const leg of legs) {
      if (!byId.has(leg.marketId)) byId.set(leg.marketId, new Map());
      byId.get(leg.marketId).set(leg.token, leg);
    }
    const ids = [...byId.keys()];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100);
      const page = await this.get('/markets/orderbooks', { ids: chunk.join(',') });
      if (!Array.isArray(page.data)) throw new Error('Predict.fun: неверный список стаканов');
      const receivedAt = Date.now();
      for (const raw of page.data) {
        if (!chunk.includes(raw.marketId)) continue;
        for (const leg of byId.get(raw.marketId).values()) {
          const book = predictBook(raw, leg.outcomeIndex, leg.decimalPrecision, receivedAt);
          if (book) out.set(leg.token, book);
        }
      }
    }
    return out;
  }

  async category(slug) { return (await this.get(`/categories/${encodeURIComponent(slug)}`)).data; }
  async market(id) { return (await this.get(`/markets/${Number(id)}`)).data; }
}

export function predictResult(entry, market) {
  if (market?.status !== 'RESOLVED' || !Array.isArray(market.outcomes) || market.outcomes.length !== 2) return null;
  const outcomes = market.outcomes;
  const selected = outcomes.find(o => o.indexSet === entry.outcomeIndex);
  if (!selected || outcomes.filter(o => o.status === 'WON').length !== 1
      || outcomes.filter(o => o.status === 'LOST').length !== 1) return null;
  return selected.status === 'WON' ? 1 : 0;
}
