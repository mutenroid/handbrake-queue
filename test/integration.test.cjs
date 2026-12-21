'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FAKE_CLI = path.join(__dirname, 'fake-handbrake.cjs');
const PRESET_FILE = path.join(ROOT, 'presets', 'handbrake-preset.json');
const PRESET_NAME = 'NAS H.265 MKV 2160p60 Opus PSY-RD 0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitFor(fn, label, timeout = 8000, interval = 60) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeout) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`timeout esperando ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.cjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      VERSION: '0.1.0',
      HANDBRAKE_VERSION: '1.12.0',
      PRESET_FILE,
      PRESET_NAME,
      HANDBRAKE_CLI: FAKE_CLI,
      FAKE_ENCODE_MS: '900',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      const r = await fetch(`${base}/api/health`);
      return r.ok;
    }, 'arranque del servidor', 6000, 80);
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(`${err.message}\n${stderr}`);
  }
  return { child, base, port, getStderr: () => stderr };
}

async function stopServer(server) {
  if (!server || !server.child || server.child.exitCode !== null) return;
  server.child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => server.child.once('close', resolve)),
    sleep(4000).then(() => { try { server.child.kill('SIGKILL'); } catch { /* ignore */ } }),
  ]);
}

async function api(base, url, options = {}) {
  const opts = { ...options, headers: { ...(options.headers || {}) } };
  if (opts.body && typeof opts.body !== 'string') {
    opts.body = JSON.stringify(opts.body);
    opts.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(base + url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: res.status, data, text, headers: res.headers };
}

test('flujo completo de cola, pausa, cancelación, historial y persistencia', async (t) => {
  const baseTmp = path.join(ROOT, 'test', 'tmp', `integ-${process.pid}-${Date.now()}`);
  const src = path.join(baseTmp, 'src');
  const dst = path.join(baseTmp, 'dst');
  const dataDir = path.join(baseTmp, 'data');
  await fsp.mkdir(path.join(src, 'sub'), { recursive: true });
  await fsp.mkdir(dst, { recursive: true });
  for (const name of ['Uno.mkv', 'Dos.mkv', 'Tres.mkv', 'falla.mkv', 'sub/Cuatro.mkv']) {
    await fsp.writeFile(path.join(src, name), Buffer.from('fake video'));
  }
  let server = await startServer({ SOURCE_DIR: src, DEST_DIR: dst, DATA_DIR: dataDir });
  const { base } = server;
  t.after(async () => { await stopServer(server); });

  await t.test('config, health y listado de archivos', async () => {
    const cfg = await api(base, '/api/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.data.preset.name, PRESET_NAME);
    assert.equal(cfg.data.preset.defaultCrf, 20);
    assert.equal(cfg.data.preset.defaultDenoise, 'light');
    assert.equal(cfg.data.denoiseOptions.length, 4);
    const files = await api(base, '/api/files');
    assert.equal(files.status, 200);
    const names = files.data.entries.map((e) => e.name);
    assert.equal(names[0], 'sub', 'las carpetas van primero');
    assert.ok(names.includes('Uno.mkv'));
    assert.ok(files.data.entries.some((e) => e.type === 'dir' && e.name === 'sub'));
    assert.ok(files.data.entries.some((e) => e.type === 'file' && e.name === 'Uno.mkv'));
    const sub = await api(base, '/api/files?path=sub');
    assert.ok(sub.data.entries.some((e) => e.rel === 'sub/Cuatro.mkv'));
  });

  let jobA, jobB, jobC;

  await t.test('ajustes de refresco de interfaz (10 s por defecto, configurables)', async () => {
    let r = await api(base, '/api/settings');
    assert.equal(r.status, 200);
    assert.equal(r.data.settings.refreshIntervalSeconds, 10);
    assert.equal(r.data.defaults.refreshIntervalSeconds, 10);
    assert.equal(r.data.limits.refreshIntervalSeconds.min, 1);
    assert.equal(r.data.limits.refreshIntervalSeconds.max, 300);
    const cfg = await api(base, '/api/config');
    assert.equal(cfg.data.settings.refreshIntervalSeconds, 10);
    r = await api(base, '/api/settings', { method: 'PUT', body: { refreshIntervalSeconds: 2 } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.settings.refreshIntervalSeconds, 2);
    for (const bad of [0, 301, 1.5, 'abc']) {
      r = await api(base, '/api/settings', { method: 'PUT', body: { refreshIntervalSeconds: bad } });
      assert.equal(r.status, 400, `valor inválido ${bad}`);
    }
    r = await api(base, '/api/settings');
    assert.equal(r.data.settings.refreshIntervalSeconds, 2);
    const saved = JSON.parse(await fsp.readFile(path.join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(saved.refreshIntervalSeconds, 2);
  });

  await t.test('crear trabajos manuales, nombre por defecto y validaciones', async () => {
    // A: sin output -> nombre por defecto CRF22.medium
    let r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', crf: 22, denoise: 'medium' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    jobA = r.data.job;
    assert.equal(jobA.output, 'Uno.CRF22.medium.mkv');
    // B con salida explícita
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Dos.mkv', output: 'B.mkv', crf: 21, denoise: 'light' } });
    assert.equal(r.status, 201);
    jobB = r.data.job;
    // C denoise off
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'sub/Cuatro.mkv', output: 'C.mkv', crf: 20, denoise: 'off' } });
    assert.equal(r.status, 201);
    jobC = r.data.job;
    // validaciones
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'B.mkv' } });
    assert.equal(r.status, 409);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: '../fuera.mkv', output: 'X.mkv' } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: '../evil.mkv' } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mp4' } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', crf: 80 } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', denoise: 'hqdn3d' } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'noexiste.mkv', output: 'X.mkv' } });
    assert.equal(r.status, 404);

    // La cola NO arranca sola
    await sleep(250);
    r = await api(base, '/api/state');
    assert.equal(r.data.queueRunning, false);
    assert.equal(r.data.activeId, null);
    assert.equal(r.data.queue.length, 3);
    assert.equal(r.data.counts.pending, 3);

    // metadatos escaneados por fake scanner
    await waitFor(async () => {
      const s = await api(base, '/api/state');
      return s.data.queue.every((j) => j.metaStatus === 'ready');
    }, 'scan de metadatos', 5000);
    const j = (await api(base, `/api/jobs/${jobA.id}`)).data.job;
    assert.equal(j.meta.title.width, 3840);
    assert.match(j.summary.dimensions.storageText, /3840x2160 storage/);
    assert.equal(j.summary.video.denoiseMode, 'medium');
    assert.equal(j.summary.audio.source[0].languageCode, 'eng');
    assert.equal(j.summary.subtitles.source.length, 1);
    assert.match(j.summary.command, /--nlmeans=medium --nlmeans-tune film -q 22/);
  });

  await t.test('inicio manual, pausa/reanudación, edición y reordenación en curso', async () => {
    let r = await api(base, '/api/queue/start', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.queueRunning, true);
    await waitFor(async () => {
      const s = await api(base, '/api/state');
      return s.data.activeId === jobA.id && s.data.queue.find((j) => j.id === jobA.id).status === 'running';
    }, 'A en curso');
    await waitFor(async () => {
      const job = (await api(base, `/api/jobs/${jobA.id}`)).data.job;
      return job.progress && job.progress.percent > 0;
    }, 'progreso A');

    // pausar trabajo activo
    r = await api(base, `/api/jobs/${jobA.id}/pause`, { method: 'POST' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.job.status, 'paused');
    const pausedAt = (await api(base, `/api/jobs/${jobA.id}`)).data.job.stats.pausedAt;
    assert.ok(pausedAt > 0);
    await sleep(350);
    r = await api(base, `/api/jobs/${jobA.id}/resume`, { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.job.status, 'running');
    assert.ok(r.data.job.stats.pausedMs >= 250, `pausedMs=${r.data.job.stats.pausedMs}`);

    // editar B pendiente mientras A codifica
    r = await api(base, `/api/jobs/${jobB.id}`, { method: 'PATCH', body: { output: 'B.edit.mkv', crf: 23, denoise: 'off' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.job.output, 'B.edit.mkv');
    assert.equal(r.data.job.denoise, 'off');
    assert.match(r.data.job.summary.command, /--no-nlmeans/);
    assert.equal(r.data.job.summary.preset.modified, true);
    assert.ok(r.data.job.summary.preset.overrides.some((o) => o.label === 'Denoise'));

    // no se puede editar el activo
    r = await api(base, `/api/jobs/${jobA.id}`, { method: 'PATCH', body: { crf: 30 } });
    assert.equal(r.status, 409);

    // reordenar pendientes [C, B]
    r = await api(base, '/api/queue/reorder', { method: 'POST', body: { ids: [jobC.id, jobB.id] } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pending = r.data.queue.filter((j) => j.status === 'pending').map((j) => j.id);
    assert.deepEqual(pending, [jobC.id, jobB.id]);
  });

  await t.test('cancelar activo continúa con el siguiente; pausar cola evita arrancar', async () => {
    let r = await api(base, `/api/jobs/${jobA.id}/cancel`, { method: 'POST' });
    assert.equal(r.status, 200);
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === jobA.id && j.status === 'cancelled');
    }, 'A cancelado en historial');
    const tmpA = path.join(dst, `.${jobA.output}.${jobA.id}.part.mkv`);
    assert.equal(fs.existsSync(tmpA), false, 'el parcial de A debe limpiarse');
    // C debe arrancar automáticamente porque la cola sigue en marcha
    await waitFor(async () => {
      const s = await api(base, '/api/state');
      return s.data.activeId === jobC.id && s.data.queue.find((j) => j.id === jobC.id).status === 'running';
    }, 'C en curso tras cancelar A');

    // pausar cola (no el trabajo): C sigue, pero al cancelarlo no arranca B
    r = await api(base, '/api/queue/pause', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.queueRunning, false);
    r = await api(base, `/api/jobs/${jobC.id}/cancel`, { method: 'POST' });
    assert.equal(r.status, 200);
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === jobC.id && j.status === 'cancelled');
    }, 'C cancelado');
    await sleep(350);
    r = await api(base, '/api/state');
    assert.equal(r.data.activeId, null, 'B no debe arrancar con la cola pausada');
    assert.equal(r.data.queueRunning, false);
    const stillB = r.data.queue.find((j) => j.id === jobB.id);
    assert.equal(stillB.status, 'pending');
  });

  await t.test('completar B, estadísticas, log, historial, duplicar y eliminar', async () => {
    let r = await api(base, '/api/queue/start', { method: 'POST' });
    assert.equal(r.status, 200);
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === jobB.id && j.status === 'completed');
    }, 'B completado', 9000);
    // cola vacía -> se detiene
    await sleep(120);
    r = await api(base, '/api/state');
    assert.equal(r.data.queueRunning, false);
    assert.equal(r.data.queue.length, 0);

    const finalPath = path.join(dst, 'B.edit.mkv');
    assert.equal(fs.existsSync(finalPath), true);
    assert.ok(fs.statSync(finalPath).size > 0);
    assert.equal(fs.existsSync(path.join(dst, `.B.edit.mkv.${jobB.id}.part.mkv`)), false);

    const hist = (await api(base, '/api/history')).data.jobs;
    const b = hist.find((j) => j.id === jobB.id);
    assert.ok(b);
    assert.equal(b.stats.exitCode, 0);
    assert.ok(b.stats.decodeError === undefined);
    assert.ok(b.stats.finalSize > 0);
    assert.ok(b.timing.encodeMs >= 0);
    assert.equal(b.summary.video.denoiseMode, 'off');
    assert.match(b.summary.command, /--no-nlmeans/);

    // log accesible y descargable
    const logRes = await api(base, `/api/jobs/${jobB.id}/log`);
    assert.equal(logRes.status, 200);
    assert.match(logRes.headers.get('content-type'), /text\/plain/);
    assert.match(logRes.text, /--no-nlmeans/);
    assert.match(logRes.text, /Codificación completada correctamente/);
    const dl = await api(base, `/api/jobs/${jobB.id}/log?download=1`);
    assert.match(dl.headers.get('content-disposition') || '', /attachment/);

    // fallo de HandBrakeCLI -> failed en historial
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'falla.mkv', output: 'falla-out.mkv' } });
    assert.equal(r.status, 201);
    const failing = r.data.job;
    await api(base, '/api/queue/start', { method: 'POST' });
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === failing.id && j.status === 'failed');
    }, 'trabajo fallido');
    const failedHist = (await api(base, '/api/history')).data.jobs.find((j) => j.id === failing.id);
    assert.equal(failedHist.status, 'failed');
    assert.equal(fs.existsSync(path.join(dst, 'falla-out.mkv')), false);
    assert.equal(failedHist.error != null, true);
    assert.equal((await api(base, '/api/state')).data.queueRunning, false);

    // duplicar desde historial -> nueva pendiente, sin arrancar, con nombre único
    r = await api(base, `/api/history/${jobB.id}/duplicate`, { method: 'POST' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const dup = r.data.job;
    assert.equal(dup.status, 'pending');
    assert.equal(dup.output, 'B.edit (2).mkv');
    assert.equal(dup.crf, 23);
    assert.equal(dup.denoise, 'off');
    await sleep(200);
    const st = (await api(base, '/api/state')).data;
    assert.equal(st.queueRunning, false);
    assert.equal(st.activeId, null);
    assert.equal(st.queue.some((j) => j.id === dup.id), true);

    // eliminar del historial no borra el MKV
    const bLogPath = path.join(dataDir, b.logFile);
    assert.equal(fs.existsSync(bLogPath), true);
    r = await api(base, `/api/history/${jobB.id}`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.equal(fs.existsSync(bLogPath), false);
    assert.equal(fs.existsSync(finalPath), true);
    const hist2 = (await api(base, '/api/history')).data.jobs;
    assert.equal(hist2.some((j) => j.id === jobB.id), false);
    assert.equal(hist2.some((j) => j.id === jobA.id), true);
    assert.equal(hist2.some((j) => j.id === jobC.id), true);
  });

  await t.test('persistencia tras reinicio y recuperación de trabajo interrumpido', async () => {
    let st = (await api(base, '/api/state')).data;
    const pendingDup = st.queue.find((j) => j.status === 'pending');
    assert.ok(pendingDup);
    const histCountBefore = st.counts.history;
    await stopServer(server);
    server = await startServer({ SOURCE_DIR: src, DEST_DIR: dst, DATA_DIR: dataDir });
    st = (await api(server.base, '/api/state')).data;
    assert.equal(st.queueRunning, false);
    const sAfter = await api(server.base, '/api/settings');
    assert.equal(sAfter.data.settings.refreshIntervalSeconds, 2);
    assert.ok(st.queue.some((j) => j.id === pendingDup.id && j.status === 'pending'));
    assert.equal(st.counts.history, histCountBefore);
    const hist = (await api(server.base, '/api/history')).data.jobs;
    assert.ok(hist.some((j) => j.id === pendingDup.id) === false);

    // simular un trabajo que estaba ejecutándose al apagar
    await stopServer(server);
    const qPath = path.join(dataDir, 'queue.json');
    const queueDoc = JSON.parse(await fsp.readFile(qPath, 'utf8'));
    const job = queueDoc.jobs.find((j) => j.id === pendingDup.id);
    job.status = 'running';
    job.stats = { startedAt: Date.now() - 5000, pausedMs: 0, pausedAt: null };
    job.tmpRel = `.${job.output}.${job.id}.part.mkv`;
    queueDoc.queueRunning = true;
    await fsp.writeFile(qPath, JSON.stringify(queueDoc));
    const tmpFile = path.join(dst, job.tmpRel);
    await fsp.writeFile(tmpFile, 'partial');
    server = await startServer({ SOURCE_DIR: src, DEST_DIR: dst, DATA_DIR: dataDir });
    st = (await api(server.base, '/api/state')).data;
    assert.equal(st.queueRunning, false);
    assert.equal(st.queue.some((j) => j.id === pendingDup.id), false);
    const h = (await api(server.base, '/api/history')).data.jobs.find((j) => j.id === pendingDup.id);
    assert.ok(h);
    assert.equal(h.status, 'interrupted');
    assert.equal(fs.existsSync(tmpFile), false, 'se limpia el parcial interrumpido');
  });
});
