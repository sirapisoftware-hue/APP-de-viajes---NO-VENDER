/*
 * ViajeBudget · Cálculo del presupuesto diario y del saldo global.
 *
 * Es una función pura: recibe los datos del viaje y devuelve todos los números ya calculados,
 * sin tocar el estado de la app ni el DOM. La interfaz solo muestra lo que devuelve.
 * Se puede probar con Node:  node tests/budget.test.js
 *
 * Reglas:
 *  1. Una actividad es GLOBAL si está marcada "Considerar global" (isGlobal) o si su fecha cae fuera
 *     de los días del viaje. Las globales se descuentan del monto global y no cuentan en ningún día.
 *  2. Presupuesto base de cada día = (monto global − actividades globales) ÷ cantidad de días del viaje.
 *     Se divide por todos los días (no solo los abiertos) para no contar dos veces los sobrantes
 *     que se reparten al cerrar un día.
 *  3. Disponible del día = base + lo que le llegó de días anteriores (excesos en negativo,
 *     sobrantes de días cerrados en positivo).
 *  4. Exceso (gasto > disponible): se reparte SOLO, en partes iguales, entre los días posteriores
 *     que sigan abiertos. No hace falta cerrar el día.
 *  5. Sobrante (disponible > gasto): se reparte en partes iguales entre los días posteriores abiertos
 *     únicamente cuando el día está CERRADO. Si el día está abierto, el sobrante queda en ese día.
 *  6. Si no hay días posteriores abiertos (por ejemplo, el último día), el exceso o el sobrante
 *     queda en el saldo global.
 *  7. Monedas: la unidad base es el USD. El monto global ({ amount, currency }) y cada actividad
 *     (amount + currency) se pasan a USD con fx.js: lo pagado queda congelado con la cotización del
 *     pago; lo no pagado usa su cotización manual o la vigente (caché de 12 h).
 *
 * Como todo se recalcula a partir de las marcas de cierre (isClosed) y no se guardan repartos,
 * "Abrir día" retira el reparto de su sobrante sin dobles sumas. Los montos se manejan en centavos
 * para que las divisiones en partes iguales cierren exactas.
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const fx = isNode ? require('./fx.js') : root && root.ViajeFx;
  const api = factory(fx);
  if (isNode) module.exports = api;
  if (root) root.ViajeBudget = api;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : null, function (Fx) {
  'use strict';

  if (!Fx) throw new Error('budget.js necesita fx.js (cargalo antes)');

  const STATUS = {
    CONFIRMADO: 'confirmado', // pagado
    A_PAGAR: 'a_pagar', // reservado, falta pagar
    ESTIMADO: 'estimado', // planificado, todavía sin monto real
    SUSPENDIDO: 'suspendido' // suspendido o cancelado
  };

  const STATUS_VALUES = Object.keys(STATUS).map((k) => STATUS[k]);

  /*
   * Qué estados cuentan como GASTO ACTIVO (en el día y en las globales):
   *  - Confirmado: siempre.
   *  - A pagar: siempre (reservado, falta pagar).
   *  - Estimado: siempre (planificado, todavía sin pagar).
   *  - Suspendido: nunca. Una actividad eliminada tampoco cuenta, porque deja de existir.
   * No depende de ningún interruptor ni ajuste.
   * Es la única regla de conteo de la app: todos los totales la usan, así no hay dobles conteos.
   */
  function countsAsSpending(status) {
    return status === STATUS.CONFIRMADO || status === STATUS.A_PAGAR || status === STATUS.ESTIMADO;
  }

  function toCents(usd) {
    const n = Number(usd);
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
  }

  function fromCents(cents) {
    return cents / 100;
  }

  // Divide un monto (en centavos, positivo o negativo) en partes iguales que suman exacto.
  // Los centavos que sobran van a las últimas partes.
  function splitEvenly(totalCents, parts) {
    if (!(parts > 0)) return [];
    const sign = totalCents < 0 ? -1 : 1;
    const abs = Math.abs(totalCents);
    const each = Math.floor(abs / parts);
    const remainder = abs - each * parts;
    const out = [];
    for (let i = 0; i < parts; i += 1) {
      out.push(sign * (each + (i >= parts - remainder ? 1 : 0)));
    }
    return out;
  }

  function isGlobalActivity(activity, tripDates) {
    if (!activity) return false;
    if (activity.isGlobal === true) return true;
    return Boolean(tripDates) && !tripDates.has(activity.date);
  }

  /**
   * @param {object} input
   * @param {{amount:number,currency:string}} [input.globalBudget]  Monto global inicial con su moneda.
   * @param {number} [input.globalBudgetUsd]  Alternativa: monto global ya en USD.
   * @param {Array<{date:string,isClosed?:boolean}>} input.days  Días del viaje en orden.
   * @param {Array<{id:string,date:string,amount?:number,currency?:string,amountUsd?:number,status:string,
   *         isGlobal?:boolean,manualRate?:number,lockedUsdAmount?:number}>} input.activities
   *        Sin amount/currency se toma amountUsd como monto en USD.
   * @param {{ratesPerUsd:object,fetchedAt:string}} [input.fx]  Caché de cotizaciones (12 h).
   * @param {Array<{date:string,currency:string,ratePerUsd:number}>} [input.manualRates]  Cotizaciones cargadas a mano.
   * @param {string} [input.today]  Fecha de hoy (ISO) para elegir la cotización manual vigente.
   */
  function computeTripBudget(input) {
    const opts = input || {};
    const days = (Array.isArray(opts.days) ? opts.days : []).slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const activities = Array.isArray(opts.activities) ? opts.activities : [];
    const tripDates = new Set(days.map((d) => d.date));
    const fxCtx = { fx: opts.fx || null, manualRates: opts.manualRates || [], today: opts.today || null };

    const globalBudget = opts.globalBudget
      ? Fx.resolveGlobalBudgetUsd(opts.globalBudget, fxCtx)
      : { amountUsd: Fx.round2(Number(opts.globalBudgetUsd) || 0), ratePerUsd: 1, source: 'usd', currency: 'USD', amount: Number(opts.globalBudgetUsd) || 0 };
    const globalBudgetCents = toCents(globalBudget.amountUsd);
    let globalSpentCents = 0;
    let outOfRangeCents = 0;
    let globalCount = 0;
    const dailySpentByDate = {};
    const activityRoles = {};

    activities.forEach((act) => {
      const counts = countsAsSpending(act.status);
      const global = isGlobalActivity(act, tripDates);
      const money = Fx.resolveActivityFx(act, fxCtx);
      activityRoles[act.id] = {
        isGlobal: global,
        outOfRange: !tripDates.has(act.date),
        counts,
        amountUsd: money.amountUsd,
        amountArs: money.amountArs,
        frozen: money.frozen,
        rateSource: money.rateSource
      };
      if (!counts) return;
      const cents = toCents(money.amountUsd);
      if (global) {
        globalSpentCents += cents;
        globalCount += 1;
        if (!tripDates.has(act.date)) outOfRangeCents += cents;
      } else {
        dailySpentByDate[act.date] = (dailySpentByDate[act.date] || 0) + cents;
      }
    });

    const poolCents = globalBudgetCents - globalSpentCents;
    const baseShares = splitEvenly(poolCents, days.length);
    const excessIn = days.map(() => 0);
    const surplusIn = days.map(() => 0);

    let runningCents = 0;
    let dailySpentCents = 0;
    let unallocatedCents = 0;

    const dayResults = days.map((day, i) => {
      const baseCents = baseShares[i] || 0;
      const availableCents = baseCents + excessIn[i] + surplusIn[i];
      const spentCents = dailySpentByDate[day.date] || 0;
      dailySpentCents += spentCents;
      const balanceCents = availableCents - spentCents;
      const isClosed = Boolean(day.isClosed);

      let kind = null;
      if (balanceCents < 0) kind = 'excess';
      else if (balanceCents > 0 && isClosed) kind = 'surplus';

      let transferCents = 0;
      let recipients = [];
      if (kind) {
        recipients = [];
        for (let j = i + 1; j < days.length; j += 1) {
          if (!days[j].isClosed) recipients.push(j);
        }
        if (recipients.length > 0) {
          transferCents = balanceCents;
          const shares = splitEvenly(transferCents, recipients.length);
          recipients.forEach((j, k) => {
            if (kind === 'excess') excessIn[j] += shares[k];
            else surplusIn[j] += shares[k];
          });
        } else {
          unallocatedCents += balanceCents;
        }
      }

      const netCents = balanceCents - transferCents;
      runningCents += netCents;

      return {
        date: day.date,
        isClosed,
        baseUsd: fromCents(baseCents),
        excessInUsd: fromCents(excessIn[i]),
        surplusInUsd: fromCents(surplusIn[i]),
        availableUsd: fromCents(availableCents),
        spentUsd: fromCents(spentCents),
        balanceUsd: fromCents(balanceCents),
        transferKind: transferCents !== 0 ? kind : null,
        transferOutUsd: fromCents(transferCents),
        transferRecipients: transferCents !== 0 ? recipients.length : 0,
        transferShareUsd: transferCents !== 0 ? fromCents(Math.round(transferCents / recipients.length)) : 0,
        netUsd: fromCents(netCents),
        runningNetUsd: fromCents(runningCents)
      };
    });

    const remainingCents = poolCents - dailySpentCents;

    return {
      globalBudgetUsd: fromCents(globalBudgetCents),
      // Monto global en su moneda original y cómo se pasó a USD
      globalBudget: {
        amount: globalBudget.amount,
        currency: globalBudget.currency,
        ratePerUsd: globalBudget.ratePerUsd,
        rateSource: globalBudget.source
      },
      globalActivitiesUsd: fromCents(globalSpentCents),
      globalActivitiesCount: globalCount,
      outOfRangeUsd: fromCents(outOfRangeCents),
      poolUsd: fromCents(poolCents),
      // Base de un día (la del primero): al repartir en centavos, algunos días pueden tener 1 centavo más
      baseDailyUsd: days.length ? fromCents(baseShares[0]) : 0,
      dailySpentUsd: fromCents(dailySpentCents),
      totalSpentUsd: fromCents(globalSpentCents + dailySpentCents),
      remainingUsd: fromCents(remainingCents),
      unallocatedUsd: fromCents(unallocatedCents),
      days: dayResults,
      activityRoles
    };
  }

  return {
    STATUS,
    STATUS_VALUES,
    countsAsSpending,
    isGlobalActivity,
    splitEvenly,
    computeTripBudget
  };
});
