'use strict';

const path = require('node:path');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new HttpError(status, message);
}

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeRel(input, { allowEmpty = false } = {}) {
  const raw = String(input == null ? '' : input);
  if (raw.includes('\0')) fail(400, 'ruta inválida');
  if (raw.includes('\\')) fail(400, 'usa / como separador de carpetas');
  if (raw.startsWith('/')) fail(400, 'la ruta debe ser relativa');
  const parts = raw.split('/').filter((part) => part !== '');
  if (!parts.length) {
    if (allowEmpty) return '';
    fail(400, 'ruta vacía');
  }
  for (const part of parts) {
    if (part === '.' || part === '..') fail(400, 'ruta inválida');
    if (/[\u0000-\u001f\u007f]/.test(part)) fail(400, 'ruta inválida');
    if (Buffer.byteLength(part) > 240) fail(400, 'nombre de archivo demasiado largo');
  }
  return parts.join('/');
}

function resolveInside(root, rel, opts) {
  const normalized = normalizeRel(rel, opts);
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, normalized);
  if (!isInside(rootAbs, abs)) fail(400, 'ruta fuera de la carpeta permitida');
  return { rel: normalized, abs };
}

function validateOutputRel(input) {
  const rel = normalizeRel(input);
  if (!rel.toLowerCase().endsWith('.mkv')) {
    fail(400, 'la salida debe terminar en .mkv');
  }
  return rel;
}

const CRF_MIN = 15;
const CRF_MAX = 25;

function normalizeCrf(value) {
  if (value === '' || value == null) fail(400, 'CRF obligatorio');
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) fail(400, 'el CRF debe ser un número entero');
  if (num < CRF_MIN || num > CRF_MAX) fail(400, `el CRF debe estar entre ${CRF_MIN} y ${CRF_MAX}`);
  return num;
}

function normalizeDenoise(value) {
  const val = String(value || '').toLowerCase();
  if (!['off', 'light', 'medium', 'strong'].includes(val)) {
    fail(400, 'denoise inválido (off, light, medium o strong)');
  }
  return val;
}

function formatCrf(crf) {
  return String(Number(crf));
}

function defaultOutputName(inputRel, crf, denoise) {
  const base = path.posix.basename(String(inputRel || 'archivo'));
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.CRF${formatCrf(crf)}.${denoise}.mkv`;
}

function safeUniqueOutputName(outputRel, existsSet) {
  const norm = String(outputRel);
  if (!existsSet.has(norm)) return norm;
  const dir = path.posix.dirname(norm);
  const base = path.posix.basename(norm);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 2; i < 1000; i++) {
    const candidate = (dir === '.' ? '' : `${dir}/`) + `${stem} (${i})${ext}`;
    if (!existsSet.has(candidate)) return candidate;
  }
  return norm;
}

const VIDEO_EXT = new Set([
  '.mkv', '.mp4', '.m4v', '.mov', '.avi', '.ts', '.m2ts', '.mts', '.wmv',
  '.webm', '.mpg', '.mpeg', '.flv', '.vob', '.ogv', '.divx', '.3gp',
]);

function isVideoFile(name) {
  return VIDEO_EXT.has(path.extname(String(name)).toLowerCase());
}

module.exports = {
  HttpError,
  fail,
  isInside,
  normalizeRel,
  resolveInside,
  validateOutputRel,
  normalizeCrf,
  normalizeDenoise,
  formatCrf,
  defaultOutputName,
  safeUniqueOutputName,
  isVideoFile,
  CRF_MIN,
  CRF_MAX,
};
