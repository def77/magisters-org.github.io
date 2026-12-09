// Runs against index.html and its actual event handlers. All provider responses stay in this browser.
const transport = window.fetch.bind(window);
const $ = selector => document.querySelector(selector);
function check(condition, message) { if (!condition) throw new Error(message); }
async function until(assertion) {
  for (let n = 0; n < 150; n++) {
    if (assertion()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out: ' + assertion);
}
async function exercise() {
  const start = new Date(Date.now() + 3600000).toISOString();
  const event = { id: 'p', slug: 'alpha-bravo', title: 'Alpha vs Bravo (BO3)', startTime: start,
    markets: [{ id: 'm', sportsMarketType: 'moneyline', outcomes: ['Alpha', 'Bravo'],
      clobTokenIds: ['up', 'down'], feesEnabled: false }] };
  const fixture = { id: 'd', home_team: 'Bravo', away_team: 'Alpha', commence_time: start };
  const routes = [], messages = [];
  let odds = 2, lag = 0;
  const duel = () => ({ ...fixture, bookmakers: [{ key: 'duel', last_update: new Date().toISOString(),
    markets: [{ key: 'm_186', outcomes: [{ name: 'Bravo', price: odds }, { name: 'Alpha', price: 1.6 }] }] }] });
  window.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    routes.push(path);
    let data;
    switch (path) {
      case '/events': data = [event]; break;
      case '/v4/sports': data = [{ key: 'cs', title: 'Counter-Strike', events: 1 }]; break;
      case '/v4/sports/cs/events': data = [fixture]; break;
      case '/v4/sports/cs/odds': data = [duel()]; break;
      case '/v4/events/d': data = duel(); break;
      case '/account': data = { credits: { remaining: 100 } }; break;
      case '/books': data = [{ asset_id: 'up', min_order_size: '5', timestamp: String(Date.now() - lag),
        asks: [{ price: '0.60', size: '1000' }, { price: '0.40', size: '5' }],
        bids: [{ price: '0.01', size: '20' }, { price: '0.39', size: '10' }] }]; break;
      case '/botfixture/sendMessage': messages.push(init.body.get('text')); data = { ok: true }; break;
      default: throw new Error('Unexpected request: ' + path);
    }
    return Response.json(data);
  };
  localStorage.setItem('duelpoly.settings.v2', JSON.stringify({ sports: ['cs2'], duelKey: 'fixture',
    tgToken: 'fixture', tgChat: 'fixture', tgMinProfit: 1, tgMinUsd: 2 }));
  await import('/js/app.js');
  $('#scanBtn').click();
  await until(() => $('#arbBody tr[data-pick]'));
  $('#arbBody tr[data-pick]').click();
  check($('#cpState').textContent.includes('+$0.50'), 'coupon size');
  check($('#cpLadder').textContent.includes('спред 0.010'), 'numeric sorted ladder');
  $('#kUsd').value = '50'; $('#kUsd').dispatchEvent(new Event('input', { bubbles: true }));
  check($('#cpOut').textContent.includes('+$0.50'), 'editing the coupon amount respects depth');
  $('.calc-open').click();
  check($('#cOut').textContent.includes('Доступно $4.50 из $100'), 'calculator follows depth');
  check($('#cOut').textContent.includes('+$0.50'), 'calculator profit');
  $('#cSource').value = 'manual'; $('#cSource').dispatchEvent(new Event('change'));
  check($('#cOut').textContent.includes('+$11.11'), 'explicit hypothetical scenario');
  $('#cReset').click();
  check($('#cOut').textContent.includes('+$0.50'), 'return to order book');
  let mark = routes.length;
  $('#cpCheck').click();
  await until(() => !$('#cpCheck').disabled);
  check(routes.slice(mark).sort().join() === '/books,/v4/events/d', 'check only selected fixture and book');
  check(!messages.length, 'USD minimum suppresses alert');
  $('#tgMinUsd').value = '0.5'; $('#tgMinUsd').dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => messages.length === 1);
  check(messages[0].includes('$0.50'), 'alert with both thresholds satisfied');
  check(routes.filter(p => p === '/v4/events/d').length === 2, 'suspicious alert fetched fresh odds');
  lag = 600000;
  $('#cpCheck').click();
  await until(() => $('#cpState').textContent.includes('Свежие данные недоступны'));
  check(!$('#arbBody tr[data-pick]'), 'old source snapshot cannot create an arb');
  lag = 0; odds = 1.5;
  $('#cpCheck').click();
  await until(() => $('#cpState').textContent.includes('Вилка исчезла'));
  check(!$('#arbBody tr[data-pick]'), 'vanished opportunity removed');
  $('[data-tab="all"]').click();
  $('#lossOnly').click();
  check($('#allBody .neg'), 'a negative comparison remains visible in loss-only mode');
  check($('#allBody').textContent.includes('до комиссий'), 'comparison shows return before fees');
  check(messages.length === 1, 'negative comparison never sends an alert');
}
try {
  await exercise();
  await transport('/result', { method: 'POST', body: JSON.stringify({ ok: true }) });
} catch (error) {
  await transport('/result', { method: 'POST', body: JSON.stringify({ error: error.stack }) });
}
