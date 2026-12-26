'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createNotifyService, normalizeUrl, normalizeTopic } = require('../lib/notify');

async function startMockNtfy(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = { raw }; }
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const out = handler ? handler(body) : { status: 200, body: { id: 'mock-1' } };
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, calls, url: `http://127.0.0.1:${server.address().port}` };
}

test('ntfy: valida URL y topic', () => {
  assert.equal(normalizeUrl(' http://127.0.0.1:2586/// '), 'http://127.0.0.1:2586');
  assert.equal(normalizeTopic(' handbrake-queue_2 '), 'handbrake-queue_2');
  assert.throws(() => normalizeUrl('ftp://x'), /http/);
  assert.throws(() => normalizeUrl('sin-url'), /http/);
  assert.throws(() => normalizeTopic('topic con espacios'), /topic/);
  assert.throws(() => normalizeTopic('a/b'), /topic/);
});

test('ntfy: carga, guarda y conserva token y secretos existentes', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbq-notify-'));
  try {
    const secretsFile = path.join(dataDir, 'secrets.json');
    await fsp.writeFile(secretsFile, JSON.stringify({ tmdbApiKey: 'tmdb-secret' }), { mode: 0o600 });
    const svc = createNotifyService({
      dataDir,
      defaults: { enabled: true, url: 'http://127.0.0.1:9999', topic: 'handbrake-test' },
    });
    const loaded = await svc.load();
    assert.deepEqual(loaded, { enabled: true, url: 'http://127.0.0.1:9999', topic: 'handbrake-test' });
    assert.deepEqual(svc.getPublicConfig(), {
      enabled: true, url: 'http://127.0.0.1:9999', topic: 'handbrake-test', hasToken: false, tokenFromEnv: false,
    });

    const updated = await svc.updateConfig({
      enabled: false,
      url: 'http://127.0.0.1:9998/',
      topic: 'hbq-topic',
      token: 'tk_secret',
    });
    assert.equal(updated.enabled, false);
    assert.equal(updated.url, 'http://127.0.0.1:9998');
    assert.equal(updated.topic, 'hbq-topic');
    assert.equal(updated.hasToken, true);
    const cfgFile = JSON.parse(await fsp.readFile(path.join(dataDir, 'notifications.json'), 'utf8'));
    assert.deepEqual(cfgFile, { enabled: false, url: 'http://127.0.0.1:9998', topic: 'hbq-topic' });
    const secrets = JSON.parse(await fsp.readFile(secretsFile, 'utf8'));
    assert.equal(secrets.tmdbApiKey, 'tmdb-secret');
    assert.equal(secrets.ntfyToken, 'tk_secret');
    assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);

    const svc2 = createNotifyService({ dataDir, defaults: { url: 'http://127.0.0.1:1', topic: 'otro' } });
    const loaded2 = await svc2.load();
    assert.deepEqual(loaded2, { enabled: false, url: 'http://127.0.0.1:9998', topic: 'hbq-topic' });
    assert.equal(svc2.getPublicConfig().hasToken, true);

    // token vacío conserva el guardado; clearToken lo elimina sin tocar tmdbApiKey
    await svc2.updateConfig({ token: '' });
    assert.equal(svc2.getPublicConfig().hasToken, true);
    await svc2.updateConfig({ clearToken: true });
    assert.equal(svc2.getPublicConfig().hasToken, false);
    const secretsAfter = JSON.parse(await fsp.readFile(secretsFile, 'utf8'));
    assert.equal(secretsAfter.tmdbApiKey, 'tmdb-secret');
    assert.equal(secretsAfter.ntfyToken, undefined);
    assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);

    await assert.rejects(() => svc2.updateConfig({ url: 'ftp://malo' }), /http/);
    await assert.rejects(() => svc2.updateConfig({ topic: 'mal topic' }), /topic/);
    assert.equal(svc2.getPublicConfig().url, 'http://127.0.0.1:9998');
  } finally {
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('ntfy: envía completado y fallido con autenticación Bearer', async () => {
  const mock = await startMockNtfy();
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbq-notify-send-'));
  try {
    const svc = createNotifyService({
      dataDir,
      defaults: { enabled: true, url: mock.url, topic: 'hbq-send' },
      timeoutMs: 2000,
    });
    await svc.load();
    await svc.updateConfig({ token: 'tk_test' });

    const completed = await svc.notifyJob({
      id: 'job_ok',
      status: 'completed',
      output: 'Pelicula.CRF20.light.mkv',
      stats: { finalSize: 5 * 1024 * 1024 * 1024 },
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.status, 200);
    assert.equal(mock.calls.length, 1);
    const req1 = mock.calls[0];
    assert.equal(req1.method, 'POST');
    assert.equal(req1.url, '/');
    assert.equal(req1.headers.authorization, 'Bearer tk_test');
    assert.equal(req1.headers['content-type'], 'application/json');
    assert.deepEqual(req1.body, {
      topic: 'hbq-send',
      title: 'HandBrake Queue · Completado',
      message: 'Pelicula.CRF20.light.mkv\nCompletado correctamente · 5.000 GB',
      priority: 3,
      tags: ['white_check_mark'],
    });

    const failed = await svc.notifyJob({
      id: 'job_fail',
      status: 'failed',
      output: 'Mala.CRF20.off.mkv',
      error: 'HandBrakeCLI terminó con código 1',
    });
    assert.equal(failed.ok, true);
    const req2 = mock.calls[1];
    assert.equal(req2.body.title, 'HandBrake Queue · Fallido');
    assert.match(req2.body.message, /Mala\.CRF20\.off\.mkv\nFallido: HandBrakeCLI terminó con código 1/);
    assert.equal(req2.body.priority, 4);
    assert.deepEqual(req2.body.tags, ['warning']);

    // cancelado e interrumpido también se notifican
    const cancelled = await svc.notifyJob({ id: 'c', status: 'cancelled', output: 'C.mkv', error: 'Detenido por el usuario' });
    assert.equal(cancelled.ok, true);
    assert.equal(mock.calls[2].body.title, 'HandBrake Queue · Cancelado');
    assert.equal(mock.calls[2].body.priority, 3);
    const interrupted = await svc.notifyJob({ id: 'i', status: 'interrupted', output: 'I.mkv', error: 'La aplicación se reinició durante la codificación' });
    assert.equal(interrupted.ok, true);
    assert.equal(mock.calls[3].body.title, 'HandBrake Queue · Interrumpido');
    assert.equal(mock.calls[3].body.priority, 4);
  } finally {
    mock.server.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('ntfy: sin token envía en abierto; desactivado no envía; errores HTTP y Basic auth', async () => {
  const mock = await startMockNtfy((body) => {
    if (body && body.title === 'provocar-error') return { status: 401, body: { error: 'unauthorized' } };
    return { status: 200, body: { id: 'ok' } };
  });
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbq-notify-err-'));
  try {
    const svc = createNotifyService({ dataDir, defaults: { enabled: true, url: mock.url, topic: 'hbq-err' }, timeoutMs: 2000 });
    await svc.load();
    let res = await svc.notifyJob({ status: 'completed', output: 'X.mkv' });
    assert.equal(res.ok, true);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].headers.authorization, undefined, 'sin token no envía Authorization');

    await svc.updateConfig({ enabled: false, token: 'user:pass' });
    res = await svc.notifyJob({ status: 'completed', output: 'X.mkv' });
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'disabled');
    assert.equal(mock.calls.length, 1);

    await svc.updateConfig({ enabled: true });
    res = await svc.notifyJob({ status: 'completed', output: 'X.mkv' });
    assert.equal(res.ok, true);
    assert.equal(mock.calls[1].headers.authorization, `Basic ${Buffer.from('user:pass').toString('base64')}`);

    res = await svc.send({ title: 'provocar-error', message: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(res.error, 'unauthorized');
  } finally {
    mock.server.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});
