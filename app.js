(function () {
  'use strict';

  // Versión de la app (la misma que el caché de sw.js y el ?v= de index.html): se muestra en
  // "Itinerario y Presupuesto" para saber si el dispositivo ya tiene la última versión.
  const APP_VERSION = '12';
  const STORAGE_KEY = 'viaje_control_state_v1';
  const CLOUD_CONFIG_KEY = 'viaje_control_cloud_v1';
  const SYNC_BASE_KEY = 'viaje_control_sync_base_v1';
  const SYNC_PUSH_DELAY_MS = 1500; // espera tras el último cambio antes de subirlo
  const SYNC_POLL_MS = 60000; // con la app abierta, busca cambios de otros dispositivos cada minuto
  const SYNC_MIN_PULL_GAP_MS = 15000;
  let syncTimer = null;
  let syncRunning = null;
  let syncQueued = false;
  let syncStatus = 'idle';
  let syncMessage = '';
  let lastPullAt = 0;
  const {
    CATEGORIES,
    CURRENCIES,
    round2,
    parseIsoDate,
    toIsoDate,
    addDaysIso,
    buildDaysRange,
    createSampleTripData,
    createEmptyTripData
  } = window.ViajeSeed;
  const { STATUS, countsAsSpending, isGlobalActivity, computeTripBudget } = window.ViajeBudget;
  const Fx = window.ViajeFx;
  const Maps = window.ViajeMaps;
  let fxRefreshRunning = null;
  let fxLastError = null;

  const WEEKDAYS_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

  let state = loadState();
  let currentTab = 'resumen';
  let currentCalView = 'week';
  let currentDayIndex = 0;
  let currentWeekIndex = 0;
  let currentMonthIso = state.startDate ? state.startDate.slice(0, 7) : toIsoDate(new Date()).slice(0, 7);
  let pendingConfirmAction = null;
  let pendingBackupState = null;
  let pendingCloudConfig = null;
  let pendingCloudSha = null;
  let cloudConfig = loadCloudConfig();

  function loadCloudConfig() {
    try {
      const raw = localStorage.getItem(CLOUD_CONFIG_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function saveCloudConfig(cfg) {
    cloudConfig = cfg;
    try {
      if (cfg) localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(cfg));
      else localStorage.removeItem(CLOUD_CONFIG_KEY);
    } catch (e) {
      console.error('Error guardando config nube:', e);
    }
    renderCloudBadge();
  }

  function renderCloudBadge() {
    const badge = document.getElementById('cloudSyncBadge');
    if (!badge) return;
    if (!isCloudLinked()) {
      badge.classList.add('hidden');
      return;
    }
    const labels = {
      idle: '☁️ GitHub',
      pending: '☁️ Guardando…',
      syncing: '⏳ Sincronizando…',
      ok: '☁️ Sincronizado',
      readonly: '☁️ Solo lectura',
      offline: '⚠️ Sin conexión',
      error: '⚠️ Sin sincronizar'
    };
    badge.classList.remove('hidden');
    badge.textContent = labels[syncStatus] || labels.idle;
    badge.classList.toggle('status-sync-warn', ['readonly', 'offline', 'error'].includes(syncStatus));
    const last = cloudConfig.lastSyncAt ? new Date(cloudConfig.lastSyncAt).toLocaleString('es-AR') : 'todavía no';
    badge.title =
      `GitHub: ${cloudConfig.owner}/${cloudConfig.repo} · ${safeDecode(cloudConfig.path)} (rama ${cloudConfig.branch})\n` +
      `Última sincronización: ${last}` +
      (syncMessage ? `\n${syncMessage}` : '') +
      '\nTocá para sincronizar ahora.';
  }

  // ---------- GITHUB: URL, TOKEN Y API ----------
  // iOS/Safari suele agregar caracteres invisibles al copiar y pegar (espacios de ancho cero,
  // marcas de dirección, saltos de línea). Rompen la URL y hacen que Safari rechace el token.
  function stripInvisible(str) {
    return String(str || '').replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, '');
  }

  function sanitizeToken(raw) {
    return stripInvisible(raw)
      .trim()
      .replace(/^(bearer|token)\s+/i, '')
      .replace(/[^\x21-\x7E]/g, '');
  }

  function safeDecode(segment) {
    try {
      return decodeURIComponent(segment);
    } catch (e) {
      return segment;
    }
  }

  // Acepta rutas guardadas con o sin codificar (ej: "App Viajes/db.json" o "App%20Viajes/db.json")
  function encodeGithubPath(path) {
    return String(path || '')
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(safeDecode(seg)))
      .join('/');
  }

  function githubContentsApiUrl(info) {
    return `https://api.github.com/repos/${encodeURIComponent(info.owner)}/${encodeURIComponent(info.repo)}/contents/${encodeGithubPath(info.path)}`;
  }

  function githubRawUrl(info) {
    return `https://raw.githubusercontent.com/${encodeURIComponent(info.owner)}/${encodeURIComponent(info.repo)}/${encodeURIComponent(info.branch)}/${encodeGithubPath(info.path)}`;
  }

  function githubBlobUrl(info) {
    return `https://github.com/${info.owner}/${info.repo}/blob/${info.branch}/${encodeGithubPath(info.path)}`;
  }

  function parseGithubUrl(rawUrl) {
    let clean = stripInvisible(rawUrl).trim();
    if (!clean) return null;
    // Sin protocolo (ej: "github.com/usuario/repo/blob/main/db.json")
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) clean = `https://${clean.replace(/^\/+/, '')}`;

    let u;
    try {
      u = new URL(clean);
    } catch (e) {
      return null;
    }

    const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
    const parts = u.pathname.split('/').filter(Boolean).map(safeDecode);

    // Los enlaces "Raw" actuales de GitHub usan ".../refs/heads/main/archivo.json"
    const splitRef = (rest) => {
      if (rest[0] === 'refs' && (rest[1] === 'heads' || rest[1] === 'tags') && rest.length > 3) {
        return { branch: rest[2], path: rest.slice(3) };
      }
      return { branch: rest[0], path: rest.slice(1) };
    };

    let owner;
    let repo;
    let ref;
    if (host === 'github.com') {
      // https://github.com/usuario/repo/blob/main/archivo.json  (o /raw/)
      if (parts.length < 5 || (parts[2] !== 'blob' && parts[2] !== 'raw')) return null;
      owner = parts[0];
      repo = parts[1];
      ref = splitRef(parts.slice(3));
    } else if (host === 'raw.githubusercontent.com') {
      if (parts.length < 4) return null;
      owner = parts[0];
      repo = parts[1];
      ref = splitRef(parts.slice(2));
    } else if (host === 'api.github.com') {
      if (parts[0] !== 'repos' || parts[3] !== 'contents' || parts.length < 5) return null;
      owner = parts[1];
      repo = parts[2];
      ref = { branch: u.searchParams.get('ref') || 'main', path: parts.slice(4) };
    } else {
      return null;
    }

    if (!owner || !repo || !ref.branch || ref.path.length === 0) return null;
    return { owner, repo: repo.replace(/\.git$/i, ''), branch: ref.branch, path: ref.path.join('/') };
  }

  const GITHUB_NETWORK_ERROR =
    'No se pudo conectar con GitHub. Revisá tu conexión a internet y, si usás un bloqueador de contenido o VPN en el iPhone, probá desactivarlo.';

  function describeGithubHttpError(status, hasToken, apiMessage) {
    if (status === 401) {
      return 'GitHub rechazó el token (HTTP 401). Revisá que esté completo, sin espacios, y que no esté vencido.';
    }
    if (status === 403) {
      if (/rate limit/i.test(apiMessage || '')) {
        return 'GitHub limitó las consultas (HTTP 403). Ingresá tu token o probá de nuevo en unos minutos.';
      }
      return 'El token no tiene permiso sobre ese repositorio (HTTP 403). Dale acceso de lectura y escritura a "Contents".';
    }
    if (status === 404) {
      return hasToken
        ? 'No se encontró el archivo (HTTP 404). Revisá la URL, la rama y que el token tenga acceso a ese repositorio.'
        : 'No se encontró el archivo (HTTP 404). Revisá la URL; si el repositorio es privado, ingresá también tu token.';
    }
    return `GitHub respondió con un error (HTTP ${status}). Verificá la URL o el token.`;
  }

  async function githubFetch(url, options) {
    try {
      return await fetch(url, options);
    } catch (e) {
      // Safari reporta cualquier fallo de red como "Load failed", sin más detalle
      throw new Error(GITHUB_NETWORK_ERROR);
    }
  }

  function utf8ToBase64(str) {
    return btoa(unescape(encodeURIComponent(str)));
  }

  function base64ToUtf8(b64) {
    return decodeURIComponent(escape(atob(String(b64 || '').replace(/\s+/g, ''))));
  }

  // Devuelve { text, sha }. "sha" identifica la versión del archivo en GitHub (hace falta para guardar).
  async function fetchGithubFile(info, token) {
    const headers = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const apiUrl = `${githubContentsApiUrl(info)}?ref=${encodeURIComponent(info.branch)}&t=${Date.now()}`;

    let res = null;
    try {
      res = await fetch(apiUrl, { headers });
    } catch (e) {
      res = null; // error de red ("Load failed" en Safari): se intenta por raw más abajo
    }

    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        throw new Error('La URL apunta a una carpeta, no a un archivo. Abrí el archivo .json en GitHub y copiá esa URL.');
      }
      if (data && data.content) return { text: base64ToUtf8(data.content), sha: data.sha || null };
      // Archivos de más de 1 MB: la API no incluye el contenido, pero sí un enlace de descarga
      if (data && data.download_url) {
        const dl = await fetch(data.download_url).catch(() => null);
        if (dl && dl.ok) return { text: await dl.text(), sha: data.sha || null };
      }
    }

    // Repositorios públicos: alternativa sin token por raw.githubusercontent.com
    if (!token || !res) {
      const rawRes = await fetch(`${githubRawUrl(info)}?t=${Date.now()}`).catch(() => null);
      if (rawRes && rawRes.ok) return { text: await rawRes.text(), sha: null };
    }

    if (!res) throw new Error(GITHUB_NETWORK_ERROR);
    const errData = res.ok ? null : await res.json().catch(() => null);
    const error = new Error(describeGithubHttpError(res.status, Boolean(token), errData && errData.message));
    error.status = res.status;
    throw error;
  }

  // Guarda el archivo en GitHub. "sha" es la versión que se está reemplazando: si otro dispositivo
  // guardó en el medio, GitHub rechaza el cambio (conflicto) y se vuelve a combinar.
  async function putGithubFile(cfg, jsonStr, sha) {
    const body = {
      message: `Actualizar backup ViajeControl (${toIsoDate(new Date())})`,
      content: utf8ToBase64(jsonStr),
      branch: cfg.branch
    };
    if (sha) body.sha = sha;

    const res = await githubFetch(githubContentsApiUrl(cfg), {
      method: 'PUT',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${sanitizeToken(cfg.token)}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => null);
      const apiMessage = (errData && errData.message) || '';
      if (res.status === 409 || (res.status === 422 && /sha/i.test(apiMessage))) {
        const conflict = new Error('Otro dispositivo guardó al mismo tiempo.');
        conflict.conflict = true;
        throw conflict;
      }
      throw new Error(
        res.status === 401 || res.status === 403 || res.status === 404
          ? describeGithubHttpError(res.status, true, apiMessage)
          : apiMessage || `Error al guardar en GitHub (HTTP ${res.status})`
      );
    }
    const data = await res.json().catch(() => null);
    return data && data.content && data.content.sha ? data.content.sha : null;
  }

  function buildBackupPayload(data) {
    return {
      app: 'ViajeControl',
      version: 2,
      exportedAt: new Date().toISOString(),
      data: data || state
    };
  }

  // ---------- SINCRONIZACIÓN ENTRE DISPOSITIVOS ----------
  // Cada dispositivo (y cada navegador) guarda su propia copia en localStorage. Para que lo cargado
  // en uno aparezca en los otros, se combinan tres versiones:
  //   base   = la última versión de GitHub que este dispositivo ya tenía incorporada
  //   local  = lo que hay ahora en este dispositivo
  //   remoto = lo que hay ahora en GitHub
  // Lo que cambió de un solo lado se toma de ese lado; si cambió en los dos, gana este dispositivo.
  // Así nada de lo agregado en un dispositivo se pierde cuando otro guarda.

  function cloudKey(cfg) {
    return cfg ? `${cfg.owner}/${cfg.repo}@${cfg.branch}:${safeDecode(cfg.path)}` : '';
  }

  function isCloudLinked() {
    return Boolean(cloudConfig && cloudConfig.owner && cloudConfig.repo && cloudConfig.path);
  }

  function cloneData(value) {
    return JSON.parse(JSON.stringify(value));
  }

  // JSON con las claves ordenadas, para comparar datos sin importar el orden de las propiedades
  function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
  }

  function sameData(a, b) {
    return stableStringify(a) === stableStringify(b);
  }

  function loadSyncBase() {
    try {
      const raw = localStorage.getItem(SYNC_BASE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function saveSyncBase(record) {
    try {
      if (record) localStorage.setItem(SYNC_BASE_KEY, JSON.stringify(record));
      else localStorage.removeItem(SYNC_BASE_KEY);
    } catch (e) {
      console.error('Error guardando la base de sincronización:', e);
    }
  }

  function rememberSyncedVersion(cfg, sha, data) {
    saveSyncBase({ key: cloudKey(cfg), sha: sha || null, data: cloneData(data), at: new Date().toISOString() });
  }

  function stripDerivedFx(act) {
    if (!act || typeof act !== 'object') return act;
    const copy = { ...act };
    Fx.DERIVED_FIELDS.forEach((k) => delete copy[k]);
    return copy;
  }

  function mergeValue(base, local, remote, hasBase) {
    if (hasBase && sameData(local, base)) return remote;
    return local;
  }

  // Combina listas de elementos con identificador (actividades, cotizaciones, días)
  function mergeEntityLists(baseList, localList, remoteList, keyOf, hasBase, compareOf) {
    const same = compareOf ? (x, y) => sameData(compareOf(x), compareOf(y)) : sameData;
    const toMap = (list) => {
      const map = new Map();
      (Array.isArray(list) ? list : []).forEach((item) => {
        if (item && keyOf(item) != null) map.set(keyOf(item), item);
      });
      return map;
    };
    const b = toMap(baseList);
    const l = toMap(localList);
    const r = toMap(remoteList);
    const keys = [];
    const seen = new Set();
    [...l.keys(), ...r.keys()].forEach((k) => {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    });

    const out = [];
    keys.forEach((k) => {
      const base = hasBase ? b.get(k) : undefined;
      const local = l.get(k);
      const remote = r.get(k);
      if (local && remote) {
        out.push(base && same(local, base) ? remote : local);
      } else if (local) {
        // Solo está acá: es nuevo, o lo borraron en otro dispositivo (si acá no se modificó)
        if (!(base && same(local, base))) out.push(local);
      } else if (remote) {
        // Solo está en GitHub: es nuevo, o se borró en este dispositivo
        if (!(base && same(remote, base))) out.push(remote);
      }
    });
    return out;
  }

  function mergeTripStates(base, local, remote) {
    const hasBase = Boolean(base);
    const b = base || {};
    const merged = { version: 2 };

    [
      'fxArsType',
      'tripName',
      'startDate',
      'endDate',
      'budgetMode',
      'defaultDailyBudgetUsd',
      'isClosed',
      'closedAt'
    ].forEach((k) => {
      merged[k] = mergeValue(b[k], local[k], remote[k], hasBase);
    });

    const bCat = b.categoryBudgets || {};
    const lCat = local.categoryBudgets || {};
    const rCat = remote.categoryBudgets || {};
    merged.categoryBudgets = {};
    new Set([...Object.keys(lCat), ...Object.keys(rCat)]).forEach((k) => {
      merged.categoryBudgets[k] = mergeValue(bCat[k], lCat[k], rCat[k], hasBase);
    });

    // Presupuesto global: monto y moneda se combinan juntos (nunca el monto de un dispositivo con la moneda del otro)
    const budgetPair = mergeValue(hasBase ? readGlobalBudgetPair(b) : undefined, readGlobalBudgetPair(local), readGlobalBudgetPair(remote), hasBase);
    if (budgetPair) {
      merged.globalBudgetAmount = budgetPair.amount;
      merged.globalBudgetCurrency = budgetPair.currency;
    }
    merged.globalBudgetUsd = local.globalBudgetUsd;
    // Cotizaciones online: gana la caché más reciente (no es un cambio del usuario)
    merged.fx = Fx.newerFx(local.fx, remote.fx);

    // Las actividades se comparan sin los montos derivados de la cotización (amountUsd, amountArs...):
    // que se haya renovado la caché en un dispositivo no debe pisar lo que se editó en el otro.
    merged.activities = mergeEntityLists(b.activities, local.activities, remote.activities, (a) => a.id, hasBase, stripDerivedFx);
    merged.exchangeRates = mergeEntityLists(b.exchangeRates, local.exchangeRates, remote.exchangeRates, (x) => x.id, hasBase);

    // Días: se combinan por fecha (sin el número de día, que depende de la fecha de inicio)
    // y se reconstruyen para el rango de fechas resultante.
    const dayInfo = (days) =>
      (Array.isArray(days) ? days : []).map((d) => {
        const copy = { ...d };
        delete copy.dayNumber;
        return copy;
      });
    const dayMap = {};
    mergeEntityLists(dayInfo(b.days), dayInfo(local.days), dayInfo(remote.days), (d) => d.date, hasBase).forEach((d) => {
      dayMap[d.date] = d;
    });
    merged.days = buildDaysRange(merged.startDate, merged.endDate, merged.defaultDailyBudgetUsd, dayMap);
    if (merged.days.length === 0) merged.days = local.days;

    return normalizeState(merged);
  }

  function parseRemoteState(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error('El archivo de GitHub no es un JSON válido.');
    }
    const candidate = parsed && parsed.data ? parsed.data : parsed;
    if (!candidate || !Array.isArray(candidate.days) || candidate.days.length === 0) {
      throw new Error('El archivo de GitHub no contiene un viaje válido.');
    }
    return normalizeState(candidate);
  }

  function setSyncStatus(status, message) {
    syncStatus = status;
    syncMessage = message || '';
    renderCloudBadge();
  }

  // Programa una sincronización (se agrupan los cambios hechos en pocos segundos)
  function scheduleCloudSync(delayMs) {
    if (!isCloudLinked()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncWithCloud();
    }, delayMs == null ? SYNC_PUSH_DELAY_MS : delayMs);
    if (syncStatus !== 'syncing' && sanitizeToken(cloudConfig.token)) setSyncStatus('pending');
  }

  // Trae lo de GitHub, lo combina con lo local y, si hay cambios locales, los sube.
  // Devuelve { ok, pulled, pushed, reason, error }.
  function syncWithCloud() {
    if (!isCloudLinked()) return Promise.resolve({ ok: false, reason: 'not-linked' });
    if (syncRunning) {
      syncQueued = true;
      return syncRunning;
    }
    clearTimeout(syncTimer);

    syncRunning = (async () => {
      setSyncStatus('syncing');
      let pulled = false;
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const cfg = cloudConfig;
          const key = cloudKey(cfg);
          const token = sanitizeToken(cfg.token);

          let remoteFile = null;
          try {
            remoteFile = await fetchGithubFile(cfg, token);
          } catch (err) {
            // Si el archivo ya no existe en GitHub y hay token, se vuelve a crear con los datos locales
            if (!(err.status === 404 && token)) throw err;
          }
          lastPullAt = Date.now();
          if (!isCloudLinked() || cloudKey(cloudConfig) !== key) return { ok: false, reason: 'changed' };

          const remoteState = remoteFile ? parseRemoteState(remoteFile.text) : null;
          const baseRecord = loadSyncBase();
          const base = baseRecord && baseRecord.key === key ? baseRecord.data : null;
          const localState = normalizeState(state);
          const merged = remoteState ? mergeTripStates(base, localState, remoteState) : localState;

          if (!sameData(merged, state)) {
            pulled = pulled || Boolean(remoteState && !sameData(merged, localState));
            state = merged;
            saveState(state);
            renderAll();
          }

          if (remoteState && sameData(merged, remoteState)) {
            rememberSyncedVersion(cfg, remoteFile.sha, merged);
            saveCloudConfig({ ...cloudConfig, lastSyncAt: new Date().toISOString() });
            setSyncStatus('ok');
            return { ok: true, pulled, pushed: false };
          }

          if (!token) {
            if (remoteState) rememberSyncedVersion(cfg, remoteFile.sha, remoteState);
            setSyncStatus('readonly', 'Sin token: lo que cargues en este dispositivo no se sube a GitHub.');
            return { ok: false, reason: 'no-token', pulled };
          }

          const snapshot = cloneData(merged);
          try {
            const newSha = await putGithubFile(cfg, JSON.stringify(buildBackupPayload(snapshot), null, 2), remoteFile && remoteFile.sha);
            rememberSyncedVersion(cfg, newSha, snapshot);
            if (isCloudLinked() && cloudKey(cloudConfig) === key) {
              saveCloudConfig({ ...cloudConfig, lastSyncAt: new Date().toISOString() });
            }
            setSyncStatus('ok');
            return { ok: true, pulled, pushed: true };
          } catch (err) {
            if (err.conflict && attempt < 2) continue; // otro dispositivo guardó justo ahora: combinar de nuevo
            throw err;
          }
        }
        throw new Error('No se pudo sincronizar: otro dispositivo está guardando al mismo tiempo. Probá de nuevo.');
      } catch (err) {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        setSyncStatus(offline ? 'offline' : 'error', offline ? 'Sin conexión. Se sincroniza al volver a tener internet.' : err.message);
        return { ok: false, pulled, error: err };
      } finally {
        syncRunning = null;
        if (syncQueued) {
          syncQueued = false;
          scheduleCloudSync(300);
        }
      }
    })();
    return syncRunning;
  }

  // Sincronización automática: al abrir, al volver a la app, al recuperar conexión y cada minuto
  async function autoSync() {
    if (!isCloudLinked() || syncRunning) return;
    const result = await syncWithCloud();
    if (result && result.pulled) showToast('☁️ Se actualizaron los datos con cambios de otro dispositivo', 'success');
  }

  function startAutoSync() {
    const pullIfStale = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastPullAt > SYNC_MIN_PULL_GAP_MS) autoSync();
    };
    document.addEventListener('visibilitychange', pullIfStale);
    window.addEventListener('focus', pullIfStale);
    window.addEventListener('pageshow', pullIfStale);
    window.addEventListener('online', () => autoSync());
    setInterval(() => {
      if (document.visibilityState === 'visible' && isCloudLinked() && sanitizeToken(cloudConfig.token)) autoSync();
    }, SYNC_POLL_MS);
    autoSync();
  }

  // ---------- PERSISTENCIA Y MIGRACIÓN ----------
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.days)) {
          const normalized = normalizeState(parsed);
          saveState(normalized);
          return normalized;
        }
      }
    } catch (e) {
      console.warn('No se pudo leer localStorage, se cargan datos de ejemplo:', e);
    }
    const sample = normalizeState(createSampleTripData());
    saveState(sample);
    return sample;
  }

  function normalizeState(s) {
    const rawActivities = Array.isArray(s.activities) ? s.activities : [];
    const rawExpenses = Array.isArray(s.expenses) ? s.expenses : [];

    // Migrar datos heredados v1 (expenses + activities) hacia modelo unificado de activities
    const expById = {};
    rawExpenses.forEach((e) => {
      expById[e.id] = e;
    });

    const consumedExpenseIds = new Set();
    const unified = rawActivities.map((a) => {
      let status = a.status;
      let amount = a.amount != null ? Number(a.amount) : Number(a.estimatedAmount || 0);
      let currency = a.currency || 'USD';
      let exchangeRate = currency === 'USD' ? 1 : Number(a.exchangeRate || 1);
      let amountUsd = a.amountUsd != null ? Number(a.amountUsd) : Number(a.estimatedUsd || 0);
      let date = a.date;
      let notes = a.notes || '';

      if (status === 'realizado') {
        const linked = a.linkedExpenseId ? expById[a.linkedExpenseId] : null;
        if (linked) {
          consumedExpenseIds.add(linked.id);
          status = linked.status === 'a_pagar' ? 'a_pagar' : 'confirmado';
          amount = Number(linked.originalAmount != null ? linked.originalAmount : amount);
          currency = linked.currency || currency;
          exchangeRate = currency === 'USD' ? 1 : Number(linked.exchangeRate || exchangeRate);
          amountUsd = Number(linked.amountUsd != null ? linked.amountUsd : amountUsd);
          date = linked.date || date;
          notes = linked.notes || notes;
        } else {
          status = 'confirmado';
        }
      }

      if (status !== 'confirmado' && status !== 'a_pagar' && status !== 'suspendido') {
        status = 'estimado';
      }
      const prevStatus = ['confirmado', 'a_pagar', 'estimado'].includes(a.statusBeforeSuspend) ? a.statusBeforeSuspend : null;
      currency = Fx.normalizeCurrency(currency);
      if (currency === 'USD') exchangeRate = 1;

      // Cotización manual: los datos de versiones anteriores guardaban la cotización tipeada al cargar
      // la actividad; se respeta como manual. null = usa la cotización vigente (caché de 12 h).
      let manualRate = null;
      if (currency !== 'USD') {
        if (a.manualRate !== undefined) manualRate = Fx.isValidRate(a.manualRate) ? Number(a.manualRate) : null;
        else if (Fx.isValidRate(exchangeRate)) manualRate = Number(exchangeRate);
      }

      // Pago congelado (paidAt, fxAtPaymentUsd, lockedUsdAmount, fxAtPaymentArs, lockedArsAmount)
      const lock = {};
      const numOrNull = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
      if (Fx.hasPaymentLock(a)) {
        lock.paidAt = a.paidAt || null;
        lock.fxAtPaymentUsd = currency === 'USD' ? 1 : numOrNull(a.fxAtPaymentUsd);
        lock.lockedUsdAmount = round2(Number(a.lockedUsdAmount));
        lock.fxAtPaymentArs = numOrNull(a.fxAtPaymentArs);
        lock.lockedArsAmount = numOrNull(a.lockedArsAmount);
      } else if (status === 'confirmado' || (status === 'suspendido' && prevStatus === 'confirmado')) {
        // Pagos de versiones anteriores: se congelan con el monto y la cotización que ya tenían
        lock.paidAt = a.paidAt || null;
        lock.fxAtPaymentUsd = currency === 'USD' ? 1 : Number(exchangeRate) || null;
        lock.lockedUsdAmount = round2(amountUsd);
        lock.fxAtPaymentArs = null;
        lock.lockedArsAmount = null;
      }

      return {
        id: a.id || uid('act'),
        date,
        time: a.time || '',
        category: a.category || 'Actividades',
        title: a.title || 'Actividad',
        currency,
        amount,
        manualRate,
        exchangeRate,
        amountUsd: round2(amountUsd),
        status,
        notes,
        isGlobal: a.isGlobal === true,
        // Ubicación opcional: enlace de Google Maps validado y nombre del lugar
        ...(Maps.sanitizeMapsUrl(a.mapsUrl) ? { mapsUrl: Maps.sanitizeMapsUrl(a.mapsUrl) } : {}),
        ...(Maps.cleanLabel(a.locationLabel) ? { locationLabel: Maps.cleanLabel(a.locationLabel) } : {}),
        ...lock,
        ...(status === 'suspendido' && prevStatus ? { statusBeforeSuspend: prevStatus } : {})
      };
    });

    rawExpenses.forEach((e) => {
      if (consumedExpenseIds.has(e.id)) return;
      if (e.activityId && unified.some((u) => u.id === e.activityId)) return;
      const cur = e.currency || 'USD';
      const orig = Number(e.originalAmount != null ? e.originalAmount : e.amount || 0);
      const rate = cur === 'USD' ? 1 : Number(e.exchangeRate || 1);
      const legacyUsd = round2(e.amountUsd != null ? e.amountUsd : cur === 'USD' ? orig : orig / rate);
      const legacyStatus = e.status === 'a_pagar' ? 'a_pagar' : 'confirmado';
      unified.push({
        id: e.id || uid('act'),
        date: e.date,
        time: e.time || '',
        category: e.category || 'Actividades',
        title: e.title || 'Reserva',
        currency: cur,
        amount: orig,
        manualRate: cur === 'USD' ? null : rate,
        exchangeRate: rate,
        amountUsd: legacyUsd,
        status: legacyStatus,
        notes: e.notes || '',
        isGlobal: false,
        ...(legacyStatus === 'confirmado'
          ? { paidAt: null, fxAtPaymentUsd: rate, lockedUsdAmount: legacyUsd, fxAtPaymentArs: null, lockedArsAmount: null }
          : {})
      });
    });

    const categoryBudgets = {};
    CATEGORIES.forEach((c) => {
      categoryBudgets[c.id] = round2(Number((s.categoryBudgets && s.categoryBudgets[c.id]) || 0));
    });

    const days = (Array.isArray(s.days) ? s.days : []).map((d) => ({ ...d, isClosed: d.isClosed === true }));

    // Monto global del viaje. En versiones anteriores no existía: el total era la suma de los
    // presupuestos de cada día, así que se toma esa suma para no cambiar el total.
    let globalBudgetUsd = Number(s.globalBudgetUsd);
    if (!Number.isFinite(globalBudgetUsd)) {
      const sumDays = days.reduce((acc, d) => acc + Number(d.dailyBudgetUsd || 0), 0);
      globalBudgetUsd = sumDays > 0 ? sumDays : Number(s.defaultDailyBudgetUsd || 150) * Math.max(1, days.length);
    }

    // Presupuesto global inicial en su moneda (globalBudgetAmount + globalBudgetCurrency).
    // Versiones anteriores: globalBudget { amount, currency } o solo el monto en USD.
    const budgetPair = readGlobalBudgetPair(s) || { amount: round2(Math.max(0, globalBudgetUsd)), currency: 'USD' };
    const fxArsType = Fx.isValidArsType(s.fxArsType) ? s.fxArsType : Fx.DEFAULT_ARS_TYPE;

    return applyFx({
      version: 4,
      globalBudgetAmount: budgetPair.amount,
      globalBudgetCurrency: budgetPair.currency,
      // Copia para dispositivos con la versión anterior de la app (la escribe applyFx)
      globalBudget: { amount: budgetPair.amount, currency: budgetPair.currency },
      // Monto global en USD (unidad base del motor), con la cotización vigente (lo recalcula applyFx)
      globalBudgetUsd: round2(Math.max(0, globalBudgetUsd)),
      fxArsType,
      fx: Fx.normalizeFx(s.fx, fxArsType),
      tripName: s.tripName || 'Mi Viaje',
      startDate: s.startDate || toIsoDate(new Date()),
      endDate: s.endDate || toIsoDate(new Date()),
      budgetMode: s.budgetMode === 'total' ? 'total' : 'daily',
      defaultDailyBudgetUsd: Number(s.defaultDailyBudgetUsd || 150),
      isClosed: Boolean(s.isClosed),
      closedAt: s.closedAt || null,
      days,
      exchangeRates: Array.isArray(s.exchangeRates) ? s.exchangeRates : [],
      categoryBudgets,
      activities: unified
    });
  }

  // ---------- MULTIMONEDA ----------
  // Contexto de conversión: caché de cotizaciones (12 h) + cotizaciones cargadas a mano
  function fxContext(s) {
    const src = s || state;
    return {
      fx: src.fx,
      manualRates: src.exchangeRates,
      today: toIsoDate(new Date()),
      nowIso: new Date().toISOString()
    };
  }

  // ---------- PRESUPUESTO GLOBAL ----------
  // Lee el monto global inicial con su moneda, de cualquier versión de los datos
  function readGlobalBudgetPair(s) {
    if (!s || typeof s !== 'object') return null;
    const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? round2(Math.max(0, Number(v))) : null);
    if (num(s.globalBudgetAmount) != null) return { amount: num(s.globalBudgetAmount), currency: Fx.normalizeCurrency(s.globalBudgetCurrency) };
    if (s.globalBudget && typeof s.globalBudget === 'object' && num(s.globalBudget.amount) != null) {
      return { amount: num(s.globalBudget.amount), currency: Fx.normalizeCurrency(s.globalBudget.currency) };
    }
    if (num(s.globalBudgetUsd) != null) return { amount: num(s.globalBudgetUsd), currency: 'USD' };
    return null;
  }

  function globalBudgetOf(s) {
    const src = s || state;
    return { amount: Number(src.globalBudgetAmount) || 0, currency: Fx.normalizeCurrency(src.globalBudgetCurrency) };
  }

  // Cambia el monto global (en su moneda) y recalcula su equivalente en USD
  function setGlobalBudget(s, amount, currency) {
    s.globalBudgetAmount = round2(Math.max(0, Number(amount) || 0));
    s.globalBudgetCurrency = Fx.normalizeCurrency(currency);
    s.globalBudget = { amount: s.globalBudgetAmount, currency: s.globalBudgetCurrency };
    s.globalBudgetUsd = Fx.resolveGlobalBudgetUsd(globalBudgetOf(s), fxContext(s)).amountUsd;
  }

  // Pasa un monto de una moneda a otra con la cotización vigente (para los formularios de presupuesto)
  function convertBudgetValue(value, from, to) {
    if (from === to) return value;
    const ctx = fxContext();
    const usd = Fx.resolveGlobalBudgetUsd({ amount: value, currency: from }, ctx).amountUsd;
    const rate = Fx.resolveCurrentRate(to, ctx).rate;
    return to === 'ARS' ? Math.round(usd * rate) : round2(usd * rate);
  }

  /*
   * Recalcula los montos que dependen de la cotización (amountUsd, exchangeRate, amountArs) y aplica
   * las reglas de congelamiento de fx.js. No se llama al dibujar: solo al cargar, al guardar un cambio
   * y al renovar las cotizaciones, así los valores no cambian en cada render.
   */
  function applyFx(s) {
    if (!s) return s;
    if (!s.fxArsType || !Fx.isValidArsType(s.fxArsType)) s.fxArsType = Fx.DEFAULT_ARS_TYPE;
    if (!s.fx || typeof s.fx !== 'object') s.fx = Fx.emptyFx(s.fxArsType);
    const pair = readGlobalBudgetPair(s) || { amount: 0, currency: 'USD' };
    s.globalBudgetAmount = pair.amount;
    s.globalBudgetCurrency = pair.currency;
    s.globalBudget = { amount: pair.amount, currency: pair.currency };
    const ctx = fxContext(s);
    s.activities = Fx.reconcileActivities(Array.isArray(s.activities) ? s.activities : [], ctx);
    s.globalBudgetUsd = Fx.resolveGlobalBudgetUsd(pair, ctx).amountUsd;
    return s;
  }

  function saveState(nextState) {
    const target = nextState || state;
    applyFx(target);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(target));
    } catch (e) {
      console.error('Error guardando en localStorage:', e);
    }
    // Cambio hecho por el usuario: si está vinculada a GitHub, se sube automáticamente
    if (!nextState) scheduleCloudSync();
  }

  function uid(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  // ---------- FORMATOS Y FECHAS ----------
  function fmtNum(val, decimals) {
    const d = typeof decimals === 'number' ? decimals : 2;
    return Number(val || 0).toLocaleString('es-AR', {
      minimumFractionDigits: d,
      maximumFractionDigits: d
    });
  }

  function fmtUsd(val) {
    const n = Number(val || 0);
    const sign = n < 0 ? '-' : '';
    return `${sign}USD ${fmtNum(Math.abs(n), 2)}`;
  }

  function fmtSignedUsd(val) {
    const n = Number(val || 0);
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    return `${sign}USD ${fmtNum(Math.abs(n), 2)}`;
  }

  function fmtOrig(amount, currency) {
    const decimals = currency === 'ARS' ? 0 : 2;
    const symbol = currency === 'BRL' ? 'R$' : currency;
    return `${symbol} ${fmtNum(amount, decimals)}`;
  }

  function fmtDateShort(iso) {
    if (!iso) return '—';
    const dt = parseIsoDate(iso);
    return `${WEEKDAYS_ES[dt.getDay()]} ${dt.getDate()} ${MONTHS_ES[dt.getMonth()]}`;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getCategoryObj(catId) {
    return CATEGORIES.find((c) => c.id === catId) || CATEGORIES[4];
  }

  function statusLabel(status) {
    if (status === STATUS.CONFIRMADO) return '✓ Confirmado';
    if (status === STATUS.A_PAGAR) return '⏳ A pagar';
    if (status === STATUS.SUSPENDIDO) return '⛔ Suspendido';
    return '📌 Estimado';
  }

  function statusBadgeClass(status) {
    if (status === STATUS.CONFIRMADO) return 'badge-confirmed';
    if (status === STATUS.A_PAGAR) return 'badge-pending';
    if (status === STATUS.SUSPENDIDO) return 'badge-suspended';
    return 'badge-estimated';
  }

  function tripDateSet() {
    return new Set(state.days.map((d) => d.date));
  }

  // Clase visual de una actividad en el calendario (estado + si es global)
  function activityCardClass(act, tripDates) {
    let cls = 'is-estimated';
    if (act.status === STATUS.CONFIRMADO) cls = 'is-confirmed';
    else if (act.status === STATUS.A_PAGAR) cls = 'is-pending';
    else if (act.status === STATUS.SUSPENDIDO) cls = 'is-suspended';
    return isGlobalActivity(act, tripDates || tripDateSet()) ? `${cls} is-global` : cls;
  }

  // ---------- DÍAS CERRADOS ----------
  function findDay(dateIso) {
    return state.days.find((d) => d.date === dateIso) || null;
  }

  function isDayClosed(dateIso) {
    const day = findDay(dateIso);
    return Boolean(day && day.isClosed);
  }

  // Un día cerrado no admite cambios de gastos hasta reabrirlo. Devuelve true si bloqueó la acción.
  function guardClosedDay(dateIso) {
    const day = findDay(dateIso);
    if (!day || !day.isClosed) return false;
    showToast(`El Día ${day.dayNumber} está cerrado. Tocá "Abrir día" para modificar sus gastos.`, 'warning');
    return true;
  }

  // Reemplaza los datos de pago congelado de una actividad (null = sin congelar)
  function setPaymentLock(act, lock) {
    Fx.LOCK_FIELDS.forEach((k) => delete act[k]);
    if (lock) Object.assign(act, lock);
  }

  // ---------- COTIZACIONES ----------
  function lookupRate(date, currency) {
    if (currency === 'USD') {
      return { rate: 1, exact: true, sourceDate: date };
    }
    const exact = state.exchangeRates.find((r) => r.date === date && r.currency === currency);
    if (exact) {
      return { rate: Number(exact.ratePerUsd), exact: true, sourceDate: exact.date, source: 'table' };
    }
    // Sin cotización manual para esa fecha: la vigente (caché online → última manual → referencia)
    const current = Fx.resolveCurrentRate(currency, fxContext());
    return { rate: current.rate, exact: false, sourceDate: current.date || null, source: current.source };
  }

  // Texto corto del origen de una cotización
  function fxSourceLabel(source) {
    if (source === 'locked') return '🔒 Congelada al pagar';
    if (source === 'manual') return '✍️ Manual';
    if (source === 'cache') return '🌐 Vigente';
    if (source === 'table') return '📋 Tabla manual';
    if (source === 'fallback') return '⚠️ Referencia';
    return '';
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    const dt = new Date(iso);
    if (isNaN(dt.getTime())) return '—';
    return dt.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtArs(val) {
    return `ARS ${fmtNum(val, 0)}`;
  }

  function upsertRate(date, currency, ratePerUsd) {
    if (currency === 'USD') return;
    const rate = Number(ratePerUsd);
    if (!(rate > 0)) return;
    const existing = state.exchangeRates.find((r) => r.date === date && r.currency === currency);
    if (existing) {
      existing.ratePerUsd = rate;
    } else {
      state.exchangeRates.push({
        id: uid('rate'),
        date,
        currency,
        ratePerUsd: rate
      });
    }
  }

  function convertToUsd(amount, currency, ratePerUsd) {
    return Fx.convertToUsd(amount, currency, ratePerUsd);
  }

  // ---------- CÁLCULOS EN TIEMPO REAL ----------
  function computeMetrics() {
    const tripDates = tripDateSet();

    // Presupuesto diario, repartos y saldo global: todo sale de la función pura de budget.js
    const budget = computeTripBudget({
      globalBudget: globalBudgetOf(state),
      days: state.days,
      activities: state.activities,
      fx: state.fx,
      manualRates: state.exchangeRates,
      today: toIsoDate(new Date())
    });
    const budgetByDate = {};
    budget.days.forEach((d) => {
      budgetByDate[d.date] = d;
    });

    let totalConfirmed = 0;
    let totalPending = 0;
    let totalEstimatedActivities = 0;
    let estimatedCount = 0;
    let totalSuspended = 0;
    let suspendedCount = 0;

    const categoryMap = {};
    CATEGORIES.forEach((c) => {
      categoryMap[c.id] = {
        category: c.id,
        icon: c.icon,
        color: c.color,
        confirmed: 0,
        pending: 0,
        estimated: 0,
        total: 0,
        count: 0
      };
    });

    const currencyMap = {};
    CURRENCIES.forEach((cur) => {
      currencyMap[cur.code] = { code: cur.code, originalTotal: 0, usdTotal: 0, count: 0 };
    });

    const dayActivitiesMap = {};
    state.activities.forEach((act) => {
      if (!dayActivitiesMap[act.date]) dayActivitiesMap[act.date] = [];
      dayActivitiesMap[act.date].push(act);

      const usd = Number(act.amountUsd || 0);
      if (act.status === STATUS.SUSPENDIDO) {
        totalSuspended += usd;
        suspendedCount += 1;
        return;
      }

      // Confirmado, A pagar y Estimado siempre son gasto (ver countsAsSpending en budget.js)
      let bucket = 'pending';
      if (act.status === STATUS.CONFIRMADO) {
        bucket = 'confirmed';
        totalConfirmed += usd;
      } else if (act.status === STATUS.ESTIMADO) {
        bucket = 'estimated';
        totalEstimatedActivities += usd;
        estimatedCount += 1;
      } else {
        totalPending += usd;
      }

      if (categoryMap[act.category]) {
        categoryMap[act.category][bucket] += usd;
        categoryMap[act.category].total += usd;
        categoryMap[act.category].count += 1;
      }

      if (currencyMap[act.currency]) {
        currencyMap[act.currency].originalTotal += Number(act.amount || 0);
        currencyMap[act.currency].usdTotal += usd;
        currencyMap[act.currency].count += 1;
      }
    });

    totalConfirmed = round2(totalConfirmed);
    totalPending = round2(totalPending);
    totalEstimatedActivities = round2(totalEstimatedActivities);
    totalSuspended = round2(totalSuspended);
    // Comprometido = todo lo cargado que no está suspendido (confirmado + a pagar + estimado)
    const totalCommitted = round2(totalConfirmed + totalPending + totalEstimatedActivities);
    const totalCounted = budget.totalSpentUsd;
    const remainingTrip = budget.remainingUsd;

    const sumUsd = (list) => round2(list.reduce((acc, a) => acc + Number(a.amountUsd || 0), 0));

    const daySummaries = state.days.map((day) => {
      const b = budgetByDate[day.date];
      const acts = dayActivitiesMap[day.date] || [];
      const dailyActs = acts.filter((a) => !isGlobalActivity(a, tripDates));
      const globalActs = acts.filter((a) => isGlobalActivity(a, tripDates));
      const confirmedUsd = sumUsd(dailyActs.filter((a) => a.status === STATUS.CONFIRMADO));
      const pendingUsd = sumUsd(dailyActs.filter((a) => a.status === STATUS.A_PAGAR));

      return {
        ...day,
        isClosed: b.isClosed,
        // "Presup" que se muestra = base + lo que llegó de otros días (excesos y sobrantes)
        dailyBudgetUsd: b.availableUsd,
        baseUsd: b.baseUsd,
        excessInUsd: b.excessInUsd,
        surplusInUsd: b.surplusInUsd,
        confirmedUsd,
        pendingUsd,
        committedUsd: round2(confirmedUsd + pendingUsd),
        countedUsd: b.spentUsd,
        balanceUsd: b.balanceUsd,
        transferKind: b.transferKind,
        transferOutUsd: b.transferOutUsd,
        transferRecipients: b.transferRecipients,
        transferShareUsd: b.transferShareUsd,
        netUsd: b.netUsd,
        runningBalanceUsd: b.runningNetUsd,
        estimatedDayUsd: sumUsd(dailyActs.filter((a) => a.status === STATUS.ESTIMADO)),
        globalDayUsd: sumUsd(globalActs.filter((a) => countsAsSpending(a.status))),
        activities: acts
      };
    });

    const categoryTotals = CATEGORIES.map((c) => {
      const item = categoryMap[c.id];
      const baseTotal = totalCommitted > 0 ? totalCommitted : 1;
      const confirmed = round2(item.confirmed);
      const pending = round2(item.pending);
      const estimated = round2(item.estimated);
      const total = round2(item.total);
      const counted = total;
      const catBudget = round2((state.categoryBudgets && state.categoryBudgets[c.id]) || 0);
      const balance = round2(catBudget - counted);
      return {
        ...item,
        confirmed,
        pending,
        estimated,
        total,
        counted,
        budget: catBudget,
        balance,
        percent: totalCommitted > 0 ? round2((item.total / baseTotal) * 100) : 0
      };
    });

    return {
      budget,
      totalBudget: budget.globalBudgetUsd,
      avgDailyBudget: budget.baseDailyUsd,
      totalConfirmed,
      totalPending,
      totalCommitted,
      totalCounted,
      remainingTrip,
      totalEstimatedActivities,
      estimatedCount,
      totalSuspended,
      suspendedCount,
      categoryTotals,
      currencyTotals: Object.values(currencyMap),
      daySummaries
    };
  }

  // Texto chico con el origen del presupuesto del día y a dónde fue su exceso o sobrante
  function dayAdjustmentHtml(d) {
    const parts = [];
    if (d.excessInUsd !== 0 || d.surplusInUsd !== 0) {
      let txt = `Base ${fmtUsd(d.baseUsd)}`;
      if (d.excessInUsd !== 0) txt += ` · Excesos ${fmtSignedUsd(d.excessInUsd)}`;
      if (d.surplusInUsd !== 0) txt += ` · Sobrantes ${fmtSignedUsd(d.surplusInUsd)}`;
      parts.push(`<div class="day-adjust-note">${txt}</div>`);
    }
    if (d.transferKind === 'excess') {
      parts.push(
        `<div class="day-adjust-note is-out">↪ Exceso repartido entre ${d.transferRecipients} día(s) siguiente(s) (${fmtSignedUsd(d.transferShareUsd)} c/u)</div>`
      );
    } else if (d.transferKind === 'surplus') {
      parts.push(
        `<div class="day-adjust-note is-out">↪ Sobrante repartido entre ${d.transferRecipients} día(s) siguiente(s) (${fmtSignedUsd(d.transferShareUsd)} c/u)</div>`
      );
    } else if (d.balanceUsd < 0) {
      parts.push(`<div class="day-adjust-note is-out">Sin días abiertos después: el exceso queda en el saldo global</div>`);
    } else if (d.isClosed && d.balanceUsd > 0) {
      parts.push(`<div class="day-adjust-note is-out">Sin días abiertos después: el sobrante queda en el saldo global</div>`);
    }
    if (d.globalDayUsd > 0) {
      parts.push(`<div class="day-adjust-note">🌐 Globales en esta fecha: ${fmtUsd(d.globalDayUsd)} (no cuentan en el día)</div>`);
    }
    return parts.join('');
  }

  function dayCloseButtonHtml(d, sizeClass) {
    const size = sizeClass || 'btn-xs';
    return d.isClosed
      ? `<button type="button" class="btn ${size} btn-outline day-toggle-btn" data-action="open-day" data-date="${d.date}" title="Reabrir el día para cargar o corregir gastos">🔓 Abrir día</button>`
      : `<button type="button" class="btn ${size} btn-secondary day-toggle-btn" data-action="close-day" data-date="${d.date}" title="Dar el día por terminado: si sobró dinero, se reparte entre los días siguientes">🔒 Cerrar día</button>`;
  }

  // ---------- RENDERIZADO GLOBAL ----------
  function renderAll() {
    const metrics = computeMetrics();
    renderHeaderAndKpis(metrics);
    renderResumenTab(metrics);
    renderWeeklyCalendarTab(metrics);
    renderActivitiesTab();
    renderRatesTab();
    renderConfigTab();
    renderClosurePreview(metrics);
  }

  function renderHeaderAndKpis(m) {
    document.getElementById('headerTripTitle').textContent = state.tripName;
    document.getElementById('headerTripSubtitle').textContent = `${state.startDate} al ${state.endDate} · ${state.days.length} días · Moneda base USD`;

    const statusBadge = document.getElementById('tripStatusBadge');
    if (state.isClosed) {
      statusBadge.textContent = 'Viaje cerrado';
      statusBadge.className = 'status-pill status-closed';
    } else {
      statusBadge.textContent = 'En curso';
      statusBadge.className = 'status-pill status-active';
    }

    document.getElementById('kpiTotalBudget').textContent = fmtUsd(m.totalBudget);
    const gb = m.budget.globalBudget;
    document.getElementById('kpiBudgetMeta').textContent =
      (gb && gb.currency !== 'USD' ? `${fmtOrig(gb.amount, gb.currency)} · ` : '') +
      `${state.days.length} días · Base ${fmtUsd(m.budget.baseDailyUsd)}/día` +
      (m.budget.globalActivitiesUsd > 0 ? ` · Globales ${fmtUsd(m.budget.globalActivitiesUsd)}` : '');


    document.getElementById('kpiSpentTitle').textContent = 'Gastado / Comprometido';
    document.getElementById('kpiTotalSpent').textContent = fmtUsd(m.totalCounted);
    document.getElementById('kpiConfirmedMeta').textContent = `Confirmado: ${fmtUsd(m.totalConfirmed)}`;
    document.getElementById('kpiPendingMeta').textContent = `A pagar: ${fmtUsd(m.totalPending)}`;
    document.getElementById('kpiEstimatedSpentMeta').textContent = `Estimado: ${fmtUsd(m.totalEstimatedActivities)}`;

    const balCard = document.getElementById('kpiBalanceCard');
    balCard.classList.remove('is-positive', 'is-negative');
    balCard.classList.add(m.remainingTrip >= 0 ? 'is-positive' : 'is-negative');

    document.getElementById('kpiRemainingTrip').textContent = fmtSignedUsd(m.remainingTrip);
    const closedCount = m.daySummaries.filter((d) => d.isClosed).length;
    document.getElementById('kpiAccumulatedSavings').textContent =
      `Globales: ${fmtUsd(m.budget.globalActivitiesUsd)} · Días cerrados: ${closedCount} de ${state.days.length}`;

    document.getElementById('kpiEstimatedActivities').textContent = fmtUsd(m.totalEstimatedActivities);
    document.getElementById('kpiEstimatedMeta').textContent =
      `${m.estimatedCount} actividad(es) estimada(s) · Incluidas en el gasto` +
      (m.suspendedCount > 0 ? ` · ${m.suspendedCount} suspendida(s)` : '');

    renderBudgetBanner(m);
  }

  // Aviso del estado del presupuesto (los repartos ya se aplican solos; esto solo informa)
  function renderBudgetBanner(m) {
    const banner = document.getElementById('budgetAdvisorBanner');
    banner.classList.remove('hidden', 'advisor-good', 'advisor-warn', 'advisor-bad');
    if (!state.days.length) {
      banner.classList.add('hidden');
      return;
    }
    const setBanner = (kind, icon, title, text) => {
      banner.classList.add(kind);
      document.getElementById('advisorIcon').textContent = icon;
      document.getElementById('advisorTitle').textContent = title;
      document.getElementById('advisorText').textContent = text;
    };
    const b = m.budget;
    const dayList = (list) => list.map((d) => `Día ${d.dayNumber}`).join(', ');
    const excessDays = m.daySummaries.filter((d) => d.transferKind === 'excess');
    const surplusDays = m.daySummaries.filter((d) => d.transferKind === 'surplus');
    const formula =
      `Base diaria ${fmtUsd(b.baseDailyUsd)} = (monto global ${fmtUsd(b.globalBudgetUsd)}` +
      (b.globalActivitiesUsd > 0 ? ` − globales ${fmtUsd(b.globalActivitiesUsd)}` : '') +
      `) ÷ ${state.days.length} días.`;

    if (m.remainingTrip < 0) {
      setBanner(
        'advisor-bad',
        '⚠️',
        'Presupuesto total excedido',
        `Los gastos superan el monto global en ${fmtUsd(Math.abs(m.remainingTrip))}. Conviene ampliar el presupuesto, marcar gastos como suspendidos o revisar reservas "A pagar". ${formula}`
      );
    } else if (excessDays.length) {
      const total = round2(excessDays.reduce((acc, d) => acc + Math.abs(d.transferOutUsd), 0));
      setBanner(
        'advisor-warn',
        '📉',
        'Excesos repartidos automáticamente',
        `${dayList(excessDays)} se pasaron del presupuesto: ${fmtUsd(total)} se descontaron en partes iguales de los días siguientes abiertos. ${formula}`
      );
    } else if (surplusDays.length) {
      const total = round2(surplusDays.reduce((acc, d) => acc + d.transferOutUsd, 0));
      setBanner(
        'advisor-good',
        '✨',
        'Sobrantes repartidos',
        `Al cerrar ${dayList(surplusDays)} sobraron ${fmtUsd(total)}, que se sumaron en partes iguales a los días siguientes abiertos. ${formula}`
      );
    } else {
      setBanner('advisor-good', '✅', 'Presupuesto equilibrado', `${formula} Saldo global: ${fmtSignedUsd(m.remainingTrip)}.`);
    }
  }

  // ---------- TAB 1: RESUMEN Y DÍAS ----------
  function renderResumenTab(m) {
    const catContainer = document.getElementById('categoryBreakdownList');
    catContainer.innerHTML = m.categoryTotals
      .map((cat) => {
        const hasBudget = cat.budget > 0;
        const isFavor = cat.balance >= 0;
        const confW = hasBudget
          ? Math.min(100, (cat.confirmed / cat.budget) * 100)
          : (m.totalCommitted > 0 ? (cat.confirmed / m.totalCommitted) * 100 : 0);
        const pendW = hasBudget
          ? Math.min(Math.max(0, 100 - confW), (cat.pending / cat.budget) * 100)
          : (m.totalCommitted > 0 ? (cat.pending / m.totalCommitted) * 100 : 0);
        const diffBadge = hasBudget
          ? `<span class="badge-inline ${isFavor ? 'badge-confirmed' : 'badge-pending'}" style="${!isFavor ? 'background:var(--danger-bg);color:var(--danger);border-color:var(--danger-border);' : ''}">
              ${isFavor ? 'Ahorro' : 'Excedido'} ${fmtSignedUsd(cat.balance)}
            </span>`
          : `<span class="help-text">Sin presupuesto asignado</span>`;
        return `
          <div class="category-row">
            <div class="category-row-top">
              <div class="category-name-wrap">
                <span class="category-dot" style="background:${cat.color}"></span>
                <span>${cat.icon} ${escapeHtml(cat.category)}</span>
              </div>
              <div class="category-amounts">
                <strong class="num">${fmtUsd(cat.total)}</strong>
                ${hasBudget ? `<span class="text-muted num">/ ${fmtUsd(cat.budget)}</span>` : `<span class="text-muted num">(${cat.percent.toFixed(1)}%)</span>`}
              </div>
            </div>
            <div class="category-bar-track">
              <div class="category-bar-confirmed" style="width:${confW.toFixed(2)}%"></div>
              <div class="category-bar-pending" style="width:${pendW.toFixed(2)}%"></div>
            </div>
            <div class="category-row-sub">
              <span>Conf: <strong class="text-success">${fmtUsd(cat.confirmed)}</strong> · A pagar: <strong class="text-warning">${fmtUsd(cat.pending)}</strong>${
                cat.estimated > 0 ? ` · Estimado: <strong style="color:#3730a3;">${fmtUsd(cat.estimated)}</strong>` : ''
              }</span>
              ${diffBadge}
            </div>
          </div>
        `;
      })
      .join('');

    const confPct = m.totalCommitted > 0 ? (m.totalConfirmed / m.totalCommitted) * 100 : 0;
    const pendPct = m.totalCommitted > 0 ? (m.totalPending / m.totalCommitted) * 100 : 0;
    const estPct = m.totalCommitted > 0 ? (m.totalEstimatedActivities / m.totalCommitted) * 100 : 0;
    document.getElementById('statusSummaryBox').innerHTML = `
      <div class="status-meter" title="Confirmado vs A pagar vs Estimado">
        <div class="category-bar-confirmed" style="width:${confPct.toFixed(2)}%"></div>
        <div class="category-bar-pending" style="width:${pendPct.toFixed(2)}%"></div>
        <div class="category-bar-estimated" style="width:${estPct.toFixed(2)}%"></div>
      </div>
      <div class="status-grid">
        <div class="status-tile confirmed">
          <div class="status-tile-label text-success">Confirmado (Pagado)</div>
          <div class="status-tile-val num">${fmtUsd(m.totalConfirmed)}</div>
          <div class="status-tile-sub">${confPct.toFixed(1)}% del comprometido</div>
        </div>
        <div class="status-tile pending">
          <div class="status-tile-label text-warning">A pagar (Reserva)</div>
          <div class="status-tile-val num">${fmtUsd(m.totalPending)}</div>
          <div class="status-tile-sub">${pendPct.toFixed(1)}% del comprometido</div>
        </div>
        <div class="status-tile estimated">
          <div class="status-tile-label" style="color:#3730a3;">Estimado (Planificado)</div>
          <div class="status-tile-val num">${fmtUsd(m.totalEstimatedActivities)}</div>
          <div class="status-tile-sub">${estPct.toFixed(1)}% del comprometido</div>
        </div>
      </div>
      <div class="help-text">
        Confirmá el pago de tus reservas o actividades desde el <strong>Calendario Semanal</strong> o <strong>Actividades y Reservas</strong> (pudiendo ajustar monto o cotización).
      </div>
    `;

    document.getElementById('currencySummaryBox').innerHTML = m.currencyTotals
      .map(
        (cur) => `
        <div class="currency-tile">
          <div class="currency-tile-code">${cur.code} (${cur.count} reg.)</div>
          <div class="currency-tile-orig num">${fmtOrig(cur.originalTotal, cur.code)}</div>
          <div class="currency-tile-usd num">Equiv: <strong>${fmtUsd(cur.usdTotal)}</strong></div>
        </div>
      `
      )
      .join('');

    const dayFilter = document.getElementById('resumenDayFilter').value;
    let daysToShow = m.daySummaries;
    if (dayFilter === 'with-activity') {
      daysToShow = daysToShow.filter((d) => d.activities.length > 0);
    } else if (dayFilter === 'over') {
      daysToShow = daysToShow.filter((d) => d.balanceUsd < 0);
    } else if (dayFilter === 'under') {
      daysToShow = daysToShow.filter((d) => d.balanceUsd >= 0);
    }

    const dailyGrid = document.getElementById('dailySummaryCards');
    if (daysToShow.length === 0) {
      dailyGrid.innerHTML = `<p class="text-muted">No hay días que coincidan con el filtro seleccionado.</p>`;
      return;
    }

    dailyGrid.innerHTML = daysToShow
      .map((d) => {
        const isFavor = d.balanceUsd >= 0;
        const pctUsed = d.dailyBudgetUsd > 0 ? Math.min(100, (d.countedUsd / d.dailyBudgetUsd) * 100) : (d.countedUsd > 0 ? 100 : 0);
        const barColor = isFavor ? '#059669' : '#dc2626';
        return `
          <article class="day-summary-card ${isFavor ? 'day-under' : 'day-over'} ${d.isClosed ? 'is-day-closed' : ''}">
            <div class="day-card-head">
              <div>
                <span class="day-badge">Día ${d.dayNumber} · ${fmtDateShort(d.date)}${d.isClosed ? ' · 🔒 Cerrado' : ''}</span>
                <div class="day-title">${escapeHtml(d.city || 'Sin destino asignado')}</div>
                ${d.notes ? `<div class="day-city">${escapeHtml(d.notes)}</div>` : ''}
              </div>
              <span class="balance-pill ${isFavor ? 'balance-favor' : 'balance-contra'} num">
                ${isFavor ? 'A favor' : 'En contra'} ${fmtSignedUsd(d.balanceUsd)}
              </span>
            </div>

            <div class="day-metrics">
              <div>
                <div class="day-metric-label">Presupuesto</div>
                <div class="day-metric-val num">${fmtUsd(d.dailyBudgetUsd)}</div>
              </div>
              <div>
                <div class="day-metric-label">Gastado</div>
                <div class="day-metric-val num">${fmtUsd(d.countedUsd)}</div>
              </div>
              <div>
                <div class="day-metric-label" title="Saldo acumulado hasta este día, después de los repartos">Acumulado</div>
                <div class="day-metric-val num ${d.runningBalanceUsd >= 0 ? 'text-success' : 'text-danger'}">
                  ${fmtSignedUsd(d.runningBalanceUsd)}
                </div>
              </div>
            </div>

            <div class="day-progress-track">
              <div class="day-progress-fill" style="width:${pctUsed.toFixed(1)}%; background:${barColor}"></div>
            </div>
            ${dayAdjustmentHtml(d)}

            <div class="day-card-footer">
              <span>
                Conf: <strong>${fmtUsd(d.confirmedUsd)}</strong> · A pagar: <strong>${fmtUsd(d.pendingUsd)}</strong>
                ${d.estimatedDayUsd > 0 ? `<br/>Estimado: ${fmtUsd(d.estimatedDayUsd)}` : ''}
              </span>
              <div class="row-actions">
                ${dayCloseButtonHtml(d)}
                <button type="button" class="btn btn-xs btn-outline" data-action="edit-day" data-date="${d.date}">Editar día</button>
                ${d.isClosed ? '' : `<button type="button" class="btn btn-xs btn-primary" data-action="add-activity-date" data-date="${d.date}">+ Actividad</button>`}
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---------- TAB 2: CALENDARIO (DIARIA / SEMANAL / MENSUAL) ----------
  function renderWeeklyCalendarTab(m) {
    document.querySelectorAll('[data-cal-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.calView === currentCalView);
    });

    if (currentCalView === 'day') {
      renderDailyCalendarView(m);
      return;
    }
    if (currentCalView === 'month') {
      renderMonthlyCalendarView(m);
      return;
    }

    const gridEl = document.getElementById('weeklyCalendarGrid');
    gridEl.className = 'weekly-grid';

    const totalDays = state.days.length;
    const totalWeeks = Math.max(1, Math.ceil(totalDays / 7));
    if (currentWeekIndex >= totalWeeks) currentWeekIndex = totalWeeks - 1;
    if (currentWeekIndex < 0) currentWeekIndex = 0;

    const weekStartIso = addDaysIso(state.startDate, currentWeekIndex * 7);
    const weekEndIso = addDaysIso(weekStartIso, 6);

    document.getElementById('weekRangeLabel').textContent =
      `Semana ${currentWeekIndex + 1} de ${totalWeeks} · ${fmtDateShort(weekStartIso)} al ${fmtDateShort(weekEndIso)}`;
    document.getElementById('btnPrevWeek').disabled = currentWeekIndex === 0;
    document.getElementById('btnNextWeek').disabled = currentWeekIndex >= totalWeeks - 1;

    const dayMap = {};
    m.daySummaries.forEach((d) => {
      dayMap[d.date] = d;
    });

    let weekBudget = 0;
    let weekSpent = 0;
    let weekNet = 0;
    let weekEstimated = 0;
    const tripDates = tripDateSet();

    const colsHtml = [];
    for (let i = 0; i < 7; i++) {
      const dateIso = addDaysIso(weekStartIso, i);
      const dayInfo = dayMap[dateIso];
      if (!dayInfo) {
        colsHtml.push(`
          <div class="cal-day-col is-outside-trip">
            <div class="cal-day-header">
              <div class="cal-day-top">
                <span class="cal-weekday">${WEEKDAYS_ES[parseIsoDate(dateIso).getDay()]}</span>
                <span class="cal-date">${dateIso.slice(5)}</span>
              </div>
              <div class="cal-city">Fuera del rango del viaje</div>
            </div>
            <div class="cal-day-body"></div>
          </div>
        `);
        continue;
      }

      weekBudget += dayInfo.dailyBudgetUsd;
      weekSpent += dayInfo.countedUsd;
      weekNet += dayInfo.netUsd;
      weekEstimated += dayInfo.estimatedDayUsd;

      const isFavor = dayInfo.balanceUsd >= 0;
      const acts = [...dayInfo.activities].sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));

      const actsHtml = acts.length
        ? acts
            .map((act) => {
              const cat = getCategoryObj(act.category);
              const isConf = act.status === STATUS.CONFIRMADO;
              const isSusp = act.status === STATUS.SUSPENDIDO;
              const isGlobal = isGlobalActivity(act, tripDates);
              return `
                <div class="cal-item ${activityCardClass(act, tripDates)}">
                  <div class="cal-item-title">
                    <button type="button" class="cal-time-pill ${act.time ? '' : 'is-empty'}" data-action="edit-activity-time" data-id="${act.id}" title="Clic para cargar o editar el horario">
                      🕒 ${act.time ? escapeHtml(act.time) : 'Sin horario'}
                    </button>
                    ${cat.icon} ${escapeHtml(act.title)}
                  </div>
                  ${locationLineHtml(act)}
                  ${isGlobal ? `<div class="cal-global-tag">🌐 Global · no cuenta en el día</div>` : ''}
                  <div class="cal-item-meta">
                    <span class="badge-inline ${statusBadgeClass(act.status)}">
                      ${statusLabel(act.status)}
                    </span>
                    <strong class="num">
                      ${act.currency === 'USD' ? fmtUsd(act.amountUsd) : `${fmtOrig(act.amount, act.currency)} (${fmtUsd(act.amountUsd)})`}
                    </strong>
                  </div>
                  ${
                    dayInfo.isClosed
                      ? ''
                      : `
                  <label class="global-toggle global-toggle-sm">
                    <input type="checkbox" data-global-toggle data-id="${act.id}" ${act.isGlobal ? 'checked' : ''} />
                    Considerar global
                  </label>
                  <div class="cal-item-actions">
                    ${
                      !isConf && !isSusp
                        ? `<button type="button" class="btn btn-xs btn-success-soft" data-action="confirm-activity" data-id="${act.id}">✓ Confirmar pago</button>`
                        : ''
                    }
                    <button type="button" class="btn btn-xs btn-outline" data-action="edit-activity" data-id="${act.id}">Editar</button>
                    <button type="button" class="btn btn-xs btn-ghost text-danger" data-action="delete-activity" data-id="${act.id}">✕</button>
                  </div>`
                  }
                </div>
              `;
            })
            .join('')
        : `<div class="help-text">Sin actividades o reservas</div>`;

      colsHtml.push(`
        <div class="cal-day-col ${dayInfo.isClosed ? 'is-day-closed' : ''}">
          <div class="cal-day-header">
            <div class="cal-day-top">
              <span class="cal-weekday">Día ${dayInfo.dayNumber} · ${WEEKDAYS_ES[parseIsoDate(dateIso).getDay()]}</span>
              <span class="cal-date">${parseIsoDate(dateIso).getDate()} ${MONTHS_ES[parseIsoDate(dateIso).getMonth()]}</span>
            </div>
            <div class="cal-city" title="${escapeHtml(dayInfo.city)}">${escapeHtml(dayInfo.city || 'Sin destino')}</div>
            <div class="cal-budget-strip">
              <div style="display:flex;justify-content:space-between;">
                <span>Presup: <strong>${fmtUsd(dayInfo.dailyBudgetUsd)}</strong></span>
                <span>Gasto: <strong>${fmtUsd(dayInfo.countedUsd)}</strong></span>
              </div>
              <div class="${isFavor ? 'text-success' : 'text-danger'}" style="font-weight:700;">
                ${isFavor ? 'A favor' : 'En contra'}: ${fmtSignedUsd(dayInfo.balanceUsd)}
              </div>
              ${dayAdjustmentHtml(dayInfo)}
            </div>
            <div class="cal-day-close-row">
              ${dayInfo.isClosed ? '<span class="closed-tag">🔒 Día cerrado</span>' : ''}
              ${dayCloseButtonHtml(dayInfo)}
            </div>
          </div>

          <div class="cal-day-body">
            <div class="cal-section-label">Actividades y Reservas</div>
            ${actsHtml}
          </div>

          <div class="cal-day-footer">
            ${
              dayInfo.isClosed
                ? `<div class="help-text" style="text-align:center;">Día cerrado: abrilo para cargar o corregir gastos.</div>`
                : `<button type="button" class="btn btn-primary" data-action="add-activity-date" data-date="${dateIso}">+ Actividad / Reserva</button>`
            }
          </div>
        </div>
      `);
    }

    // Saldo neto: lo que queda en los días de la semana después de pasar excesos y sobrantes
    const weekBal = round2(weekNet);
    document.getElementById('weekSummaryBar').innerHTML = `
      <span><strong>Presupuesto semana:</strong> ${fmtUsd(weekBudget)}</span>
      <span><strong>Gastado / Comprometido:</strong> ${fmtUsd(weekSpent)}</span>
      <span title="Lo que queda en estos días después de repartir excesos y sobrantes"><strong>Saldo neto semana:</strong> <strong class="${weekBal >= 0 ? 'text-success' : 'text-danger'}">${fmtSignedUsd(weekBal)} (${weekBal >= 0 ? 'a favor' : 'en contra'})</strong></span>
      <span><strong>Saldo global del viaje:</strong> <strong class="${m.remainingTrip >= 0 ? 'text-success' : 'text-danger'}">${fmtSignedUsd(m.remainingTrip)}</strong></span>
      <span><strong>Estimado (incluido en el gasto):</strong> ${fmtUsd(weekEstimated)}</span>
    `;

    document.getElementById('weeklyCalendarGrid').innerHTML = colsHtml.join('');
  }

  function renderDailyCalendarView(m) {
    const gridEl = document.getElementById('weeklyCalendarGrid');
    gridEl.className = '';

    if (m.daySummaries.length === 0) {
      gridEl.innerHTML = `<p class="text-muted">No hay días configurados en el viaje.</p>`;
      return;
    }
    if (currentDayIndex >= m.daySummaries.length) currentDayIndex = m.daySummaries.length - 1;
    if (currentDayIndex < 0) currentDayIndex = 0;

    const d = m.daySummaries[currentDayIndex];
    document.getElementById('weekRangeLabel').textContent =
      `Día ${d.dayNumber} de ${m.daySummaries.length} · ${fmtDateShort(d.date)}`;
    document.getElementById('btnPrevWeek').disabled = currentDayIndex === 0;
    document.getElementById('btnNextWeek').disabled = currentDayIndex >= m.daySummaries.length - 1;

    const isFavor = d.balanceUsd >= 0;
    document.getElementById('weekSummaryBar').innerHTML = `
      <span><strong>Destino:</strong> ${escapeHtml(d.city || 'Sin destino')}</span>
      <span><strong>Presupuesto del día:</strong> ${fmtUsd(d.dailyBudgetUsd)}</span>
      <span><strong>Gastado / Comprometido:</strong> ${fmtUsd(d.countedUsd)}</span>
      <span><strong>Saldo del día:</strong> <strong class="${isFavor ? 'text-success' : 'text-danger'}">${fmtSignedUsd(d.balanceUsd)} (${isFavor ? 'a favor' : 'en contra'})</strong></span>
      <span><strong>Estimado:</strong> ${fmtUsd(d.estimatedDayUsd)}</span>
      ${d.isClosed ? '<span><strong>🔒 Día cerrado</strong></span>' : ''}
    `;

    const tripDates = tripDateSet();
    const acts = [...d.activities].sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));
    const actsHtml = acts.length
      ? acts
          .map((act) => {
            const cat = getCategoryObj(act.category);
            const isConf = act.status === STATUS.CONFIRMADO;
            const isSusp = act.status === STATUS.SUSPENDIDO;
            const isGlobal = isGlobalActivity(act, tripDates);
            return `
              <div class="cal-item ${activityCardClass(act, tripDates)}">
                <div class="cal-item-title" style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <div>
                    <button type="button" class="cal-time-pill ${act.time ? '' : 'is-empty'}" data-action="edit-activity-time" data-id="${act.id}">
                      🕒 ${act.time ? escapeHtml(act.time) : 'Sin horario'}
                    </button>
                    ${cat.icon} ${escapeHtml(act.title)}
                  </div>
                  <strong class="num">${act.currency === 'USD' ? fmtUsd(act.amountUsd) : `${fmtOrig(act.amount, act.currency)} (${fmtUsd(act.amountUsd)})`}</strong>
                </div>
                ${act.notes ? `<div class="help-text">${escapeHtml(act.notes)}</div>` : ''}
                ${locationLineHtml(act)}
                ${isGlobal ? `<div class="cal-global-tag">🌐 Global · se descuenta del monto global, no del día</div>` : ''}
                <div class="cal-item-meta">
                  <span class="badge-inline ${statusBadgeClass(act.status)}">${statusLabel(act.status)}</span>
                  ${
                    d.isClosed
                      ? ''
                      : `<label class="global-toggle global-toggle-sm">
                    <input type="checkbox" data-global-toggle data-id="${act.id}" ${act.isGlobal ? 'checked' : ''} />
                    Considerar global
                  </label>
                  <div class="cal-item-actions">
                    ${!isConf && !isSusp ? `<button type="button" class="btn btn-xs btn-success-soft" data-action="confirm-activity" data-id="${act.id}">✓ Confirmar pago</button>` : ''}
                    <button type="button" class="btn btn-xs btn-outline" data-action="edit-activity" data-id="${act.id}">Editar</button>
                    <button type="button" class="btn btn-xs btn-ghost text-danger" data-action="delete-activity" data-id="${act.id}">✕</button>
                  </div>`
                  }
                </div>
              </div>
            `;
          })
          .join('')
      : `<div class="help-text">Sin actividades o reservas cargadas para este día.</div>`;

    gridEl.innerHTML = `
      <div class="daily-cal-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <div>
            <strong style="font-size:1rem;">Día ${d.dayNumber} · ${fmtDateShort(d.date)} (${d.date})</strong>
            ${d.notes ? `<div class="help-text">${escapeHtml(d.notes)}</div>` : ''}
            ${dayAdjustmentHtml(d)}
          </div>
          <div class="row-actions">
            ${dayCloseButtonHtml(d, 'btn-sm')}
            <button type="button" class="btn btn-sm btn-outline" data-action="edit-day" data-date="${d.date}">Editar día</button>
            ${d.isClosed ? '' : `<button type="button" class="btn btn-sm btn-primary" data-action="add-activity-date" data-date="${d.date}">+ Actividad / Reserva</button>`}
          </div>
        </div>
        <div class="daily-cal-list">${actsHtml}</div>
      </div>
    `;
  }

  function renderMonthlyCalendarView(m) {
    const gridEl = document.getElementById('weeklyCalendarGrid');
    gridEl.className = 'monthly-grid';

    if (!currentMonthIso || !/^\d{4}-\d{2}$/.test(currentMonthIso)) {
      currentMonthIso = (state.startDate || toIsoDate(new Date())).slice(0, 7);
    }

    const [yr, mo] = currentMonthIso.split('-').map(Number);
    const firstOfMonth = new Date(yr, mo - 1, 1);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const startWeekdayMon0 = (firstOfMonth.getDay() + 6) % 7; // Lunes = 0

    const MONTHS_FULL = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    document.getElementById('weekRangeLabel').textContent = `${MONTHS_FULL[mo - 1]} ${yr}`;
    document.getElementById('btnPrevWeek').disabled = false;
    document.getElementById('btnNextWeek').disabled = false;

    const dayMap = {};
    m.daySummaries.forEach((d) => {
      dayMap[d.date] = d;
    });

    let monthBudget = 0;
    let monthSpent = 0;
    let monthNet = 0;
    let monthEst = 0;

    const headers = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']
      .map((w) => `<div class="monthly-weekday-head">${w}</div>`)
      .join('');

    const cells = [];
    for (let b = 0; b < startWeekdayMon0; b++) {
      cells.push(`<div class="monthly-cell is-outside-trip"></div>`);
    }

    for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
      const dateIso = `${yr}-${String(mo).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      const info = dayMap[dateIso];
      if (!info) {
        cells.push(`
          <div class="monthly-cell is-outside-trip">
            <div class="monthly-cell-head"><span>${dayNum}</span></div>
          </div>
        `);
        continue;
      }

      monthBudget += info.dailyBudgetUsd;
      monthSpent += info.countedUsd;
      monthNet += info.netUsd;
      monthEst += info.estimatedDayUsd;
      const isFavor = info.balanceUsd >= 0;

      const sortedActs = [...info.activities].sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));
      const chips = sortedActs.slice(0, 3).map((act) => {
        const cat = getCategoryObj(act.category);
        return `<div class="monthly-chip" title="${escapeHtml(act.title)}">${act.time ? act.time + ' ' : ''}${cat.icon} ${escapeHtml(act.title)}</div>`;
      }).join('');
      const more = sortedActs.length > 3 ? `<div class="help-text">+${sortedActs.length - 3} más...</div>` : '';

      cells.push(`
        <div class="monthly-cell">
          <div class="monthly-cell-head">
            <button type="button" class="monthly-day-link" data-action="open-day-view" data-date="${dateIso}" title="Ver detalle del día">
              ${dayNum} · Día ${info.dayNumber}${info.isClosed ? ' 🔒' : ''}
            </button>
            <span class="${isFavor ? 'text-success' : 'text-danger'} num" style="font-weight:700;font-size:0.72rem;">
              ${fmtSignedUsd(info.balanceUsd)}
            </span>
          </div>
          ${chips}${more}
        </div>
      `);
    }

    const monthBal = round2(monthNet);
    document.getElementById('weekSummaryBar').innerHTML = `
      <span><strong>Presupuesto del mes:</strong> ${fmtUsd(monthBudget)}</span>
      <span><strong>Gastado / Comprometido:</strong> ${fmtUsd(monthSpent)}</span>
      <span title="Lo que queda en estos días después de repartir excesos y sobrantes"><strong>Saldo neto del mes:</strong> <strong class="${monthBal >= 0 ? 'text-success' : 'text-danger'}">${fmtSignedUsd(monthBal)}</strong></span>
      <span><strong>Estimado:</strong> ${fmtUsd(monthEst)}</span>
    `;

    gridEl.innerHTML = headers + cells.join('');
  }

  // ---------- TAB 3: ACTIVIDADES Y RESERVAS ----------
  function renderActivitiesTab() {
    populateCategoryAndDayFilters();

    const search = document.getElementById('filterSearch').value.trim().toLowerCase();
    const cat = document.getElementById('filterCategory').value;
    const status = document.getElementById('filterStatus').value;
    const currency = document.getElementById('filterCurrency').value;
    const dayFilter = document.getElementById('filterDay').value;

    const filtered = state.activities
      .filter((a) => {
        if (cat !== 'all' && a.category !== cat) return false;
        if (status !== 'all' && a.status !== status) return false;
        if (currency !== 'all' && a.currency !== currency) return false;
        if (dayFilter !== 'all' && a.date !== dayFilter) return false;
        if (search) {
          const hay = `${a.title} ${a.notes || ''} ${a.category} ${a.locationLabel || ''}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '99:99').localeCompare(b.time || '99:99'));

    const tripDates = tripDateSet();
    const sumBy = (pred) => round2(filtered.filter(pred).reduce((acc, a) => acc + Number(a.amountUsd || 0), 0));
    const sumConf = sumBy((a) => a.status === STATUS.CONFIRMADO);
    const sumPend = sumBy((a) => a.status === STATUS.A_PAGAR);
    const sumEst = sumBy((a) => a.status === STATUS.ESTIMADO);
    const sumSusp = sumBy((a) => a.status === STATUS.SUSPENDIDO);
    const sumGlobal = sumBy((a) => isGlobalActivity(a, tripDates) && countsAsSpending(a.status));

    document.getElementById('activitiesFilterSummary').innerHTML = `
      <span>Mostrando <strong>${filtered.length}</strong> de ${state.activities.length} registros</span>
      <span class="text-success">Confirmado: <strong class="num">${fmtUsd(sumConf)}</strong></span>
      <span class="text-warning">A pagar: <strong class="num">${fmtUsd(sumPend)}</strong></span>
      <span style="color:#3730a3;">Estimado: <strong class="num">${fmtUsd(sumEst)}</strong></span>
      ${sumSusp > 0 ? `<span class="text-muted">Suspendido: <strong class="num">${fmtUsd(sumSusp)}</strong></span>` : ''}
      <span style="color:#0e7490;">Globales: <strong class="num">${fmtUsd(sumGlobal)}</strong></span>
    `;

    const tbody = document.getElementById('activitiesTableBody');
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="9" class="text-muted" style="text-align:center;padding:24px;">No hay actividades o reservas que coincidan con los filtros actuales.</td></tr>`;
      return;
    }

    const dayByDate = {};
    state.days.forEach((d) => {
      dayByDate[d.date] = d;
    });

    tbody.innerHTML = filtered
      .map((act) => {
        const catObj = getCategoryObj(act.category);
        const isConf = act.status === STATUS.CONFIRMADO;
        const isPend = act.status === STATUS.A_PAGAR;
        const isSusp = act.status === STATUS.SUSPENDIDO;
        const btnCls = isConf ? 'is-confirmed' : isPend ? 'is-pending' : isSusp ? 'is-suspended' : 'is-estimated';
        const day = dayByDate[act.date];
        const dayBadge = day ? `Día ${day.dayNumber} · ` : '';
        const outOfRange = !day;
        const isGlobal = isGlobalActivity(act, tripDates);
        let statusAction = 'confirm-activity';
        let statusTitle = 'Clic para confirmar pago y monto real';
        if (isConf) {
          statusAction = 'toggle-activity-status';
          statusTitle = 'Clic para pasar a A pagar';
        } else if (isSusp) {
          statusAction = 'reactivate-activity';
          statusTitle = 'Clic para reactivar (vuelve a contar como gasto)';
        }
        return `
          <tr class="${isSusp ? 'row-suspended' : ''} ${isGlobal ? 'row-global' : ''}">
            <td>
              <div style="font-weight:600">${dayBadge}${fmtDateShort(act.date)}${day && day.isClosed ? ' <span title="Día cerrado">🔒</span>' : ''}</div>
              <div class="help-text">${act.date}${act.time ? ` · 🕒 ${escapeHtml(act.time)}` : ''}</div>
            </td>
            <td>
              <div style="font-weight:600">${escapeHtml(act.title)}</div>
              ${act.notes ? `<div class="help-text">${escapeHtml(act.notes)}</div>` : ''}
              ${locationLineHtml(act)}
            </td>
            <td>
              <span class="cat-badge">${catObj.icon} ${escapeHtml(act.category)}</span>
            </td>
            <td>
              <button type="button"
                class="status-toggle-btn ${btnCls}"
                data-action="${statusAction}"
                data-id="${act.id}"
                title="${statusTitle}">
                ${statusLabel(act.status)}
              </button>
            </td>
            <td class="num">${fmtOrig(act.amount, act.currency)}</td>
            <td class="num text-muted">
              ${act.currency === 'USD' ? '1.00' : `1 USD = ${fmtNum(act.exchangeRate, act.currency === 'ARS' ? 2 : 4)}`}
              ${fxRateBadgeHtml(act)}
            </td>
            <td class="num">
              <strong>${fmtUsd(act.amountUsd)}</strong>
              ${act.amountArs != null && act.currency !== 'ARS' ? `<div class="help-text">${Fx.hasPaymentLock(act) && act.lockedArsAmount != null ? '🔒' : '≈'} ${fmtArs(act.amountArs)}</div>` : ''}
            </td>
            <td class="global-col">
              <label class="global-toggle" title="${
                outOfRange
                  ? 'Fuera de los días del viaje: siempre se descuenta del monto global'
                  : 'Marcado: se descuenta del monto global del viaje y no cuenta en el gasto del día'
              }">
                <input type="checkbox" data-global-toggle data-id="${act.id}" ${isGlobal ? 'checked' : ''} ${outOfRange ? 'disabled' : ''} />
                Considerar global
              </label>
              ${outOfRange ? '<div class="help-text">Fuera del viaje: siempre global</div>' : ''}
            </td>
            <td class="actions-col">
              <div class="row-actions">
                ${
                  !isConf && !isSusp
                    ? `<button type="button" class="btn btn-xs btn-success-soft" data-action="confirm-activity" data-id="${act.id}">✓ Confirmar pago</button>`
                    : ''
                }
                ${
                  isSusp
                    ? `<button type="button" class="btn btn-xs btn-outline" data-action="reactivate-activity" data-id="${act.id}" title="Vuelve a contar como gasto">↺ Reactivar</button>`
                    : `<button type="button" class="btn btn-xs btn-ghost" data-action="suspend-activity" data-id="${act.id}" title="Suspender o cancelar: deja de contar como gasto">⛔ Suspender</button>`
                }
                <button type="button" class="btn btn-xs btn-warning-soft" data-action="replace-activity" data-id="${act.id}" title="Reemplazar tarifa o reserva por un cambio">Reemplazar</button>
                <button type="button" class="btn btn-xs btn-outline" data-action="edit-activity" data-id="${act.id}">Editar</button>
                <button type="button" class="btn btn-xs btn-ghost text-danger" data-action="delete-activity" data-id="${act.id}">✕</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  // ---------- UBICACIÓN (GOOGLE MAPS) ----------
  function mapButtonHtml(act) {
    if (!act.mapsUrl) return '';
    return `<button type="button" class="btn btn-xs btn-outline map-btn" data-action="view-map" data-id="${act.id}" title="Ver la ubicación en Google Maps">🗺️ Ver mapa</button>`;
  }

  // Línea de ubicación para tarjetas y filas: nombre del lugar + botón "Ver mapa"
  function locationLineHtml(act) {
    if (!act.mapsUrl && !act.locationLabel) return '';
    return `<div class="act-location">${act.locationLabel ? `<span class="act-location-label">📍 ${escapeHtml(act.locationLabel)}</span>` : ''}${mapButtonHtml(act)}</div>`;
  }

  // Vista previa del mapa en un modal; si no se puede embeber, se ofrece abrirlo en una pestaña nueva
  function openMapModal(activityId) {
    const act = state.activities.find((a) => a.id === activityId);
    if (!act || !act.mapsUrl) return;
    const info = Maps.parseMapsUrl(act.mapsUrl, act.locationLabel);
    if (!info.valid) {
      showToast('El enlace de Google Maps guardado no es válido', 'danger');
      return;
    }
    document.getElementById('mapModalTitle').textContent = act.locationLabel ? `📍 ${act.locationLabel}` : `📍 ${act.title}`;
    const link = document.getElementById('mapOpenExternal');
    link.href = info.url;
    const frame = document.getElementById('mapFrame');
    const note = document.getElementById('mapModalNote');
    if (info.embedUrl) {
      frame.src = info.embedUrl;
      frame.title = `Mapa de ${act.locationLabel || act.title}`;
      frame.classList.remove('hidden');
      note.textContent = info.approximate
        ? `Vista aproximada: se busca "${act.locationLabel}" porque este enlace ${info.kind === 'short' ? 'es corto' : 'no se puede previsualizar'}. Para la ubicación exacta, abrilo en Google Maps.`
        : 'Vista previa de Google Maps. Si no carga, abrí el enlace en Google Maps.';
    } else {
      frame.removeAttribute('src');
      frame.classList.add('hidden');
      note.textContent = info.kind === 'short'
        ? 'Los enlaces cortos de Google Maps no se pueden previsualizar. Cargá el nombre de la ubicación en la actividad para ver una vista aproximada, o abrilo en Google Maps.'
        : 'Este enlace no se puede previsualizar (por ejemplo, un recorrido). Abrilo en Google Maps.';
    }
    openModal('mapModal');
  }

  /*
   * Si se pega el texto completo de "Compartir" (nombre del lugar + enlace), deja solo el enlace en
   * el campo y usa el nombre como "Nombre del lugar" si estaba vacío.
   */
  function splitPastedMapsText() {
    const input = document.getElementById('actMapsUrl');
    const labelInput = document.getElementById('actLocationLabel');
    // Solo actúa si hay un enlace con texto alrededor (no molesta mientras se escribe)
    if (!/https?:\/\//i.test(input.value)) return;
    const parts = Maps.extractMapsLink(input.value);
    if (parts.url !== input.value.trim()) {
      input.value = parts.url;
      if (parts.label && !labelInput.value.trim()) labelInput.value = parts.label;
    }
  }

  async function pasteMapsUrl() {
    const input = document.getElementById('actMapsUrl');
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      input.focus();
      showToast('Este navegador no deja pegar con el botón: mantené presionado el campo y elegí "Pegar".', 'warning');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!String(text || '').trim()) {
        showToast('No hay nada copiado. En Google Maps tocá Compartir → Copiar enlace.', 'warning');
        return;
      }
      input.value = text;
      splitPastedMapsText();
      updateActivityMapsHint();
      const info = Maps.parseMapsUrl(input.value);
      showToast(info.valid ? 'Enlace de Google Maps pegado' : `Lo copiado no es un enlace de Google Maps: ${info.error}`, info.valid ? 'success' : 'danger');
    } catch (e) {
      input.focus();
      showToast('No se pudo leer lo copiado: mantené presionado el campo y elegí "Pegar".', 'warning');
    }
  }

  // Abre Google Maps buscando el nombre del lugar (o el de la actividad) para copiar su enlace
  function searchInGoogleMaps() {
    const label = document.getElementById('actLocationLabel').value.trim();
    const title = document.getElementById('actTitle').value.trim();
    const url = Maps.searchUrlFor(label || title);
    const win = window.open(url, '_blank', 'noopener,noreferrer');
    if (win) win.opener = null;
  }

  // Ayuda en vivo bajo el campo del enlace en el formulario de actividad
  function updateActivityMapsHint() {
    const raw = document.getElementById('actMapsUrl').value;
    const label = document.getElementById('actLocationLabel').value;
    const hint = document.getElementById('actMapsHint');
    const info = Maps.parseMapsUrl(raw, label);
    hint.classList.remove('text-danger', 'text-success');
    if (info.empty) {
      hint.textContent = 'Opcional. Pegá el enlace de "Compartir" de Google Maps.';
    } else if (!info.valid) {
      hint.textContent = `⚠️ ${info.error}`;
      hint.classList.add('text-danger');
    } else if (info.embedUrl && !info.approximate) {
      hint.textContent = '✓ Enlace de Google Maps válido: tendrá vista previa.';
      hint.classList.add('text-success');
    } else if (info.approximate) {
      hint.textContent = '✓ Enlace válido. La vista previa será aproximada, buscando el nombre de la ubicación.';
      hint.classList.add('text-success');
    } else {
      hint.textContent = '✓ Enlace válido. Se abrirá en Google Maps (cargá el nombre de la ubicación para tener vista aproximada).';
      hint.classList.add('text-success');
    }
  }

  // Etiqueta del origen de la cotización de una actividad (congelada, manual o vigente)
  function fxRateBadgeHtml(act) {
    if (Fx.hasPaymentLock(act)) {
      const when = act.paidAt ? ` el ${fmtDateTime(act.paidAt)}` : '';
      const arsTxt = act.fxAtPaymentArs != null && act.currency !== 'ARS'
        ? ` · 1 ${act.currency === 'BRL' ? 'R$' : act.currency} = ARS ${fmtNum(act.fxAtPaymentArs, 2)}`
        : '';
      return `<div class="fx-badge is-locked" title="Congelada al pagar${when}: no cambia con nuevas cotizaciones">🔒 Pago${arsTxt}</div>`;
    }
    if (act.currency === 'USD') return '';
    const src = act.fxRateSource;
    const title = src === 'manual'
      ? 'Cotización fijada a mano: se usa hasta que se pague'
      : src === 'cache'
      ? 'Cotización vigente (caché online de 12 h)'
      : src === 'table'
      ? 'Última cotización cargada a mano en Cotizaciones del Día'
      : 'Valor de referencia: no hay cotización online ni manual';
    return `<div class="fx-badge is-${src || 'cache'}" title="${title}">${fxSourceLabel(src)}</div>`;
  }

  function populateCategoryAndDayFilters() {
    const catSel = document.getElementById('filterCategory');
    const currentCat = catSel.value;
    catSel.innerHTML = `<option value="all">Todas las categorías</option>` +
      CATEGORIES.map((c) => `<option value="${c.id}">${c.icon} ${c.label}</option>`).join('');
    if (currentCat && Array.from(catSel.options).some((o) => o.value === currentCat)) {
      catSel.value = currentCat;
    } else {
      catSel.value = 'all';
    }

    const daySel = document.getElementById('filterDay');
    const currentDay = daySel.value;
    daySel.innerHTML = `<option value="all">Todos los días</option>` +
      state.days.map((d) => `<option value="${d.date}">Día ${d.dayNumber} · ${d.date} (${escapeHtml(d.city || 'Sin ciudad')})</option>`).join('');
    if (currentDay && Array.from(daySel.options).some((o) => o.value === currentDay)) {
      daySel.value = currentDay;
    } else {
      daySel.value = 'all';
    }
  }

  // ---------- TAB 4: COTIZACIONES DEL DÍA ----------
  // Cotización vigente (caché online de 12 h), con fecha de actualización y botón para renovarla
  function renderFxPanel() {
    const fx = state.fx || Fx.emptyFx(state.fxArsType);
    const now = Date.now();
    const typeSel = document.getElementById('fxArsType');
    if (typeSel && typeSel.value !== state.fxArsType) typeSel.value = state.fxArsType;

    const updatedEl = document.getElementById('fxUpdatedAt');
    const statusEl = document.getElementById('fxStatusNote');
    const refreshing = Boolean(fxRefreshRunning);
    if (!fx.fetchedAt) {
      updatedEl.textContent = refreshing ? 'Consultando cotizaciones…' : 'Todavía no se consultaron cotizaciones online';
    } else {
      const ageH = Fx.cacheAgeMs(fx, now) / 3600000;
      const fresh = Fx.isFxFresh(fx, now);
      const ageTxt = ageH < 1 ? `hace ${Math.max(1, Math.round(ageH * 60))} min` : `hace ${fmtNum(ageH, 1)} h`;
      updatedEl.innerHTML = `Última actualización: <strong>${fmtDateTime(fx.fetchedAt)}</strong> (${ageTxt}) · ${
        fresh ? `vigente hasta ${fmtDateTime(Fx.fxExpiresAt(fx))}` : '<span class="text-warning">vencida (más de 12 h)</span>'
      }`;
    }

    const notes = [];
    if (refreshing) notes.push('<span>Actualizando…</span>');
    if (fxLastError) notes.push(`<span class="text-danger">⚠️ ${escapeHtml(fxLastError)}. Se siguen usando las últimas cotizaciones disponibles.</span>`);
    if (fx.arsType && fx.fetchedAt && fx.arsType !== state.fxArsType) {
      notes.push(`<span class="text-warning">La caché es del dólar ${escapeHtml(Fx.arsTypeLabel(fx.arsType))}. Tocá "Actualizar cotizaciones" para usar el ${escapeHtml(Fx.arsTypeLabel(state.fxArsType))}.</span>`);
    }
    statusEl.innerHTML = notes.join(' ');
    document.getElementById('btnRefreshFx').disabled = refreshing;

    const ctx = fxContext();
    const sourceText = (cur, r) => {
      if (r.source === 'cache') {
        const src = fx.sources && fx.sources[cur];
        if (src === 'previous') return '🌐 Caché anterior (la fuente no respondió)';
        if (src === 'er-api' && cur === 'ARS') return '🌐 open.er-api (oficial aprox.)';
        if (src && src.indexOf('dolarapi') === 0) return `🌐 dolarapi · ${escapeHtml(Fx.arsTypeLabel(fx.arsType))}`;
        return '🌐 open.er-api';
      }
      if (r.source === 'table') return `📋 Tabla manual (${r.date})`;
      return '⚠️ Valor de referencia (sin cotización)';
    };
    document.getElementById('fxCurrentBox').innerHTML = Fx.FX_CURRENCIES.map((cur) => {
      const r = Fx.resolveCurrentRate(cur, ctx);
      const label = cur === 'ARS' ? `ARS · ${escapeHtml(Fx.arsTypeLabel(state.fxArsType))}` : cur === 'BRL' ? 'BRL (R$)' : cur;
      return `
        <div class="fx-tile ${r.source === 'fallback' ? 'is-fallback' : ''}">
          <div class="fx-tile-code">${label}</div>
          <div class="fx-tile-rate num">1 USD = ${fmtNum(r.rate, cur === 'ARS' ? 2 : 4)}</div>
          <div class="fx-tile-src">${sourceText(cur, r)}</div>
        </div>
      `;
    }).join('');
  }

  // Consulta las cotizaciones online si la caché venció (12 h) o si se fuerza con el botón
  function refreshFx(options) {
    const force = Boolean(options && options.force);
    if (fxRefreshRunning) return fxRefreshRunning;
    if (!force && !Fx.needsFxRefresh(state.fx, Date.now(), state.fxArsType)) return Promise.resolve(false);
    if (!force && typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve(false);

    fxRefreshRunning = (async () => {
      renderFxPanel();
      try {
        const fresh = await Fx.fetchLiveRates({ arsType: state.fxArsType, previous: state.fx });
        fxLastError = null;
        state.fx = fresh;
        saveState();
        renderAll();
        refreshOpenDayModal();
        if (force) {
          showToast(
            fresh.missing.length
              ? `Cotizaciones actualizadas (sin respuesta para ${fresh.missing.join(', ')}: se mantiene la anterior)`
              : 'Cotizaciones actualizadas',
            fresh.missing.length ? 'warning' : 'success'
          );
        }
        return true;
      } catch (err) {
        fxLastError = err && err.message ? err.message : 'No se pudieron actualizar las cotizaciones';
        if (force) showToast(`${fxLastError}. Se mantienen las cotizaciones anteriores.`, 'danger');
        return false;
      } finally {
        fxRefreshRunning = null;
        renderFxPanel();
      }
    })();
    return fxRefreshRunning;
  }

  function renderRatesTab() {
    renderFxPanel();
    const sorted = [...state.exchangeRates].sort((a, b) => b.date.localeCompare(a.date) || a.currency.localeCompare(b.currency));
    const tbody = document.getElementById('ratesTableBody');

    if (sorted.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-muted" style="text-align:center;padding:20px;">No hay cotizaciones cargadas.</td></tr>`;
    } else {
      tbody.innerHTML = sorted
        .map((r) => {
          const usedAct = state.activities.filter((a) => a.date === r.date && a.currency === r.currency).length;
          const inverse = r.ratePerUsd > 0 ? 1 / r.ratePerUsd : 0;
          return `
            <tr>
              <td><strong>${r.date}</strong> <span class="help-text">(${fmtDateShort(r.date)})</span></td>
              <td><span class="cat-badge">${r.currency}</span></td>
              <td class="num"><strong>1 USD = ${fmtNum(r.ratePerUsd, r.currency === 'ARS' ? 2 : 4)} ${r.currency}</strong></td>
              <td class="num text-muted">1 ${r.currency} = ${fmtNum(inverse, 4)} USD</td>
              <td class="num">${usedAct} reg.</td>
              <td class="actions-col">
                <div class="row-actions">
                  <button type="button" class="btn btn-xs btn-outline" data-action="edit-rate" data-id="${r.id}">Editar</button>
                  <button type="button" class="btn btn-xs btn-ghost text-danger" data-action="delete-rate" data-id="${r.id}">✕</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');
    }

    const convDate = document.getElementById('convDate');
    if (!convDate.value) {
      convDate.value = state.startDate;
      syncConverterRateFromDate();
    } else {
      updateConverterResult();
    }
  }

  function syncConverterRateFromDate() {
    const date = document.getElementById('convDate').value || state.startDate;
    const currency = document.getElementById('convCurrency').value;
    const info = lookupRate(date, currency);
    document.getElementById('convRate').value = info.rate;
    document.getElementById('convRateLabel').textContent = `Cotización (1 USD = ? ${currency})`;
    updateConverterResult();
  }

  function updateConverterResult() {
    const currency = document.getElementById('convCurrency').value;
    const amount = Number(document.getElementById('convAmount').value || 0);
    const rate = Number(document.getElementById('convRate').value || 0);
    const usd = convertToUsd(amount, currency, rate);
    document.getElementById('convResultBox').innerHTML =
      `${fmtOrig(amount, currency)} = <span class="text-success">${fmtUsd(usd)}</span>`;
  }

  // ---------- TAB 5: CONFIGURACIÓN E ITINERARIO ----------
  function diffDaysInclusive(startIso, endIso) {
    if (!startIso || !endIso) return 1;
    const s = parseIsoDate(startIso);
    const e = parseIsoDate(endIso);
    if (isNaN(s.getTime()) || isNaN(e.getTime()) || e < s) return 1;
    return Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
  }

  function renderConfigTab() {
    document.getElementById('appVersionLabel').textContent = `ViajeControl · versión ${APP_VERSION}`;
    document.getElementById('cfgTripName').value = state.tripName;
    document.getElementById('cfgStartDate').value = state.startDate;
    document.getElementById('cfgEndDate').value = state.endDate;
    document.getElementById('cfgDayCount').value = Math.max(1, state.days.length || diffDaysInclusive(state.startDate, state.endDate));
    document.getElementById('cfgBudgetMode').value = state.budgetMode;
    const cfgCur = document.getElementById('cfgBudgetCurrency');
    cfgCur.value = state.globalBudgetCurrency || 'USD';
    cfgCur.dataset.prev = cfgCur.value;
    updateConfigBudgetLabel();

    document.getElementById('btnRemoveDay').disabled = state.days.length <= 1;

    // Presupuesto por categoría
    const catInputsEl = document.getElementById('categoryBudgetsInputs');
    let catBudgetSum = 0;
    catInputsEl.innerHTML = CATEGORIES.map((c) => {
      const val = round2((state.categoryBudgets && state.categoryBudgets[c.id]) || 0);
      catBudgetSum += val;
      return `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <label for="catBudget_${escapeHtml(c.id)}" style="font-size:0.84rem;font-weight:600;margin:0;">
            ${c.icon} ${escapeHtml(c.label)}
          </label>
          <input type="number"
            id="catBudget_${escapeHtml(c.id)}"
            data-cat-budget="${escapeHtml(c.id)}"
            class="input-sm num"
            style="width:130px;text-align:right;"
            step="0.01"
            min="0"
            value="${val}" />
        </div>
      `;
    }).join('');
    document.getElementById('cfgCategoryTotalBadge').textContent = `Total: ${fmtUsd(catBudgetSum)}`;

    const summaryByDate = {};
    computeMetrics().daySummaries.forEach((d) => {
      summaryByDate[d.date] = d;
    });
    const list = document.getElementById('itineraryConfigList');
    list.innerHTML = state.days
      .map((d) => {
        const dayActs = state.activities
          .filter((a) => a.date === d.date)
          .sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));

        const actsHtml = dayActs.length
          ? dayActs
              .map((act) => {
                const cat = getCategoryObj(act.category);
                const isConf = act.status === 'confirmado';
                return `
                  <div class="itinerary-act-item">
                    <div class="itinerary-act-left">
                      <input type="time"
                        class="inline-time-input"
                        value="${escapeHtml(act.time || '')}"
                        data-action="inline-act-time"
                        data-id="${act.id}"
                        aria-label="Horario para ${escapeHtml(act.title)}"
                        title="Cargar o editar horario (se refleja en el calendario)" />
                      <span>${cat.icon} <strong>${escapeHtml(act.title)}</strong></span>
                      <span class="badge-inline ${statusBadgeClass(act.status)}">
                        ${statusLabel(act.status)}
                      </span>
                    </div>
                    <div class="row-actions" style="align-items:center;">
                      ${mapButtonHtml(act)}
                      <span class="help-text num">${fmtUsd(act.amountUsd)}</span>
                      ${
                        !isConf
                          ? `<button type="button" class="btn btn-xs btn-success-soft" data-action="confirm-activity" data-id="${act.id}">✓ Confirmar</button>`
                          : ''
                      }
                      <button type="button" class="btn btn-xs btn-outline" data-action="edit-activity" data-id="${act.id}">Editar</button>
                      <button type="button" class="btn btn-xs btn-ghost text-danger" data-action="delete-activity" data-id="${act.id}">✕</button>
                    </div>
                  </div>
                `;
              })
              .join('')
          : `<div class="help-text">Sin actividades o reservas. Usá <strong>+ Actividad</strong> para agregar con horario.</div>`;

        return `
          <div class="itinerary-day-row">
            <div class="itinerary-day-head">
              <div>
                <strong>Día ${d.dayNumber} · ${fmtDateShort(d.date)}</strong>
                <div class="help-text">${escapeHtml(d.city || 'Sin destino')} ${d.notes ? `· ${escapeHtml(d.notes)}` : ''}</div>
              </div>
              <div class="row-actions" style="align-items:center;">
                <span class="pill-note num" title="Presupuesto del día (automático)">${fmtUsd(summaryByDate[d.date] ? summaryByDate[d.date].dailyBudgetUsd : 0)}</span>
                ${d.isClosed ? '<span class="pill-note">🔒 Cerrado</span>' : `<button type="button" class="btn btn-xs btn-primary" data-action="add-activity-date" data-date="${d.date}">+ Actividad</button>`}
                <button type="button" class="btn btn-xs btn-outline" data-action="edit-day" data-date="${d.date}">Editar día</button>
              </div>
            </div>
            <div class="itinerary-acts-list">
              ${actsHtml}
            </div>
          </div>
        `;
      })
      .join('');
  }

  // Monto global en su moneda: total o por día según el modo
  function globalBudgetFormValue(mode) {
    const total = round2(state.globalBudgetAmount || 0);
    return mode === 'total' ? total : round2(total / Math.max(1, state.days.length));
  }

  function updateConfigBudgetLabel(keepValue) {
    const mode = document.getElementById('cfgBudgetMode').value;
    const input = document.getElementById('cfgBudgetValue');
    const label = document.getElementById('cfgBudgetValueLabel');
    const cur = document.getElementById('cfgBudgetCurrency').value || 'USD';
    const curLabel = cur === 'BRL' ? 'BRL (R$)' : cur;
    if (mode === 'total') {
      label.textContent = `Presupuesto total del viaje (${curLabel})`;
    } else {
      label.textContent = `Presupuesto diario base (${curLabel}/día) · total = diario × días`;
    }
    if (keepValue === true) return;
    const saved = globalBudgetFormValue(mode);
    input.value = cur === (state.globalBudgetCurrency || 'USD') ? saved : convertBudgetValue(saved, state.globalBudgetCurrency || 'USD', cur);
  }

  // ---------- CIERRE Y PDF ----------
  function renderClosurePreview(m) {
    const isFavor = m.remainingTrip >= 0;
    const preview = document.getElementById('closurePreviewContent');

    const catRows = m.categoryTotals
      .map(
        (c) => `
        <tr>
          <td>${c.icon} ${escapeHtml(c.category)}</td>
          <td class="num">${c.budget > 0 ? fmtUsd(c.budget) : '—'}</td>
          <td class="num text-success">${fmtUsd(c.confirmed)}</td>
          <td class="num text-warning">${fmtUsd(c.pending)}</td>
          <td class="num" style="color:#3730a3;">${fmtUsd(c.estimated)}</td>
          <td class="num"><strong>${fmtUsd(c.total)}</strong></td>
          <td class="num ${c.budget > 0 ? (c.balance >= 0 ? 'text-success' : 'text-danger') : 'text-muted'}">
            ${c.budget > 0 ? `<strong>${fmtSignedUsd(c.balance)} (${c.balance >= 0 ? 'Ahorro' : 'Excedido'})</strong>` : '—'}
          </td>
        </tr>
      `
      )
      .join('');

    const dayRows = m.daySummaries
      .map((d) => {
        const fav = d.balanceUsd >= 0;
        const actsTxt = d.activities
          .sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'))
          .map((a) => `${a.time ? a.time + ' ' : ''}${a.title} (${a.status === 'confirmado' ? 'Conf' : a.status === 'a_pagar' ? 'A pagar' : a.status === 'suspendido' ? 'Susp' : 'Est'})`)
          .join('; ');
        return `
          <tr>
            <td><strong>Día ${d.dayNumber}</strong> · ${d.date}</td>
            <td>${escapeHtml(d.city || '—')}</td>
            <td class="num">${fmtUsd(d.dailyBudgetUsd)}</td>
            <td class="num">${fmtUsd(d.confirmedUsd)}</td>
            <td class="num">${fmtUsd(d.pendingUsd)}</td>
            <td class="num">${fmtUsd(d.estimatedDayUsd)}</td>
            <td class="num ${fav ? 'text-success' : 'text-danger'}"><strong>${fmtSignedUsd(d.balanceUsd)} (${fav ? 'A favor' : 'En contra'})</strong></td>
            <td class="help-text">${escapeHtml(actsTxt || '—')}</td>
          </tr>
        `;
      })
      .join('');

    preview.innerHTML = `
      <div class="closure-kpi-grid">
        <div class="closure-box">
          <div class="closure-box-label">Presupuesto total</div>
          <div class="closure-box-val num">${fmtUsd(m.totalBudget)}</div>
          <div class="help-text">${state.days.length} días (${state.startDate} → ${state.endDate})</div>
        </div>
        <div class="closure-box">
          <div class="closure-box-label">Gastado total (Conf + A pagar + Estimado)</div>
          <div class="closure-box-val num">${fmtUsd(m.totalCommitted)}</div>
          <div class="help-text">Conf: ${fmtUsd(m.totalConfirmed)} · A pagar: ${fmtUsd(m.totalPending)} · Estimado: ${fmtUsd(m.totalEstimatedActivities)}</div>
        </div>
        <div class="closure-box">
          <div class="closure-box-label">${isFavor ? 'Saldo a favor final' : 'Saldo en contra final'}</div>
          <div class="closure-box-val num ${isFavor ? 'text-success' : 'text-danger'}">${fmtSignedUsd(m.remainingTrip)}</div>
          <div class="help-text">${isFavor ? 'Ahorro acumulado sobre presupuesto' : 'Exceso sobre presupuesto'}</div>
        </div>
        <div class="closure-box">
          <div class="closure-box-label">Actividades aún estimadas</div>
          <div class="closure-box-val num">${fmtUsd(m.totalEstimatedActivities)}</div>
          <div class="help-text">${m.estimatedCount} actividad(es) sin confirmar pago · incluidas en el gasto</div>
        </div>
      </div>

      <div>
        <h4 style="margin:0 0 8px;">Desglose por las 7 categorías (USD)</h4>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Categoría</th>
                <th class="num">Presupuestado</th>
                <th class="num">Confirmado</th>
                <th class="num">A pagar</th>
                <th class="num">Estimado</th>
                <th class="num">Total USD</th>
                <th class="num">Ahorro / Excedido</th>
              </tr>
            </thead>
            <tbody>${catRows}</tbody>
          </table>
        </div>
      </div>

      <div>
        <h4 style="margin:0 0 8px;">Detalle día por día</h4>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Día</th>
                <th>Destino</th>
                <th class="num">Presup.</th>
                <th class="num">Conf.</th>
                <th class="num">A pagar</th>
                <th class="num">Estim.</th>
                <th class="num">Saldo día</th>
                <th>Actividades y reservas</th>
              </tr>
            </thead>
            <tbody>${dayRows}</tbody>
          </table>
        </div>
      </div>
    `;

    document.getElementById('btnToggleTripClosed').textContent = state.isClosed
      ? '🔓 Reabrir viaje'
      : '🔒 Marcar viaje como cerrado';

    const actRowsPrint = [...state.activities]
      .filter((a) => a.status !== STATUS.SUSPENDIDO)
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time || '99:99').localeCompare(b.time || '99:99'))
      .map(
        (a) => `
        <tr>
          <td>${a.date}${a.time ? ' ' + escapeHtml(a.time) : ''}</td>
          <td>${escapeHtml(a.title)} (${escapeHtml(a.category)})</td>
          <td>${a.status === 'confirmado' ? 'Confirmado' : a.status === 'a_pagar' ? 'A pagar' : 'Estimado'}</td>
          <td class="num">${fmtOrig(a.amount, a.currency)}</td>
          <td class="num">${a.currency === 'USD' ? '1.00' : fmtNum(a.exchangeRate, 2)}</td>
          <td class="num"><strong>${fmtUsd(a.amountUsd)}</strong></td>
        </tr>
      `
      )
      .join('');

    document.getElementById('printReportContainer').innerHTML = `
      <div class="print-header">
        <h1>${escapeHtml(state.tripName)} — Cierre del Viaje</h1>
        <p>Fechas: ${state.startDate} al ${state.endDate} (${state.days.length} días) · Moneda base: USD · Estado: ${state.isClosed ? 'CERRADO' : 'EN CURSO'}</p>
        <p><strong>Presupuesto:</strong> ${fmtUsd(m.totalBudget)} | <strong>Confirmado:</strong> ${fmtUsd(m.totalConfirmed)} | <strong>A pagar:</strong> ${fmtUsd(m.totalPending)} | <strong>Saldo final:</strong> ${fmtSignedUsd(m.remainingTrip)}</p>
      </div>
      <h3>Desglose por Categoría</h3>
      <table class="print-table">
        <thead><tr><th>Categoría</th><th class="num">Presupuestado</th><th class="num">Confirmado</th><th class="num">A pagar</th><th class="num">Estimado</th><th class="num">Total USD</th><th class="num">Ahorro / Excedido</th></tr></thead>
        <tbody>${catRows}</tbody>
      </table>
      <h3>Detalle Día por Día</h3>
      <table class="print-table">
        <thead><tr><th>Día</th><th>Destino</th><th class="num">Presupuesto</th><th class="num">Confirmado</th><th class="num">A pagar</th><th class="num">Estimado</th><th class="num">Saldo</th><th>Actividades</th></tr></thead>
        <tbody>${dayRows}</tbody>
      </table>
      <h3>Detalle de Actividades y Reservas Confirmadas / A Pagar</h3>
      <table class="print-table">
        <thead><tr><th>Fecha / Hora</th><th>Actividad / Reserva</th><th>Estado</th><th class="num">Original</th><th class="num">Cotización</th><th class="num">Total USD</th></tr></thead>
        <tbody>${actRowsPrint || '<tr><td colspan="6">Sin reservas o pagos registrados</td></tr>'}</tbody>
      </table>
    `;
  }

  // ---------- MODALES Y FORMULARIOS ----------
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
    if (id === 'mapModal') stopMapPreview();
  }

  // Al cerrar el mapa se descarga el iframe (deja de consumir datos)
  function stopMapPreview() {
    const frame = document.getElementById('mapFrame');
    if (frame) frame.removeAttribute('src');
  }

  function populateCategorySelect(selectEl, selected) {
    selectEl.innerHTML = CATEGORIES.map((c) => `<option value="${c.id}">${c.icon} ${c.label}</option>`).join('');
    if (selected) selectEl.value = selected;
  }

  // Modal Unificado de Actividad / Reserva (Crear / Editar / Reemplazar Tarifa)
  function openActivityModal(activityId, presetDate, focusField, mode) {
    const form = document.getElementById('activityForm');
    form.reset();
    populateCategorySelect(document.getElementById('actCategory'), 'Actividades');

    const effectiveMode = mode || (activityId ? 'edit' : 'create');
    document.getElementById('actMode').value = effectiveMode;
    const replaceBanner = document.getElementById('replaceBanner');
    replaceBanner.classList.add('hidden');

    if (!activityId) {
      document.getElementById('activityModalTitle').textContent = 'Nueva Actividad o Reserva';
      document.getElementById('actSubmitBtn').textContent = 'Guardar actividad';
      document.getElementById('actId').value = '';
      document.getElementById('actStatus').value = 'a_pagar';
      document.getElementById('actDate').value = presetDate || state.startDate;
      document.getElementById('actCurrency').value = 'USD';
      document.getElementById('actSaveRate').checked = true;
      document.getElementById('actManualRate').checked = false;
      document.getElementById('actIsGlobal').checked = false;
      document.getElementById('actMapsUrl').value = '';
      document.getElementById('actLocationLabel').value = '';
      updateActivityMapsHint();
      syncActivityCurrencyUi(true);
    } else {
      const act = state.activities.find((a) => a.id === activityId);
      if (!act) return;
      document.getElementById('actId').value = act.id;
      document.getElementById('actCategory').value = act.category;
      document.getElementById('actStatus').value = act.status;
      document.getElementById('actTitle').value = act.title;
      document.getElementById('actDate').value = act.date;
      document.getElementById('actTime').value = act.time || '';
      document.getElementById('actCurrency').value = act.currency;
      document.getElementById('actAmount').value = act.amount;
      // Cotización que se muestra: la del pago si está congelado, la manual si tiene, si no la vigente
      document.getElementById('actRate').value = Fx.hasPaymentLock(act) && Fx.isValidRate(act.fxAtPaymentUsd)
        ? act.fxAtPaymentUsd
        : Fx.isValidRate(act.manualRate) ? act.manualRate : act.exchangeRate;
      document.getElementById('actManualRate').checked = Fx.isValidRate(act.manualRate);
      document.getElementById('actNotes').value = act.notes || '';
      document.getElementById('actSaveRate').checked = false;
      document.getElementById('actIsGlobal').checked = act.isGlobal === true;
      document.getElementById('actMapsUrl').value = act.mapsUrl || '';
      document.getElementById('actLocationLabel').value = act.locationLabel || '';
      updateActivityMapsHint();

      if (effectiveMode === 'replace') {
        document.getElementById('activityModalTitle').textContent = 'Reemplazar Tarifa / Cambiar Reserva';
        document.getElementById('actSubmitBtn').textContent = 'Aplicar reemplazo';
        replaceBanner.classList.remove('hidden');
        replaceBanner.innerHTML = `
          <strong>Tarifa actual:</strong> ${fmtOrig(act.amount, act.currency)} (${fmtUsd(act.amountUsd)}) · Estado: <strong>${statusLabel(act.status)}</strong>.<br/>
          Ingresá el nuevo monto, moneda, cotización o estado para actualizar la reserva.
        `;
      } else {
        document.getElementById('activityModalTitle').textContent = 'Editar Actividad o Reserva';
        document.getElementById('actSubmitBtn').textContent = 'Guardar cambios';
      }
      syncActivityCurrencyUi(false);
    }

    openModal('activityModal');
    if (focusField === 'time') {
      setTimeout(() => document.getElementById('actTime').focus(), 40);
    }
  }

  /*
   * Cotización en el modal de actividad:
   *  - Confirmado (pagado): se ingresa la cotización del pago y se congela al guardar.
   *  - A pagar / Estimado: usa la cotización vigente (caché de 12 h) salvo que se marque
   *    "Fijar cotización manual".
   */
  function syncActivityCurrencyUi(forceLookupRate) {
    const currency = document.getElementById('actCurrency').value;
    const date = document.getElementById('actDate').value || state.startDate;
    const status = document.getElementById('actStatus').value;
    const editingId = document.getElementById('actId').value;
    const editing = editingId ? state.activities.find((a) => a.id === editingId) : null;
    const rateGroup = document.getElementById('actRateGroup');
    const previewBox = document.getElementById('actConversionPreview');
    const rateInput = document.getElementById('actRate');
    const manualBox = document.getElementById('actManualRate');
    const manualRow = document.getElementById('actManualRateRow');
    const saveRateRow = document.getElementById('actSaveRateRow');
    const hint = document.getElementById('actRateHint');

    document.getElementById('actAmountLabel').textContent = `Monto en ${currency === 'BRL' ? 'BRL (R$)' : currency} *`;

    if (currency === 'USD') {
      rateGroup.classList.add('hidden');
      previewBox.classList.add('hidden');
      rateInput.required = false;
      rateInput.readOnly = false;
      return;
    }

    rateGroup.classList.remove('hidden');
    previewBox.classList.remove('hidden');
    rateInput.required = true;
    const isPaid = status === STATUS.CONFIRMADO;
    const lockedHere = editing && Fx.hasPaymentLock(editing) && editing.currency === currency;

    if (isPaid) {
      manualRow.classList.add('hidden');
      rateInput.readOnly = false;
      document.getElementById('actRateLabel').textContent = `Cotización del pago (1 USD = ? ${currency}) *`;
      if (forceLookupRate || !rateInput.value) {
        rateInput.value = lockedHere && Fx.isValidRate(editing.fxAtPaymentUsd) ? editing.fxAtPaymentUsd : lookupRate(date, currency).rate;
      }
      hint.textContent = lockedHere
        ? `🔒 Congelada al pagar${editing.paidAt ? ` (${fmtDateTime(editing.paidAt)})` : ''}. Si la cambiás, se vuelve a congelar con el valor nuevo.`
        : 'Al guardar como Confirmado (pagado) se congela esta cotización y su equivalente en ARS.';
      saveRateRow.classList.remove('hidden');
    } else {
      manualRow.classList.remove('hidden');
      if (manualBox.checked) {
        rateInput.readOnly = false;
        document.getElementById('actRateLabel').textContent = `Cotización manual (1 USD = ? ${currency}) *`;
        if (forceLookupRate || !rateInput.value) rateInput.value = lookupRate(date, currency).rate;
        hint.textContent = 'Cotización fijada a mano: se usa hasta que se pague (no cambia con las actualizaciones).';
        saveRateRow.classList.remove('hidden');
      } else {
        const cur = Fx.resolveCurrentRate(currency, fxContext());
        rateInput.readOnly = true;
        rateInput.value = cur.rate;
        document.getElementById('actRateLabel').textContent = `Cotización vigente (1 USD = ? ${currency})`;
        hint.textContent = cur.source === 'fallback'
          ? '⚠️ No hay cotización online ni manual: se usa un valor de referencia. Actualizá cotizaciones o fijá una manual.'
          : `${fxSourceLabel(cur.source)}: se actualiza sola (caché de 12 h) mientras no esté pagada.`;
        saveRateRow.classList.add('hidden');
      }
    }
    updateActivityUsdPreview();
  }

  function updateActivityUsdPreview() {
    const currency = document.getElementById('actCurrency').value;
    const amount = Number(document.getElementById('actAmount').value || 0);
    const rate = Number(document.getElementById('actRate').value || 0);
    const usd = convertToUsd(amount, currency, rate);
    let txt = fmtUsd(usd);
    if (currency !== 'ARS' && currency !== 'USD') {
      const ars = Fx.resolveCurrentRate('ARS', fxContext());
      txt += ` · ≈ ${fmtArs(usd * ars.rate)}`;
    }
    document.getElementById('actUsdPreview').textContent = txt;
  }

  // Modal Confirmar Pago / Gasto Real
  function openConfirmActivityModal(activityId) {
    const act = state.activities.find((a) => a.id === activityId);
    if (!act) return;

    document.getElementById('confActId').value = act.id;
    document.getElementById('confActSummary').innerHTML = `
      <strong>${escapeHtml(act.title)}</strong> (${escapeHtml(act.category)})<br/>
      ${act.status === 'a_pagar' ? 'Reserva pendiente' : 'Estimado original'}:
      <strong>${fmtOrig(act.amount, act.currency)}</strong> (${fmtUsd(act.amountUsd)}${act.currency !== 'USD' ? ` · cotiz. ${act.exchangeRate}` : ''}).<br/>
      Confirmá o editá el monto, moneda y cotización real del pago efectuado.
    `;
    document.getElementById('confDate').value = act.date;
    document.getElementById('confTime').value = act.time || '';
    document.getElementById('confCurrency').value = act.currency;
    document.getElementById('confAmount').value = act.amount;
    // Cotización del pago: la manual o la vigente que viene usando; se puede corregir con la real
    document.getElementById('confRate').value = act.exchangeRate || lookupRate(act.date, act.currency).rate;
    const arsNow = Fx.resolveCurrentRate('ARS', fxContext());
    document.getElementById('confArsRate').value = arsNow.source === 'fallback' ? '' : arsNow.rate;
    document.getElementById('confArsRateHint').textContent = arsNow.source === 'fallback'
      ? 'Sin cotización ARS disponible: si la dejás vacía, el equivalente en pesos se completa al actualizar cotizaciones.'
      : `Vigente: ${fxSourceLabel(arsNow.source)} (${Fx.arsTypeLabel(state.fxArsType)}). Podés poner la que te cobraron.`;
    document.getElementById('confNotes').value = act.notes || '';
    document.getElementById('confSaveRate').checked = false;
    syncConfirmCurrencyUi(false);
    openModal('confirmActivityModal');
  }

  function syncConfirmCurrencyUi(forceLookupRate) {
    const currency = document.getElementById('confCurrency').value;
    const date = document.getElementById('confDate').value;
    const rateGroup = document.getElementById('confRateGroup');
    const saveRateRow = document.getElementById('confSaveRateRow');
    const arsGroup = document.getElementById('confArsRateGroup');

    if (currency === 'USD') {
      rateGroup.classList.add('hidden');
      saveRateRow.classList.add('hidden');
      document.getElementById('confRate').required = false;
    } else {
      rateGroup.classList.remove('hidden');
      saveRateRow.classList.remove('hidden');
      document.getElementById('confRate').required = true;
      document.getElementById('confRateLabel').textContent = `Cotización del pago (1 USD = ? ${currency})`;
      if (forceLookupRate || !document.getElementById('confRate').value) {
        document.getElementById('confRate').value = lookupRate(date, currency).rate;
      }
    }
    // Para ARS la cotización del pago ya es la de pesos
    arsGroup.classList.toggle('hidden', currency === 'ARS');

    const amount = Number(document.getElementById('confAmount').value || 0);
    const rate = currency === 'USD' ? 1 : Number(document.getElementById('confRate').value || 0);
    const usd = convertToUsd(amount, currency, rate);
    const arsPerUsd = currency === 'ARS' ? rate : Number(document.getElementById('confArsRate').value || 0);
    const arsTxt = currency === 'ARS'
      ? fmtArs(amount)
      : arsPerUsd > 0 ? fmtArs(usd * arsPerUsd) : 'ARS — (se completa al actualizar cotizaciones)';
    document.getElementById('confUsdPreview').textContent = fmtUsd(usd);
    document.getElementById('confLockPreview').textContent = `🔒 Se congela: ${fmtUsd(usd)} · ${arsTxt}`;
  }

  // Modal Cotización del día
  function openRateModal(rateId) {
    document.getElementById('rateForm').reset();
    if (!rateId) {
      document.getElementById('rateModalTitle').textContent = 'Nueva Cotización del Día';
      document.getElementById('rateEditKey').value = '';
      document.getElementById('rateDate').value = state.startDate;
      document.getElementById('rateCurrency').value = 'ARS';
      document.getElementById('rateValue').value = lookupRate(state.startDate, 'ARS').rate;
    } else {
      const r = state.exchangeRates.find((x) => x.id === rateId);
      if (!r) return;
      document.getElementById('rateModalTitle').textContent = 'Editar Cotización del Día';
      document.getElementById('rateEditKey').value = r.id;
      document.getElementById('rateDate').value = r.date;
      document.getElementById('rateCurrency').value = r.currency;
      document.getElementById('rateValue').value = r.ratePerUsd;
    }
    updateRateModalHints();
    openModal('rateModal');
  }

  function updateRateModalHints() {
    const cur = document.getElementById('rateCurrency').value;
    const val = Number(document.getElementById('rateValue').value || 0);
    document.getElementById('rateValueLabel').textContent = `¿Cuántos ${cur} equivalen a 1 USD? *`;
    document.getElementById('rateInverseHint').textContent =
      val > 0 ? `Equivalencia: 1 USD = ${fmtNum(val, cur === 'ARS' ? 2 : 4)} ${cur} · 1 ${cur} = ${fmtNum(1 / val, 5)} USD` : 'Equivalencia: —';
  }

  // Modal Día
  function renderDayModalActivities(dateIso) {
    const container = document.getElementById('dayModalActivitiesList');
    const dayActs = state.activities
      .filter((a) => a.date === dateIso)
      .sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));

    if (dayActs.length === 0) {
      container.innerHTML = `<div class="help-text">Sin actividades en este día. Tocá <strong>+ Actividad</strong> para cargar una con horario.</div>`;
      return;
    }

    container.innerHTML = dayActs
      .map((act) => {
        const cat = getCategoryObj(act.category);
        const isConf = act.status === 'confirmado';
        return `
          <div class="itinerary-act-item">
            <div class="itinerary-act-left">
              <input type="time"
                class="inline-time-input"
                value="${escapeHtml(act.time || '')}"
                data-action="inline-act-time"
                data-id="${act.id}"
                aria-label="Horario para ${escapeHtml(act.title)}" />
              <span>${cat.icon} <strong>${escapeHtml(act.title)}</strong></span>
              <span class="badge-inline ${statusBadgeClass(act.status)}">${statusLabel(act.status)}</span>
              ${act.isGlobal ? '<span class="badge-inline badge-global">🌐 Global</span>' : ''}
            </div>
            <div class="row-actions">
              ${mapButtonHtml(act)}
              ${
                !isConf && act.status !== STATUS.SUSPENDIDO
                  ? `<button type="button" class="btn btn-xs btn-success-soft" data-action="confirm-activity" data-id="${act.id}">✓ Confirmar</button>`
                  : ''
              }
              <button type="button" class="btn btn-xs btn-outline" data-action="edit-activity" data-id="${act.id}">Editar</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function openDayModal(dateIso) {
    const day = state.days.find((d) => d.date === dateIso);
    if (!day) return;
    document.getElementById('dayModalTitle').textContent = `Día ${day.dayNumber} · ${fmtDateShort(day.date)}`;
    document.getElementById('dayEditDate').value = day.date;
    document.getElementById('dayCity').value = day.city || '';
    const summary = computeMetrics().daySummaries.find((d) => d.date === dateIso);
    document.getElementById('dayBudgetInfo').innerHTML = summary
      ? `<strong>Presupuesto del día: ${fmtUsd(summary.dailyBudgetUsd)}</strong> · Gasto: ${fmtUsd(summary.countedUsd)} · ${
          summary.balanceUsd >= 0 ? 'A favor' : 'En contra'
        }: ${fmtSignedUsd(summary.balanceUsd)}${summary.isClosed ? ' · 🔒 Día cerrado' : ''}
         <div class="help-text">Se calcula solo: monto global (menos gastos globales) ÷ días, más los excesos y sobrantes repartidos.</div>
         ${dayAdjustmentHtml(summary)}`
      : '';
    document.getElementById('dayNotesInput').value = day.notes || '';
    renderDayModalActivities(day.date);
    openModal('dayModal');
  }

  function refreshOpenDayModal() {
    if (document.getElementById('dayModal').classList.contains('hidden')) return;
    const currentDayDate = document.getElementById('dayEditDate').value;
    if (currentDayDate) renderDayModalActivities(currentDayDate);
  }

  // Cerrar / Abrir día. Solo cambia la marca isClosed: el reparto del sobrante (y su retiro al
  // reabrir) sale del recálculo completo, así nunca se suma dos veces.
  function setDayClosed(dateIso, closed) {
    const day = findDay(dateIso);
    if (!day || Boolean(day.isClosed) === closed) return;
    const before = computeMetrics().daySummaries.find((d) => d.date === dateIso);
    day.isClosed = closed;
    saveState();
    renderAll();
    const after = computeMetrics().daySummaries.find((d) => d.date === dateIso);
    const label = `Día ${day.dayNumber}`;
    if (closed) {
      if (after.transferKind === 'surplus') {
        showToast(
          `${label} cerrado. Sobraron ${fmtUsd(after.transferOutUsd)}: se sumaron ${fmtSignedUsd(after.transferShareUsd)} a cada uno de los ${after.transferRecipients} día(s) siguientes.`,
          'success'
        );
      } else if (after.balanceUsd > 0) {
        showToast(`${label} cerrado. No quedan días abiertos después: el sobrante (${fmtUsd(after.balanceUsd)}) queda en el saldo global.`, 'success');
      } else if (after.balanceUsd < 0) {
        showToast(`${label} cerrado sin sobrante. Su exceso (${fmtUsd(Math.abs(after.balanceUsd))}) ya se descuenta de los días siguientes.`, 'warning');
      } else {
        showToast(`${label} cerrado sin sobrante.`, 'success');
      }
    } else if (before && before.transferKind === 'surplus') {
      showToast(`${label} reabierto. Se retiró el reparto de su sobrante (${fmtUsd(before.transferOutUsd)}); ya podés modificar sus gastos.`, 'success');
    } else {
      showToast(`${label} reabierto: ya podés cargar o corregir sus gastos.`, 'success');
    }
  }

  function askConfirm(title, message, onOk) {
    document.getElementById('confirmDialogTitle').textContent = title;
    document.getElementById('confirmDialogMessage').textContent = message;
    pendingConfirmAction = onOk;
    openModal('confirmDialogModal');
  }

  function showToast(msg, type) {
    const box = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = `toast toast-${type || 'success'}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3400);
  }

  // ---------- EVENTOS ----------
  function bindEvents() {
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentTab = btn.dataset.tab;
        document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${currentTab}`));
      });
    });

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) {
          bg.classList.add('hidden');
          if (bg.id === 'mapModal') stopMapPreview();
        }
      });
    });

    document.getElementById('btnNewActivity').addEventListener('click', () => openActivityModal(null));
    document.getElementById('btnNewActivityTable').addEventListener('click', () => openActivityModal(null));
    document.getElementById('btnNewRate').addEventListener('click', () => openRateModal(null));
    document.getElementById('btnRefreshFx').addEventListener('click', () => refreshFx({ force: true }));
    document.getElementById('fxArsType').addEventListener('change', (e) => {
      const type = e.target.value;
      if (!Fx.isValidArsType(type) || type === state.fxArsType) return;
      state.fxArsType = type;
      saveState();
      renderAll();
      refreshFx({ force: true });
    });

    document.getElementById('btnOpenClosure').addEventListener('click', () => {
      renderClosurePreview(computeMetrics());
      openModal('closureModal');
    });

    // ---------- MODIFICAR PRESUPUESTO GLOBAL ----------
    function readGlobalBudgetForm() {
      const mode = document.getElementById('gbMode').value === 'daily' ? 'daily' : 'total';
      const currency = Fx.normalizeCurrency(document.getElementById('gbCurrency').value);
      const raw = String(document.getElementById('gbValue').value || '').replace(',', '.');
      const value = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(value) || value < 0) return null;
      const days = Math.max(1, state.days.length);
      return { mode, currency, value: round2(value), total: mode === 'total' ? round2(value) : round2(value * days) };
    }

    function updateGlobalBudgetPreview() {
      const mode = document.getElementById('gbMode').value;
      const cur = document.getElementById('gbCurrency').value;
      const curLabel = cur === 'BRL' ? 'BRL (R$)' : cur;
      document.getElementById('gbValueLabel').textContent =
        mode === 'total' ? `Presupuesto total del viaje (${curLabel}) *` : `Presupuesto por día (${curLabel}) × ${state.days.length} días *`;
      const box = document.getElementById('gbPreview');
      const form = readGlobalBudgetForm();
      if (!form) {
        box.innerHTML = '<span class="text-danger">Ingresá un monto válido (0 o más).</span>';
        return;
      }
      const preview = computeTripBudget({
        globalBudget: { amount: form.total, currency: form.currency },
        days: state.days,
        activities: state.activities,
        fx: state.fx,
        manualRates: state.exchangeRates,
        today: toIsoDate(new Date())
      });
      const totalUsd = preview.globalBudgetUsd;
      const diff = round2(totalUsd - round2(state.globalBudgetUsd || 0));
      const g = preview.globalBudget;
      const conversion = form.currency === 'USD'
        ? ''
        : `<div class="help-text">${fmtOrig(form.total, form.currency)} ÷ ${fmtNum(g.ratePerUsd, form.currency === 'ARS' ? 2 : 4)} (${fxSourceLabel(g.rateSource)}) = ${fmtUsd(totalUsd)}. Se recalcula con la cotización vigente (caché de 12 h).</div>`;
      box.innerHTML = `
        <div><strong>Presupuesto global: ${fmtOrig(form.total, form.currency)}${form.currency !== 'USD' ? ` ≈ ${fmtUsd(totalUsd)}` : ''}</strong>${
          diff !== 0 ? ` <span class="${diff > 0 ? 'text-success' : 'text-danger'}">(${fmtSignedUsd(diff)} respecto del actual)</span>` : ''
        }</div>
        ${conversion}
        <div>Base diaria: <strong>${fmtUsd(preview.baseDailyUsd)}</strong> = (${fmtUsd(totalUsd)}${
          preview.globalActivitiesUsd > 0 ? ` − globales ${fmtUsd(preview.globalActivitiesUsd)}` : ''
        }) ÷ ${state.days.length} días</div>
        <div>Saldo global: <strong class="${preview.remainingUsd >= 0 ? 'text-success' : 'text-danger'}">${fmtSignedUsd(preview.remainingUsd)}</strong></div>
      `;
    }

    document.getElementById('btnEditGlobalBudget').addEventListener('click', () => {
      const days = Math.max(1, state.days.length);
      const mode = state.budgetMode === 'daily' ? 'daily' : 'total';
      const modeSelect = document.getElementById('gbMode');
      modeSelect.value = mode;
      modeSelect.dataset.prev = mode;
      const gb = globalBudgetOf(state);
      const curSelect = document.getElementById('gbCurrency');
      curSelect.value = gb.currency;
      curSelect.dataset.prev = gb.currency;
      const current = round2(gb.amount || 0);
      document.getElementById('gbValue').value = mode === 'total' ? current : round2(current / days);
      updateGlobalBudgetPreview();
      openModal('globalBudgetModal');
    });

    // Al cambiar de moneda, el monto se convierte con la cotización vigente para que represente lo mismo
    document.getElementById('gbCurrency').addEventListener('change', (e) => {
      const select = e.target;
      const input = document.getElementById('gbValue');
      const value = Number(String(input.value || '').replace(',', '.'));
      if (Number.isFinite(value) && select.dataset.prev && select.dataset.prev !== select.value) {
        input.value = convertBudgetValue(value, select.dataset.prev, select.value);
      }
      select.dataset.prev = select.value;
      updateGlobalBudgetPreview();
    });

    // Al cambiar de "total" a "por día" (o al revés) se convierte el monto para que represente lo mismo
    document.getElementById('gbMode').addEventListener('change', (e) => {
      const select = e.target;
      const days = Math.max(1, state.days.length);
      const input = document.getElementById('gbValue');
      const value = Number(String(input.value || '').replace(',', '.'));
      if (Number.isFinite(value) && select.dataset.prev && select.dataset.prev !== select.value) {
        input.value = select.value === 'daily' ? round2(value / days) : round2(value * days);
      }
      select.dataset.prev = select.value;
      updateGlobalBudgetPreview();
    });

    document.getElementById('gbValue').addEventListener('input', updateGlobalBudgetPreview);

    document.getElementById('globalBudgetForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const form = readGlobalBudgetForm();
      if (!form) {
        showToast('Ingresá un monto válido para el presupuesto global', 'danger');
        return;
      }
      const days = Math.max(1, state.days.length);
      state.budgetMode = form.mode;
      setGlobalBudget(state, form.total, form.currency);
      state.defaultDailyBudgetUsd = round2(state.globalBudgetUsd / days);
      saveState();
      renderAll();
      closeModal('globalBudgetModal');
      const m = computeMetrics();
      showToast(
        `Presupuesto global actualizado: ${fmtOrig(form.total, form.currency)}${form.currency !== 'USD' ? ` (≈ ${fmtUsd(m.totalBudget)})` : ''} · base diaria ${fmtUsd(m.budget.baseDailyUsd)}`,
        'success'
      );
    });

    // ---------- BACKUP & RESTAURACIÓN (.JSON) ----------
    function resetBackupModal() {
      pendingBackupState = null;
      pendingCloudConfig = null;
      pendingCloudSha = null;
      document.getElementById('backupFileInput').value = '';
      document.getElementById('backupPasteInput').value = '';
      document.getElementById('backupErrorBox').classList.add('hidden');
      document.getElementById('backupErrorBox').textContent = '';
      document.getElementById('backupPreviewBox').classList.add('hidden');
      document.getElementById('backupPreviewBox').innerHTML = '';
      document.getElementById('btnConfirmRestoreBackup').disabled = true;

      document.getElementById('cloudGithubUrl').value = cloudConfig ? cloudConfig.url || '' : '';
      document.getElementById('cloudGithubToken').value = cloudConfig ? cloudConfig.token || '' : '';
      document.getElementById('btnDisconnectCloud').classList.toggle('hidden', !cloudConfig);
      const statusBox = document.getElementById('cloudStatusBox');
      statusBox.className = 'cloud-status hidden';
      statusBox.textContent = '';
    }

    function parseAndPreviewBackup(rawText) {
      const errBox = document.getElementById('backupErrorBox');
      const prevBox = document.getElementById('backupPreviewBox');
      const confirmBtn = document.getElementById('btnConfirmRestoreBackup');

      errBox.classList.add('hidden');
      prevBox.classList.add('hidden');
      confirmBtn.disabled = true;
      pendingBackupState = null;

      try {
        const parsed = JSON.parse(rawText);
        const candidate = parsed && parsed.data ? parsed.data : parsed;
        if (!candidate || !Array.isArray(candidate.days) || candidate.days.length === 0) {
          throw new Error('El archivo no contiene un itinerario de viaje válido.');
        }

        const normalized = normalizeState(candidate);
        pendingBackupState = normalized;

        const exportedTxt = parsed && parsed.exportedAt
          ? new Date(parsed.exportedAt).toLocaleString('es-AR')
          : 'Sin fecha registrada';

        prevBox.innerHTML = `
          <div><strong>✓ Respaldo válido listo para restaurar</strong></div>
          <div><strong>Viaje:</strong> ${escapeHtml(normalized.tripName)}</div>
          <div><strong>Fechas:</strong> ${normalized.startDate} al ${normalized.endDate} (${normalized.days.length} días)</div>
          <div><strong>Actividades y reservas:</strong> ${normalized.activities.length} · <strong>Cotizaciones:</strong> ${normalized.exchangeRates.length}</div>
          <div class="help-text">Exportado: ${escapeHtml(exportedTxt)} · Al restaurar se reemplazarán los datos actuales de este navegador${isCloudLinked() ? ' y se sincronizarán con GitHub (y con tus otros dispositivos vinculados)' : ''}.</div>
        `;
        prevBox.classList.remove('hidden');
        confirmBtn.disabled = false;
      } catch (err) {
        errBox.textContent = `No se pudo leer el backup: ${err.message || 'formato JSON inválido'}`;
        errBox.classList.remove('hidden');
      }
    }

    function reportSyncResult(result) {
      if (!result) return;
      if (result.ok) {
        let msg;
        if (result.pushed && result.pulled) msg = '☁️ Sincronizado: se subieron tus cambios y se trajeron los de otro dispositivo';
        else if (result.pushed) msg = '☁️ Cambios guardados en GitHub';
        else if (result.pulled) msg = '☁️ Se trajeron cambios de otro dispositivo';
        else msg = '☁️ Todo sincronizado: no había cambios nuevos';
        showToast(msg, 'success');
      } else if (result.reason === 'no-token') {
        showToast('Solo lectura: ingresá tu token de GitHub en "📂 Cargar backup" para subir tus cambios', 'warning');
      } else if (result.error) {
        showToast(`Error al sincronizar: ${result.error.message}`, 'danger');
      }
    }

    const cloudBadge = document.getElementById('cloudSyncBadge');
    cloudBadge.addEventListener('click', async () => {
      if (!isCloudLinked()) return;
      reportSyncResult(await syncWithCloud());
    });
    cloudBadge.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        cloudBadge.click();
      }
    });

    document.getElementById('btnExportBackup').addEventListener('click', async () => {
      const payload = buildBackupPayload();
      const jsonStr = JSON.stringify(payload, null, 2);

      if (isCloudLinked()) {
        if (!sanitizeToken(cloudConfig.token)) {
          resetBackupModal();
          openModal('backupModal');
          document.getElementById('cloudGithubToken').focus();
          showToast('Ingresá tu token de GitHub para poder guardar cambios en la nube', 'warning');
          return;
        }
        const btn = document.getElementById('btnExportBackup');
        const prevText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '⏳ Sincronizando...';
        try {
          reportSyncResult(await syncWithCloud());
        } finally {
          btn.disabled = false;
          btn.textContent = prevText;
        }
        return;
      }

      const blob = new Blob([jsonStr], { type: 'application/json' });
      const slug = (state.tripName || 'viaje')
        .toLowerCase()
        .replace(/[^a-z0-9]+/gi, '_')
        .replace(/^_+|_+$/g, '');
      const today = toIsoDate(new Date());
      const fileName = `Backup_${slug || 'viaje'}_${today}.json`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast(`Backup guardado: ${fileName}`, 'success');
    });

    // Mensaje junto al botón de GitHub: en el iPhone los cuadros del final del modal quedan fuera de la pantalla
    function setCloudStatus(type, message) {
      const box = document.getElementById('cloudStatusBox');
      if (!message) {
        box.className = 'cloud-status hidden';
        box.textContent = '';
        return;
      }
      box.className = `cloud-status cloud-status-${type}`;
      box.textContent = message;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    document.getElementById('btnLoadFromGithub').addEventListener('click', async () => {
      const btn = document.getElementById('btnLoadFromGithub');
      if (btn.disabled) return;

      const urlInput = document.getElementById('cloudGithubUrl');
      const tokenInput = document.getElementById('cloudGithubToken');
      const errBox = document.getElementById('backupErrorBox');
      const prevBox = document.getElementById('backupPreviewBox');

      // Cierra el teclado del iPhone para que el resultado quede a la vista
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();

      errBox.classList.add('hidden');
      prevBox.classList.add('hidden');
      document.getElementById('btnConfirmRestoreBackup').disabled = true;
      pendingBackupState = null;
      pendingCloudConfig = null;

      const token = sanitizeToken(tokenInput.value);
      tokenInput.value = token;

      const parsed = parseGithubUrl(urlInput.value);
      if (!parsed) {
        const msg = urlInput.value.trim()
          ? 'URL de GitHub no válida. Abrí el archivo .json en GitHub y copiá su enlace, por ejemplo: https://github.com/usuario/repo/blob/main/viaje-db.json'
          : 'Pegá primero la URL del archivo .json en GitHub.';
        setCloudStatus('error', msg);
        showToast(msg, 'danger');
        return;
      }

      const url = githubBlobUrl(parsed);
      urlInput.value = url;

      btn.disabled = true;
      btn.textContent = '⏳ Cargando...';
      setCloudStatus('loading', `Conectando con GitHub (${parsed.owner}/${parsed.repo})...`);

      // Mismo archivo ya vinculado: se actualiza el token y se combinan los datos (no se pisa nada)
      if (isCloudLinked() && cloudKey(cloudConfig) === cloudKey(parsed)) {
        saveCloudConfig({ ...cloudConfig, url, token });
        const result = await syncWithCloud();
        btn.disabled = false;
        btn.textContent = '☁️ Cargar y vincular desde GitHub';
        if (result.ok || result.reason === 'no-token') {
          const msg = result.ok
            ? '✓ Este archivo ya estaba vinculado: se combinaron tus datos con los de GitHub y quedó sincronizado.'
            : '✓ Datos actualizados desde GitHub. Sin token, lo que cargues acá no se sube: ingresalo para sincronizar en los dos sentidos.';
          setCloudStatus('success', msg);
          showToast(result.ok ? '☁️ Sincronizado con GitHub' : 'Sincronizado en modo solo lectura', result.ok ? 'success' : 'warning');
        } else {
          const msg = (result.error && result.error.message) || GITHUB_NETWORK_ERROR;
          setCloudStatus('error', msg);
          showToast(msg, 'danger');
        }
        return;
      }

      try {
        const remoteFile = await fetchGithubFile(parsed, token);
        parseAndPreviewBackup(remoteFile.text);
        if (pendingBackupState) {
          pendingCloudSha = remoteFile.sha;
          pendingCloudConfig = {
            provider: 'github',
            url,
            owner: parsed.owner,
            repo: parsed.repo,
            branch: parsed.branch,
            path: parsed.path,
            token
          };
          setCloudStatus('success', '✓ Archivo encontrado. Revisá el resumen de abajo y tocá "Restaurar datos del backup" para aplicarlo y dejarlo vinculado.');
          prevBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          showToast('Respaldo cargado. Tocá "Restaurar datos del backup" para aplicar.', 'success');
        } else {
          const msg = errBox.textContent || 'El archivo de GitHub no es un backup válido de ViajeControl.';
          setCloudStatus('error', msg);
          showToast(msg, 'danger');
        }
      } catch (err) {
        const msg = (err && err.message) || GITHUB_NETWORK_ERROR;
        setCloudStatus('error', msg);
        showToast(msg, 'danger');
      } finally {
        btn.disabled = false;
        btn.textContent = '☁️ Cargar y vincular desde GitHub';
      }
    });

    document.getElementById('btnDisconnectCloud').addEventListener('click', () => {
      clearTimeout(syncTimer);
      saveSyncBase(null);
      syncStatus = 'idle';
      saveCloudConfig(null);
      resetBackupModal();
      showToast('Base de datos de GitHub desvinculada. Ahora trabaja en modo local.', 'warning');
    });

    document.getElementById('btnImportBackup').addEventListener('click', () => {
      resetBackupModal();
      openModal('backupModal');
    });

    document.getElementById('backupFileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => parseAndPreviewBackup(String(ev.target.result || ''));
      reader.onerror = () => {
        const errBox = document.getElementById('backupErrorBox');
        errBox.textContent = 'Error al leer el archivo seleccionado.';
        errBox.classList.remove('hidden');
      };
      reader.readAsText(file, 'UTF-8');
    });

    document.getElementById('btnParseBackupText').addEventListener('click', () => {
      const txt = document.getElementById('backupPasteInput').value.trim();
      if (!txt) {
        showToast('Pegá el texto JSON del respaldo primero', 'warning');
        return;
      }
      parseAndPreviewBackup(txt);
    });

    document.getElementById('btnCopyBackupText').addEventListener('click', async () => {
      const jsonStr = JSON.stringify(buildBackupPayload());
      try {
        await navigator.clipboard.writeText(jsonStr);
        showToast('Respaldo copiado al portapapeles', 'success');
      } catch (e) {
        document.getElementById('backupPasteInput').value = jsonStr;
        document.getElementById('backupPasteInput').select();
        showToast('Respaldo mostrado en el cuadro para copiar manualmente', 'warning');
      }
    });

    document.getElementById('btnConfirmRestoreBackup').addEventListener('click', () => {
      if (!pendingBackupState) return;
      state = pendingBackupState;
      pendingBackupState = null;
      if (pendingCloudConfig) {
        saveCloudConfig(pendingCloudConfig);
        // Lo que se acaba de traer de GitHub es el punto de partida común para sincronizar
        rememberSyncedVersion(pendingCloudConfig, pendingCloudSha, state);
        pendingCloudConfig = null;
        pendingCloudSha = null;
      }
      currentWeekIndex = 0;
      saveState();
      renderAll();
      closeModal('backupModal');
      showToast(
        cloudConfig ? `Backup restaurado y vinculado a GitHub: ${state.tripName}` : `Backup restaurado: ${state.tripName}`,
        'success'
      );
    });

    document.getElementById('btnRestoreDemo').addEventListener('click', () => {
      askConfirm(
        'Restaurar datos de prueba',
        isCloudLinked()
          ? 'Se cargará el viaje de ejemplo en este dispositivo. Para no reemplazar tu viaje en GitHub con datos de ejemplo, este dispositivo se desvinculará de GitHub (podés volver a vincularlo desde "📂 Cargar backup"). ¿Continuar?'
          : 'Se cargará nuevamente el viaje de ejemplo con todas las monedas, actividades, reservas y horarios. ¿Continuar?',
        () => {
          if (isCloudLinked()) {
            clearTimeout(syncTimer);
            saveSyncBase(null);
            syncStatus = 'idle';
            saveCloudConfig(null);
          }
          state = normalizeState(createSampleTripData());
          currentWeekIndex = 0;
          saveState();
          renderAll();
          showToast('Datos de prueba restaurados', 'success');
        }
      );
    });

    document.getElementById('btnResetEmpty').addEventListener('click', () => {
      askConfirm(
        'Empezar viaje desde cero',
        isCloudLinked()
          ? 'Se limpiarán las actividades, reservas y cotizaciones actuales para comenzar un viaje nuevo. Como está vinculada a GitHub, también se borrarán en GitHub y en tus otros dispositivos. ¿Continuar?'
          : 'Se limpiarán las actividades, reservas y cotizaciones actuales para comenzar un viaje nuevo. ¿Continuar?',
        () => {
          state = normalizeState(createEmptyTripData());
          currentWeekIndex = 0;
          saveState();
          renderAll();
          document.querySelector('.nav-tab[data-tab="config"]').click();
          showToast('Viaje reiniciado desde cero. Configurá fechas y presupuesto.', 'warning');
        }
      );
    });



    document.getElementById('resumenDayFilter').addEventListener('change', () => renderResumenTab(computeMetrics()));
    document.getElementById('btnQuickEditDays').addEventListener('click', () => {
      document.querySelector('.nav-tab[data-tab="config"]').click();
      const dayInput = document.getElementById('cfgDayCount');
      dayInput.focus();
      dayInput.select();
    });

    document.querySelectorAll('[data-cal-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentCalView = btn.dataset.calView;
        if (currentCalView === 'month' && state.startDate) {
          currentMonthIso = state.startDate.slice(0, 7);
        }
        renderWeeklyCalendarTab(computeMetrics());
      });
    });

    document.getElementById('btnPrevWeek').addEventListener('click', () => {
      if (currentCalView === 'day') {
        currentDayIndex = Math.max(0, currentDayIndex - 1);
      } else if (currentCalView === 'month') {
        const [yr, mo] = currentMonthIso.split('-').map(Number);
        const dt = new Date(yr, mo - 2, 1);
        currentMonthIso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      } else {
        currentWeekIndex = Math.max(0, currentWeekIndex - 1);
      }
      renderWeeklyCalendarTab(computeMetrics());
    });
    document.getElementById('btnNextWeek').addEventListener('click', () => {
      if (currentCalView === 'day') {
        currentDayIndex = Math.min(Math.max(0, state.days.length - 1), currentDayIndex + 1);
      } else if (currentCalView === 'month') {
        const [yr, mo] = currentMonthIso.split('-').map(Number);
        const dt = new Date(yr, mo, 1);
        currentMonthIso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      } else {
        currentWeekIndex += 1;
      }
      renderWeeklyCalendarTab(computeMetrics());
    });

    ['filterSearch', 'filterCategory', 'filterStatus', 'filterCurrency', 'filterDay'].forEach((id) => {
      document.getElementById(id).addEventListener('input', () => renderActivitiesTab());
      document.getElementById(id).addEventListener('change', () => renderActivitiesTab());
    });

    document.getElementById('convDate').addEventListener('change', syncConverterRateFromDate);
    document.getElementById('convCurrency').addEventListener('change', syncConverterRateFromDate);
    document.getElementById('convAmount').addEventListener('input', updateConverterResult);
    document.getElementById('convRate').addEventListener('input', updateConverterResult);

    document.getElementById('confirmDialogOk').addEventListener('click', () => {
      closeModal('confirmDialogModal');
      if (typeof pendingConfirmAction === 'function') {
        const fn = pendingConfirmAction;
        pendingConfirmAction = null;
        fn();
      }
    });

    // Delegación de acciones en tarjetas y tablas
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const date = btn.dataset.date;

      // Los gastos de un día cerrado no se modifican hasta reabrirlo
      const ACTIVITY_LOCKED_ACTIONS = [
        'confirm-activity',
        'edit-activity',
        'replace-activity',
        'edit-activity-time',
        'toggle-activity-status',
        'delete-activity',
        'suspend-activity',
        'reactivate-activity'
      ];
      if (ACTIVITY_LOCKED_ACTIONS.includes(action)) {
        const target = state.activities.find((a) => a.id === id);
        if (target && guardClosedDay(target.date)) return;
      }
      if (action === 'add-activity-date' && guardClosedDay(date)) return;

      if (action === 'view-map') {
        openMapModal(id);
        return;
      }
      if (action === 'close-day') setDayClosed(date, true);
      else if (action === 'open-day') setDayClosed(date, false);
      else if (action === 'suspend-activity' || action === 'reactivate-activity') {
        const act = state.activities.find((a) => a.id === id);
        if (!act) return;
        if (action === 'suspend-activity') {
          act.statusBeforeSuspend = act.status;
          act.status = STATUS.SUSPENDIDO;
        } else {
          act.status = act.statusBeforeSuspend || STATUS.A_PAGAR;
          delete act.statusBeforeSuspend;
        }
        saveState();
        renderAll();
        refreshOpenDayModal();
        showToast(
          action === 'suspend-activity'
            ? `"${act.title}" suspendido: ya no cuenta como gasto`
            : `"${act.title}" reactivado como "${statusLabel(act.status)}"`,
          action === 'suspend-activity' ? 'warning' : 'success'
        );
      } else if (action === 'edit-day') openDayModal(date);
      else if (action === 'open-day-view') {
        const idx = state.days.findIndex((d) => d.date === date);
        if (idx >= 0) {
          currentDayIndex = idx;
          currentCalView = 'day';
          renderWeeklyCalendarTab(computeMetrics());
        }
      }
      else if (action === 'add-activity-date') openActivityModal(null, date);
      else if (action === 'confirm-activity') openConfirmActivityModal(id);
      else if (action === 'edit-activity') openActivityModal(id, null, null, 'edit');
      else if (action === 'replace-activity') openActivityModal(id, null, null, 'replace');
      else if (action === 'edit-activity-time') openActivityModal(id, null, 'time', 'edit');
      else if (action === 'toggle-activity-status') {
        const act = state.activities.find((a) => a.id === id);
        if (!act) return;
        act.status = act.status === 'confirmado' ? 'a_pagar' : 'confirmado';
        saveState();
        renderAll();
        showToast(`Estado actualizado a "${statusLabel(act.status)}"`, 'success');
      } else if (action === 'delete-activity') {
        const act = state.activities.find((a) => a.id === id);
        if (!act) return;
        askConfirm('Eliminar actividad / reserva', `¿Eliminar "${act.title}" (${fmtUsd(act.amountUsd)})?`, () => {
          state.activities = state.activities.filter((a) => a.id !== id);
          saveState();
          renderAll();
          if (!document.getElementById('dayModal').classList.contains('hidden')) {
            const currentDayDate = document.getElementById('dayEditDate').value;
            if (currentDayDate) renderDayModalActivities(currentDayDate);
          }
          showToast('Actividad eliminada', 'warning');
        });
      } else if (action === 'edit-rate') {
        openRateModal(id);
      } else if (action === 'delete-rate') {
        askConfirm('Eliminar cotización', '¿Eliminar esta cotización guardada? Las actividades existentes conservarán su monto en USD.', () => {
          state.exchangeRates = state.exchangeRates.filter((r) => r.id !== id);
          saveState();
          renderAll();
          showToast('Cotización eliminada', 'warning');
        });
      }
    });

    // Cambio directo de horario en actividades desde el itinerario o modal del día
    document.addEventListener('change', (e) => {
      // Casilla "Considerar global"
      const globalInput = e.target.closest('input[data-global-toggle]');
      if (globalInput) {
        const act = state.activities.find((a) => a.id === globalInput.dataset.id);
        if (!act) return;
        if (guardClosedDay(act.date)) {
          globalInput.checked = !globalInput.checked;
          return;
        }
        act.isGlobal = globalInput.checked;
        saveState();
        renderAll();
        refreshOpenDayModal();
        const day = findDay(act.date);
        showToast(
          act.isGlobal
            ? `"${act.title}" se descuenta del monto global (${fmtUsd(act.amountUsd)}) y sale del gasto del día`
            : `"${act.title}" vuelve a contar en el gasto del ${day ? `Día ${day.dayNumber}` : 'día'}`,
          'success'
        );
        return;
      }

      const input = e.target.closest('input[data-action="inline-act-time"]');
      if (!input) return;
      const act = state.activities.find((a) => a.id === input.dataset.id);
      if (!act) return;
      act.time = input.value || '';
      saveState();
      renderAll();
      if (!document.getElementById('dayModal').classList.contains('hidden')) {
        const currentDayDate = document.getElementById('dayEditDate').value;
        if (currentDayDate) renderDayModalActivities(currentDayDate);
      }
      showToast(act.time ? `Horario guardado (${act.time}) en el calendario` : 'Horario quitado', 'success');
    });

    document.getElementById('btnDayModalAddActivity').addEventListener('click', () => {
      const dateIso = document.getElementById('dayEditDate').value;
      if (guardClosedDay(dateIso)) return;
      closeModal('dayModal');
      openActivityModal(null, dateIso, 'time', 'create');
    });

    // Listeners Modal Actividad / Reserva
    document.getElementById('actCurrency').addEventListener('change', () => syncActivityCurrencyUi(true));
    document.getElementById('actDate').addEventListener('change', () => syncActivityCurrencyUi(true));
    document.getElementById('actAmount').addEventListener('input', updateActivityUsdPreview);
    document.getElementById('actRate').addEventListener('input', updateActivityUsdPreview);
    document.getElementById('actManualRate').addEventListener('change', () => syncActivityCurrencyUi(false));
    document.getElementById('actMapsUrl').addEventListener('input', updateActivityMapsHint);
    // Al pegar (también con "Pegar" del celular) se separa el nombre del lugar del enlace
    document.getElementById('actMapsUrl').addEventListener('paste', () => {
      setTimeout(() => {
        splitPastedMapsText();
        updateActivityMapsHint();
      }, 0);
    });
    document.getElementById('btnPasteMapsUrl').addEventListener('click', pasteMapsUrl);
    document.getElementById('btnSearchMaps').addEventListener('click', searchInGoogleMaps);
    document.getElementById('actLocationLabel').addEventListener('input', updateActivityMapsHint);
    document.getElementById('actStatus').addEventListener('change', () => syncActivityCurrencyUi(false));

    document.getElementById('activityForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = document.getElementById('actId').value;
      const mode = document.getElementById('actMode').value;
      const category = document.getElementById('actCategory').value;
      const status = document.getElementById('actStatus').value;
      const title = document.getElementById('actTitle').value.trim();
      const date = document.getElementById('actDate').value;
      const time = document.getElementById('actTime').value;
      const currency = document.getElementById('actCurrency').value;
      const amount = Number(document.getElementById('actAmount').value || 0);
      const exchangeRate = currency === 'USD' ? 1 : Number(document.getElementById('actRate').value || 0);
      const manualChecked = document.getElementById('actManualRate').checked;
      let notes = document.getElementById('actNotes').value.trim();
      const isGlobal = document.getElementById('actIsGlobal').checked;
      const isPaid = status === STATUS.CONFIRMADO;
      // Ubicación opcional: solo enlaces http(s) de Google Maps
      splitPastedMapsText();
      const mapsInfo = Maps.parseMapsUrl(document.getElementById('actMapsUrl').value);
      if (!mapsInfo.empty && !mapsInfo.valid) {
        showToast(`Enlace de mapa: ${mapsInfo.error}`, 'danger');
        document.getElementById('actMapsUrl').focus();
        return;
      }
      const mapsUrl = mapsInfo.valid ? mapsInfo.url : '';
      // Si no se escribió el nombre del lugar, se toma el del enlace (cuando lo trae)
      const locationLabel = Maps.cleanLabel(document.getElementById('actLocationLabel').value) || (mapsInfo.valid ? mapsInfo.suggestedLabel : '');
      const setLocation = (target) => {
        if (mapsUrl) target.mapsUrl = mapsUrl;
        else delete target.mapsUrl;
        if (locationLabel) target.locationLabel = locationLabel;
        else delete target.locationLabel;
      };

      if (amount < 0 || !(exchangeRate > 0)) {
        showToast('Ingresá un monto y cotización válidos', 'danger');
        return;
      }
      const previous = id ? state.activities.find((a) => a.id === id) : null;
      if ((previous && guardClosedDay(previous.date)) || guardClosedDay(date)) return;

      const amountUsd = convertToUsd(amount, currency, exchangeRate);
      // La cotización solo se guarda en la tabla si se ingresó a mano (manual o la del pago)
      if (currency !== 'USD' && (manualChecked || isPaid) && document.getElementById('actSaveRate').checked) {
        upsertRate(date, currency, exchangeRate);
      }

      // Cotización manual (solo para lo no pagado): null = usa la vigente de 12 h
      let manualRate = null;
      if (currency !== 'USD') {
        if (!isPaid) manualRate = manualChecked ? exchangeRate : null;
        else if (previous && previous.currency === currency && Fx.isValidRate(previous.manualRate)) manualRate = previous.manualRate;
      }

      // Pago congelado: se conserva si no cambió nada del pago; si cambió, se vuelve a congelar
      const lockFor = (target) => {
        if (!isPaid && status !== STATUS.SUSPENDIDO) return null; // A pagar / Estimado: sin congelar
        const prevLocked = previous && Fx.hasPaymentLock(previous);
        const unchanged = prevLocked && mode !== 'replace' && previous.currency === target.currency && Number(previous.amount) === Number(target.amount) &&
          (target.currency === 'USD' || Math.abs(Number(previous.fxAtPaymentUsd) - exchangeRate) < 1e-9);
        if (unchanged) {
          const kept = {};
          Fx.LOCK_FIELDS.forEach((k) => {
            kept[k] = previous[k];
          });
          return kept;
        }
        if (!isPaid) return null;
        const ars = Fx.resolveCurrentRate('ARS', fxContext());
        return Fx.buildPaymentLock(target, {
          ratePerUsd: exchangeRate,
          arsPerUsd: target.currency === 'ARS' ? exchangeRate : ars.source === 'fallback' ? null : ars.rate,
          paidAt: (mode !== 'replace' && previous && previous.paidAt) || new Date().toISOString()
        });
      };

      if (!id) {
        const created = {
          id: uid('act'),
          date,
          time,
          category,
          title,
          currency,
          amount,
          manualRate,
          exchangeRate,
          amountUsd,
          status,
          notes,
          isGlobal
        };
        setPaymentLock(created, lockFor(created));
        setLocation(created);
        state.activities.push(created);
        showToast('Actividad / reserva guardada', 'success');
      } else {
        const act = state.activities.find((a) => a.id === id);
        if (act) {
          if (mode === 'replace') {
            const diff = round2(act.amountUsd - amountUsd);
            const tag = diff > 0
              ? `Tarifa reemplazada: antes ${fmtUsd(act.amountUsd)}, ahorro ${fmtUsd(diff)}`
              : `Tarifa reemplazada: antes ${fmtUsd(act.amountUsd)}`;
            notes = notes ? `${notes} · ${tag}` : tag;
          }
          if (status === STATUS.SUSPENDIDO && act.status !== STATUS.SUSPENDIDO) act.statusBeforeSuspend = act.status;
          if (status !== STATUS.SUSPENDIDO) delete act.statusBeforeSuspend;
          act.category = category;
          act.status = status;
          act.isGlobal = isGlobal;
          act.title = title;
          act.date = date;
          act.time = time;
          act.currency = currency;
          act.amount = amount;
          act.manualRate = manualRate;
          act.exchangeRate = exchangeRate;
          act.amountUsd = amountUsd;
          act.notes = notes;
          setPaymentLock(act, lockFor(act));
          setLocation(act);
          showToast(mode === 'replace' ? 'Tarifa reemplazada correctamente' : 'Actividad actualizada', 'success');
        }
      }

      saveState();
      closeModal('activityModal');
      renderAll();
      if (!document.getElementById('dayModal').classList.contains('hidden')) {
        const currentDayDate = document.getElementById('dayEditDate').value;
        if (currentDayDate) renderDayModalActivities(currentDayDate);
      }
    });

    // Listeners Confirmar Pago Real
    document.getElementById('confCurrency').addEventListener('change', () => syncConfirmCurrencyUi(true));
    document.getElementById('confDate').addEventListener('change', () => syncConfirmCurrencyUi(true));
    document.getElementById('confAmount').addEventListener('input', () => syncConfirmCurrencyUi(false));
    document.getElementById('confRate').addEventListener('input', () => syncConfirmCurrencyUi(false));
    document.getElementById('confArsRate').addEventListener('input', () => syncConfirmCurrencyUi(false));

    document.getElementById('confirmActivityForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const actId = document.getElementById('confActId').value;
      const act = state.activities.find((a) => a.id === actId);
      if (!act) return;
      if (guardClosedDay(act.date) || guardClosedDay(document.getElementById('confDate').value)) return;

      const date = document.getElementById('confDate').value;
      const time = document.getElementById('confTime').value;
      const currency = document.getElementById('confCurrency').value;
      const amount = Number(document.getElementById('confAmount').value);
      const exchangeRate = currency === 'USD' ? 1 : Number(document.getElementById('confRate').value);
      const amountUsd = convertToUsd(amount, currency, exchangeRate);
      let notes = document.getElementById('confNotes').value.trim();

      if (!(amount > 0) || !(exchangeRate > 0)) {
        showToast('Ingresá un monto y cotización válidos', 'danger');
        return;
      }

      if (currency !== 'USD' && document.getElementById('confSaveRate').checked) {
        upsertRate(date, currency, exchangeRate);
      }

      const prevOrig = fmtOrig(act.amount, act.currency);
      const prevUsd = act.amountUsd;
      if (Math.abs(prevUsd - amountUsd) > 0.01 || act.currency !== currency) {
        const diffTag = `Pago confirmado (previo ${prevOrig} / ${fmtUsd(prevUsd)})`;
        notes = notes ? `${notes} · ${diffTag}` : diffTag;
      }

      if (act.currency !== currency || currency === 'USD') act.manualRate = null;
      act.date = date;
      act.time = time;
      act.currency = currency;
      act.amount = amount;
      act.exchangeRate = exchangeRate;
      act.amountUsd = amountUsd;
      act.status = STATUS.CONFIRMADO;
      delete act.statusBeforeSuspend;
      act.notes = notes;
      // Congelar el pago: cotización del pago y equivalente en ARS del momento
      const arsInput = Number(document.getElementById('confArsRate').value || 0);
      setPaymentLock(act, Fx.buildPaymentLock(act, {
        ratePerUsd: exchangeRate,
        arsPerUsd: currency === 'ARS' ? exchangeRate : arsInput > 0 ? arsInput : null,
        paidAt: new Date().toISOString()
      }));

      saveState();
      closeModal('confirmActivityModal');
      renderAll();
      if (!document.getElementById('dayModal').classList.contains('hidden')) {
        const currentDayDate = document.getElementById('dayEditDate').value;
        if (currentDayDate) renderDayModalActivities(currentDayDate);
      }
      showToast(
        `Pago confirmado y congelado: ${fmtUsd(act.amountUsd)}${act.amountArs != null && currency !== 'ARS' ? ` · ${fmtArs(act.amountArs)}` : ''}`,
        'success'
      );
    });

    // Modal Cotización del día
    document.getElementById('rateCurrency').addEventListener('change', updateRateModalHints);
    document.getElementById('rateValue').addEventListener('input', updateRateModalHints);

    document.getElementById('rateForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('rateEditKey').value;
      const date = document.getElementById('rateDate').value;
      const currency = document.getElementById('rateCurrency').value;
      const ratePerUsd = Number(document.getElementById('rateValue').value);
      const recalc = document.getElementById('rateRecalculate').checked;

      if (!(ratePerUsd > 0)) {
        showToast('La cotización debe ser mayor a 0', 'danger');
        return;
      }

      if (editId) {
        const existing = state.exchangeRates.find((r) => r.id === editId);
        if (existing) {
          existing.date = date;
          existing.currency = currency;
          existing.ratePerUsd = ratePerUsd;
        }
      } else {
        upsertRate(date, currency, ratePerUsd);
      }

      let lockedSkipped = 0;
      if (recalc) {
        state.activities.forEach((act) => {
          if (act.date === date && act.currency === currency) {
            // Lo pagado queda congelado con la cotización del pago
            if (Fx.hasPaymentLock(act)) {
              lockedSkipped += 1;
              return;
            }
            act.manualRate = ratePerUsd;
          }
        });
      }

      saveState();
      closeModal('rateModal');
      renderAll();
      showToast(lockedSkipped ? `Cotización guardada (${lockedSkipped} pagada(s) no se tocaron: están congeladas)` : 'Cotización guardada', 'success');
    });

    // Modal Día
    document.getElementById('dayForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const dateIso = document.getElementById('dayEditDate').value;
      const day = state.days.find((d) => d.date === dateIso);
      if (!day) return;
      day.city = document.getElementById('dayCity').value.trim();
      day.notes = document.getElementById('dayNotesInput').value.trim();

      saveState();
      closeModal('dayModal');
      renderAll();
      showToast(`Día ${day.dayNumber} actualizado`, 'success');
    });

    // Guardar presupuesto por categoría
    document.getElementById('categoryBudgetsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      if (!state.categoryBudgets) state.categoryBudgets = {};
      document.querySelectorAll('input[data-cat-budget]').forEach((inp) => {
        const catId = inp.dataset.catBudget;
        state.categoryBudgets[catId] = round2(Math.max(0, Number(inp.value || 0)));
      });
      saveState();
      renderAll();
      showToast('Presupuesto por categoría guardado', 'success');
    });

    // Configuración del viaje y sincronización de cantidad de días
    document.getElementById('cfgBudgetMode').addEventListener('change', () => updateConfigBudgetLabel());
    // Al cambiar de moneda, el monto escrito se convierte con la cotización vigente
    document.getElementById('cfgBudgetCurrency').addEventListener('change', (e) => {
      const select = e.target;
      const input = document.getElementById('cfgBudgetValue');
      const value = Number(input.value);
      if (input.value !== '' && Number.isFinite(value) && select.dataset.prev && select.dataset.prev !== select.value) {
        input.value = convertBudgetValue(value, select.dataset.prev, select.value);
      }
      select.dataset.prev = select.value;
      updateConfigBudgetLabel(true);
    });

    document.getElementById('cfgDayCount').addEventListener('input', () => {
      const start = document.getElementById('cfgStartDate').value;
      const count = parseInt(document.getElementById('cfgDayCount').value, 10);
      if (start && count >= 1 && count <= 365) {
        document.getElementById('cfgEndDate').value = addDaysIso(start, count - 1);
      }
    });

    document.getElementById('cfgStartDate').addEventListener('change', () => {
      const start = document.getElementById('cfgStartDate').value;
      const count = Math.max(1, Math.min(365, parseInt(document.getElementById('cfgDayCount').value, 10) || state.days.length || 1));
      if (start) {
        document.getElementById('cfgEndDate').value = addDaysIso(start, count - 1);
      }
    });

    document.getElementById('cfgEndDate').addEventListener('change', () => {
      const start = document.getElementById('cfgStartDate').value;
      const end = document.getElementById('cfgEndDate').value;
      if (start && end && end >= start) {
        document.getElementById('cfgDayCount').value = Math.min(365, diffDaysInclusive(start, end));
      }
    });

    function commitTripRangeChange(params) {
      const { tripName, startDate, endDate, budgetMode, budgetValue, shouldOverwriteDays, removeOutOfRange } = params;
      const budgetCurrency = Fx.normalizeCurrency(params.budgetCurrency || state.globalBudgetCurrency);
      const existingMap = {};
      state.days.forEach((d) => {
        existingMap[d.date] = shouldOverwriteDays ? { city: d.city, notes: d.notes, isClosed: d.isClosed } : d;
      });

      const tempDays = buildDaysRange(startDate, endDate, 0, null);
      const numDays = Math.max(1, tempDays.length);
      // Monto global (en su moneda): en modo total es el valor ingresado; en modo diario, diario × días
      setGlobalBudget(state, budgetMode === 'total' ? round2(budgetValue) : round2(budgetValue * numDays), budgetCurrency);
      const dailyBase = round2(state.globalBudgetUsd / numDays);

      state.tripName = tripName;
      state.startDate = startDate;
      state.endDate = endDate;
      state.budgetMode = budgetMode;
      state.defaultDailyBudgetUsd = dailyBase;
      state.days = buildDaysRange(startDate, endDate, dailyBase, existingMap);

      if (shouldOverwriteDays && budgetMode === 'total' && state.days.length > 0) {
        const sumSoFar = round2(dailyBase * (state.days.length - 1));
        state.days[state.days.length - 1].dailyBudgetUsd = round2(Math.max(0, state.globalBudgetUsd - sumSoFar));
      }

      if (removeOutOfRange) {
        const validDates = new Set(state.days.map((d) => d.date));
        state.activities = state.activities.filter((act) => validDates.has(act.date));
      }

      document.getElementById('cfgResetDailyBudgets').checked = false;
      currentWeekIndex = 0;
      saveState();
      renderAll();
      showToast(`Itinerario actualizado (${state.days.length} días)`, 'success');
    }

    document.getElementById('btnAddDay').addEventListener('click', () => {
      if (state.days.length >= 365) {
        showToast('Máximo de 365 días alcanzado', 'warning');
        return;
      }
      const nextEnd = addDaysIso(state.endDate, 1);
      commitTripRangeChange({
        tripName: state.tripName,
        startDate: state.startDate,
        endDate: nextEnd,
        budgetMode: state.budgetMode,
        budgetValue: globalBudgetFormValue(state.budgetMode),
        shouldOverwriteDays: false,
        removeOutOfRange: false
      });
    });

    document.getElementById('btnRemoveDay').addEventListener('click', () => {
      if (state.days.length <= 1) {
        showToast('El viaje debe tener al menos 1 día', 'warning');
        return;
      }
      const removedDate = state.endDate;
      const nextEnd = addDaysIso(state.endDate, -1);
      const orphanAct = state.activities.filter((a) => a.date === removedDate).length;
      const dailyValue = globalBudgetFormValue('daily');

      const apply = (removeOrphans) =>
        commitTripRangeChange({
          tripName: state.tripName,
          startDate: state.startDate,
          endDate: nextEnd,
          budgetMode: state.budgetMode,
          budgetValue: state.budgetMode === 'total' ? globalBudgetFormValue('total') : dailyValue,
          shouldOverwriteDays: false,
          removeOutOfRange: removeOrphans
        });

      if (orphanAct > 0) {
        askConfirm(
          'Quitar último día del itinerario',
          `El día ${removedDate} tiene ${orphanAct} actividad(es) o reserva(s). ¿Querés quitar ese día y eliminar sus registros asociados?`,
          () => apply(true)
        );
      } else {
        apply(false);
      }
    });

    document.getElementById('tripConfigForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const tripName = document.getElementById('cfgTripName').value.trim() || 'Mi Viaje';
      const startDate = document.getElementById('cfgStartDate').value;
      const dayCount = parseInt(document.getElementById('cfgDayCount').value, 10);
      let endDate = document.getElementById('cfgEndDate').value;
      const budgetMode = document.getElementById('cfgBudgetMode').value;
      const budgetValue = Number(document.getElementById('cfgBudgetValue').value || 0);
      const budgetCurrency = Fx.normalizeCurrency(document.getElementById('cfgBudgetCurrency').value);
      const resetAllDays = document.getElementById('cfgResetDailyBudgets').checked;

      if (startDate && dayCount >= 1 && dayCount <= 365) {
        const expectedEnd = addDaysIso(startDate, dayCount - 1);
        if (!endDate || diffDaysInclusive(startDate, endDate) !== dayCount) {
          endDate = expectedEnd;
        }
      }

      if (!startDate || !endDate || endDate < startDate) {
        showToast('La fecha de fin debe ser igual o posterior al inicio', 'danger');
        return;
      }

      const prevBudgetVal = globalBudgetFormValue(state.budgetMode);
      const budgetChanged =
        Math.abs(budgetValue - prevBudgetVal) > 0.01 || budgetMode !== state.budgetMode || budgetCurrency !== (state.globalBudgetCurrency || 'USD');
      const shouldOverwriteDays = resetAllDays || budgetChanged;

      const outAct = state.activities.filter((x) => x.date < startDate || x.date > endDate).length;

      const payload = {
        tripName,
        startDate,
        endDate,
        budgetMode,
        budgetValue,
        budgetCurrency,
        shouldOverwriteDays,
        removeOutOfRange: false
      };

      if (outAct > 0) {
        askConfirm(
          'Registros fuera del nuevo rango de fechas',
          `Al cambiar la cantidad de días (${startDate} al ${endDate}), quedan ${outAct} actividad(es) o reserva(s) fuera del rango. ¿Querés eliminarlas junto con los días quitados?`,
          () => commitTripRangeChange({ ...payload, removeOutOfRange: true })
        );
      } else {
        commitTripRangeChange(payload);
      }
    });

    // Cierre y PDF
    document.getElementById('btnToggleTripClosed').addEventListener('click', () => {
      state.isClosed = !state.isClosed;
      state.closedAt = state.isClosed ? new Date().toISOString() : null;
      saveState();
      renderAll();
      showToast(state.isClosed ? 'Viaje marcado como cerrado' : 'Viaje reabierto', 'success');
    });

    document.getElementById('btnDownloadPdf').addEventListener('click', () => {
      const m = computeMetrics();
      const fileName = window.ViajePdf.generateTripPdf(state, m);
      showToast(`PDF descargado: ${fileName}`, 'success');
    });

    document.getElementById('btnPrintPdf').addEventListener('click', () => {
      renderClosurePreview(computeMetrics());
      window.print();
    });
  }

  // ---------- INIT ----------
  bindEvents();
  renderAll();
  renderCloudBadge();
  startAutoSync();
  // Cotizaciones: se consultan al abrir solo si la caché tiene más de 12 h (o falta)
  refreshFx({ force: false });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshFx({ force: false });
  });
  window.addEventListener('online', () => refreshFx({ force: false }));

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
