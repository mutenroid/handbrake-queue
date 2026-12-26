'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const {
  HttpError, fail, normalizeRel, resolveInside, validateOutputRel,
  normalizeCrf, normalizeDenoise, defaultOutputName, safeUniqueOutputName,
  isInside, isVideoFile,
} = require('./lib/paths');
const { buildEncodeArgs, buildScanArgs, formatCommand, presetAudioConfig } = require('./lib/command');
const { loadPreset } = require('./lib/preset');
const { normalizeTitleSet, sourceBadges } = require('./lib/scan');
const { createJsonBlockReader, normalizeProgress } = require('./lib/logparse');
const { annotateJob, formatDuration, formatBytes, buildSummary } = require('./lib/summary');
const { defaultAudioSelection, defaultSubtitleSelection, normalizeTrackSelection } = require('./lib/tracks');
const { createPosterService } = require('./lib/posters');
const { createNotifyService } = require('./lib/notify');

// ---------------------------------------------------------------- configuración
const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const SOURCE_DIR = path.resolve(process.env.SOURCE_DIR || '/media/4K');
const DEST_DIR = path.resolve(process.env.DEST_DIR || '/media/converted');
const SOURCE_LABEL = process.env.SOURCE_LABEL || '/media/4K';
const DEST_LABEL = process.env.DEST_LABEL || '/media/converted';
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));
const PRESET_FILE = path.resolve(process.env.PRESET_FILE || path.join(ROOT, 'presets', 'handbrake-preset.json'));
const PRESET_NAME = process.env.PRESET_NAME || 'NAS H.265 MKV 2160p60 Opus PSY-RD 0';
const BIN_DIR = path.resolve(process.env.BIN_DIR || path.join(ROOT, 'vendor', 'bin'));
const HB_CLI = path.resolve(process.env.HANDBRAKE_CLI || path.join(BIN_DIR, 'handbrake-cli'));
const FFPROBE = path.resolve(process.env.FFPROBE_PATH || path.join(BIN_DIR, 'ffprobe'));
const VERSION = process.env.VERSION || '0.1.0';
const HANDBRAKE_VERSION = process.env.HANDBRAKE_VERSION || readFirstLine(path.join(ROOT, 'handbrake.version')) || '1.12.0';

const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DEFAULT_SETTINGS = Object.freeze({ refreshIntervalSeconds: 10 });
const SETTINGS_LIMITS = Object.freeze({ refreshIntervalSeconds: { min: 1, max: 300 } });
const LOG_DIR = path.join(DATA_DIR, 'logs');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const META_CACHE_DIR = path.join(CACHE_DIR, 'meta');
const SUBCOUNT_CACHE_DIR = path.join(CACHE_DIR, 'subcounts');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const NASHUB_URL = process.env.NASHUB_URL || 'http://192.168.1.17:30500';
const APPS_TTL = 60_000;
const EXCLUDED_APPS = new Set(['handbrake-queue', 'opencode-billing']);
let appsCache = { at: 0, data: null };
const faviconCache = new Map();
const FAVICON_TTL = 600_000;

function readFirstLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)[0];
  } catch {
    return '';
  }
}

let PRESET;
try {
  PRESET = loadPreset(PRESET_FILE, PRESET_NAME);
} catch (err) {
  console.error(`[handbrake-queue] no se pudo cargar el preset: ${err.message}`);
  process.exit(1);
}

const posterService = createPosterService({ dataDir: DATA_DIR });
const notifyService = createNotifyService({ dataDir: DATA_DIR });
let state = { queue: [], history: [], queueRunning: false, queuePaused: false };
let storage = { free: null, total: null };
let settings = { ...DEFAULT_SETTINGS };
let active = null;
let scanning = new Map();
const subtitleCountInFlight = new Map();
let subtitleCountActive = 0;
const subtitleCountWaiters = [];
let closing = false;
let persistChain = Promise.resolve();
let persistTimer = null;
const startedAt = Date.now();

const jobViewOptions = {
  sourceLabel: SOURCE_LABEL,
  destLabel: DEST_LABEL,
  presetFile: PRESET_FILE,
};

// ------------------------------------------------------------------ utilidades
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpError(status, message) {
  return new HttpError(status, message);
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(res, err) {
  const status = err && err.status ? err.status : (err && err.statusCode) || 500;
  const message = status >= 500 ? 'error interno del servidor' : (err && err.message) || 'error';
  if (status >= 500) console.error('[handbrake-queue]', err);
  json(res, status, { ok: false, error: message });
}

async function readJsonBody(req, limit = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, 'cuerpo demasiado grande');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'JSON inválido');
  }
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[handbrake-queue] no se pudo leer ${file}: ${err.message}`);
    return fallback;
  }
}

async function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2));
  await fsp.rename(tmp, file);
}

async function refreshStorage() {
  try {
    const st = await fsp.statfs(DEST_DIR);
    storage = {
      free: Number(st.bavail) * Number(st.bsize),
      total: Number(st.blocks) * Number(st.bsize),
    };
  } catch {
    storage = { free: null, total: null };
  }
  return storage;
}

function persistNow() {
  const queueSnapshot = {
    version: 1,
    queueRunning: state.queueRunning,
    queuePaused: state.queuePaused,
    jobs: state.queue,
  };
  const historySnapshot = { version: 1, jobs: state.history };
  persistChain = persistChain
    .then(async () => {
      await atomicWriteJson(QUEUE_FILE, queueSnapshot);
      await atomicWriteJson(HISTORY_FILE, historySnapshot);
    })
    .catch((err) => console.error('[handbrake-queue] error al persistir:', err));
  return persistChain;
}

function schedulePersist(delay = 800) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, delay);
  persistTimer.unref();
}

function touchJob(job) {
  job.updatedAt = Date.now();
}

function findJob(id) {
  const inQueue = state.queue.find((j) => j.id === id);
  if (inQueue) return { job: inQueue, location: 'queue' };
  const inHistory = state.history.find((j) => j.id === id);
  if (inHistory) return { job: inHistory, location: 'history' };
  return null;
}

function publicJob(job) {
  const view = annotateJob(job, PRESET, jobViewOptions);
  view.logAvailable = Boolean(job.logFile);
  return view;
}

function statePayload() {
  const activeJob = active ? active.job : null;
  return {
    ok: true,
    version: VERSION,
    handbrakeVersion: HANDBRAKE_VERSION,
    handbrakeAvailable: fs.existsSync(HB_CLI),
    queueRunning: state.queueRunning,
    queuePaused: state.queuePaused,
    activeId: activeJob ? activeJob.id : null,
    storage: { ...storage },
    storageLabel: DEST_LABEL,
    counts: {
      pending: state.queue.filter((j) => j.status === 'pending').length,
      active: state.queue.filter((j) => j.status === 'running' || j.status === 'paused').length,
      history: state.history.length,
    },
    queue: state.queue.map(publicJob),
  };
}

function historyPayload() {
  return {
    ok: true,
    jobs: state.history.map(publicJob),
  };
}

function configPayload() {
  return {
    ok: true,
    app: {
      name: 'HandBrake Queue',
      version: VERSION,
      handbrakeVersion: HANDBRAKE_VERSION,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      available: fs.existsSync(HB_CLI),
    },
    preset: {
      name: PRESET.name,
      description: PRESET.summary.description,
      sha256: PRESET.sha256,
      defaultCrf: PRESET.defaultCrf,
      defaultDenoise: PRESET.defaultDenoise,
      summary: PRESET.summary,
    },
    sourceLabel: SOURCE_LABEL,
    destLabel: DEST_LABEL,
    denoiseOptions: [
      { id: 'off', label: 'Off', detail: 'Sin denoise (--no-nlmeans)' },
      { id: 'light', label: 'Light', detail: 'NLMeans Light + film' },
      { id: 'medium', label: 'Medium', detail: 'NLMeans Medium + film' },
      { id: 'strong', label: 'Strong', detail: 'NLMeans Strong + film' },
    ],
    crf: { min: 15, max: 25, step: 1, default: PRESET.defaultCrf },
    limits: { maxNameBytes: 240 },
    nasApps: true,
    settings: { ...settings },
    settingsDefaults: { ...DEFAULT_SETTINGS },
    settingsLimits: SETTINGS_LIMITS,
  };
}

function settingsPayload() {
  return {
    ok: true,
    settings: { ...settings },
    defaults: { ...DEFAULT_SETTINGS },
    limits: SETTINGS_LIMITS,
  };
}

function validateRefreshInterval(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    fail(400, 'el intervalo de actualización debe ser un número entero de segundos');
  }
  if (n < SETTINGS_LIMITS.refreshIntervalSeconds.min || n > SETTINGS_LIMITS.refreshIntervalSeconds.max) {
    fail(400, `el intervalo de actualización debe estar entre ${SETTINGS_LIMITS.refreshIntervalSeconds.min} y ${SETTINGS_LIMITS.refreshIntervalSeconds.max} segundos`);
  }
  return n;
}

async function updateSettings(body) {
  const next = { ...settings };
  if (body && body.refreshIntervalSeconds !== undefined) {
    next.refreshIntervalSeconds = validateRefreshInterval(body.refreshIntervalSeconds);
  }
  settings = next;
  await atomicWriteJson(SETTINGS_FILE, settings);
  return settings;
}

// ---------------------------------------------------------------- logs y proceso
function logMarker(job, text) {
  if (!active || !active.logStream || active.job.id !== job.id) return;
  const stamp = new Date().toISOString();
  try {
    active.logStream.write(`[handbrake-queue ${stamp}] ${text}\n`);
  } catch { /* ignore */ }
}

function appendLogLine(job, line) {
  if (!active || active.job.id !== job.id || !active.logStream) return;
  try {
    active.logStream.write(`${line}\n`);
  } catch { /* ignore */ }
}

function makeLineSplitter(onLine) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line);
      }
    },
    flush() {
      if (buffer.length) {
        let line = buffer;
        buffer = '';
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line);
      }
    },
  };
}

function childEnv() {
  return {
    ...process.env,
    HOME: TMP_DIR,
    TMPDIR: TMP_DIR,
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
  };
}

function tempRelFor(job) {
  const dir = path.posix.dirname(job.output);
  const base = path.posix.basename(job.output);
  const name = `.${base}.${job.id}.part.mkv`;
  return dir === '.' ? name : `${dir}/${name}`;
}

function tempAbsFor(job) {
  const rel = job.tmpRel || tempRelFor(job);
  return resolveInside(DEST_DIR, rel).abs;
}

async function ensureDestParent(outputRel) {
  const { abs } = resolveInside(DEST_DIR, outputRel);
  const parent = path.dirname(abs);
  await fsp.mkdir(parent, { recursive: true });
  if (!isInside(DEST_DIR, parent)) fail(400, 'destino fuera de la carpeta permitida');
  return abs;
}

async function pathExists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function validateNewJobFields(body, current) {
  const inputRaw = body.input !== undefined ? body.input : current && current.input;
  if (!inputRaw) fail(400, 'archivo de entrada obligatorio');
  const input = normalizeRel(inputRaw);
  if (!isVideoFile(input)) fail(400, 'el archivo de entrada no parece un vídeo');
  const sourceAbs = resolveInside(SOURCE_DIR, input).abs;
  let st;
  try {
    st = await fsp.stat(sourceAbs);
  } catch {
    fail(404, `no existe el archivo de entrada: ${input}`);
  }
  if (!st.isFile()) fail(400, 'la entrada no es un archivo');

  const crf = normalizeCrf(body.crf !== undefined ? body.crf : (current ? current.crf : PRESET.defaultCrf));
  const denoise = normalizeDenoise(body.denoise !== undefined ? body.denoise : (current ? current.denoise : PRESET.defaultDenoise));
  let output;
  if (body.output !== undefined && String(body.output).trim() !== '') {
    output = validateOutputRel(String(body.output).trim());
  } else if (current && current.output && body.output === undefined) {
    output = current.output;
  } else {
    output = defaultOutputName(input, crf, denoise);
  }
  return { input, output, crf, denoise, sourceAbs, sourceStat: st };
}

async function assertOutputAvailable(output, ignoreJobId) {
  const destAbs = resolveInside(DEST_DIR, output).abs;
  if (await pathExists(destAbs)) fail(409, `ya existe una salida con ese nombre: ${output}`);
  const clash = state.queue.find((j) => j.id !== ignoreJobId && j.output === output && j.status !== 'failed');
  if (clash) fail(409, `ya hay un trabajo en cola con esa salida: ${output}`);
  const historyClash = state.history.find((j) => j.id !== ignoreJobId && j.output === output && j.status === 'completed');
  if (historyClash) fail(409, `ya existe un trabajo completado con esa salida: ${output}`);
}

function sanitizeLogTail(text) {
  const clean = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!clean) return '';
  const lines = clean.split('\n').filter(Boolean);
  return lines.slice(-8).join(' | ').slice(0, 1000);
}

// ----------------------------------------------------------------- escaneo
function metaCachePath(inputRel, st) {
  const key = crypto.createHash('sha1')
    .update(`${inputRel}:${st.size}:${st.mtimeMs}`)
    .digest('hex');
  return { key, file: path.join(META_CACHE_DIR, `${key}.json`) };
}

async function runScan(inputRel, sourceAbs) {
  if (!fs.existsSync(HB_CLI)) throw new Error('HandBrakeCLI no está disponible');
  const args = buildScanArgs({ presetFile: PRESET_FILE, presetName: PRESET.name, inputAbs: sourceAbs });
  const child = spawn(HB_CLI, args, { cwd: DATA_DIR, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let titleSet = null;
  let stdoutText = '';
  let stderrText = '';
  const jsonReader = createJsonBlockReader((kind, obj) => {
    if (kind === 'TitleSet' && obj) titleSet = obj;
  });
  const outSplit = makeLineSplitter((line) => {
    jsonReader.feed(line);
    if (stdoutText.length < 50000) stdoutText += `${line}\n`;
  });
  const errSplit = makeLineSplitter((line) => {
    if (stderrText.length < 20000) stderrText += `${line}\n`;
  });
  child.stdout.on('data', (chunk) => outSplit.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => errSplit.push(chunk.toString('utf8')));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }, 180000);
  timer.unref();
  const result = await new Promise((resolve) => {
    let spawnErr = null;
    child.on('error', (err) => { spawnErr = err; });
    child.on('close', (code, signal) => resolve({ code, signal, spawnErr }));
  });
  clearTimeout(timer);
  outSplit.flush();
  errSplit.flush();
  jsonReader.flush();
  if (result.spawnErr) throw new Error(`no se pudo ejecutar HandBrakeCLI: ${result.spawnErr.message}`);
  if (timedOut) throw new Error('el escaneo del archivo agotó el tiempo de espera');
  if (!titleSet) {
    const tail = sanitizeLogTail(stderrText || stdoutText);
    throw new Error(tail ? `no se obtuvieron metadatos del título: ${tail}` : 'no se obtuvieron metadatos del título');
  }
  const normalized = normalizeTitleSet(titleSet, inputRel);
  if (!normalized.title) throw new Error('el archivo no contiene títulos de vídeo válidos');
  return {
    scannedAt: normalized.scannedAt,
    sourceRel: inputRel,
    mainFeature: normalized.mainFeature,
    titleCount: normalized.titleCount,
    title: normalized.title,
  };
}

async function getScanMeta(inputRel, { force = false } = {}) {
  const sourceAbs = resolveInside(SOURCE_DIR, inputRel).abs;
  let st;
  try {
    st = await fsp.stat(sourceAbs);
  } catch {
    throw new Error('no se pudo leer el archivo de entrada');
  }
  if (!st.isFile()) throw new Error('la entrada no es un archivo');
  const cache = metaCachePath(inputRel, st);
  if (!force && await pathExists(cache.file)) {
    try {
      const cached = JSON.parse(await fsp.readFile(cache.file, 'utf8'));
      if (cached && cached.title) return cached;
    } catch { /* recachear */ }
  }
  if (scanning.has(cache.file)) return scanning.get(cache.file);
  const promise = runScan(inputRel, sourceAbs).then(async (meta) => {
    try {
      await fsp.mkdir(META_CACHE_DIR, { recursive: true });
      await atomicWriteJson(cache.file, meta);
    } catch (err) {
      console.error('[handbrake-queue] no se pudo guardar caché de metadatos:', err.message);
    }
    return meta;
  });
  scanning.set(cache.file, promise);
  const cleanup = () => {
    if (scanning.get(cache.file) === promise) scanning.delete(cache.file);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

function scheduleScan(job) {
  if (job.meta || scanning.has(job.id)) return;
  job.metaStatus = 'scanning';
  job.metaError = null;
  getScanMeta(job.input)
    .then((meta) => {
      job.meta = meta;
      job.metaStatus = 'ready';
      job.metaError = null;
      if (!Array.isArray(job.audioTracks)) job.audioTracks = defaultAudioSelection(meta, PRESET);
      if (!Array.isArray(job.subtitleTracks)) job.subtitleTracks = defaultSubtitleSelection(meta, PRESET);
      touchJob(job);
      schedulePersist(50);
    })
    .catch((err) => {
      job.metaStatus = 'error';
      job.metaError = err.message;
      schedulePersist(50);
    });
}

// ------------------------------------------------------------------ carátulas
function applyPoster(job, art) {
  const entry = art || {};
  job.poster = entry.poster || null;
  job.posterTitle = entry.matched || null;
  job.posterYear = entry.year || null;
  job.posterTmdbId = entry.tmdbId || null;
  job.posterKind = entry.kind || null;
  job.posterCheckedAt = entry.checked || Date.now();
}

function schedulePoster(job, { waitMs = 0 } = {}) {
  const hit = posterService.cached(job.input);
  if (hit && hit.poster) {
    applyPoster(job, hit);
    return Promise.resolve(job);
  }
  const task = posterService.lookup(job.input)
    .then((art) => {
      applyPoster(job, art || {});
      touchJob(job);
      schedulePersist(60);
      return job;
    })
    .catch((err) => {
      console.error('[handbrake-queue] no se pudo obtener carátula:', err.message);
      return job;
    });
  if (waitMs > 0) return Promise.race([task, sleep(waitMs)]);
  return task;
}

async function servePoster(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = ''; }
  const info = posterService.fileFor(pathname);
  if (!info) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': 'image/jpeg',
    'Content-Length': info.size,
    'Cache-Control': 'public, max-age=86400',
    'ETag': etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(info.file).pipe(res);
}

// ------------------------------------------------------- selector de apps del NAS
async function fetchAppFavicon(port, openPath) {
  const hit = faviconCache.get(port);
  if (hit && Date.now() - hit.at < FAVICON_TTL) return hit.data;
  let data = null;
  try {
    const host = new URL(NASHUB_URL).hostname;
    const origin = `http://${host}:${port}`;
    const res = await fetch(`${origin}${openPath || '/'}`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const html = (await res.text()).slice(0, 30000);
      const link = html.match(/<link[^>]+rel=["'][^"']*\bicon\b[^"']*["'][^>]*>/i);
      const hrefMatch = link && link[0].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const href = hrefMatch && (hrefMatch[1] ?? hrefMatch[2]);
      if (href && href.startsWith('data:')) {
        data = href;
      } else if (href) {
        const iconRes = await fetch(new URL(href, `${origin}/`).toString(), {
          signal: AbortSignal.timeout(4000),
        });
        if (iconRes.ok) {
          const buf = Buffer.from(await iconRes.arrayBuffer());
          if (buf.length > 0 && buf.length <= 256 * 1024) {
            const type = (iconRes.headers.get('content-type') || 'image/png').split(';')[0];
            data = `data:${type};base64,${buf.toString('base64')}`;
          }
        }
      }
    }
  } catch {
    data = null;
  }
  faviconCache.set(port, { at: Date.now(), data });
  return data;
}

async function nasApps() {
  if (appsCache.data && Date.now() - appsCache.at < APPS_TTL) return appsCache.data;
  const res = await fetch(`${NASHUB_URL}/api/v1/status`, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`NasHub ${res.status}`);
  const data = await res.json();
  const apps = await Promise.all(
    (data.apps || [])
      .filter((a) => !EXCLUDED_APPS.has(a.id))
      .map(async (a) => ({
        id: a.id,
        name: a.name,
        port: a.port,
        openPath: a.openPath || '/',
        icon: a.icon || 'server',
        color: a.color || 'blue',
        favicon: await fetchAppFavicon(a.port, a.openPath || '/'),
      })),
  );
  appsCache = { at: Date.now(), data: apps };
  return apps;
}

// ------------------------------------------------------- recuento de subtítulos
function subtitleCountCachePath(inputRel, st) {
  const key = crypto.createHash('sha1')
    .update(`${inputRel}:${st.size}:${st.mtimeMs}`)
    .digest('hex');
  return { key, file: path.join(SUBCOUNT_CACHE_DIR, `${key}.json`) };
}

async function withSubtitleCountSlot(task) {
  if (subtitleCountActive >= 1) {
    await new Promise((resolve) => subtitleCountWaiters.push(resolve));
  }
  subtitleCountActive++;
  try {
    return await task();
  } finally {
    subtitleCountActive--;
    const next = subtitleCountWaiters.shift();
    if (next) next();
  }
}

function runCapture(command, args, { timeout = 60000, onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd: DATA_DIR, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const splitter = onLine ? makeLineSplitter(onLine) : null;
    const outLimit = 2 * 1024 * 1024;
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (splitter) splitter.push(text);
      else if (stdout.length < outLimit) stdout += text;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 40000) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeout);
    timer.unref();
    let spawnErr = null;
    child.on('error', (err) => { spawnErr = err; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (splitter) splitter.flush();
      if (spawnErr) reject(new Error(`no se pudo ejecutar ${path.basename(command)}: ${spawnErr.message}`));
      else if (timedOut) reject(new Error(`${path.basename(command)} agotó el tiempo de espera`));
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

async function probeSubtitleTracks(sourceAbs) {
  const args = [
    '-v', 'error', '-select_streams', 's',
    '-show_entries', 'stream=index,codec_name:stream_tags=NUMBER_OF_FRAMES',
    '-of', 'json', sourceAbs,
  ];
  const res = await runCapture(FFPROBE, args, { timeout: 90000 });
  if (res.code !== 0) {
    throw new Error((res.stderr || '').trim() || `ffprobe terminó con código ${res.code}`);
  }
  let doc;
  try { doc = JSON.parse(res.stdout || '{}'); } catch { throw new Error('ffprobe devolvió JSON inválido'); }
  const streams = (Array.isArray(doc.streams) ? doc.streams : [])
    .filter((st) => st && Number.isInteger(Number(st.index)))
    .sort((a, b) => Number(a.index) - Number(b.index));
  return streams.map((st, i) => {
    let tagCount = null;
    const tags = st.tags || {};
    for (const key of Object.keys(tags)) {
      if (key.toUpperCase() === 'NUMBER_OF_FRAMES') {
        const n = Number(tags[key]);
        if (Number.isFinite(n) && n >= 0 && Number.isInteger(n)) tagCount = n;
        break;
      }
    }
    return {
      trackNumber: i + 1,
      streamIndex: Number(st.index),
      codecName: st.codec_name || '',
      count: tagCount,
      source: tagCount != null ? 'metadata' : null,
    };
  });
}

async function countSubtitlePackets(sourceAbs, items) {
  const needed = new Set(items.filter((it) => it.count == null).map((it) => it.streamIndex));
  if (!needed.size) return;
  const counts = new Map();
  const args = [
    '-v', 'error', '-select_streams', 's',
    '-show_entries', 'packet=stream_index',
    '-of', 'csv=p=0', sourceAbs,
  ];
  const res = await runCapture(FFPROBE, args, {
    timeout: 20 * 60 * 1000,
    onLine: (line) => {
      const idx = Number(String(line).trim().split(',')[0].replace(/"/g, ''));
      if (needed.has(idx)) counts.set(idx, (counts.get(idx) || 0) + 1);
    },
  });
  if (res.code !== 0) {
    throw new Error((res.stderr || '').trim() || `ffprobe terminó con código ${res.code}`);
  }
  for (const item of items) {
    if (item.count == null && needed.has(item.streamIndex)) {
      item.count = counts.get(item.streamIndex) || 0;
      item.source = 'packets';
    }
  }
}

async function getSubtitleCounts(inputRel) {
  const sourceAbs = resolveInside(SOURCE_DIR, inputRel).abs;
  let st;
  try { st = await fsp.stat(sourceAbs); } catch { throw new Error('no se pudo leer el archivo de entrada'); }
  if (!st.isFile()) throw new Error('la entrada no es un archivo');
  const cache = subtitleCountCachePath(inputRel, st);
  if (await pathExists(cache.file)) {
    try {
      const cached = JSON.parse(await fsp.readFile(cache.file, 'utf8'));
      if (cached && cached.counts) return cached;
    } catch { /* recalcular */ }
  }
  if (subtitleCountInFlight.has(cache.file)) return subtitleCountInFlight.get(cache.file);
  const promise = withSubtitleCountSlot(async () => {
    if (!fs.existsSync(FFPROBE)) throw new Error('ffprobe no está disponible');
    const items = await probeSubtitleTracks(sourceAbs);
    if (!items.length) {
      const empty = { createdAt: Date.now(), sourceRel: inputRel, counts: {}, tracks: [] };
      await fsp.mkdir(SUBCOUNT_CACHE_DIR, { recursive: true });
      await atomicWriteJson(cache.file, empty);
      return empty;
    }
    await countSubtitlePackets(sourceAbs, items);
    const counts = {};
    for (const item of items) {
      if (item.count != null) counts[String(item.trackNumber)] = item.count;
    }
    const doc = {
      createdAt: Date.now(),
      sourceRel: inputRel,
      counts,
      tracks: items.map((it) => ({
        trackNumber: it.trackNumber,
        streamIndex: it.streamIndex,
        codecName: it.codecName,
        count: it.count,
        source: it.source,
      })),
    };
    await fsp.mkdir(SUBCOUNT_CACHE_DIR, { recursive: true });
    await atomicWriteJson(cache.file, doc);
    return doc;
  });
  subtitleCountInFlight.set(cache.file, promise);
  const cleanup = () => {
    if (subtitleCountInFlight.get(cache.file) === promise) subtitleCountInFlight.delete(cache.file);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

// ------------------------------------------------------------------- cola
async function createJobInternal(body) {
  const fields = await validateNewJobFields(body, null);
  await assertOutputAvailable(fields.output, null);
  let meta;
  try {
    meta = await getScanMeta(fields.input);
  } catch (err) {
    fail(422, `no se pudo escanear el archivo de entrada: ${err.message}`);
  }
  const selectedAudio = normalizeTrackSelection(body.audioTracks, meta.title.audio, 'audio');
  const selectedSubs = normalizeTrackSelection(body.subtitleTracks, meta.title.subtitles, 'subtítulos');
  const now = Date.now();
  const job = {
    id: `job_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
    createdAt: now,
    updatedAt: now,
    input: fields.input,
    output: fields.output,
    crf: fields.crf,
    denoise: fields.denoise,
    audioTracks: selectedAudio === null ? defaultAudioSelection(meta, PRESET) : selectedAudio,
    subtitleTracks: selectedSubs === null ? defaultSubtitleSelection(meta, PRESET) : selectedSubs,
    status: 'pending',
    meta,
    metaStatus: 'ready',
    metaError: null,
    progress: null,
    stats: {},
    error: null,
    poster: null,
    posterTitle: null,
    posterYear: null,
    posterTmdbId: null,
    posterKind: null,
    logFile: `logs/${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}.log`,
  };
  state.queue.push(job);
  await persistNow();
  await schedulePoster(job, { waitMs: 2200 });
  await persistNow();
  if (state.queueRunning) setImmediate(kick);
  return job;
}

async function updatePendingJob(id, body) {
  const found = findJob(id);
  if (!found || found.location !== 'queue') fail(404, 'trabajo no encontrado');
  const job = found.job;
  if (job.status !== 'pending') fail(409, 'solo se pueden editar trabajos pendientes');
  const previousInput = job.input;
  const fields = await validateNewJobFields(body, job);
  const inputChanged = fields.input !== previousInput;
  let meta = job.meta;
  if (inputChanged || !meta) {
    try {
      meta = await getScanMeta(fields.input);
    } catch (err) {
      fail(422, `no se pudo escanear el archivo de entrada: ${err.message}`);
    }
  }
  let audioTracks;
  if (body.audioTracks !== undefined) {
    audioTracks = normalizeTrackSelection(body.audioTracks, meta.title.audio, 'audio');
  } else if (inputChanged || !Array.isArray(job.audioTracks)) {
    audioTracks = defaultAudioSelection(meta, PRESET);
  } else {
    audioTracks = normalizeTrackSelection(job.audioTracks, meta.title.audio, 'audio');
  }
  if (audioTracks === null) audioTracks = defaultAudioSelection(meta, PRESET);
  let subtitleTracks;
  if (body.subtitleTracks !== undefined) {
    subtitleTracks = normalizeTrackSelection(body.subtitleTracks, meta.title.subtitles, 'subtítulos');
  } else if (inputChanged || !Array.isArray(job.subtitleTracks)) {
    subtitleTracks = defaultSubtitleSelection(meta, PRESET);
  } else {
    subtitleTracks = normalizeTrackSelection(job.subtitleTracks, meta.title.subtitles, 'subtítulos');
  }
  if (subtitleTracks === null) subtitleTracks = defaultSubtitleSelection(meta, PRESET);

  if (fields.output !== job.output) await assertOutputAvailable(fields.output, job.id);
  job.input = fields.input;
  job.output = fields.output;
  job.crf = fields.crf;
  job.denoise = fields.denoise;
  job.audioTracks = audioTracks;
  job.subtitleTracks = subtitleTracks;
  job.meta = meta;
  job.metaStatus = 'ready';
  job.metaError = null;
  if (inputChanged || !job.poster) {
    applyPoster(job, {});
    await schedulePoster(job, { waitMs: 1500 });
  }
  touchJob(job);
  await persistNow();
  return job;
}

function removePendingJob(id) {
  const idx = state.queue.findIndex((j) => j.id === id);
  if (idx < 0) fail(404, 'trabajo no encontrado');
  const job = state.queue[idx];
  if (job.status !== 'pending') fail(409, 'no se puede eliminar un trabajo en curso; cancélalo primero');
  state.queue.splice(idx, 1);
  // mantener idle si ya no hay nada pendiente
  if (!state.queue.some((j) => j.status === 'pending') && !active) {
    state.queueRunning = false;
    state.queuePaused = false;
  }
  return job;
}

function pendingJobs() {
  return state.queue.filter((j) => j.status === 'pending');
}

function reorderQueue(ids) {
  if (!Array.isArray(ids)) fail(400, 'ids obligatorio');
  const pending = pendingJobs();
  const pendingIds = pending.map((j) => j.id);
  if (ids.length !== pendingIds.length) fail(400, 'la lista de trabajos pendientes no coincide');
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id) || !pendingIds.includes(id)) fail(400, 'orden de cola inválido');
    seen.add(id);
  }
  const map = new Map(pending.map((j) => [j.id, j]));
  const ordered = ids.map((id) => map.get(id));
  // conservar el trabajo activo delante, si existe
  const activeJob = active ? active.job : null;
  const rest = state.queue.filter((j) => j.status !== 'pending' && j.id !== (activeJob && activeJob.id));
  state.queue = [...(activeJob ? [activeJob] : []), ...ordered, ...rest];
  persistNow();
}

function kick() {
  if (closing || active) return;
  if (!state.queueRunning) return;
  const next = state.queue.find((j) => j.status === 'pending');
  if (!next) {
    if (!state.queue.length) {
      state.queueRunning = false;
      state.queuePaused = false;
    }
    persistNow();
    return;
  }
  startJob(next).catch((err) => console.error('[handbrake-queue] error al iniciar:', err));
}

async function waitForChild(current, timeoutMs = 1500) {
  const started = Date.now();
  while (current && !current.child && !current.finished && Date.now() - started < timeoutMs) {
    await sleep(20);
  }
  return Boolean(current && current.child && !current.finished);
}

function writeStdin(a, text) {
  try {
    if (a && a.child && a.child.stdin && !a.child.stdin.destroyed) {
      a.child.stdin.write(text);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

async function startJob(job) {
  if (active) return;
  const now = Date.now();
  job.status = 'running';
  job.updatedAt = now;
  job.error = null;
  job.progress = { percent: 0, fps: 0, avgFps: 0, etaSeconds: null, etaText: '', pass: 0, passCount: 0, updatedAt: now };
  job.stats = {
    startedAt: now,
    endedAt: null,
    pausedMs: 0,
    pausedAt: null,
    encodeMs: null,
    fileSize: 0,
    finalSize: null,
    exitCode: null,
    signal: null,
  };
  job.tmpRel = tempRelFor(job);
  const logPath = path.join(DATA_DIR, job.logFile);
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const logStream = fs.createWriteStream(logPath, { flags: 'w' });
  const current = {
    job,
    child: null,
    logStream,
    stdout: null,
    stderr: null,
    cancelRequested: false,
    stopRequested: false,
    finished: false,
    timers: [],
    lastStatAt: 0,
  };
  active = current;
  logMarker(job, `Inicio del trabajo ${job.id}: ${job.input} → ${job.output}`);
  logMarker(job, `Overrides: CRF ${job.crf}, NLMeans ${job.denoise}, tune film (fijo)`);
  await persistNow();

  try {
    if (!fs.existsSync(HB_CLI)) throw new Error('HandBrakeCLI no está disponible');
    const sourceAbs = resolveInside(SOURCE_DIR, job.input).abs;
    const st = await fsp.stat(sourceAbs);
    if (!st.isFile()) throw new Error('el archivo de entrada no existe');
    const destAbs = await ensureDestParent(job.output);
    if (await pathExists(destAbs)) throw new Error(`la salida ya existe: ${job.output}`);
    const tmpAbs = tempAbsFor(job);
    await fsp.mkdir(path.dirname(tmpAbs), { recursive: true });
    if (await pathExists(tmpAbs)) await fsp.rm(tmpAbs, { force: true });

    if (!Array.isArray(job.audioTracks) || !Array.isArray(job.subtitleTracks)) {
      const meta = job.meta || await getScanMeta(job.input);
      if (!Array.isArray(job.audioTracks)) job.audioTracks = defaultAudioSelection(meta, PRESET);
      if (!Array.isArray(job.subtitleTracks)) job.subtitleTracks = defaultSubtitleSelection(meta, PRESET);
      job.meta = job.meta || meta;
    }
    const args = buildEncodeArgs(job, {
      presetFile: PRESET_FILE,
      presetName: PRESET.name,
      inputAbs: sourceAbs,
      outputAbs: tmpAbs,
      audioConfig: presetAudioConfig(PRESET),
    });
    logMarker(job, `Comando: ${formatCommand(HB_CLI, args)}`);
    const child = spawn(HB_CLI, args, {
      cwd: DATA_DIR,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    current.child = child;

    current.jsonProgress = createJsonBlockReader((kind, obj) => {
      if (kind !== 'Progress') return;
      const parsed = normalizeProgress(obj);
      if (!parsed) return;
      const prev = job.progress || {};
      job.progress = { ...prev, ...parsed, updatedAt: Date.now() };
      touchJob(job);
      maybeStatSize(current);
      schedulePersist(1200);
    });
    current.stdout = makeLineSplitter((line) => {
      if (!line) return;
      const consumed = current.jsonProgress.feed(line);
      if (consumed) return;
      appendLogLine(job, line);
    });
    current.stderr = makeLineSplitter((line) => {
      if (!line) return;
      appendLogLine(job, line);
    });
    child.stdout.on('data', (chunk) => current.stdout.push(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => current.stderr.push(chunk.toString('utf8')));
    child.on('error', (err) => {
      if (current.finished) return;
      logMarker(job, `Error al ejecutar HandBrakeCLI: ${err.message}`);
      finishJob(current, null, null, err).catch((e) => console.error(e));
    });
    child.on('close', (code, signal) => {
      if (current.finished) return;
      finishJob(current, code, signal, null).catch((e) => console.error(e));
    });
  } catch (err) {
    logMarker(job, `No se pudo iniciar: ${err.message}`);
    await finishJob(current, null, null, err);
  }
}

function maybeStatSize(current) {
  const now = Date.now();
  if (now - current.lastStatAt < 1000) return;
  current.lastStatAt = now;
  const job = current.job;
  let tmpAbs;
  try { tmpAbs = tempAbsFor(job); } catch { return; }
  fs.stat(tmpAbs, (err, st) => {
    if (!err && st && st.isFile() && active && active.job.id === job.id) {
      job.stats.fileSize = st.size;
    }
  });
}

function notifyFinishedJob(job) {
  notifyService.notifyJob(job)
    .then((res) => {
      if (!res.ok && !res.skipped) {
        console.error(`[handbrake-queue] no se pudo enviar notificación ntfy de ${job.id}: ${res.error || res.status}`);
      }
    })
    .catch((err) => console.error(`[handbrake-queue] error enviando notificación ntfy de ${job.id}: ${err.message}`));
}

async function finishJob(current, code, signal, spawnError) {
  if (current.finished) return;
  current.finished = true;
  const job = current.job;
  for (const t of current.timers) clearTimeout(t);
  try { current.stdout && current.stdout.flush(); } catch { /* ignore */ }
  try { current.stderr && current.stderr.flush(); } catch { /* ignore */ }
  try { current.jsonProgress && current.jsonProgress.flush(); } catch { /* ignore */ }
  const endedAt = Date.now();
  const stats = job.stats || {};
  if (stats.pausedAt) {
    stats.pausedMs = (stats.pausedMs || 0) + Math.max(0, endedAt - stats.pausedAt);
    stats.pausedAt = null;
  }
  stats.endedAt = endedAt;
  stats.pausedMs = stats.pausedMs || 0;
  stats.encodeMs = stats.startedAt ? Math.max(0, endedAt - stats.startedAt - stats.pausedMs) : null;
  stats.exitCode = code;
  stats.signal = signal;

  let finalStatus;
  let errorMessage = null;
  const tmpAbs = (() => { try { return tempAbsFor(job); } catch { return null; } })();
  const finalAbs = (() => { try { return resolveInside(DEST_DIR, job.output).abs; } catch { return null; } })();

  if (current.stopRequested) {
    finalStatus = 'cancelled';
    errorMessage = 'Detenido por el usuario al detener la cola';
  } else if (current.cancelRequested) {
    finalStatus = 'cancelled';
    errorMessage = 'Cancelado por el usuario';
  } else if (closing) {
    finalStatus = 'interrupted';
    errorMessage = 'La aplicación se detuvo durante la codificación';
  } else if (spawnError) {
    finalStatus = 'failed';
    errorMessage = spawnError.message;
  } else if (code === 0) {
    try {
      if (!tmpAbs || !finalAbs) throw new Error('rutas de salida inválidas');
      const st = await fsp.stat(tmpAbs);
      if (!st.isFile() || st.size === 0) throw new Error('HandBrakeCLI no generó un archivo de salida válido');
      if (await pathExists(finalAbs)) throw new Error(`la salida final ya existe: ${job.output}`);
      await fsp.rename(tmpAbs, finalAbs);
      stats.finalSize = st.size;
      stats.fileSize = st.size;
      finalStatus = 'completed';
      job.progress = { ...(job.progress || {}), percent: 100, updatedAt: Date.now() };
    } catch (err) {
      finalStatus = 'failed';
      errorMessage = err.message;
    }
  } else {
    finalStatus = 'failed';
    if (!errorMessage) {
      const reason = spawnError ? spawnError.message : `HandBrakeCLI terminó con ${code != null ? `código ${code}` : `señal ${signal}`}`;
      errorMessage = (!spawnError && signal === 'SIGKILL')
        ? `${reason}: normalmente falta de memoria del contenedor (OOM)`
        : reason;
    }
  }

  if (finalStatus !== 'completed' && tmpAbs) {
    try { await fsp.rm(tmpAbs, { force: true }); } catch { /* ignore */ }
  }
  if (finalStatus === 'failed' && !errorMessage) errorMessage = 'La codificación falló';
  job.status = finalStatus;
  job.error = errorMessage;
  job.updatedAt = endedAt;
  if (job.progress) job.progress = { ...job.progress, updatedAt: endedAt };
  logMarker(job, finalStatus === 'completed' ? 'Codificación completada correctamente' : `Trabajo finalizado: ${finalStatus}${errorMessage ? ` (${errorMessage})` : ''}`);

  // cerrar log
  await new Promise((resolve) => {
    try {
      if (current.logStream) {
        current.logStream.end(() => resolve());
      } else resolve();
    } catch { resolve(); }
  });

  if (active === current) active = null;
  // mover de cola a historial
  const idx = state.queue.findIndex((j) => j.id === job.id);
  if (idx >= 0) state.queue.splice(idx, 1);
  else if (!state.history.some((j) => j.id === job.id)) {
    // ya no estaba en cola; continuar
  }
  state.history.unshift(job);
  if (!state.queue.some((j) => j.status === 'pending')) {
    state.queueRunning = false;
    state.queuePaused = false;
  }
  await persistNow();
  notifyFinishedJob(job);
  setImmediate(kick);
}

async function pauseActiveJob(id) {
  if (!active || active.job.id !== id) fail(409, 'el trabajo no está en curso');
  const job = active.job;
  if (job.status !== 'running') fail(409, 'el trabajo no está en estado de codificación');
  await waitForChild(active);
  if (!writeStdin(active, 'p\n')) fail(500, 'no se pudo enviar la orden de pausa a HandBrakeCLI');
  job.status = 'paused';
  job.stats.pausedAt = Date.now();
  touchJob(job);
  logMarker(job, 'Pausa solicitada por el usuario (p)');
  await persistNow();
  return job;
}

async function resumeActiveJob(id) {
  if (!active || active.job.id !== id) fail(409, 'el trabajo no está en curso');
  const job = active.job;
  if (job.status !== 'paused') fail(409, 'el trabajo no está pausado');
  await waitForChild(active);
  if (!writeStdin(active, 'r\n')) fail(500, 'no se pudo enviar la orden de reanudación a HandBrakeCLI');
  const now = Date.now();
  if (job.stats.pausedAt) {
    job.stats.pausedMs = (job.stats.pausedMs || 0) + Math.max(0, now - job.stats.pausedAt);
    job.stats.pausedAt = null;
  }
  job.status = 'running';
  touchJob(job);
  logMarker(job, 'Reanudación solicitada por el usuario (r)');
  await persistNow();
  return job;
}

async function cancelActiveJob(id) {
  if (!active || active.job.id !== id) fail(409, 'el trabajo no está en curso');
  const current = active;
  const job = current.job;
  if (current.cancelRequested) return job;
  current.cancelRequested = true;
  logMarker(job, 'Cancelación solicitada por el usuario (q)');
  if (!writeStdin(current, 'q\n')) {
    try { current.child && current.child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  const t1 = setTimeout(() => {
    if (current.finished) return;
    try { current.child && current.child.kill('SIGTERM'); } catch { /* ignore */ }
  }, 8000);
  const t2 = setTimeout(() => {
    if (current.finished) return;
    try { current.child && current.child.kill('SIGKILL'); } catch { /* ignore */ }
  }, 12000);
  current.timers.push(t1, t2);
  t1.unref(); t2.unref();
  await persistNow();
  return job;
}

async function pauseQueue() {
  state.queueRunning = false;
  state.queuePaused = true;
  if (active && active.job.status === 'running') {
    await pauseActiveJob(active.job.id);
  }
  await persistNow();
  return statePayload();
}

async function startOrResumeQueue() {
  if (!pendingJobs().length && !active) fail(409, 'no hay trabajos pendientes en la cola');
  if (active && active.job.status === 'paused') {
    await resumeActiveJob(active.job.id);
  }
  state.queuePaused = false;
  state.queueRunning = true;
  await persistNow();
  setImmediate(kick);
  return statePayload();
}

async function stopQueue() {
  state.queueRunning = false;
  state.queuePaused = false;
  let abortedId = null;
  if (active) {
    const current = active;
    const job = current.job;
    current.stopRequested = true;
    abortedId = job.id;
    logMarker(job, 'Detención de la cola solicitada por el usuario');
    if (!writeStdin(current, 'q\n')) {
      try { current.child && current.child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const t1 = setTimeout(() => {
      if (current.finished) return;
      try { current.child && current.child.kill('SIGTERM'); } catch { /* ignore */ }
    }, 2000);
    const t2 = setTimeout(() => {
      if (current.finished) return;
      try { current.child && current.child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 5000);
    current.timers.push(t1, t2);
    t1.unref(); t2.unref();
  }
  await persistNow();
  return { ...statePayload(), abortedId };
}

async function duplicateHistoryJob(id) {
  const job = state.history.find((j) => j.id === id);
  if (!job) fail(404, 'trabajo no encontrado en el historial');
  const sourceAbs = resolveInside(SOURCE_DIR, job.input).abs;
  let st;
  try { st = await fsp.stat(sourceAbs); } catch { fail(404, `el archivo de entrada ya no existe: ${job.input}`); }
  if (!st.isFile()) fail(400, 'la entrada ya no es un archivo');
  // buscar salida libre basada en la salida original
  const existing = new Set(state.queue.map((j) => j.output));
  const exists = async (rel) => existing.has(rel) || await pathExists(resolveInside(DEST_DIR, rel).abs);
  let output = job.output;
  if (!output.toLowerCase().endsWith('.mkv')) output = defaultOutputName(job.input, job.crf, job.denoise);
  if (await exists(output)) {
    const dir = path.posix.dirname(output);
    const base = path.posix.basename(output);
    const ext = path.posix.extname(base);
    const stem = base.slice(0, -ext.length);
    let candidate = null;
    for (let i = 2; i < 1000; i++) {
      const rel = (dir === '.' ? '' : `${dir}/`) + `${stem} (${i})${ext}`;
      if (!(await exists(rel))) { candidate = rel; break; }
    }
    if (!candidate) fail(409, 'no se pudo encontrar un nombre de salida libre');
    output = candidate;
  }
  return createJobInternal({
    input: job.input,
    output,
    crf: job.crf,
    denoise: job.denoise,
    ...(Array.isArray(job.audioTracks) ? { audioTracks: job.audioTracks } : {}),
    ...(Array.isArray(job.subtitleTracks) ? { subtitleTracks: job.subtitleTracks } : {}),
  });
}

async function deleteHistoryJob(id) {
  const idx = state.history.findIndex((j) => j.id === id);
  if (idx < 0) fail(404, 'trabajo no encontrado en el historial');
  const job = state.history[idx];
  state.history.splice(idx, 1);
  if (job.logFile) {
    const logPath = path.resolve(DATA_DIR, job.logFile);
    if (isInside(DATA_DIR, logPath)) {
      try { await fsp.rm(logPath, { force: true }); } catch { /* ignore */ }
    }
  }
  await persistNow();
  return job;
}

// ------------------------------------------------------------------ archivos
const naturalCollator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

async function listSourceDir(relPath, { sort = 'mtime', order = 'desc' } = {}) {
  const sortField = sort === 'mtime' ? 'mtime' : 'name';
  const sortOrder = order === 'desc' ? 'desc' : 'asc';
  const { rel, abs } = resolveInside(SOURCE_DIR, relPath || '', { allowEmpty: true });
  let st;
  try { st = await fsp.lstat(abs); } catch { fail(404, 'carpeta no encontrada'); }
  if (st.isSymbolicLink()) {
    const real = await fsp.realpath(abs);
    const realRoot = await fsp.realpath(SOURCE_DIR);
    if (!isInside(realRoot, real)) fail(403, 'ruta no permitida');
    st = await fsp.stat(real);
  }
  if (!st.isDirectory()) fail(400, 'la ruta no es una carpeta');
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const childAbs = path.join(abs, entry.name);
    let childStat;
    try { childStat = await fsp.stat(childAbs); } catch { continue; }
    if (entry.isSymbolicLink()) {
      try {
        const real = await fsp.realpath(childAbs);
        const realRoot = await fsp.realpath(SOURCE_DIR);
        if (!isInside(realRoot, real)) continue;
      } catch { continue; }
    }
    if (childStat.isDirectory()) {
      out.push({ name: entry.name, rel: childRel, type: 'dir', mtimeMs: childStat.mtimeMs });
    } else if (childStat.isFile() && isVideoFile(entry.name)) {
      out.push({
        name: entry.name,
        rel: childRel,
        type: 'file',
        size: childStat.size,
        mtimeMs: childStat.mtimeMs,
      });
    }
  }
  out.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    let cmp;
    if (sortField === 'mtime') {
      cmp = Number(a.mtimeMs || 0) - Number(b.mtimeMs || 0);
      if (cmp === 0) cmp = naturalCollator.compare(a.name, b.name);
    } else {
      cmp = naturalCollator.compare(a.name, b.name);
    }
    return sortOrder === 'desc' ? -cmp : cmp;
  });
  return {
    ok: true,
    path: rel,
    parent: rel ? path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel) : null,
    sort: sortField,
    order: sortOrder,
    entries: out,
  };
}

function readCpuLimit() {
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
    const [quotaRaw, periodRaw] = raw.split(/\s+/);
    if (quotaRaw === 'max') return 'sin límite';
    const quota = Number(quotaRaw);
    const period = Number(periodRaw) || 100000;
    if (Number.isFinite(quota) && quota > 0) return Math.round((quota / period) * 100) / 100;
  } catch { /* ignore */ }
  return null;
}

// -------------------------------------------------------------------- API
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (p === '/api/health' && method === 'GET') {
    json(res, 200, {
      ok: true,
      version: VERSION,
      handbrakeVersion: HANDBRAKE_VERSION,
      handbrakeAvailable: fs.existsSync(HB_CLI),
      cpuLimit: readCpuLimit(),
      uptime: Math.round((Date.now() - startedAt) / 1000),
      preset: PRESET.name,
      queueRunning: state.queueRunning,
      queuePaused: state.queuePaused,
      activeId: active ? active.job.id : null,
      counts: {
        pending: state.queue.filter((j) => j.status === 'pending').length,
        active: state.queue.filter((j) => j.status === 'running' || j.status === 'paused').length,
        history: state.history.length,
      },
    });
    return;
  }

  if (p === '/api/config' && method === 'GET') {
    json(res, 200, configPayload());
    return;
  }

  if (p === '/api/apps' && method === 'GET') {
    try {
      const apps = await nasApps();
      json(res, 200, { ok: true, apps });
    } catch (err) {
      fail(502, `No se pudo consultar NasHub: ${err.message}`);
    }
    return;
  }

  if (p === '/api/settings' && method === 'GET') {
    json(res, 200, settingsPayload());
    return;
  }

  if (p === '/api/settings' && method === 'PUT') {
    const body = await readJsonBody(req);
    const updated = await updateSettings(body);
    json(res, 200, {
      ok: true,
      settings: { ...updated },
      defaults: { ...DEFAULT_SETTINGS },
      limits: SETTINGS_LIMITS,
    });
    return;
  }

  if (p === '/api/notifications' && method === 'GET') {
    json(res, 200, { ok: true, config: notifyService.getPublicConfig() });
    return;
  }

  if (p === '/api/notifications' && method === 'PUT') {
    const body = await readJsonBody(req);
    try {
      const config = await notifyService.updateConfig(body);
      json(res, 200, { ok: true, config });
    } catch (err) {
      fail(400, err.message);
    }
    return;
  }

  if (p === '/api/notifications/test' && method === 'POST') {
    const cfg = notifyService.getPublicConfig();
    if (!cfg.enabled) fail(400, 'Las notificaciones ntfy están desactivadas');
    const result = await notifyService.send({
      title: 'HandBrake Queue',
      message: 'Notificación de prueba',
      priority: 3,
      tags: ['bell'],
    });
    if (!result.ok) fail(502, `No se pudo enviar a ntfy: ${result.error || result.status}`);
    json(res, 200, { ok: true, result });
    return;
  }

  if (p === '/api/state' && method === 'GET') {
    await refreshStorage();
    json(res, 200, statePayload());
    return;
  }

  if (p === '/api/files' && method === 'GET') {
    const rel = url.searchParams.get('path') || '';
    const sort = url.searchParams.get('sort') || 'mtime';
    const order = url.searchParams.get('order') || 'desc';
    json(res, 200, await listSourceDir(rel, { sort, order }));
    return;
  }

  if (p === '/api/scan' && method === 'POST') {
    const body = await readJsonBody(req);
    const input = normalizeRel(body.input);
    if (!isVideoFile(input)) fail(400, 'el archivo no parece un vídeo');
    const sourceAbs = resolveInside(SOURCE_DIR, input).abs;
    let st;
    try { st = await fsp.stat(sourceAbs); } catch { fail(404, `no existe el archivo de entrada: ${input}`); }
    if (!st.isFile()) fail(400, 'la entrada no es un archivo');
    let meta;
    try {
      meta = await getScanMeta(input, { force: Boolean(body.force) });
    } catch (err) {
      fail(422, `no se pudo escanear el archivo: ${err.message}`);
    }
    json(res, 200, {
      ok: true,
      input,
      meta,
      badges: sourceBadges(meta && meta.title),
      defaults: {
        audioTracks: defaultAudioSelection(meta, PRESET),
        subtitleTracks: defaultSubtitleSelection(meta, PRESET),
      },
    });
    return;
  }

  if (p === '/api/subtitle-counts' && method === 'POST') {
    const body = await readJsonBody(req);
    const input = normalizeRel(body.input);
    if (!isVideoFile(input)) fail(400, 'el archivo no parece un vídeo');
    const sourceAbs = resolveInside(SOURCE_DIR, input).abs;
    let st;
    try { st = await fsp.stat(sourceAbs); } catch { fail(404, `no existe el archivo de entrada: ${input}`); }
    if (!st.isFile()) fail(400, 'la entrada no es un archivo');
    try {
      const data = await getSubtitleCounts(input);
      json(res, 200, { ok: true, input, counts: data.counts || {}, tracks: data.tracks || [] });
    } catch (err) {
      fail(502, `no se pudieron contar los subtítulos: ${err.message}`);
    }
    return;
  }

  if (p === '/api/history' && method === 'GET') {
    json(res, 200, historyPayload());
    return;
  }

  if (p === '/api/jobs' && method === 'POST') {
    const body = await readJsonBody(req);
    const job = await createJobInternal(body);
    json(res, 201, { ok: true, job: publicJob(job), state: statePayload() });
    return;
  }

  if (p === '/api/queue/start' && method === 'POST') {
    json(res, 200, await startOrResumeQueue());
    return;
  }

  if (p === '/api/queue/pause' && method === 'POST') {
    json(res, 200, await pauseQueue());
    return;
  }

  if (p === '/api/queue/stop' && method === 'POST') {
    json(res, 200, await stopQueue());
    return;
  }

  if (p === '/api/queue/reorder' && method === 'POST') {
    const body = await readJsonBody(req);
    reorderQueue(body.ids);
    await persistNow();
    json(res, 200, statePayload());
    return;
  }

  if (p.startsWith('/api/jobs/')) {
    const rest = p.slice('/api/jobs/'.length);
    const parts = rest.split('/').filter(Boolean);
    const id = decodeURIComponent(parts[0] || '');
    if (parts.length === 1 && method === 'GET') {
      const found = findJob(id);
      if (!found) fail(404, 'trabajo no encontrado');
      json(res, 200, { ok: true, job: publicJob(found.job), location: found.location });
      return;
    }
    if (parts.length === 1 && method === 'PATCH') {
      const body = await readJsonBody(req);
      const job = await updatePendingJob(id, body);
      json(res, 200, { ok: true, job: publicJob(job) });
      return;
    }
    if (parts.length === 1 && method === 'DELETE') {
      const job = removePendingJob(id);
      await persistNow();
      json(res, 200, { ok: true, removed: job.id, state: statePayload() });
      return;
    }
    if (parts.length === 2 && parts[1] === 'log' && method === 'GET') {
      const found = findJob(id);
      if (!found) fail(404, 'trabajo no encontrado');
      const logPath = found.job.logFile ? path.resolve(DATA_DIR, found.job.logFile) : null;
      let text = '';
      if (logPath && isInside(DATA_DIR, logPath)) {
        try { text = await fsp.readFile(logPath, 'utf8'); } catch { text = ''; }
      }
      const headers = {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(text),
      };
      if (url.searchParams.get('download') === '1') {
        const name = `handbrake-${found.job.id}.log`;
        headers['Content-Disposition'] = `attachment; filename="${name}"`;
      }
      res.writeHead(200, headers);
      res.end(text);
      return;
    }
    if (parts.length === 2 && parts[1] === 'pause' && method === 'POST') {
      const job = await pauseActiveJob(id);
      json(res, 200, { ok: true, job: publicJob(job), state: statePayload() });
      return;
    }
    if (parts.length === 2 && parts[1] === 'resume' && method === 'POST') {
      const job = await resumeActiveJob(id);
      json(res, 200, { ok: true, job: publicJob(job), state: statePayload() });
      return;
    }
    if (parts.length === 2 && parts[1] === 'cancel' && method === 'POST') {
      const job = await cancelActiveJob(id);
      json(res, 200, { ok: true, job: publicJob(job), state: statePayload() });
      return;
    }
  }

  if (p.startsWith('/api/history/')) {
    const rest = p.slice('/api/history/'.length);
    const parts = rest.split('/').filter(Boolean);
    const id = decodeURIComponent(parts[0] || '');
    if (parts.length === 1 && method === 'DELETE') {
      const job = await deleteHistoryJob(id);
      json(res, 200, { ok: true, removed: job.id, state: statePayload() });
      return;
    }
    if (parts.length === 2 && parts[1] === 'duplicate' && method === 'POST') {
      const job = await duplicateHistoryJob(id);
      json(res, 201, { ok: true, job: publicJob(job), state: statePayload() });
      return;
    }
  }

  if (p === '/api/handbrake/latest' && method === 'GET') {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const resp = await fetch('https://api.github.com/repos/HandBrake/HandBrake/releases/latest', {
        headers: { 'User-Agent': 'handbrake-queue', Accept: 'application/vnd.github+json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`GitHub respondió ${resp.status}`);
      const data = await resp.json();
      const latest = String(data.tag_name || '').replace(/^v/, '');
      json(res, 200, {
        ok: true,
        current: HANDBRAKE_VERSION,
        latest,
        upToDate: !latest || compareVersions(HANDBRAKE_VERSION, latest) >= 0,
        releaseUrl: data.html_url || null,
        publishedAt: data.published_at || null,
      });
    } catch (err) {
      json(res, 502, { ok: false, error: `no se pudo consultar la última versión: ${err.message}` });
    }
    return;
  }

  fail(404, 'ruta de API no encontrada');
}

function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

// ----------------------------------------------------------------- estáticos
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  if (rel.includes('\0')) {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  const normalized = path.posix.normalize(rel).replace(/^\/+/, '');
  if (normalized.startsWith('..')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  let abs = path.resolve(PUBLIC_DIR, normalized);
  if (!isInside(PUBLIC_DIR, abs)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  let st;
  try { st = await fsp.stat(abs); } catch { st = null; }
  if (!st || !st.isFile()) {
    if (!path.extname(normalized)) {
      abs = path.join(PUBLIC_DIR, 'index.html');
      try { st = await fsp.stat(abs); } catch { st = null; }
    }
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    res.end();
    return;
  }
  const headers = {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(abs).pipe(res);
}

// -------------------------------------------------------------------- inicio
async function initialize() {
  await notifyService.load();
  await Promise.all([
    fsp.mkdir(DATA_DIR, { recursive: true }),
    fsp.mkdir(LOG_DIR, { recursive: true }),
    fsp.mkdir(META_CACHE_DIR, { recursive: true }),
    fsp.mkdir(SUBCOUNT_CACHE_DIR, { recursive: true }),
    fsp.mkdir(TMP_DIR, { recursive: true }),
  ]);
  const qDoc = await readJsonFile(QUEUE_FILE, { jobs: [] });
  const hDoc = await readJsonFile(HISTORY_FILE, { jobs: [] });
  const sDoc = await readJsonFile(SETTINGS_FILE, null);
  settings = { ...DEFAULT_SETTINGS };
  if (sDoc && typeof sDoc === 'object') {
    try {
      if (sDoc.refreshIntervalSeconds !== undefined) {
        settings.refreshIntervalSeconds = validateRefreshInterval(sDoc.refreshIntervalSeconds);
      }
    } catch (err) {
      console.warn(`[handbrake-queue] settings.json inválido, usando valores por defecto: ${err.message}`);
      settings = { ...DEFAULT_SETTINGS };
    }
  }
  if (!sDoc) await atomicWriteJson(SETTINGS_FILE, settings);
  state.queue = Array.isArray(qDoc.jobs) ? qDoc.jobs : [];
  state.history = Array.isArray(hDoc.jobs) ? hDoc.jobs : [];
  state.queueRunning = false; // la cola siempre se reanuda manualmente
  state.queuePaused = false;
  await refreshStorage();

  let changed = false;
  const remaining = [];
  const interruptedNow = [];
  for (const job of state.queue) {
    if (job.status === 'running' || job.status === 'paused') {
      const now = Date.now();
      if (job.stats && job.stats.pausedAt) {
        job.stats.pausedMs = (job.stats.pausedMs || 0) + Math.max(0, now - job.stats.pausedAt);
        job.stats.pausedAt = null;
      }
      if (job.stats) {
        job.stats.endedAt = now;
        job.stats.pausedMs = job.stats.pausedMs || 0;
        job.stats.encodeMs = job.stats.startedAt ? Math.max(0, now - job.stats.startedAt - job.stats.pausedMs) : null;
      }
      job.status = 'interrupted';
      job.error = 'La aplicación se reinició durante la codificación';
      job.updatedAt = now;
      try {
        const tmpAbs = tempAbsFor(job);
        if (isInside(DEST_DIR, tmpAbs)) await fsp.rm(tmpAbs, { force: true });
      } catch { /* ignore */ }
      if (job.logFile) {
        try {
          const logPath = path.resolve(DATA_DIR, job.logFile);
          if (isInside(DATA_DIR, logPath)) {
            await fsp.appendFile(logPath, `\n[handbrake-queue] Trabajo interrumpido al reiniciar la aplicación\n`);
          }
        } catch { /* ignore */ }
      }
      state.history.unshift(job);
      interruptedNow.push(job);
      changed = true;
    } else {
      if (job.status === 'pending' && job.metaStatus === 'scanning') {
        job.metaStatus = 'none';
        changed = true;
      }
      remaining.push(job);
    }
  }
  state.queue = remaining;
  if (changed) await persistNow();
  for (const job of interruptedNow) notifyFinishedJob(job);

  // escanear metadatos de pendientes que aún no los tengan (en segundo plano)
  for (const job of state.queue) {
    if (job.status === 'pending' && !job.meta) {
      setImmediate(() => scheduleScan(job));
    }
  }
  // carátulas TMDB para trabajos existentes sin póster (cola y últimos del historial)
  const posterJobs = [...state.queue, ...state.history.slice(0, 30)].filter((job) => job && !job.poster);
  if (posterJobs.length) {
    setImmediate(async () => {
      for (const job of posterJobs) await schedulePoster(job);
      await persistNow();
    });
  }
}

let server;
async function start() {
  await initialize();
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/posters/')) {
        await servePoster(req, res, url);
      } else if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url);
      }
    } catch (err) {
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
      } else {
        sendError(res, err);
      }
    }
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[handbrake-queue] v${VERSION} escuchando en :${PORT} · HandBrake ${HANDBRAKE_VERSION} · preset "${PRESET.name}"`);
    if (!fs.existsSync(HB_CLI)) console.warn(`[handbrake-queue] aviso: no existe HandBrakeCLI en ${HB_CLI}`);
  });
}

async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[handbrake-queue] recibida señal ${signal}, cerrando...`);
  if (active && active.child) {
    active.cancelRequested = false;
    try { writeStdin(active, 'q\n'); } catch { /* ignore */ }
    await sleep(1500);
    if (active && active.child) {
      try { active.child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await sleep(500);
    if (active && active.child) {
      try { active.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
  if (persistTimer) clearTimeout(persistTimer);
  await persistNow().catch(() => {});
  if (server) server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  start().catch((err) => {
    console.error('[handbrake-queue] error fatal:', err);
    process.exit(1);
  });
}

module.exports = {
  start,
  initialize,
  // exportados para tests unitarios
  state,
};
