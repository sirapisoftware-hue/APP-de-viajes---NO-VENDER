/*
 * ViajeMaps · Ubicación opcional de una actividad con un enlace de Google Maps.
 *
 * Sin login, backend ni claves de API: solo valida el enlace que pega el usuario y, cuando se puede,
 * arma una URL de vista previa embebible (https://www.google.com/maps?q=...&output=embed).
 * La URL del iframe se reconstruye siempre desde cero con los datos extraídos (nunca se usa el texto
 * pegado tal cual), y el enlace para abrir en pestaña nueva solo se acepta si es http(s) de Google Maps.
 * Funciones puras. Se prueba con Node:  node tests/maps.test.js
 *
 * Enlaces aceptados:
 *  - google.<dominio>/maps/... y www.google.<dominio>/maps/...  (por ejemplo google.com, google.com.ar)
 *  - maps.google.<dominio>/...
 *  - maps.app.goo.gl/...  y  goo.gl/maps/...  (enlaces cortos de "Compartir")
 *
 * Vista previa:
 *  - /maps/place/<nombre>/...!3d<lat>!4d<lng>  → el punto exacto (o el nombre si no hay coordenadas)
 *  - /maps/@<lat>,<lng>,<zoom>z               → esas coordenadas
 *  - /maps/search/<texto>, ?q=, ?query=        → esa búsqueda
 *  - /maps/embed?pb=...                        → el mismo mapa embebido
 *  - Enlaces cortos y recorridos (/maps/dir/) no se pueden convertir sin consultar a Google:
 *    si hay un nombre de ubicación, se muestra una vista APROXIMADA buscando ese texto; si no,
 *    solo se ofrece abrir el enlace en una pestaña nueva.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ViajeMaps = api;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const MAX_URL_LENGTH = 2000;
  const MAX_LABEL_LENGTH = 120;
  const EMBED_BASE = 'https://www.google.com/maps';

  const GOOGLE_HOST = /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/;
  const MAPS_GOOGLE_HOST = /^maps\.google\.[a-z]{2,3}(\.[a-z]{2})?$/;

  function cleanLabel(label) {
    return String(label == null ? '' : label)
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_LABEL_LENGTH);
  }

  function safeDecode(segment) {
    try {
      return decodeURIComponent(String(segment).replace(/\+/g, ' '));
    } catch (e) {
      return String(segment).replace(/\+/g, ' ');
    }
  }

  function isLat(n) {
    return Number.isFinite(n) && n >= -90 && n <= 90;
  }

  function isLng(n) {
    return Number.isFinite(n) && n >= -180 && n <= 180;
  }

  function coordsText(lat, lng) {
    return `${Number(lat)},${Number(lng)}`;
  }

  function embedForQuery(query, zoom) {
    const z = Number.isFinite(zoom) && zoom >= 1 && zoom <= 21 ? `&z=${Math.round(zoom)}` : '';
    return `${EMBED_BASE}?q=${encodeURIComponent(query)}${z}&output=embed`;
  }

  // Clasifica el host: 'google' (google.<dominio>), 'maps' (maps.google.<dominio>), 'short' o null
  function hostKind(url) {
    const host = url.hostname.toLowerCase();
    const path = url.pathname || '/';
    if (MAPS_GOOGLE_HOST.test(host)) return 'maps';
    if (GOOGLE_HOST.test(host) && (path === '/maps' || path.indexOf('/maps/') === 0)) return 'google';
    if (host === 'maps.app.goo.gl' && path.length > 1) return 'short';
    if (host === 'goo.gl' && path.indexOf('/maps/') === 0 && path.length > '/maps/'.length) return 'short';
    return null;
  }

  // Busca coordenadas y búsqueda dentro de un enlace largo de Google Maps
  function extractTarget(url) {
    const path = url.pathname || '';
    const params = url.searchParams;

    // Mapa ya embebido
    if (/^\/maps\/embed\/?$/.test(path) && params.get('pb')) {
      return { kind: 'embed', embedUrl: `${EMBED_BASE}/embed?pb=${encodeURIComponent(params.get('pb'))}`, query: '' };
    }

    // Recorridos: necesitan la API con clave para embeberse
    if (/^\/maps\/dir(\/|$)/.test(path) || params.get('saddr') || params.get('daddr')) {
      return { kind: 'directions', embedUrl: null, query: '' };
    }

    // Punto exacto del lugar: ...!3d<lat>!4d<lng>
    const pin = path.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
    // Centro del mapa: /@<lat>,<lng>,<zoom>z
    const at = path.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?)z)?/);
    const zoom = at && at[3] ? Number(at[3]) : 15;

    const placeMatch = path.match(/^\/maps\/place\/([^/@]+)/);
    const placeName = placeMatch ? cleanLabel(safeDecode(placeMatch[1])) : '';
    if (placeMatch) {
      if (pin && isLat(Number(pin[1])) && isLng(Number(pin[2]))) {
        return { kind: 'place', embedUrl: embedForQuery(coordsText(pin[1], pin[2]), zoom), query: placeName || coordsText(pin[1], pin[2]), name: placeName };
      }
      if (placeName) return { kind: 'place', embedUrl: embedForQuery(placeName, zoom), query: placeName, name: placeName };
    }

    const searchMatch = path.match(/^\/maps\/search\/([^/@]+)/);
    if (searchMatch) {
      const text = cleanLabel(safeDecode(searchMatch[1]));
      if (text) return { kind: 'query', embedUrl: embedForQuery(text, zoom), query: text, name: /^-?\d/.test(text) ? '' : text };
    }

    const q = cleanLabel(params.get('q') || params.get('query') || '');
    if (q) {
      const z = params.get('z') ? Number(params.get('z')) : undefined;
      return { kind: 'query', embedUrl: embedForQuery(q, z), query: q, name: /^-?\d/.test(q) ? '' : q };
    }

    const ll = (params.get('ll') || '').split(',');
    if (ll.length === 2 && isLat(Number(ll[0])) && isLng(Number(ll[1]))) {
      return { kind: 'coords', embedUrl: embedForQuery(coordsText(ll[0], ll[1]), Number(params.get('z')) || 15), query: coordsText(ll[0], ll[1]) };
    }

    if (at && isLat(Number(at[1])) && isLng(Number(at[2]))) {
      return { kind: 'coords', embedUrl: embedForQuery(coordsText(at[1], at[2]), zoom), query: coordsText(at[1], at[2]) };
    }

    return { kind: 'other', embedUrl: null, query: '' };
  }

  /**
   * Valida un enlace de Google Maps y arma su vista previa.
   * @param {string} raw  Enlace pegado por el usuario.
   * @param {string} [label]  Nombre de la ubicación (locationLabel), para la vista aproximada.
   * @returns {{valid:boolean, empty?:boolean, error?:string, url?:string, kind?:string,
   *            embedUrl?:string|null, approximate?:boolean, suggestedLabel?:string}}
   */
  function parseMapsUrl(raw, label) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return { valid: false, empty: true };
    if (text.length > MAX_URL_LENGTH) return { valid: false, error: 'El enlace es demasiado largo' };

    let url;
    try {
      url = new URL(text);
    } catch (e) {
      return { valid: false, error: 'No es un enlace válido (tiene que empezar con https://)' };
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { valid: false, error: 'Solo se aceptan enlaces http o https' };
    }
    if (url.username || url.password || (url.port && url.port !== '443' && url.port !== '80')) {
      return { valid: false, error: 'El enlace no es de Google Maps' };
    }
    const host = hostKind(url);
    if (!host) return { valid: false, error: 'El enlace no es de Google Maps' };

    // Se guarda y se abre siempre por https, sin puerto
    url.protocol = 'https:';
    url.port = '';
    const normalized = url.toString();

    let target;
    if (host === 'short') {
      target = { kind: 'short', embedUrl: null, query: '' };
    } else if (host === 'maps') {
      // maps.google.<dominio> usa los mismos parámetros que google.<dominio>/maps
      const shifted = new URL(normalized);
      if (shifted.pathname.indexOf('/maps') !== 0) shifted.pathname = `/maps${shifted.pathname === '/' ? '' : shifted.pathname}`;
      target = extractTarget(shifted);
    } else {
      target = extractTarget(url);
    }

    const cleanName = cleanLabel(label);
    let embedUrl = target.embedUrl;
    let approximate = false;
    if (!embedUrl && cleanName) {
      embedUrl = embedForQuery(cleanName);
      approximate = true;
    }

    return {
      valid: true,
      url: normalized,
      kind: target.kind,
      embedUrl: embedUrl || null,
      approximate,
      suggestedLabel: target.name || ''
    };
  }

  /*
   * Lo que copia "Compartir" de Google Maps en el celular suele traer el nombre del lugar y el enlace
   * juntos (por ejemplo "Ecocentro\nhttps://maps.app.goo.gl/abc"). Separa el primer enlace http(s)
   * del texto que lo acompaña, que sirve como nombre del lugar.
   * @returns {{url:string, label:string}}
   */
  function extractMapsLink(text) {
    const raw = String(text == null ? '' : text).trim();
    const match = raw.match(/https?:\/\/[^\s<>"']+/i);
    if (!match) return { url: raw, label: '' };
    const url = match[0].replace(/[),.;]+$/, '');
    const rest = cleanLabel(
      raw
        .replace(match[0], ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/[()[\]]/g, ' ')
    ).replace(/^[\s\-–—:·,.;]+|[\s\-–—:·,.;]+$/g, '');
    return { url, label: rest };
  }

  // Búsqueda en Google Maps para encontrar el lugar y copiar su enlace (se abre en pestaña nueva)
  function searchUrlFor(text) {
    const q = cleanLabel(text);
    return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : 'https://www.google.com/maps';
  }

  // Para guardar: el enlace normalizado si es válido, o '' si está vacío o no es de Google Maps
  function sanitizeMapsUrl(raw) {
    const r = parseMapsUrl(raw);
    return r.valid ? r.url : '';
  }

  return {
    MAX_URL_LENGTH,
    MAX_LABEL_LENGTH,
    cleanLabel,
    extractMapsLink,
    searchUrlFor,
    parseMapsUrl,
    sanitizeMapsUrl
  };
});
