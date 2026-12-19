// Tests de multimoneda, caché de 12 h y congelamiento al pagar. Correr con:  node tests/fx.test.js
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const Fx = require(path.join(__dirname, '..', 'fx.js'));
const { computeTripBudget } = require(path.join(__dirname, '..', 'budget.js'));

const results = [];
const pending = [];
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pending.push(out.then(() => results.push({ name, ok: true }), (err) => results.push({ name, ok: false, err })));
    } else {
      results.push({ name, ok: true });
    }
  } catch (err) {
    results.push({ name, ok: false, err });
  }
}

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.005, `${msg || ''} esperado ${b}, obtenido ${a}`);
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-19T12:00:00Z');

const fxAt = (ms, rates, extra) => ({ ratesPerUsd: rates, fetchedAt: new Date(ms).toISOString(), arsType: 'oficial', sources: {}, missing: [], ...(extra || {}) });
const RATES_A = { ARS: 1000, EUR: 0.9, BRL: 5, GBP: 0.8 };
const RATES_B = { ARS: 1500, EUR: 0.8, BRL: 6, GBP: 0.75 };

function makeDays(n, closed) {
  const closedSet = new Set(closed || []);
  return Array.from({ length: n }, (_, i) => ({ date: `2026-12-${String(23 + i).padStart(2, '0')}`, isClosed: closedSet.has(i) }));
}
let seq = 0;
function act(dayIndex, amount, currency, extra) {
  seq += 1;
  return {
    id: `f${seq}`,
    date: `2026-12-${String(23 + dayIndex).padStart(2, '0')}`,
    amount,
    currency,
    status: 'a_pagar',
    ...(extra || {})
  };
}

// ---------- Caché de 12 h ----------
test('la caché dura 12 h: dentro de ese plazo no se vuelve a consultar', () => {
  assert.equal(Fx.FX_CACHE_TTL_MS, 12 * HOUR);
  const fx = fxAt(T0, RATES_A);
  assert.equal(Fx.needsFxRefresh(fx, T0 + 1 * HOUR, 'oficial'), false);
  assert.equal(Fx.needsFxRefresh(fx, T0 + 11.9 * HOUR, 'oficial'), false);
  assert.equal(Fx.isFxFresh(fx, T0 + 11.9 * HOUR), true);
  assert.equal(Fx.needsFxRefresh(fx, T0 + 12 * HOUR, 'oficial'), true);
  assert.equal(Fx.isFxFresh(fx, T0 + 12 * HOUR), false);
});

test('sin caché, con otro tipo de dólar o con monedas faltantes se consulta antes', () => {
  assert.equal(Fx.needsFxRefresh(null, T0, 'oficial'), true);
  assert.equal(Fx.needsFxRefresh(Fx.emptyFx('oficial'), T0, 'oficial'), true);
  assert.equal(Fx.needsFxRefresh(fxAt(T0, RATES_A), T0 + HOUR, 'blue'), true, 'cambió el tipo de dólar:');
  const partial = fxAt(T0, RATES_A, { missing: ['BRL'] });
  assert.equal(Fx.needsFxRefresh(partial, T0 + 0.5 * HOUR, 'oficial'), false);
  assert.equal(Fx.needsFxRefresh(partial, T0 + 1 * HOUR, 'oficial'), true, 'faltó una moneda: reintenta a la hora:');
});

test('entre dos cachés gana la más reciente', () => {
  const a = fxAt(T0, RATES_A);
  const b = fxAt(T0 + HOUR, RATES_B);
  assert.equal(Fx.newerFx(a, b), b);
  assert.equal(Fx.newerFx(b, a), b);
  assert.equal(Fx.newerFx(Fx.emptyFx(), a), a);
});

// ---------- Cotización vigente ----------
test('cotización vigente: caché → tabla manual → referencia', () => {
  const manual = [
    { date: '2026-12-10', currency: 'EUR', ratePerUsd: 0.95 },
    { date: '2026-12-18', currency: 'EUR', ratePerUsd: 0.93 },
    { date: '2027-01-05', currency: 'EUR', ratePerUsd: 0.91 }
  ];
  assert.deepEqual(Fx.resolveCurrentRate('USD', {}), { rate: 1, source: 'usd' });
  const fromCache = Fx.resolveCurrentRate('EUR', { fx: fxAt(T0, RATES_A), manualRates: manual });
  assert.equal(fromCache.rate, 0.9);
  assert.equal(fromCache.source, 'cache');
  const fromTable = Fx.resolveCurrentRate('EUR', { fx: Fx.emptyFx(), manualRates: manual, today: '2026-12-19' });
  assert.equal(fromTable.rate, 0.93, 'la última cargada hasta hoy:');
  assert.equal(fromTable.source, 'table');
  const fallback = Fx.resolveCurrentRate('BRL', { fx: Fx.emptyFx(), manualRates: manual });
  assert.equal(fallback.source, 'fallback', 'falta la tasa: valor de referencia seguro');
  assert.ok(fallback.rate > 0);
  assert.equal(Fx.normalizeCurrency('R$'), 'BRL');
});

// ---------- Actividades: pagado congelado / no pagado con caché ----------
test('no pagado sin cotización manual: usa la caché y cambia solo cuando cambia la caché', () => {
  const eur = act(0, 90, 'EUR', { status: 'a_pagar' });
  const a = Fx.resolveActivityFx(eur, { fx: fxAt(T0, RATES_A) });
  near(a.amountUsd, 100);
  near(a.amountArs, 100000);
  assert.equal(a.rateSource, 'cache');
  assert.equal(a.frozen, false);
  // misma caché → mismo valor (no cambia en cada render)
  assert.deepEqual(Fx.resolveActivityFx(eur, { fx: fxAt(T0, RATES_A) }), a);
  const b = Fx.resolveActivityFx(eur, { fx: fxAt(T0 + 13 * HOUR, RATES_B) });
  near(b.amountUsd, 112.5);
  near(b.amountArs, 168750);
});

test('no pagado con cotización manual: se respeta la manual', () => {
  const ars = act(0, 120000, 'ARS', { status: 'estimado', manualRate: 1200 });
  const r = Fx.resolveActivityFx(ars, { fx: fxAt(T0, RATES_A) });
  near(r.amountUsd, 100);
  assert.equal(r.rateSource, 'manual');
  near(r.amountArs, 120000, 'un monto en ARS es su propio equivalente:');
});

test('pagado: se congela en USD y ARS con la cotización del pago y no cambia después', () => {
  const brl = act(0, 500, 'BRL', { status: 'confirmado' });
  const lock = Fx.buildPaymentLock(brl, { ratePerUsd: 5, arsPerUsd: 1000, paidAt: '2026-12-19T12:00:00.000Z' });
  assert.deepEqual(lock, {
    paidAt: '2026-12-19T12:00:00.000Z',
    fxAtPaymentUsd: 5,
    lockedUsdAmount: 100,
    fxAtPaymentArs: 200,
    lockedArsAmount: 100000
  });
  const paid = { ...brl, ...lock };
  const before = Fx.resolveActivityFx(paid, { fx: fxAt(T0, RATES_A) });
  const after = Fx.resolveActivityFx(paid, { fx: fxAt(T0 + 48 * HOUR, RATES_B) });
  assert.deepEqual(after, before);
  assert.equal(after.frozen, true);
  near(after.amountUsd, 100);
  near(after.amountArs, 100000);
});

test('pagado en USD: congela su equivalente en ARS', () => {
  const usd = act(0, 50, 'USD', { status: 'confirmado' });
  const lock = Fx.buildPaymentLock(usd, { arsPerUsd: 1400, paidAt: 'x' });
  near(lock.lockedUsdAmount, 50);
  near(lock.lockedArsAmount, 70000);
  near(lock.fxAtPaymentArs, 1400);
  const r = Fx.resolveActivityFx({ ...usd, ...lock }, { fx: fxAt(T0, RATES_B) });
  near(r.amountArs, 70000, 'no usa la cotización ARS nueva:');
});

test('reconcile: Confirmado se congela, A pagar se descongela, Suspendido conserva', () => {
  const ctx = { fx: fxAt(T0, RATES_A), nowIso: '2026-12-19T15:00:00.000Z' };
  const input = [
    act(0, 90, 'EUR', { id: 'c', status: 'confirmado' }),
    act(0, 90, 'EUR', { id: 'p', status: 'a_pagar', ...Fx.buildPaymentLock({ amount: 90, currency: 'EUR' }, { ratePerUsd: 0.5, arsPerUsd: 900 }) }),
    act(0, 90, 'EUR', { id: 's', status: 'suspendido', statusBeforeSuspend: 'confirmado', ...Fx.buildPaymentLock({ amount: 90, currency: 'EUR' }, { ratePerUsd: 0.5, arsPerUsd: 900 }) })
  ];
  const frozenInput = JSON.stringify(input);
  const out = Fx.reconcileActivities(input, ctx);
  assert.equal(JSON.stringify(input), frozenInput, 'no modifica la lista recibida');

  const [c, p, s] = out;
  assert.equal(c.paidAt, '2026-12-19T15:00:00.000Z');
  near(c.lockedUsdAmount, 100);
  near(c.lockedArsAmount, 100000);
  assert.equal(c.fxRateSource, 'locked');

  assert.equal(Fx.hasPaymentLock(p), false, 'A pagar no queda congelado');
  near(p.amountUsd, 100, 'vuelve a la cotización vigente:');
  assert.equal(p.fxRateSource, 'cache');

  assert.equal(Fx.hasPaymentLock(s), true, 'suspendido conserva el pago congelado');
  near(s.amountUsd, 180);

  // Aplicarlo dos veces da lo mismo (determinista)
  assert.deepEqual(Fx.reconcileActivities(out, ctx), out);
});

test('reconcile: pago viejo sin equivalente ARS se completa una vez, y nunca con el valor de referencia', () => {
  const old = act(0, 100, 'USD', { status: 'confirmado', lockedUsdAmount: 100, fxAtPaymentUsd: 1, paidAt: null });
  const noRate = Fx.reconcileActivities([old], { fx: Fx.emptyFx() })[0];
  assert.equal(noRate.lockedArsAmount, undefined, 'sin cotización real no se inventa');
  const withRate = Fx.reconcileActivities([old], { fx: fxAt(T0, RATES_A) })[0];
  near(withRate.lockedArsAmount, 100000);
  const later = Fx.reconcileActivities([withRate], { fx: fxAt(T0 + 24 * HOUR, RATES_B) })[0];
  near(later.lockedArsAmount, 100000, 'una vez completado, queda congelado:');
});

test('presupuesto global en otra moneda: se pasa a USD con la cotización vigente', () => {
  const g = Fx.resolveGlobalBudgetUsd({ amount: 700000, currency: 'ARS' }, { fx: fxAt(T0, RATES_A) });
  near(g.amountUsd, 700);
  assert.equal(g.source, 'cache');
  near(Fx.resolveGlobalBudgetUsd({ amount: 3500, currency: 'BRL' }, { fx: fxAt(T0, RATES_A) }).amountUsd, 700);
  near(Fx.resolveGlobalBudgetUsd({ amount: 700, currency: 'USD' }, {}).amountUsd, 700);
});

// ---------- Motor presupuestario con monedas ----------
test('motor: monto global en ARS + actividades en EUR/BRL, base diaria y saldo cuadran', () => {
  const fx = fxAt(T0, RATES_A);
  const acts = [act(0, 90, 'EUR', { status: 'a_pagar' }), act(1, 250, 'BRL', { status: 'estimado' })];
  const r = computeTripBudget({ globalBudget: { amount: 700000, currency: 'ARS' }, days: makeDays(7), activities: acts, fx });
  near(r.globalBudgetUsd, 700);
  assert.equal(r.globalBudget.currency, 'ARS');
  near(r.days[0].availableUsd, 100);
  near(r.days[0].spentUsd, 100, '90 EUR ÷ 0,9:');
  near(r.days[1].spentUsd, 50, '250 BRL ÷ 5:');
  near(r.remainingUsd, 550);
  near(r.activityRoles[acts[0].id].amountArs, 100000);
});

test('motor: Considerar global con una reserva en EUR descuenta su equivalente del monto global', () => {
  const fx = fxAt(T0, RATES_A);
  const flight = act(1, 126, 'EUR', { status: 'a_pagar', isGlobal: true });
  const r = computeTripBudget({ globalBudget: { amount: 700, currency: 'USD' }, days: makeDays(7), activities: [flight], fx });
  near(r.globalActivitiesUsd, 140);
  r.days.forEach((d) => near(d.availableUsd, 80, '(700 − 140) ÷ 7:'));
  near(r.days[1].spentUsd, 0);
});

test('motor: una nueva cotización mueve lo pendiente pero no lo pagado', () => {
  const days = makeDays(4);
  const paid = { ...act(0, 90, 'EUR', { status: 'confirmado' }), ...Fx.buildPaymentLock({ amount: 90, currency: 'EUR' }, { ratePerUsd: 0.9, arsPerUsd: 1000 }) };
  const pendingAct = act(1, 90, 'EUR', { status: 'a_pagar' });
  const r1 = computeTripBudget({ globalBudget: { amount: 400, currency: 'USD' }, days, activities: [paid, pendingAct], fx: fxAt(T0, RATES_A) });
  const r2 = computeTripBudget({ globalBudget: { amount: 400, currency: 'USD' }, days, activities: [paid, pendingAct], fx: fxAt(T0 + 13 * HOUR, RATES_B) });
  near(r1.days[0].spentUsd, 100);
  near(r2.days[0].spentUsd, 100, 'el pagado no cambia:');
  near(r1.days[1].spentUsd, 100);
  near(r2.days[1].spentUsd, 112.5, 'el pendiente sigue la cotización nueva:');
});

test('motor: Cerrar/Abrir día con montos en otra moneda sigue siendo determinista', () => {
  const fx = fxAt(T0, RATES_A);
  const acts = [act(0, 36, 'EUR', { status: 'confirmado', ...Fx.buildPaymentLock({ amount: 36, currency: 'EUR' }, { ratePerUsd: 0.9, arsPerUsd: 1000 }) })];
  const base = { globalBudget: { amount: 400000, currency: 'ARS' }, activities: acts, fx };
  const open = computeTripBudget({ ...base, days: makeDays(4) });
  const closed = computeTripBudget({ ...base, days: makeDays(4, [0]) });
  near(open.days[0].balanceUsd, 60, '100 − (36 EUR ÷ 0,9 = 40):');
  [1, 2, 3].forEach((i) => near(closed.days[i].availableUsd, 120));
  assert.deepEqual(computeTripBudget({ ...base, days: makeDays(4) }), open);
});

// ---------- Consulta online (con fetch simulado) ----------
function fakeFetch(routes) {
  return async (url) => {
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const handler = key ? routes[key] : null;
    if (!handler) throw new Error(`sin ruta ${url}`);
    if (handler instanceof Error) throw handler;
    return { ok: true, status: 200, json: async () => handler };
  };
}

test('fetchLiveRates: combina dolarapi (ARS) y open.er-api (EUR, BRL, GBP)', async () => {
  const fx = await Fx.fetchLiveRates({
    arsType: 'oficial',
    nowMs: T0,
    fetchImpl: fakeFetch({
      'https://dolarapi.com/v1/dolares/oficial': { compra: 1400, venta: 1450 },
      'https://open.er-api.com/v6/latest/USD': { result: 'success', rates: { ARS: 1430, EUR: 0.86, BRL: 5.4, GBP: 0.74 } }
    })
  });
  assert.deepEqual(fx.ratesPerUsd, { ARS: 1450, EUR: 0.86, BRL: 5.4, GBP: 0.74 });
  assert.equal(fx.fetchedAt, new Date(T0).toISOString());
  assert.equal(fx.sources.ARS, 'dolarapi:oficial');
  assert.deepEqual(fx.missing, []);
});

test('fetchLiveRates: si falla una fuente, conserva la tasa anterior y lo marca como faltante', async () => {
  const previous = fxAt(T0 - 20 * HOUR, RATES_A);
  const fx = await Fx.fetchLiveRates({
    arsType: 'oficial',
    previous,
    nowMs: T0,
    fetchImpl: fakeFetch({
      'https://dolarapi.com/v1/dolares/oficial': { compra: 1400, venta: 1450 },
      'https://open.er-api.com/v6/latest/USD': new Error('caído')
    })
  });
  assert.equal(fx.ratesPerUsd.ARS, 1450);
  assert.equal(fx.ratesPerUsd.EUR, 0.9, 'EUR de la caché anterior:');
  assert.equal(fx.sources.EUR, 'previous');
  assert.deepEqual(fx.missing.sort(), ['BRL', 'EUR', 'GBP']);
});

test('fetchLiveRates: si no responde ninguna fuente, lanza error (la app conserva la caché)', async () => {
  await assert.rejects(
    Fx.fetchLiveRates({ arsType: 'oficial', fetchImpl: fakeFetch({}) }),
    /No se pudo conectar/
  );
});

Promise.all(pending).then(() => {
  const failed = results.filter((r) => !r.ok);
  results.forEach((r) => console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err.message}`}`));
  console.log(`\n${results.length - failed.length}/${results.length} tests OK`);
  process.exit(failed.length ? 1 : 0);
});
