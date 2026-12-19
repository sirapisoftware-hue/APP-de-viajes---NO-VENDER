(function (global) {
  'use strict';

  const CATEGORIES = [
    { id: 'Vuelos', label: 'Vuelos', icon: '✈️', color: '#2563eb' },
    { id: 'Traslados en tren', label: 'Traslados en tren', icon: '🚆', color: '#0d9488' },
    { id: 'Traslados en bus', label: 'Traslados en bus', icon: '🚌', color: '#7c3aed' },
    { id: 'Hotel', label: 'Hotel', icon: '🏨', color: '#d97706' },
    { id: 'Actividades', label: 'Actividades', icon: '🎟️', color: '#db2777' },
    { id: 'Comidas', label: 'Comidas', icon: '🍽️', color: '#059669' },
    { id: 'Extras', label: 'Extras', icon: '🛍️', color: '#64748b' }
  ];

  const CURRENCIES = [
    { code: 'USD', name: 'Dólar estadounidense', symbol: 'USD' },
    { code: 'ARS', name: 'Peso argentino', symbol: 'ARS' },
    { code: 'EUR', name: 'Euro', symbol: 'EUR' },
    { code: 'BRL', name: 'Real brasileño', symbol: 'R$' },
    { code: 'GBP', name: 'Libra esterlina', symbol: 'GBP' }
  ];

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function parseIsoDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function toIsoDate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function addDaysIso(iso, delta) {
    const dt = parseIsoDate(iso);
    dt.setDate(dt.getDate() + delta);
    return toIsoDate(dt);
  }

  function buildDaysRange(startDate, endDate, defaultDailyBudget, existingDaysMap) {
    const days = [];
    const start = parseIsoDate(startDate);
    const end = parseIsoDate(endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) {
      return days;
    }
    let current = new Date(start.getTime());
    let index = 1;
    while (current <= end && index <= 365) {
      const iso = toIsoDate(current);
      const prev = existingDaysMap ? existingDaysMap[iso] : null;
      days.push({
        date: iso,
        dayNumber: index,
        city: prev && prev.city ? prev.city : '',
        dailyBudgetUsd: prev && typeof prev.dailyBudgetUsd === 'number' ? prev.dailyBudgetUsd : round2(defaultDailyBudget),
        notes: prev && prev.notes ? prev.notes : '',
        isClosed: Boolean(prev && prev.isClosed)
      });
      current.setDate(current.getDate() + 1);
      index += 1;
    }
    return days;
  }

  function actItem(id, date, time, category, title, currency, amount, exchangeRate, status, notes) {
    return {
      id,
      date,
      time: time || '',
      category,
      title,
      currency,
      amount: Number(amount),
      exchangeRate: currency === 'USD' ? 1 : Number(exchangeRate),
      amountUsd: currency === 'USD' ? round2(amount) : round2(amount / exchangeRate),
      status,
      notes: notes || ''
    };
  }

  function createSampleTripData() {
    const startDate = '2026-12-09';
    const endDate = '2026-12-18';
    const defaultDailyBudgetUsd = 210;

    const cityByDate = {
      '2026-12-09': { city: 'Buenos Aires → Londres', budget: 480, notes: 'Salida internacional desde Ezeiza' },
      '2026-12-10': { city: 'Londres', budget: 240, notes: 'Llegada a Heathrow y check-in' },
      '2026-12-11': { city: 'Londres', budget: 170, notes: 'Recorrido histórico y Támesis' },
      '2026-12-12': { city: 'Londres', budget: 165, notes: 'Mercados y West End' },
      '2026-12-13': { city: 'Londres → París', budget: 260, notes: 'Eurostar por la mañana' },
      '2026-12-14': { city: 'París', budget: 160, notes: 'Museo del Louvre y Tullerías' },
      '2026-12-15': { city: 'París / Versalles', budget: 160, notes: 'Excursión en tren RER' },
      '2026-12-16': { city: 'París', budget: 150, notes: 'Torre Eiffel y Montmartre' },
      '2026-12-17': { city: 'París', budget: 165, notes: 'Últimas compras y cena' },
      '2026-12-18': { city: 'París → Buenos Aires', budget: 250, notes: 'Vuelo de regreso' }
    };

    const existingMap = {};
    Object.keys(cityByDate).forEach((date) => {
      existingMap[date] = {
        city: cityByDate[date].city,
        dailyBudgetUsd: cityByDate[date].budget,
        notes: cityByDate[date].notes
      };
    });

    const days = buildDaysRange(startDate, endDate, defaultDailyBudgetUsd, existingMap);

    // Cotizaciones del día: cuántas unidades de la moneda equivalen a 1 USD
    const exchangeRates = [
      { id: 'rate-1', date: '2026-12-09', currency: 'ARS', ratePerUsd: 1180 },
      { id: 'rate-2', date: '2026-12-09', currency: 'GBP', ratePerUsd: 0.79 },
      { id: 'rate-3', date: '2026-12-09', currency: 'EUR', ratePerUsd: 0.92 },
      { id: 'rate-4', date: '2026-12-10', currency: 'GBP', ratePerUsd: 0.785 },
      { id: 'rate-5', date: '2026-12-11', currency: 'GBP', ratePerUsd: 0.788 },
      { id: 'rate-6', date: '2026-12-12', currency: 'GBP', ratePerUsd: 0.792 },
      { id: 'rate-7', date: '2026-12-13', currency: 'EUR', ratePerUsd: 0.925 },
      { id: 'rate-8', date: '2026-12-14', currency: 'EUR', ratePerUsd: 0.922 },
      { id: 'rate-9', date: '2026-12-15', currency: 'EUR', ratePerUsd: 0.92 },
      { id: 'rate-10', date: '2026-12-18', currency: 'ARS', ratePerUsd: 1195 }
    ];

    const activities = [
      actItem('act-1', '2026-12-09', '15:30', 'Traslados en bus', 'Tienda León bus a Ezeiza', 'ARS', 29500, 1180, 'confirmado', 'Pagado en pesos argentinos por web'),
      actItem('act-2', '2026-12-09', '18:00', 'Comidas', 'Almuerzo/cena previa al embarque en Ezeiza', 'ARS', 42480, 1180, 'confirmado', 'Café y sándwiches'),
      actItem('act-3', '2026-12-09', '21:15', 'Vuelos', 'Vuelo ida Buenos Aires → Londres', 'USD', 445, 1, 'confirmado', 'Tarifa emitida · Reserva #BA982K'),

      actItem('act-4', '2026-12-10', '11:30', 'Traslados en tren', 'Heathrow Express → Paddington', 'GBP', 25, 0.785, 'confirmado', 'Ticket anticipado'),
      actItem('act-5', '2026-12-10', '14:00', 'Hotel', 'Hotel Kensington (4 noches Londres)', 'GBP', 290, 0.785, 'a_pagar', 'Reserva a pagar en mostrador · Podés confirmar o reemplazar tarifa'),
      actItem('act-6', '2026-12-10', '16:00', 'Actividades', 'Tour guiado a pie por Westminster', 'GBP', 18, 0.785, 'estimado', 'Punto de encuentro: Big Ben'),
      actItem('act-7', '2026-12-10', '20:30', 'Comidas', 'Cena pub tradicional The Churchill', 'GBP', 28, 0.785, 'confirmado', 'Fish & chips + bebida'),

      actItem('act-8', '2026-12-11', '10:00', 'Actividades', 'Visita Torre de Londres y Joyas de la Corona', 'GBP', 34.8, 0.788, 'confirmado', 'Confirmada (estimado previo GBP 36.00)'),
      actItem('act-9', '2026-12-11', '13:30', 'Comidas', 'Almuerzo y café en Covent Garden', 'GBP', 31, 0.788, 'confirmado', ''),
      actItem('act-10', '2026-12-11', '17:30', 'Actividades', 'Crucero al atardecer por el Támesis', 'GBP', 24, 0.788, 'estimado', 'Muelle Westminster Pier'),

      actItem('act-11', '2026-12-12', '09:30', 'Traslados en bus', 'Pases diarios Bus Londres (Oyster)', 'GBP', 11, 0.792, 'confirmado', ''),
      actItem('act-12', '2026-12-12', '13:00', 'Comidas', 'Degustación Borough Market', 'GBP', 26, 0.792, 'confirmado', ''),
      actItem('act-13', '2026-12-12', '19:30', 'Actividades', 'Musical en West End', 'GBP', 65, 0.792, 'estimado', 'Buscar entradas descuento TKTS'),

      actItem('act-14', '2026-12-13', '09:00', 'Traslados en tren', 'Tren Eurostar Londres → París', 'EUR', 92, 0.925, 'confirmado', 'Asiento estándar coche 7'),
      actItem('act-15', '2026-12-13', '14:30', 'Hotel', 'Hotel Le Marais Boutique (5 noches París)', 'EUR', 360, 0.925, 'a_pagar', 'Cancelación gratis hasta 11 Dic · A pagar en check-in'),

      actItem('act-16', '2026-12-14', '09:30', 'Actividades', 'Entrada Museo del Louvre', 'EUR', 22, 0.922, 'estimado', 'Reserva horaria mañana'),
      actItem('act-17', '2026-12-14', '13:15', 'Comidas', 'Desayuno y bistró cerca del Louvre', 'EUR', 38, 0.922, 'confirmado', ''),

      actItem('act-18', '2026-12-15', '09:00', 'Traslados en tren', 'Tren RER C ida y vuelta a Versalles', 'EUR', 10, 0.92, 'estimado', ''),
      actItem('act-19', '2026-12-15', '10:30', 'Actividades', 'Palacio y Jardines de Versalles', 'EUR', 32, 0.92, 'estimado', 'Pasaporte completo'),

      actItem('act-20', '2026-12-16', '18:00', 'Actividades', 'Ascenso Torre Eiffel (cima)', 'EUR', 35, 0.92, 'estimado', 'Horario nocturno iluminado'),
      actItem('act-21', '2026-12-17', '20:30', 'Comidas', 'Cena despedida en Saint-Germain', 'EUR', 55, 0.92, 'estimado', 'Menú degustación'),

      actItem('act-22', '2026-12-18', '08:00', 'Traslados en bus', 'RoissyBus al aeropuerto Charles de Gaulle', 'EUR', 16.6, 0.92, 'estimado', 'Sale desde Ópera'),
      actItem('act-23', '2026-12-18', '11:45', 'Vuelos', 'Vuelo regreso París → Buenos Aires', 'USD', 390, 1, 'a_pagar', 'Reserva bloqueada · Confirmar pago o reemplazar si baja')
    ];

    return {
      version: 2,
      globalBudgetUsd: round2(days.reduce((acc, d) => acc + Number(d.dailyBudgetUsd || 0), 0)),
      tripName: 'Europa Invierno: Londres y París',
      startDate,
      endDate,
      budgetMode: 'daily',
      defaultDailyBudgetUsd,
      isClosed: false,
      closedAt: null,
      days,
      exchangeRates,
      categoryBudgets: {
        Vuelos: 850,
        'Traslados en tren': 140,
        'Traslados en bus': 60,
        Hotel: 750,
        Actividades: 220,
        Comidas: 280,
        Extras: 100
      },
      activities
    };
  }

  function createEmptyTripData() {
    const startDate = toIsoDate(new Date());
    const endDate = addDaysIso(startDate, 6);
    const defaultDailyBudgetUsd = 150;
    const days = buildDaysRange(startDate, endDate, defaultDailyBudgetUsd, null);

    return {
      version: 2,
      globalBudgetUsd: round2(defaultDailyBudgetUsd * days.length),
      tripName: 'Mi Nuevo Viaje',
      startDate,
      endDate,
      budgetMode: 'daily',
      defaultDailyBudgetUsd,
      isClosed: false,
      closedAt: null,
      days,
      exchangeRates: [
        { id: 'rate-init-ars', date: startDate, currency: 'ARS', ratePerUsd: 1180 },
        { id: 'rate-init-eur', date: startDate, currency: 'EUR', ratePerUsd: 0.92 },
        { id: 'rate-init-gbp', date: startDate, currency: 'GBP', ratePerUsd: 0.79 }
      ],
      categoryBudgets: {
        Vuelos: 0,
        'Traslados en tren': 0,
        'Traslados en bus': 0,
        Hotel: 0,
        Actividades: 0,
        Comidas: 0,
        Extras: 0
      },
      activities: []
    };
  }

  global.ViajeSeed = {
    CATEGORIES,
    CURRENCIES,
    round2,
    parseIsoDate,
    toIsoDate,
    addDaysIso,
    buildDaysRange,
    createSampleTripData,
    createEmptyTripData
  };
})(window);
