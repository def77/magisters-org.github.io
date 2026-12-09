import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { DuelApi, polyBooks, polyEvents } from '../js/api.js';
import { SPORTS } from '../js/sports.js';
import { duelEventStub, mergePolyGames, parseDuelEvent, parsePolyEvent } from '../js/markets.js';
import { PredictApi, PREDICT_VARIANTS, parsePredictCategory } from '../js/predict.js';
import { matchGames, comparePair, partitionVenueClaims, toPolyFrame, isStale } from '../js/compare.js';
import { arbMessage, drainAlerts, linkButtons, sendTelegram, shouldAlert } from '../js/telegram.js';
import { freshBook, bookTime } from '../js/books.js';
import { verifyQuote, needsVerification } from '../js/verify.js';

const BOOK_AGE_MS = 60_000;
const DISCOVERY_MS = 600_000;
const fatalDuel = err => [401, 402, 403, 429].includes(err.status);

export function readConfig(env) {
  const integer = (name, fallback, min, max) => {
    const n = env[name] == null ? fallback : Number(env[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  const enabled = new Set((env.SCAN_SPORTS || 'cs2').split(',').map(s => s.trim()));
  const sports = SPORTS.filter(s => enabled.has(s.id));
  if (sports.length !== enabled.size) throw new Error('SCAN_SPORTS contains an unknown discipline');
  const minUsd = Number(env.SCAN_MIN_PROFIT_USD ?? 0);
  if (!Number.isFinite(minUsd) || minUsd < 0) throw new Error('SCAN_MIN_PROFIT_USD must be a nonnegative amount');
  return {
    sports, interval: integer('SCAN_SECONDS', 120, 30, 86400) * 1000,
    maxEvents: integer('DUEL_MAX_MATCHES', 3, 1, 50), maxAgeMin: integer('DUEL_MAX_AGE_MIN', 5, 1, 60),
    horizonH: integer('SCAN_HORIZON_H', 24, 1, 72), bankroll: integer('SCAN_BANKROLL', 100, 1, 100000),
    minProfit: integer('SCAN_MIN_PROFIT_BPS', 100, 0, 10000) / 100,
    minUsd,
    stateFile: env.SCAN_STATE_FILE || './alerts-state.json',
  };
}

export function createScanner({ duel, predict, config, getPolyEvents = polyEvents, getPolyBooks = polyBooks,
  now = Date.now, log = console.error }) {
  // Retain fixture schedules across scans. Quotes and depth are fetched for every scan.
  const schedules = new Map();
  let duelSports, sportsAt = 0;
  async function source(label, operation, fallback, duelSource = false) {
    try { return await operation(); }
    catch (error) {
      if (duelSource && fatalDuel(error)) throw error;
      // Do not write URLs, keys, or error bodies from API requests to the service logs.
      log(`${label}: запрос не выполнен${error.status ? ' (' + error.status + ')' : ''}`);
      return fallback;
    }
  }

  return async function scan() {
    const started = now();
    const horizon = started + config.horizonH * 3600e3;
    if (!duelSports || started - sportsAt >= 12 * 3600e3) {
      duelSports = await duel.sports();
      sportsAt = now();
    }
    const variants = config.sports.map(sp => PREDICT_VARIANTS[sp.id]).filter(Boolean);
    const categories = predict && variants.length
      ? await source('Predict.fun: события', () => predict.categories(variants), []) : [];
    const pairs = [];
    for (const sp of config.sports) {
      const sport = duelSports.find(s => sp.duel.test(s.title || ''));
      if (!sport?.events) continue;
      const gamma = await source('Polymarket: ' + sp.label, () => getPolyEvents(sp.series), []);
      const polyGames = mergePolyGames(gamma.map(e => parsePolyEvent(e, sp, started))
        .filter(g => !g.skip && g.markets.size && +g.start <= horizon));
      const predictGames = [...new Map(categories.map(c => parsePredictCategory(c, sp, started))
        .filter(g => g && +g.start <= horizon).map(g => [g.id, g])).values()];
      if (!polyGames.length && !predictGames.length) continue;
      if (!schedules.has(sport.key) || started - schedules.get(sport.key).at >= DISCOVERY_MS) {
        const events = await source('Duel: расписание ' + sp.label, () => duel.events(sport.key), null, true);
        schedules.set(sport.key, { at: events ? now() : 0, events: events || [] });
      }
      const stubs = schedules.get(sport.key).events.map(e => duelEventStub(e, started)).filter(Boolean);
      for (const games of [polyGames, predictGames]) {
        for (const pair of matchGames(games, stubs).pairs) pairs.push({ ...pair, dSport: sport.key, sp });
      }
    }

    const { accepted } = partitionVenueClaims(pairs);
    const selected = new Map();
    for (const pair of accepted.sort((a, b) => a.poly.start - b.poly.start)) {
      const fixture = JSON.stringify([pair.dSport, pair.duel.id]);
      if (!selected.has(fixture) && selected.size >= config.maxEvents) continue;
      if (!selected.has(fixture)) selected.set(fixture, []);
      selected.get(fixture).push(pair);
    }
    const bySport = new Map();
    for (const group of selected.values()) {
      const { dSport, duel: fixture } = group[0];
      if (!bySport.has(dSport)) bySport.set(dSport, new Map());
      bySport.get(dSport).set(fixture.id, group);
    }

    const matched = [], polyTokens = [], predictLegs = [];
    for (const [sport, fixtures] of bySport) {
      const order = schedules.get(sport).events.map(e => String(e.id));
      const odds = await source('Duel: коэффициенты', () => duel.oddsFor(sport, [...fixtures.keys()], order), [], true);
      for (const raw of odds) {
        for (const p of fixtures.get(String(raw?.id)) || []) {
          const d = parseDuelEvent(raw, now(), p.sp.profile);
          const fresh = !d.skip && matchGames([p.poly], [d]).pairs[0];
          if (!fresh) continue;
          const keys = new Set([...d.markets.values()].map(m => toPolyFrame(m, fresh.perm).key));
          for (const market of p.poly.markets.values()) {
            if (!keys.has(market.key)) continue;
            if (p.poly.src === 'predict') predictLegs.push(...market.outs);
            else polyTokens.push(...market.outs.map(o => o.token));
          }
          matched.push({ ...fresh, sp: p.sp, dSport: sport });
        }
      }
    }

    const [polyDepth, predictDepth] = await Promise.all([
      source('Polymarket: стаканы', () => getPolyBooks(polyTokens), new Map()),
      predict && predictLegs.length ? source('Predict.fun: стаканы', () => predict.books(predictLegs), new Map()) : new Map(),
    ]);
    const books = new Map([...polyDepth, ...predictDepth].filter(([token, b]) =>
      freshBook(b, token.startsWith('predict:') ? 'predict' : 'poly', now(), BOOK_AGE_MS)));
    return matched.flatMap(pair => {
      const at = now();
      if (Math.min(pair.poly.start, pair.duel.start) <= at) return [];
      const rows = comparePair(pair, books, { ...config, settlementRisk: pair.sp.risk }, at);
      return rows.filter(r => r.arb).map(r => ({
        ...r, sportLabel: pair.sp.label, dSport: pair.dSport, risk: pair.sp.risk,
        bookAt: bookTime(books.get(r.polyLeg.token), r.poly.src),
        verifyBeforeSend: needsVerification(r, books.get(r.polyLeg.token), at, BOOK_AGE_MS),
      }));
    }).sort((a, b) => b.profitUsd - a.profitUsd);
  };
}

async function loadHistory(path) {
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    return new Map(saved.filter(([, entry]) => Date.now() - entry.at < 172_800_000));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

async function saveHistory(path, map, now) {
  const tmp = path + '.tmp';
  for (const [id, entry] of map) if (now - entry.at >= 172_800_000) map.delete(id);
  await writeFile(tmp, JSON.stringify([...map]), { mode: 0o600 });
  await rename(tmp, path);
}

export async function alertRows(rows, alerted, { send, persist, verify, minUsd = 0, minProfit = 0, maxAgeMin, now = Date.now, pause = () => sleep(1100) }) {
  const queue = new Map(rows.map(row => [row.id, row]));
  await drainAlerts(queue, alerted, {
    lookup: async row => {
      const at = now();
      if (row.profitUsd < minUsd || row.profitPct < minProfit || !shouldAlert(alerted, row.id, row.profitPct, at)
          || !Number.isFinite(row.bookAt) || row.bookAt > at || at - row.bookAt > BOOK_AGE_MS || Math.min(row.poly.start, row.duel.start) <= at
          || isStale(row.duelLeg.updated ?? row.duel.updated, maxAgeMin, at)) return null;
      if (row.verifyBeforeSend) {
        const checked = await verify(row);
        if (checked.status !== 'ready' || checked.row.profitUsd < minUsd || checked.row.profitPct < minProfit) return null;
        return { pct: checked.row.profitPct, row: { ...checked.row, sportLabel: row.sportLabel } };
      }
      return { pct: row.profitPct, row };
    },
    send: ({ row }) => send(
      arbMessage(row, { bankroll: row.spent, sportLabel: row.sportLabel }), linkButtons(row.poly.url, row.duel.url),
    ),
    // drainAlerts also supports browser storage, while this callback writes durable history.
    persist, pause, now,
  });
}

async function main() {
  const env = process.env, config = readConfig(env);
  const once = process.argv.includes('--once'), dryRun = process.argv.includes('--dry-run');
  const required = ['DUEL_API_KEY', ...dryRun ? [] : ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']];
  for (const name of required) if (!env[name]?.trim()) throw new Error(`Missing ${name}`);

  const path = resolve(config.stateFile);
  if (!dryRun) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const alerted = dryRun ? new Map() : await loadHistory(path);
  const duel = new DuelApi(env.DUEL_API_KEY.trim(), { log: console.error });
  const predict = env.PREDICT_API_KEY?.trim() ? new PredictApi(env.PREDICT_API_KEY.trim()) : null;
  const scan = createScanner({ duel, predict, config });
  let stopped = false, telegramRetryAt = 0;
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; stop.abort(); });
  do {
    const start = Date.now(), credits = duel.spent;
    try {
      const rows = await scan();
      if (dryRun) for (const r of rows) console.log(r.poly.title, r.label, r.profitPct.toFixed(2) + '%', r.poly.src);
      else if (!stopped && Date.now() >= telegramRetryAt) {
        try {
          await alertRows(rows, alerted, {
            minUsd: config.minUsd, minProfit: config.minProfit, maxAgeMin: config.maxAgeMin,
            verify: async row => {
              try {
                return await verifyQuote(row, { duel, predict, sport: row.dSport,
                  settings: { ...config, settlementRisk: row.risk }, maxBookAge: BOOK_AGE_MS });
              } catch {
                console.error('Не удалось перепроверить вилку');
                return { status: 'unavailable' };
              }
            },
            send: (text, buttons) => sendTelegram(env.TELEGRAM_BOT_TOKEN.trim(), env.TELEGRAM_CHAT_ID.trim(), text, buttons),
            persist: (map, at) => saveHistory(path, map, at),
          });
        } catch (error) {
          telegramRetryAt = Date.now() + Math.max(60, error.retryAfter || 0) * 1000;
          if (once) throw error;
          console.error('Уведомления: ошибка отправки или записи состояния');
        }
      }
      console.log(`${new Date().toISOString()} · вилок: ${rows.length} · кредитов Duel: ~${duel.spent - credits}`);
    } catch (error) {
      if (once || [401, 402, 403].includes(error.status)) throw error;
      console.error('Сканирование не завершено' + (error.status ? ' (' + error.status + ')' : ''));
    }
    if (!once && !stopped) await sleep(Math.max(1000, config.interval - (Date.now() - start)), undefined, { signal: stop.signal }).catch(e => {
      if (e.name !== 'AbortError') throw e;
    });
  } while (!once && !stopped);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.status ? 'Ошибка API (' + error.status + ')' : error.message);
    process.exitCode = 1;
  });
}
