// Tests del cálculo de presupuesto. Correr con:  node tests/budget.test.js
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { computeTripBudget, countsAsSpending, splitEvenly } = require(path.join(__dirname, '..', 'budget.js'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err });
  }
}

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.005, `${msg || ''} esperado ${b}, obtenido ${a}`);
const sum = (arr, key) => Math.round(arr.reduce((s, x) => s + x[key] * 100, 0)) / 100;

function makeDays(n, closed) {
  const closedSet = new Set(closed || []);
  return Array.from({ length: n }, (_, i) => ({
    date: `2026-12-${String(23 + i).padStart(2, '0')}`,
    isClosed: closedSet.has(i)
  }));
}

let seq = 0;
function act(dayIndex, amountUsd, extra) {
  seq += 1;
  return {
    id: `a${seq}`,
    date: `2026-12-${String(23 + dayIndex).padStart(2, '0')}`,
    amountUsd,
    status: 'confirmado',
    ...(extra || {})
  };
}

// Invariante: lo que queda en cada día después de los repartos suma exactamente el saldo global
function assertConservation(r) {
  near(sum(r.days, 'netUsd'), r.remainingUsd, 'Σ neto de los días = saldo global:');
  near(r.remainingUsd, r.globalBudgetUsd - r.totalSpentUsd, 'saldo global = monto global − gasto total:');
  if (r.days.length) near(r.days[r.days.length - 1].runningNetUsd, r.remainingUsd, 'acumulado final = saldo global:');
}

test('splitEvenly reparte en partes iguales y suma exacto (también negativo)', () => {
  assert.deepEqual(splitEvenly(1000, 3), [333, 333, 334]);
  assert.deepEqual(splitEvenly(-1000, 3), [-333, -333, -334]);
  assert.equal(splitEvenly(147371, 7).reduce((a, b) => a + b, 0), 147371);
  assert.deepEqual(splitEvenly(500, 0), []);
});

test('estados que cuentan como gasto', () => {
  assert.equal(countsAsSpending('confirmado'), true);
  assert.equal(countsAsSpending('a_pagar'), true);
  assert.equal(countsAsSpending('estimado'), true);
  assert.equal(countsAsSpending('suspendido'), false);
});

test('presupuesto base = monto global ÷ días', () => {
  const r = computeTripBudget({ globalBudgetUsd: 700, days: makeDays(7), activities: [] });
  r.days.forEach((d) => near(d.availableUsd, 100));
  assertConservation(r);
});

test('Considerar global: se descuenta del global y sale del día; al desmarcar vuelve', () => {
  const flight = act(1, 140);
  const days = makeDays(7);
  const daily = computeTripBudget({ globalBudgetUsd: 700, days, activities: [flight] });
  near(daily.days[1].spentUsd, 140);
  near(daily.days[0].availableUsd, 100);

  const global = computeTripBudget({ globalBudgetUsd: 700, days, activities: [{ ...flight, isGlobal: true }] });
  near(global.globalActivitiesUsd, 140);
  near(global.days[1].spentUsd, 0, 'el vuelo global no cuenta en el día:');
  global.days.forEach((d) => near(d.availableUsd, 80, 'base (700−140)/7:'));
  assertConservation(global);

  const back = computeTripBudget({ globalBudgetUsd: 700, days, activities: [{ ...flight, isGlobal: false }] });
  assert.deepEqual(back.days, daily.days);
});

test('un estimado marcado como global se descuenta del monto global', () => {
  const r = computeTripBudget({ globalBudgetUsd: 500, days: makeDays(5), activities: [act(2, 100, { status: 'estimado', isGlobal: true })] });
  near(r.globalActivitiesUsd, 100);
  r.days.forEach((d) => near(d.availableUsd, 80));
  assertConservation(r);
});

test('actividades fuera del rango del viaje se toman como globales', () => {
  const r = computeTripBudget({
    globalBudgetUsd: 700,
    days: makeDays(7),
    activities: [{ id: 'seguro', date: '2026-12-09', amountUsd: 70, status: 'confirmado' }]
  });
  near(r.globalActivitiesUsd, 70);
  near(r.outOfRangeUsd, 70);
  near(r.days[0].availableUsd, 90);
  assertConservation(r);
});

test('confirmado, A pagar y estimado cuentan siempre; suspendido y eliminado no', () => {
  const acts = [
    act(0, 50, { status: 'suspendido' }),
    act(0, 30, { status: 'estimado' }),
    act(0, 20, { status: 'a_pagar' }),
    act(0, 10, { status: 'confirmado' })
  ];
  const r = computeTripBudget({ globalBudgetUsd: 300, days: makeDays(3), activities: acts });
  near(r.days[0].spentUsd, 60, 'estimado 30 + a pagar 20 + confirmado 10:');
  assertConservation(r);

  // Suspender el "A pagar": deja de contar
  const suspended = computeTripBudget({
    globalBudgetUsd: 300,
    days: makeDays(3),
    activities: acts.map((a) => (a.status === 'a_pagar' ? { ...a, status: 'suspendido' } : a))
  });
  near(suspended.days[0].spentUsd, 40);

  // Eliminar el estimado: deja de contar
  const deleted = computeTripBudget({ globalBudgetUsd: 300, days: makeDays(3), activities: acts.filter((a) => a.status !== 'estimado') });
  near(deleted.days[0].spentUsd, 30);
  assertConservation(suspended);
  assertConservation(deleted);
});

test('exceso: se reparte solo entre los días siguientes abiertos, sin cerrar el día', () => {
  const r = computeTripBudget({ globalBudgetUsd: 500, days: makeDays(5), activities: [act(1, 180)] });
  near(r.days[1].balanceUsd, -80);
  assert.equal(r.days[1].transferKind, 'excess');
  assert.equal(r.days[1].transferRecipients, 3);
  near(r.days[0].availableUsd, 100, 'el día anterior no se toca:');
  // 80 ÷ 3 en centavos: 26,66 + 26,67 + 26,67
  assert.deepEqual([2, 3, 4].map((i) => r.days[i].availableUsd), [73.34, 73.33, 73.33]);
  near(r.days[1].netUsd, 0);
  assertConservation(r);
});

test('exceso que hace pasarse también al día siguiente: se encadena hacia adelante', () => {
  const r = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4), activities: [act(0, 250), act(1, 60)] });
  // Día 1: 100 − 250 = −150 → −50 a cada uno de los 3 días siguientes
  near(r.days[1].availableUsd, 50);
  // Día 2: 50 − 60 = −10 → −5 a cada uno de los 2 siguientes
  near(r.days[2].availableUsd, 45);
  near(r.days[3].availableUsd, 45);
  assertConservation(r);
});

test('exceso en el último día queda en el saldo global', () => {
  const r = computeTripBudget({ globalBudgetUsd: 300, days: makeDays(3), activities: [act(2, 130)] });
  near(r.days[2].balanceUsd, -30);
  assert.equal(r.days[2].transferKind, null);
  near(r.days[2].netUsd, -30);
  near(r.unallocatedUsd, -30);
  assertConservation(r);
});

test('sobrante de un día abierto queda en ese día', () => {
  const r = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4), activities: [act(0, 40)] });
  near(r.days[0].balanceUsd, 60);
  assert.equal(r.days[0].transferKind, null);
  [1, 2, 3].forEach((i) => near(r.days[i].availableUsd, 100));
  assertConservation(r);
});

test('Cerrar día con sobrante: se reparte en partes iguales; Abrir día lo retira sin dobles sumas', () => {
  const activities = [act(0, 40)];
  const open = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4), activities });
  const closed = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4, [0]), activities });
  assert.equal(closed.days[0].transferKind, 'surplus');
  near(closed.days[0].transferOutUsd, 60);
  [1, 2, 3].forEach((i) => near(closed.days[i].availableUsd, 120, `día ${i + 1}:`));
  near(closed.remainingUsd, open.remainingUsd, 'cerrar no cambia el saldo global:');
  assertConservation(closed);

  const reopened = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4), activities });
  assert.deepEqual(reopened, open);
  // cerrar y abrir varias veces siempre da lo mismo
  const again = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4, [0]), activities });
  assert.deepEqual(again, closed);
});

test('Cerrar día sin sobrante (empate o déficit) no reparte ningún plus', () => {
  const tie = computeTripBudget({ globalBudgetUsd: 300, days: makeDays(3, [0]), activities: [act(0, 100)] });
  assert.equal(tie.days[0].transferKind, null);
  near(tie.days[1].availableUsd, 100);
  const deficit = computeTripBudget({ globalBudgetUsd: 300, days: makeDays(3, [0]), activities: [act(0, 130)] });
  assert.equal(deficit.days[0].transferKind, 'excess', 'el déficit se reparte por la regla automática');
  near(deficit.days[1].surplusInUsd, 0);
  near(deficit.days[1].excessInUsd, -15);
  assertConservation(deficit);
});

test('los días cerrados no reciben repartos', () => {
  const r = computeTripBudget({ globalBudgetUsd: 400, days: makeDays(4, [2]), activities: [act(0, 160)] });
  near(r.days[2].availableUsd, 100, 'día 3 cerrado no recibe:');
  near(r.days[2].excessInUsd, 0);
  near(r.days[1].availableUsd, 70);
  // día 4: base 100 − 30 del exceso del día 1 + 100 del sobrante del día 3 (cerrado, sin gastos)
  near(r.days[3].excessInUsd, -30);
  near(r.days[3].surplusInUsd, 100);
  near(r.days[3].availableUsd, 170);
  assertConservation(r);
});

test('caso real de las capturas: Air France en el Día 2', () => {
  const days = makeDays(7);
  const acts = [
    act(0, 53.5), act(0, 25.71, { status: 'a_pagar' }), act(0, 25, { status: 'a_pagar' }), act(0, 17.07, { status: 'estimado' }),
    { ...act(1, 959.28), id: 'airfrance' }, act(1, 25, { status: 'a_pagar' }),
    act(2, 276.65, { status: 'a_pagar' }), act(2, 25, { status: 'a_pagar' }), act(2, 80.28),
    act(3, 36.37), act(3, 25, { status: 'a_pagar' }),
    act(4, 56.83), act(4, 25, { status: 'a_pagar' }),
    act(5, 25, { status: 'a_pagar' }),
    act(6, 176), act(6, 25, { status: 'a_pagar' })
  ];
  const before = computeTripBudget({ globalBudgetUsd: 1473.71, days, activities: acts });
  near(before.days[0].availableUsd, 210.53);
  near(before.days[0].spentUsd, 121.28, 'incluye Museo Frida (estimado 17,07):');
  near(before.days[1].spentUsd, 984.28);
  near(before.days[1].balanceUsd, -773.75);
  near(before.days[2].excessInUsd, -154.75, 'el exceso del Día 2 se reparte entre los 5 días siguientes:');
  assertConservation(before);

  const withGlobal = computeTripBudget({
    globalBudgetUsd: 1473.71,
    days,
    activities: acts.map((a) => (a.id === 'airfrance' ? { ...a, isGlobal: true } : a))
  });
  near(withGlobal.globalActivitiesUsd, 959.28);
  near(withGlobal.days[1].spentUsd, 25);
  near(withGlobal.baseDailyUsd, (1473.71 - 959.28) / 7);
  near(withGlobal.remainingUsd, before.remainingUsd, 'marcar global no cambia el saldo global, solo cómo se reparte:');
  assertConservation(withGlobal);
});

test('invariante con datos al azar: el saldo global siempre cuadra', () => {
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const statuses = ['confirmado', 'a_pagar', 'estimado', 'suspendido'];
  for (let run = 0; run < 300; run += 1) {
    const n = 1 + Math.floor(rand() * 12);
    const closed = [];
    for (let i = 0; i < n; i += 1) if (rand() < 0.35) closed.push(i);
    const acts = [];
    const count = Math.floor(rand() * 25);
    for (let k = 0; k < count; k += 1) {
      acts.push(act(Math.floor(rand() * (n + 2)) - 1, Math.round(rand() * 40000) / 100, {
        status: statuses[Math.floor(rand() * 4)],
        isGlobal: rand() < 0.2
      }));
    }
    const r = computeTripBudget({
      globalBudgetUsd: Math.round(rand() * 300000) / 100,
      days: makeDays(n, closed),
      activities: acts
    });
    assertConservation(r);
    r.days.forEach((d) => {
      if (d.isClosed && d.balanceUsd > 0 && d.transferRecipients > 0) near(d.netUsd, 0, 'sobrante cerrado repartido:');
      if (d.balanceUsd < 0 && d.transferRecipients > 0) near(d.netUsd, 0, 'exceso repartido:');
    });
  }
});

const failed = results.filter((r) => !r.ok);
results.forEach((r) => console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err.message}`}`));
console.log(`\n${results.length - failed.length}/${results.length} tests OK`);
process.exit(failed.length ? 1 : 0);
