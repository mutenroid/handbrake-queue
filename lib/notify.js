'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { formatBytes } = require('./summary');

const DEFAULT_URL = 'http://192.168.1.17:2586';
const DEFAULT_TOPIC = 'handbrake-queue';

function normalizeUrl(value) {
  const url = String(value == null ? '' : value).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(url)) {
    throw new Error('La URL de ntfy debe empezar por http:// o https://');
  }
  return url;
}

function normalizeTopic(value) {
  const topic = String(value == null ? '' : value).trim();
  if (!/^[-_A-Za-z0-9]{1,64}$/.test(topic)) {
    throw new Error('El topic de ntfy debe tener 1-64 caracteres: letras, números, guiones o guiones bajos');
  }
  return topic;
}

async function atomicWrite(file, text, mode) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await fsp.writeFile(tmp, text, { mode: mode || 0o644 });
  if (mode) {
    try { await fsp.chmod(tmp, mode); } catch { /* ignore */ }
  }
  await fsp.rename(tmp, file);
}

function createNotifyService({
  dataDir,
  configFile = path.join(dataDir || '', 'notifications.json'),
  secretsFile = path.join(dataDir || '', 'secrets.json'),
  defaults = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = Number(process.env.NTFY_TIMEOUT_MS || 8000),
} = {}) {
  if (!dataDir) throw new Error('dataDir obligatorio para notificaciones');
  const defaultConfig = {
    enabled: defaults.enabled !== false,
    url: normalizeUrl(defaults.url || process.env.NTFY_URL || DEFAULT_URL),
    topic: normalizeTopic(defaults.topic || process.env.NTFY_TOPIC || DEFAULT_TOPIC),
  };
  let config = { ...defaultConfig };

  function readSecretsSync() {
    try {
      const doc = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
      return doc && typeof doc === 'object' ? doc : {};
    } catch {
      return {};
    }
  }

  function getToken() {
    const envToken = String(process.env.NTFY_TOKEN || '').trim();
    if (envToken) return envToken;
    return String(readSecretsSync().ntfyToken || '').trim();
  }

  async function writeToken(token) {
    const doc = readSecretsSync();
    if (token) doc.ntfyToken = token;
    else delete doc.ntfyToken;
    await atomicWrite(secretsFile, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  }

  async function load() {
    try {
      const doc = JSON.parse(await fsp.readFile(configFile, 'utf8'));
      if (doc && typeof doc === 'object') {
        config = {
          enabled: doc.enabled !== false,
          url: normalizeUrl(doc.url !== undefined ? doc.url : defaultConfig.url),
          topic: normalizeTopic(doc.topic !== undefined ? doc.topic : defaultConfig.topic),
        };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`[handbrake-queue] notifications.json inválido, usando valores por defecto: ${err.message}`);
      }
      config = { ...defaultConfig };
    }
    return { ...config };
  }

  async function saveConfig() {
    await atomicWrite(configFile, `${JSON.stringify(config, null, 2)}\n`, 0o644);
  }

  function getPublicConfig() {
    const envToken = Boolean(String(process.env.NTFY_TOKEN || '').trim());
    return {
      enabled: config.enabled,
      url: config.url,
      topic: config.topic,
      hasToken: Boolean(getToken()),
      tokenFromEnv: envToken,
    };
  }

  async function updateConfig(body = {}) {
    const next = {
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : config.enabled,
      url: normalizeUrl(body.url !== undefined ? body.url : config.url),
      topic: normalizeTopic(body.topic !== undefined ? body.topic : config.topic),
    };
    config = next;
    await saveConfig();
    if (typeof body.token === 'string' && body.token.trim() !== '') {
      await writeToken(body.token.trim());
    } else if (body.clearToken === true) {
      await writeToken('');
    }
    return getPublicConfig();
  }

  function authHeader(token) {
    if (!token) return '';
    if (token.includes(':')) return `Basic ${Buffer.from(token, 'utf8').toString('base64')}`;
    return `Bearer ${token}`;
  }

  async function send({ title, message, priority = 3, tags = [], click } = {}) {
    if (!config.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    const token = getToken();
    if (!token) return { ok: false, skipped: true, reason: 'no-token' };
    if (!fetchImpl) return { ok: false, error: 'fetch no disponible' };
    const headers = { 'Content-Type': 'application/json' };
    const auth = authHeader(token);
    if (auth) headers.Authorization = auth;
    const body = {
      topic: config.topic,
      title: title || 'HandBrake Queue',
      message: message || '',
      priority,
    };
    if (Array.isArray(tags) && tags.length) body.tags = tags;
    if (click) body.click = click;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(`${config.url}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          error: (data && (data.error || data.code)) || text.slice(0, 200) || `HTTP ${resp.status}`,
        };
      }
      return { ok: true, status: resp.status, id: (data && data.id) || null };
    } catch (err) {
      const msg = err && err.name === 'AbortError'
        ? `tiempo de espera agotado (${timeoutMs} ms)`
        : ((err && err.message) || 'error de red');
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  function buildJobNotification(job) {
    const status = job && job.status;
    const meta = {
      completed: { title: 'HandBrake Queue · Completado', detail: 'Completado correctamente', priority: 3, tags: ['white_check_mark'] },
      failed: { title: 'HandBrake Queue · Fallido', detail: 'Fallido', priority: 4, tags: ['warning'] },
      cancelled: { title: 'HandBrake Queue · Cancelado', detail: 'Cancelado', priority: 3, tags: ['no_entry_sign'] },
      interrupted: { title: 'HandBrake Queue · Interrumpido', detail: 'Interrumpido', priority: 4, tags: ['warning'] },
    }[status] || { title: 'HandBrake Queue · Trabajo finalizado', detail: status || 'finalizado', priority: 3, tags: [] };
    let detail = meta.detail;
    const size = job && job.stats && (job.stats.finalSize != null ? job.stats.finalSize : job.stats.fileSize);
    if (status === 'completed' && Number(size) > 0) detail += ` · ${formatBytes(Number(size))}`;
    else if (status !== 'completed' && job && job.error) detail += `: ${job.error}`;
    return {
      title: meta.title,
      message: `${job ? job.output : ''}\n${detail}`,
      priority: meta.priority,
      tags: meta.tags,
    };
  }

  async function notifyJob(job) {
    const payload = buildJobNotification(job);
    const result = await send(payload);
    return { ...result, payload };
  }

  return {
    load,
    getPublicConfig,
    updateConfig,
    send,
    notifyJob,
    buildJobNotification,
    isConfigured: () => Boolean(getToken()),
    _getConfig: () => ({ ...config }),
  };
}

module.exports = {
  DEFAULT_URL,
  DEFAULT_TOPIC,
  normalizeUrl,
  normalizeTopic,
  createNotifyService,
};
