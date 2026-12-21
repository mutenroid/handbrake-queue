'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeRel, resolveInside, validateOutputRel, normalizeCrf, normalizeDenoise,
  defaultOutputName, safeUniqueOutputName, isVideoFile, isInside,
} = require('../lib/paths');

test('normalizeRel acepta rutas relativas y rechaza traversal/absolutas', () => {
  assert.equal(normalizeRel('carpeta/peli.mkv'), 'carpeta/peli.mkv');
  assert.equal(normalizeRel('carpeta//peli.mkv'), 'carpeta/peli.mkv');
  assert.throws(() => normalizeRel('../fuera.mkv'), /inválida/);
  assert.throws(() => normalizeRel('/etc/passwd'), /relativa/);
  assert.throws(() => normalizeRel('a/../../b'), /inválida/);
  assert.throws(() => normalizeRel('a\\b'), /separador/);
  assert.throws(() => normalizeRel('', {}), /vacía/);
  assert.equal(normalizeRel('', { allowEmpty: true }), '');
});

test('resolveInside nunca sale de la raíz', () => {
  const base = '/tmp/media';
  assert.equal(resolveInside(base, 'a/b.mkv').abs, '/tmp/media/a/b.mkv');
  assert.equal(isInside(base, '/tmp/media/a/../../etc/passwd'), false);
  assert.throws(() => resolveInside(base, '../etc/passwd'), /inválida/);
});

test('salida: extensión .mkv y nombre por defecto con denoise', () => {
  assert.equal(validateOutputRel('Pelicula.CRF20.light.mkv'), 'Pelicula.CRF20.light.mkv');
  assert.equal(validateOutputRel('Sub/Pelicula.mkv'), 'Sub/Pelicula.mkv');
  assert.throws(() => validateOutputRel('Pelicula.mp4'), /\.mkv/);
  assert.equal(defaultOutputName('carpeta/Mi Peli (2001).mkv', 20, 'light'), 'Mi Peli (2001).CRF20.light.mkv');
  assert.equal(defaultOutputName('Peli.2160p.mkv', 22, 'off'), 'Peli.2160p.CRF22.off.mkv');
});

test('CRF entero 15-25 y denoise válidos', () => {
  assert.equal(normalizeCrf('20'), 20);
  assert.equal(normalizeCrf(15), 15);
  assert.equal(normalizeCrf(25), 25);
  assert.throws(() => normalizeCrf(14), /entre 15 y 25/);
  assert.throws(() => normalizeCrf(26), /entre 15 y 25/);
  assert.throws(() => normalizeCrf(22.5), /entero/);
  assert.throws(() => normalizeCrf(20.55), /entero/);
  assert.throws(() => normalizeCrf('abc'), /entero/);
  for (const d of ['off', 'light', 'medium', 'strong']) assert.equal(normalizeDenoise(d), d);
  assert.equal(normalizeDenoise('OFF'), 'off');
  assert.throws(() => normalizeDenoise('hqdn3d'), /denoise inválido/);
});

test('safeUniqueOutputName evita colisiones', () => {
  const set = new Set(['Peli.mkv', 'Peli (2).mkv']);
  assert.equal(safeUniqueOutputName('Peli.mkv', set), 'Peli (3).mkv');
  assert.equal(safeUniqueOutputName('Otra.mkv', set), 'Otra.mkv');
  assert.equal(isVideoFile('Peli.MKV'), true);
  assert.equal(isVideoFile('Peli.srt'), false);
});
