'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_API = 'https://api.themoviedb.org/3';
const DEFAULT_IMAGE = 'https://image.tmdb.org/t/p/w342';
const TTL_MS = 90 * 24 * 3600 * 1000;
const NEGATIVE_TTL_MS = 7 * 24 * 3600 * 1000;
const CACHE_VERSION = 2;
const MIN_SCORE = 0.72;
const PREFIXES = ['_ENG_', '_FRA_', '_KOR_', '_SPA_', '_ITA_', '_GER_', '_JPN_'];

function norm(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanLabel(name) {
  let label = path.basename(String(name || ''));
  label = label.replace(/\.job_\w+\.part(\.mkv)?$/i, '').replace(/\.part(\.mkv)?$/i, '');
  label = label.replace(/\.(mkv|mp4|m4v|avi|mov|ts|m2ts|webm)$/i, '');
  label = label.replace(/^\.+/, '');
  for (const prefix of PREFIXES) {
    if (label.startsWith(prefix)) {
      label = label.slice(prefix.length);
      break;
    }
  }
  label = label.replace(/CRF\s?\d{1,2}/gi, ' ');
  label = label.replace(/^(DESCARTAR|DESINCRONIZADA)[\s._-]+/i, '');
  label = label.replace(/[._]+/g, ' ');
  label = label.replace(/\s+/g, ' ').trim();
  while (/\s+(M|ND|DC)$/i.test(label)) label = label.replace(/\s+(M|ND|DC)$/i, '').trim();
  return label;
}

function parseName(name) {
  const label = cleanLabel(name);
  const lower = label;
  const episode = lower.match(/\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i)
    || lower.match(/\b(\d{1,2})x(\d{1,3})\b/i)
    || lower.match(/\bTemporada\s+(\d{1,2}).*?(?:Cap(?:[ií]tulo)?\.?\s*)(\d{1,3})\b/i);
  const yearMatch = label.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  if (episode) {
    let series = label.slice(0, episode.index);
    series = series.replace(/[\[(].*?[\])]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[-–—:]+$/, '').trim();
    if (!series) series = label;
    return { kind: 'tv', title: series, year };
  }
  if (yearMatch) {
    let title = label.slice(0, yearMatch.index);
    title = title.replace(/[\[({\s._-]+$/g, '').replace(/^[\[({\s._-]+/g, '').replace(/\s+/g, ' ').trim();
    return { kind: 'movie', title, year };
  }
  return { kind: 'movie', title: label.replace(/^[\[({\s._-]+|[\])\s._-]+$/g, '').trim(), year: null };
}

function cacheKey(parsed) {
  return `v${CACHE_VERSION}:${parsed.kind}:${norm(parsed.title)}:${parsed.year || ''}`;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

function similarity(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const max = Math.max(na.length, nb.length);
  return Math.max(0, 1 - levenshtein(na, nb) / max);
}

function scoreCandidate(candidateTitle, candidateDate, title, year) {
  let result = similarity(candidateTitle, title);
  if (year && candidateDate) {
    const cYear = Number(String(candidateDate).slice(0, 4));
    const diff = Number.isFinite(cYear) ? Math.abs(cYear - Number(year)) : 9;
    if (diff === 0) result += 0.12;
    else if (diff === 1) result += 0.04;
    else result -= 0.25;
  }
  return result;
}

function safeNumberId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function createPosterService({
  dataDir,
  apiBase = process.env.TMDB_API_BASE || DEFAULT_API,
  imageBase = process.env.TMDB_IMAGE_BASE || DEFAULT_IMAGE,
  timeoutMs = Number(process.env.TMDB_TIMEOUT_MS || 12000),
  apiKey = process.env.TMDB_API_KEY || null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!dataDir) throw new Error('dataDir obligatorio para posters');
  const cacheFile = path.join(dataDir, 'posters.json');
  const posterDir = path.join(dataDir, 'posters');
  const secretsFile = path.join(dataDir, 'secrets.json');
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {};
  } catch { cache = {}; }
  let key = apiKey ? String(apiKey).trim() : null;
  let chain = Promise.resolve();
  function resetCycle() { /* mantenido por compatibilidad */ }

  function getKey() {
    if (key) return key;
    try {
      const doc = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
      key = String(doc.tmdbApiKey || '').trim() || null;
    } catch { key = null; }
    return key;
  }

  function saveCache() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${cacheFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8');
      fs.renameSync(tmp, cacheFile);
    } catch (err) {
      console.error('[handbrake-queue] no se pudo guardar posters.json:', err.message);
    }
  }

  async function requestJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function apiGet(endpoint, params) {
    const authKey = getKey();
    if (!authKey) return null;
    const url = new URL(`${apiBase.replace(/\/+$/, '')}${endpoint}`);
    url.searchParams.set('api_key', authKey);
    url.searchParams.set('language', 'es-ES');
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    return requestJson(url.toString());
  }

  async function search(parsed) {
    const { kind, title, year } = parsed;
    const endpoint = kind === 'tv' ? '/search/tv' : '/search/movie';
    const baseParams = { query: title };
    if (kind === 'movie' && year) baseParams.year = year;
    let data = await apiGet(endpoint, baseParams);
    let results = (data && Array.isArray(data.results)) ? data.results : [];
    if (!results.length && year) {
      data = await apiGet(endpoint, { query: title });
      results = (data && Array.isArray(data.results)) ? data.results : [];
    }
    let best = null;
    let bestScore = 0;
    for (const item of results.slice(0, 8)) {
      const date = item.release_date || item.first_air_date || '';
      const localized = item.title || item.name || '';
      const original = item.original_title || item.original_name || '';
      const sc = Math.max(
        scoreCandidate(localized, date, title, year),
        scoreCandidate(original, date, title, year),
      );
      if (sc > bestScore) { best = item; bestScore = sc; }
    }
    return bestScore >= MIN_SCORE ? best : null;
  }

  async function downloadPoster(posterPath, tmdbId) {
    if (!posterPath) return null;
    const dest = path.join(posterDir, `${tmdbId}.jpg`);
    try {
      const st = await fsp.stat(dest);
      if (st.size > 1024) return `/posters/${tmdbId}.jpg`;
    } catch { /* descargar */ }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${imageBase.replace(/\/+$/, '')}${posterPath.startsWith('/') ? '' : '/'}${posterPath}`;
      const res = await fetchImpl(url, { signal: controller.signal });
      if (!res.ok) return null;
      const blob = Buffer.from(await res.arrayBuffer());
      if (blob.length < 1024) return null;
      await fsp.mkdir(posterDir, { recursive: true });
      const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
      await fsp.writeFile(tmp, blob);
      await fsp.rename(tmp, dest);
      return `/posters/${tmdbId}.jpg`;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function cachedFor(parsed) {
    const keyName = cacheKey(parsed);
    const hit = cache[keyName];
    if (!hit) return null;
    const now = Date.now();
    if (hit.poster) return hit;
    if (Number(hit.checked || 0) + NEGATIVE_TTL_MS > now) return hit;
    return null;
  }

  async function lookupNow(filename) {
    const parsed = parseName(filename);
    const cacheName = cacheKey(parsed);
    const hit = cachedFor(parsed);
    if (hit) return hit;
    if (!parsed.title || !getKey()) return {};
    const item = await search(parsed);
    const now = Date.now();
    if (!item) {
      const miss = { checked: now };
      cache[cacheName] = miss;
      saveCache();
      return {};
    }
    const tmdbId = safeNumberId(item.id);
    if (!tmdbId) return {};
    const poster = await downloadPoster(item.poster_path, tmdbId);
    const entry = {
      poster,
      tmdbId,
      matched: item.title || item.name || null,
      year: (item.release_date || item.first_air_date || '').slice(0, 4) || null,
      kind: parsed.kind,
      checked: now,
    };
    cache[cacheName] = entry;
    saveCache();
    return entry;
  }

  function lookup(filename) {
    const parsed = parseName(filename);
    const hit = cachedFor(parsed);
    if (hit) return Promise.resolve(hit);
    const task = chain.then(() => lookupNow(filename)).catch((err) => {
      console.error('[handbrake-queue] error buscando carátula TMDB:', err.message);
      return {};
    });
    chain = task.then(() => undefined, () => undefined);
    return task;
  }

  function cached(filename) {
    return cachedFor(parseName(filename)) || {};
  }

  function fileFor(urlPath) {
    const name = path.basename(String(urlPath || ''));
    if (!/^\d+\.jpg$/.test(name)) return null;
    const file = path.join(posterDir, name);
    if (!file.startsWith(posterDir + path.sep)) return null;
    try {
      const st = fs.statSync(file);
      return st.isFile() ? { file, size: st.size, mtimeMs: st.mtimeMs } : null;
    } catch { return null; }
  }

  return { lookup, cached, fileFor, parseName, resetCycle, dataDir, posterDir, cacheFile };
}

module.exports = { createPosterService, parseName, scoreCandidate, similarity, norm, TTL_MS, NEGATIVE_TTL_MS };
