/*
 * ViajeFx · Cotizaciones, conversión a USD y congelamiento al pagar.
 *
 * La unidad base del motor presupuestario es el USD. Este módulo decide, para cada monto en
 * su moneda original (USD, ARS, EUR, BRL o GBP), cuántos USD vale y cuánto equivale en ARS.
 * Todas las funciones son puras salvo fetchLiveRates (que hace la consulta online).
 * Se prueba con Node:  node tests/fx.test.js
 *
 * Cotizaciones: siempre "cuántas unidades de la moneda equivalen a 1 USD" (ratePerUsd).
 *
 * Reglas de conversión (la única regla de la app; budget.js y app.js usan estas funciones):
 *  1. PAGADO (Confirmado): se congela al pagar. Se guardan paidAt, la cotización del pago
 *     (fxAtPaymentUsd), el monto en USD (lockedUsdAmount), la cotización ARS (fxAtPaymentArs,
 *     ARS por 1 unidad de la moneda) y el equivalente en ARS (lockedArsAmount).
 *     Las cotizaciones posteriores no lo cambian.
 *  2. NO PAGADO (A pagar / Estimado):
 *     a. Si tiene cotización manual (manualRate), se usa esa.
 *     b. Si no, la cotización vigente: la caché online (dura 12 h), después la última cotización
 *        cargada a mano en "Cotizaciones del Día" y, como último recurso, un valor de referencia.
 *     Su equivalente en ARS usa la cotización ARS vigente.
 *  3. Suspendido: conserva lo que tenía (si se había pagado, sigue congelado para cuando se reactive).
 *  4. Presupuesto global en otra moneda: se pasa a USD con la cotización vigente (caché de 12 h).
 *
 * La caché solo se renueva al abrir la app (si pasaron 12 h) o con "Actualizar cotizaciones":
 * dibujar la pantalla nunca consulta cotizaciones, así los valores no cambian a cada instante.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ViajeFx = api;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const HOUR_MS = 60 * 60 * 1000;
  const FX_CACHE_TTL_MS = 12 * HOUR_MS; // fxCacheTTL = 12 h
  // Si en la última actualización faltó alguna moneda, se reintenta antes (sin esperar las 12 h)
  const FX_PARTIAL_RETRY_MS = 1 * HOUR_MS;
  const FETCH_TIMEOUT_MS = 8000;

  const CURRENCY_CODES = ['USD', 'ARS', 'EUR', 'BRL', 'GBP'];
  const FX_CURRENCIES = ['ARS', 'EUR', 'BRL', 'GBP']; // las que necesitan cotización

  // Tipos de dólar para ARS (endpoints de dolarapi.com)
  const ARS_TYPES = [
    { id: 'oficial', label: 'Oficial (BNA)' },
    { id: 'tarjeta', label: 'Tarjeta' },
    { id: 'bolsa', label: 'MEP (bolsa)' },
    { id: 'blue', label: 'Blue' }
  ];
  const DEFAULT_ARS_TYPE = 'oficial';

  const PROVIDERS = {
    ars: 'https://dolarapi.com/v1/dolares/', // + tipo → { compra, venta, fechaActualizacion }
    world: 'https://open.er-api.com/v6/latest/USD' // → { result: 'success', rates: { EUR, BRL, GBP, ARS } }
  };

  // Último recurso, solo si no hay caché ni cotización manual. Se muestra como "referencia".
  const FALLBACK_RATES_PER_USD = { ARS: 1180, EUR: 0.92, BRL: 5.5, GBP: 0.79 };

  const STATUS_CONFIRMADO = 'confirmado';
  const STATUS_SUSPENDIDO = 'suspendido';

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function round6(n) {
    return Math.round(Number(n) * 1e6) / 1e6;
  }

  function isValidRate(r) {
    const n = Number(r);
    return r != null && r !== '' && Number.isFinite(n) && n > 0;
  }

  function isValidArsType(t) {
    return ARS_TYPES.some((x) => x.id === t);
  }

  function arsTypeLabel(t) {
    const found = ARS_TYPES.find((x) => x.id === t);
    return found ? found.label : t;
  }

  function normalizeCurrency(c) {
    const code = String(c || 'USD').toUpperCase();
    if (code === 'R$') return 'BRL';
    return CURRENCY_CODES.includes(code) ? code : 'USD';
  }

  function convertToUsd(amount, currency, ratePerUsd) {
    const num = Number(amount || 0);
    if (normalizeCurrency(currency) === 'USD') return round2(num);
    if (!isValidRate(ratePerUsd)) return 0;
    return round2(num / Number(ratePerUsd));
  }

  // ---------- CACHÉ DE 12 H ----------
  function toMs(iso) {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) ? t : null;
  }

  function cacheAgeMs(fx, nowMs) {
    const t = fx ? toMs(fx.fetchedAt) : null;
    return t == null ? null : Math.max(0, nowMs - t);
  }

  function isFxFresh(fx, nowMs) {
    const age = cacheAgeMs(fx, nowMs);
    return age != null && age < FX_CACHE_TTL_MS;
  }

  // ¿Hay que consultar cotizaciones online? (al abrir la app; el botón fuerza siempre)
  function needsFxRefresh(fx, nowMs, arsType) {
    const age = cacheAgeMs(fx, nowMs);
    if (age == null) return true;
    if (age >= FX_CACHE_TTL_MS) return true;
    if (arsType && fx.arsType !== arsType) return true;
    if (Array.isArray(fx.missing) && fx.missing.length > 0 && age >= FX_PARTIAL_RETRY_MS) return true;
    return false;
  }

  function fxExpiresAt(fx) {
    const t = fx ? toMs(fx.fetchedAt) : null;
    return t == null ? null : new Date(t + FX_CACHE_TTL_MS).toISOString();
  }

  function emptyFx(arsType) {
    return { ratesPerUsd: {}, fetchedAt: null, arsType: isValidArsType(arsType) ? arsType : DEFAULT_ARS_TYPE, sources: {}, missing: [] };
  }

  function normalizeFx(raw, arsType) {
    const base = emptyFx(raw && isValidArsType(raw.arsType) ? raw.arsType : arsType);
    if (!raw || typeof raw !== 'object') return base;
    const rates = {};
    FX_CURRENCIES.forEach((c) => {
      if (raw.ratesPerUsd && isValidRate(raw.ratesPerUsd[c])) rates[c] = Number(raw.ratesPerUsd[c]);
    });
    return {
      ratesPerUsd: rates,
      fetchedAt: toMs(raw.fetchedAt) != null ? new Date(toMs(raw.fetchedAt)).toISOString() : null,
      arsType: base.arsType,
      sources: raw.sources && typeof raw.sources === 'object' ? { ...raw.sources } : {},
      missing: Array.isArray(raw.missing) ? raw.missing.filter((c) => FX_CURRENCIES.includes(c)) : []
    };
  }

  // Entre dos cachés (por ejemplo, la de este dispositivo y la de GitHub) gana la más reciente
  function newerFx(a, b) {
    const ta = a ? toMs(a.fetchedAt) : null;
    const tb = b ? toMs(b.fetchedAt) : null;
    if (ta == null) return b || a;
    if (tb == null) return a;
    return tb > ta ? b : a;
  }

  // ---------- COTIZACIÓN VIGENTE ----------
  // Última cotización cargada a mano para esa moneda (la más reciente hasta hoy; si no hay, la más reciente)
  function latestManualRate(manualRates, currency, todayIso) {
    const list = (Array.isArray(manualRates) ? manualRates : [])
      .filter((r) => r && r.currency === currency && isValidRate(r.ratePerUsd) && r.date)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (!list.length) return null;
    const prior = todayIso ? list.filter((r) => r.date <= todayIso) : list;
    return prior.length ? prior[prior.length - 1] : list[list.length - 1];
  }

  /**
   * Cotización vigente (1 USD = ? moneda): caché online → tabla manual → referencia.
   * @returns {{rate:number, source:'usd'|'cache'|'table'|'fallback', date?:string, fetchedAt?:string}}
   */
  function resolveCurrentRate(currency, ctx) {
    const cur = normalizeCurrency(currency);
    if (cur === 'USD') return { rate: 1, source: 'usd' };
    const c = ctx || {};
    const cached = c.fx && c.fx.ratesPerUsd ? c.fx.ratesPerUsd[cur] : null;
    if (isValidRate(cached)) return { rate: Number(cached), source: 'cache', fetchedAt: c.fx.fetchedAt || null };
    const manual = latestManualRate(c.manualRates, cur, c.today);
    if (manual) return { rate: Number(manual.ratePerUsd), source: 'table', date: manual.date };
    return { rate: FALLBACK_RATES_PER_USD[cur] || 1, source: 'fallback' };
  }

  // ---------- ACTIVIDADES ----------
  function activityCurrency(act) {
    return normalizeCurrency(act && act.currency);
  }

  // Compatibilidad: si no tiene monto original, se toma amountUsd como monto en USD
  function activityAmount(act) {
    if (!act) return 0;
    if (act.amount != null && act.amount !== '') return Number(act.amount) || 0;
    return Number(act.amountUsd) || 0;
  }

  function hasPaymentLock(act) {
    return Boolean(act) && act.lockedUsdAmount != null && Number.isFinite(Number(act.lockedUsdAmount));
  }

  // Pagado = Confirmado. A pagar y Estimado no están pagados.
  function isPaidStatus(status) {
    return status === STATUS_CONFIRMADO;
  }

  /**
   * Monto efectivo de una actividad en USD y su equivalente en ARS (ver reglas arriba).
   * @returns {{amountUsd:number, ratePerUsd:number, rateSource:string, frozen:boolean,
   *            amountArs:number|null, arsSource:string|null}}
   */
  function resolveActivityFx(act, ctx) {
    const currency = activityCurrency(act);
    const amount = activityAmount(act);
    let amountUsd;
    let ratePerUsd;
    let rateSource;
    const frozen = hasPaymentLock(act);

    if (frozen) {
      amountUsd = round2(Number(act.lockedUsdAmount));
      ratePerUsd = currency === 'USD' ? 1 : isValidRate(act.fxAtPaymentUsd) ? Number(act.fxAtPaymentUsd) : amountUsd > 0 ? amount / amountUsd : 1;
      rateSource = 'locked';
    } else if (currency === 'USD') {
      amountUsd = round2(amount);
      ratePerUsd = 1;
      rateSource = 'usd';
    } else if (isValidRate(act.manualRate)) {
      ratePerUsd = Number(act.manualRate);
      amountUsd = convertToUsd(amount, currency, ratePerUsd);
      rateSource = 'manual';
    } else {
      const cur = resolveCurrentRate(currency, ctx);
      ratePerUsd = cur.rate;
      amountUsd = convertToUsd(amount, currency, ratePerUsd);
      rateSource = cur.source;
    }

    let amountArs = null;
    let arsSource = null;
    if (frozen && act.lockedArsAmount != null && Number.isFinite(Number(act.lockedArsAmount))) {
      amountArs = round2(Number(act.lockedArsAmount));
      arsSource = 'locked';
    } else if (currency === 'ARS') {
      amountArs = round2(amount);
      arsSource = 'original';
    } else {
      const ars = resolveCurrentRate('ARS', ctx);
      amountArs = round2(amountUsd * ars.rate);
      arsSource = ars.source;
    }

    return { amountUsd, ratePerUsd, rateSource, frozen, amountArs, arsSource };
  }

  /**
   * Congela un pago. ratePerUsd: cotización del pago (1 USD = ? moneda).
   * arsPerUsd: cotización ARS del momento del pago (si la moneda es ARS se usa ratePerUsd).
   */
  function buildPaymentLock(act, opts) {
    const o = opts || {};
    const currency = activityCurrency(act);
    const amount = activityAmount(act);
    const rate = currency === 'USD' ? 1 : Number(o.ratePerUsd);
    if (!isValidRate(rate)) throw new Error('Cotización de pago inválida');
    const lockedUsdAmount = convertToUsd(amount, currency, rate);
    let fxAtPaymentArs = null;
    let lockedArsAmount = null;
    if (currency === 'ARS') {
      fxAtPaymentArs = 1;
      lockedArsAmount = round2(amount);
    } else if (isValidRate(o.arsPerUsd)) {
      fxAtPaymentArs = round6(Number(o.arsPerUsd) / rate); // ARS por 1 unidad de la moneda
      lockedArsAmount = round2((amount * Number(o.arsPerUsd)) / rate);
    }
    return {
      paidAt: o.paidAt || null,
      fxAtPaymentUsd: currency === 'USD' ? 1 : rate,
      lockedUsdAmount,
      fxAtPaymentArs,
      lockedArsAmount
    };
  }

  const LOCK_FIELDS = ['paidAt', 'fxAtPaymentUsd', 'lockedUsdAmount', 'fxAtPaymentArs', 'lockedArsAmount'];
  // Campos que se recalculan siempre (no son datos que cargó el usuario)
  const DERIVED_FIELDS = ['amountUsd', 'exchangeRate', 'amountArs', 'fxRateSource'];

  function clearPaymentLock(act) {
    const copy = { ...act };
    LOCK_FIELDS.forEach((k) => delete copy[k]);
    return copy;
  }

  /**
   * Aplica las reglas de congelamiento a todas las actividades y recalcula sus montos derivados
   * (amountUsd, exchangeRate, amountArs, fxRateSource). Pura: no modifica la lista recibida.
   *  - Confirmado sin congelar → se congela ahora (cotización manual o vigente y ARS vigente).
   *  - A pagar / Estimado congelado → se descongela (vuelve a su cotización manual o a la vigente).
   *  - Suspendido → conserva su congelamiento.
   *  - Pagado congelado sin equivalente ARS (datos de versiones anteriores) → se completa una sola vez
   *    cuando hay una cotización ARS real (caché o tabla manual, no la de referencia).
   */
  function reconcileActivities(activities, ctx) {
    const c = ctx || {};
    return (Array.isArray(activities) ? activities : []).map((original) => {
      let act = { ...original };
      const currency = activityCurrency(act);

      if (act.status === STATUS_CONFIRMADO && !hasPaymentLock(act)) {
        const rate = currency === 'USD' ? 1 : isValidRate(act.manualRate) ? Number(act.manualRate) : resolveCurrentRate(currency, c).rate;
        const ars = resolveCurrentRate('ARS', c);
        act = { ...act, ...buildPaymentLock(act, { ratePerUsd: rate, arsPerUsd: currency === 'ARS' ? rate : ars.rate, paidAt: c.nowIso || null }) };
      } else if (act.status !== STATUS_CONFIRMADO && act.status !== STATUS_SUSPENDIDO && hasPaymentLock(act)) {
        act = clearPaymentLock(act);
      }

      if (hasPaymentLock(act) && (act.lockedArsAmount == null || !Number.isFinite(Number(act.lockedArsAmount)))) {
        if (currency === 'ARS') {
          act.fxAtPaymentArs = 1;
          act.lockedArsAmount = round2(activityAmount(act));
        } else {
          const ars = resolveCurrentRate('ARS', c);
          if (ars.source === 'cache' || ars.source === 'table') {
            const rate = currency === 'USD' ? 1 : isValidRate(act.fxAtPaymentUsd) ? Number(act.fxAtPaymentUsd) : null;
            if (rate) {
              act.fxAtPaymentArs = round6(ars.rate / rate);
              act.lockedArsAmount = round2((activityAmount(act) * ars.rate) / rate);
            }
          }
        }
      }

      const r = resolveActivityFx(act, c);
      act.amountUsd = r.amountUsd;
      act.exchangeRate = currency === 'USD' ? 1 : round6(r.ratePerUsd);
      act.amountArs = r.amountArs;
      act.fxRateSource = r.rateSource;
      return act;
    });
  }

  // Presupuesto global { amount, currency } → USD con la cotización vigente (caché de 12 h)
  function resolveGlobalBudgetUsd(globalBudget, ctx) {
    const gb = globalBudget || {};
    const currency = normalizeCurrency(gb.currency);
    const amount = Number(gb.amount) || 0;
    if (currency === 'USD') return { amountUsd: round2(amount), ratePerUsd: 1, source: 'usd', currency, amount };
    const cur = resolveCurrentRate(currency, ctx);
    return { amountUsd: convertToUsd(amount, currency, cur.rate), ratePerUsd: cur.rate, source: cur.source, currency, amount };
  }

  // ---------- CONSULTA ONLINE ----------
  async function fetchJson(fetchImpl, url, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' });
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Combina las respuestas de los proveedores con la caché anterior (pura, para poder probarla)
  function combineProviderRates(arsJson, worldJson, previous, arsType) {
    const ratesPerUsd = {};
    const sources = {};
    const missing = [];
    const prev = previous && previous.ratesPerUsd ? previous : null;
    const worldRates = worldJson && worldJson.result === 'success' && worldJson.rates ? worldJson.rates : null;

    // ARS: dolarapi (tipo elegido) → caché anterior del mismo tipo → open.er-api (oficial aproximado)
    if (arsJson && isValidRate(arsJson.venta)) {
      ratesPerUsd.ARS = Number(arsJson.venta);
      sources.ARS = `dolarapi:${arsType}`;
    } else if (prev && prev.arsType === arsType && isValidRate(prev.ratesPerUsd.ARS)) {
      ratesPerUsd.ARS = Number(prev.ratesPerUsd.ARS);
      sources.ARS = 'previous';
      missing.push('ARS');
    } else if (worldRates && isValidRate(worldRates.ARS)) {
      ratesPerUsd.ARS = Number(worldRates.ARS);
      sources.ARS = 'er-api';
      missing.push('ARS');
    } else {
      missing.push('ARS');
    }

    ['EUR', 'BRL', 'GBP'].forEach((cur) => {
      if (worldRates && isValidRate(worldRates[cur])) {
        ratesPerUsd[cur] = Number(worldRates[cur]);
        sources[cur] = 'er-api';
      } else if (prev && isValidRate(prev.ratesPerUsd[cur])) {
        ratesPerUsd[cur] = Number(prev.ratesPerUsd[cur]);
        sources[cur] = 'previous';
        missing.push(cur);
      } else {
        missing.push(cur);
      }
    });

    return { ratesPerUsd, sources, missing };
  }

  /**
   * Consulta las cotizaciones online. Si ningún proveedor responde, lanza un error y
   * la app conserva la caché anterior (con su fecha original).
   */
  async function fetchLiveRates(opts) {
    const o = opts || {};
    const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch.bind(typeof self !== 'undefined' ? self : undefined) : null);
    if (!fetchImpl) throw new Error('Este navegador no permite consultar cotizaciones');
    const arsType = isValidArsType(o.arsType) ? o.arsType : DEFAULT_ARS_TYPE;
    const timeoutMs = o.timeoutMs || FETCH_TIMEOUT_MS;
    const [arsRes, worldRes] = await Promise.allSettled([
      fetchJson(fetchImpl, `${PROVIDERS.ars}${arsType}`, timeoutMs),
      fetchJson(fetchImpl, PROVIDERS.world, timeoutMs)
    ]);
    const arsJson = arsRes.status === 'fulfilled' ? arsRes.value : null;
    const worldJson = worldRes.status === 'fulfilled' ? worldRes.value : null;
    const arsOk = Boolean(arsJson && isValidRate(arsJson.venta));
    const worldOk = Boolean(worldJson && worldJson.result === 'success' && worldJson.rates);
    if (!arsOk && !worldOk) {
      throw new Error('No se pudo conectar con los servicios de cotizaciones');
    }
    const combined = combineProviderRates(arsJson, worldJson, o.previous, arsType);
    const nowMs = typeof o.nowMs === 'number' ? o.nowMs : Date.now();
    return {
      ratesPerUsd: combined.ratesPerUsd,
      fetchedAt: new Date(nowMs).toISOString(),
      arsType,
      sources: combined.sources,
      missing: combined.missing
    };
  }

  return {
    FX_CACHE_TTL_MS,
    FX_PARTIAL_RETRY_MS,
    CURRENCY_CODES,
    FX_CURRENCIES,
    ARS_TYPES,
    DEFAULT_ARS_TYPE,
    FALLBACK_RATES_PER_USD,
    PROVIDERS,
    LOCK_FIELDS,
    DERIVED_FIELDS,
    round2,
    isValidRate,
    isValidArsType,
    arsTypeLabel,
    normalizeCurrency,
    convertToUsd,
    cacheAgeMs,
    isFxFresh,
    needsFxRefresh,
    fxExpiresAt,
    emptyFx,
    normalizeFx,
    newerFx,
    latestManualRate,
    resolveCurrentRate,
    hasPaymentLock,
    isPaidStatus,
    resolveActivityFx,
    buildPaymentLock,
    clearPaymentLock,
    reconcileActivities,
    resolveGlobalBudgetUsd,
    combineProviderRates,
    fetchLiveRates
  };
});
