// Tests de la ubicación opcional con Google Maps. Correr con:  node tests/maps.test.js
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { parseMapsUrl, sanitizeMapsUrl, cleanLabel, extractMapsLink, searchUrlFor } = require(path.join(__dirname, '..', 'maps.js'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err });
  }
}

const embedQuery = (r) => (r.embedUrl ? new URL(r.embedUrl).searchParams.get('q') : null);

test('lugar con punto exacto: usa las coordenadas del pin', () => {
  const r = parseMapsUrl(
    'https://www.google.com/maps/place/Obelisco+de+Buenos+Aires/@-34.6037345,-58.3841529,17z/data=!3m1!4b1!4m6!3m5!1s0x95bccacf9f4b4b4b:0x1!8m2!3d-34.6037389!4d-58.3815704!16zL20vMDJxbmhq'
  );
  assert.equal(r.valid, true);
  assert.equal(r.kind, 'place');
  assert.equal(embedQuery(r), '-34.6037389,-58.3815704');
  assert.equal(r.suggestedLabel, 'Obelisco de Buenos Aires');
  assert.equal(r.approximate, false);
  const embed = new URL(r.embedUrl);
  assert.equal(embed.origin, 'https://www.google.com');
  assert.equal(embed.pathname, '/maps');
  assert.equal(embed.searchParams.get('output'), 'embed');
});

test('lugar sin coordenadas: usa el nombre', () => {
  const r = parseMapsUrl('https://www.google.com.ar/maps/place/Puerto+Madryn,+Chubut');
  assert.equal(r.valid, true);
  assert.equal(embedQuery(r), 'Puerto Madryn, Chubut');
});

test('coordenadas sueltas (@lat,lng,zoom)', () => {
  const r = parseMapsUrl('https://www.google.com/maps/@-42.7692,-65.0385,14z');
  assert.equal(r.kind, 'coords');
  assert.equal(embedQuery(r), '-42.7692,-65.0385');
  assert.equal(new URL(r.embedUrl).searchParams.get('z'), '14');
});

test('búsquedas: /maps/search, ?q= y ?api=1&query=', () => {
  assert.equal(embedQuery(parseMapsUrl('https://www.google.com/maps/search/Ecocentro+Puerto+Madryn/@-42.78,-65.0,13z')), 'Ecocentro Puerto Madryn');
  assert.equal(embedQuery(parseMapsUrl('https://maps.google.com/?q=Torre+Eiffel')), 'Torre Eiffel');
  assert.equal(embedQuery(parseMapsUrl('https://www.google.com/maps/search/?api=1&query=Louvre%20Museum')), 'Louvre Museum');
  assert.equal(embedQuery(parseMapsUrl('https://www.google.com/maps?q=51.5007,-0.1246')), '51.5007,-0.1246');
});

test('mapa ya embebido: se reconstruye la misma URL de embed', () => {
  const r = parseMapsUrl('https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3000');
  assert.equal(r.kind, 'embed');
  assert.equal(r.embedUrl, 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3000');
});

test('enlace corto: válido, sin vista previa salvo que haya un nombre (vista aproximada)', () => {
  const plain = parseMapsUrl('https://maps.app.goo.gl/AbC123xyz');
  assert.equal(plain.valid, true);
  assert.equal(plain.kind, 'short');
  assert.equal(plain.embedUrl, null);
  const withLabel = parseMapsUrl('https://maps.app.goo.gl/AbC123xyz', '  Hotel   Península Valdés ');
  assert.equal(withLabel.approximate, true);
  assert.equal(embedQuery(withLabel), 'Hotel Península Valdés');
  assert.equal(parseMapsUrl('https://goo.gl/maps/xyz987').kind, 'short');
});

test('recorridos (/maps/dir): sin vista previa directa', () => {
  const r = parseMapsUrl('https://www.google.com/maps/dir/Trelew/Puerto+Madryn');
  assert.equal(r.valid, true);
  assert.equal(r.kind, 'directions');
  assert.equal(r.embedUrl, null);
});

test('http se guarda como https', () => {
  const r = parseMapsUrl('http://www.google.com/maps/place/Trelew');
  assert.equal(r.valid, true);
  assert.ok(r.url.startsWith('https://www.google.com/maps/place/Trelew'));
});

test('rechaza lo que no es http(s) de Google Maps', () => {
  [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://www.google.com/maps/place/x',
    'https://www.google.com/search?q=hotel',
    'https://evil.com/maps/place/x',
    'https://www.google.com.evil.com/maps/place/x',
    'https://google.com@evil.com/maps',
    'https://user:pass@www.google.com/maps/place/x',
    'https://maps.app.goo.gl/',
    'https://goo.gl/abc',
    'https://www.google.com:8080/maps/place/x',
    'no es un enlace',
    'https://www.google.com/mapsx/place/x'
  ].forEach((bad) => {
    const r = parseMapsUrl(bad);
    assert.equal(r.valid, false, `debería rechazar: ${bad}`);
    assert.ok(r.error, `con mensaje: ${bad}`);
    assert.equal(sanitizeMapsUrl(bad), '');
  });
  assert.equal(parseMapsUrl('   ').empty, true);
});

test('el iframe nunca usa el texto pegado: las comillas y etiquetas quedan codificadas', () => {
  const r = parseMapsUrl('https://www.google.com/maps/search/"><script>alert(1)</script>');
  assert.equal(r.valid, true);
  assert.ok(!/[<>"]/.test(r.embedUrl), r.embedUrl);
  assert.ok(r.embedUrl.startsWith('https://www.google.com/maps?q='));
});

test('cleanLabel: recorta espacios, caracteres de control y largo', () => {
  assert.equal(cleanLabel('  a\n\tb  '), 'a b');
  assert.equal(cleanLabel('x'.repeat(500)).length, 120);
  assert.equal(cleanLabel(null), '');
});

test('texto copiado de "Compartir": separa el nombre del lugar y el enlace', () => {
  assert.deepEqual(extractMapsLink('Ecocentro Puerto Madryn\nhttps://maps.app.goo.gl/AbC123xyz'), {
    url: 'https://maps.app.goo.gl/AbC123xyz',
    label: 'Ecocentro Puerto Madryn'
  });
  assert.deepEqual(extractMapsLink('  https://maps.app.goo.gl/AbC123xyz  '), { url: 'https://maps.app.goo.gl/AbC123xyz', label: '' });
  assert.deepEqual(extractMapsLink('Mirá este lugar (https://www.google.com/maps/place/Trelew).'), {
    url: 'https://www.google.com/maps/place/Trelew',
    label: 'Mirá este lugar'
  });
  assert.deepEqual(extractMapsLink('sin enlace'), { url: 'sin enlace', label: '' });
});

test('búsqueda para encontrar el lugar en Google Maps', () => {
  assert.equal(searchUrlFor('Ecocentro, Puerto Madryn'), 'https://www.google.com/maps/search/?api=1&query=Ecocentro%2C%20Puerto%20Madryn');
  assert.equal(searchUrlFor('   '), 'https://www.google.com/maps');
});

const failed = results.filter((r) => !r.ok);
results.forEach((r) => console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err.message}`}`));
console.log(`\n${results.length - failed.length}/${results.length} tests OK`);
process.exit(failed.length ? 1 : 0);
