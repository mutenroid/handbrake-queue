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
const FAKE_FFPROBE = path.join(__dirname, 'fake-ffprobe.cjs');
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
      FFPROBE_PATH: FAKE_FFPROBE,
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
  const mtimes = {
    'Dos.mkv': new Date('2026-01-01T10:00:00Z'),
    'Uno.mkv': new Date('2026-01-03T10:00:00Z'),
    'Tres.mkv': new Date('2026-01-05T10:00:00Z'),
    'falla.mkv': new Date('2026-01-02T10:00:00Z'),
    'sub/Cuatro.mkv': new Date('2026-01-06T10:00:00Z'),
  };
  for (const [name, mtime] of Object.entries(mtimes)) {
    const file = path.join(src, name);
    await fsp.writeFile(file, Buffer.from('fake video'));
    await fsp.utimes(file, mtime, mtime);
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

    // Ordenación por nombre y fecha (asc/desc), carpetas primero; por defecto mtime desc
    const fileNames = (entries) => entries.filter((e) => e.type === 'file').map((e) => e.name);
    let r = await api(base, '/api/files');
    assert.equal(r.data.sort, 'mtime');
    assert.equal(r.data.order, 'desc');
    assert.deepEqual(fileNames(r.data.entries), ['Tres.mkv', 'Uno.mkv', 'falla.mkv', 'Dos.mkv']);
    assert.equal(r.data.entries[0].name, 'sub');
    r = await api(base, '/api/files?sort=name&order=asc');
    assert.deepEqual(fileNames(r.data.entries), ['Dos.mkv', 'falla.mkv', 'Tres.mkv', 'Uno.mkv']);
    assert.equal(r.data.entries[0].name, 'sub');
    assert.equal(r.data.sort, 'name');
    r = await api(base, '/api/files?sort=name&order=desc');
    assert.deepEqual(fileNames(r.data.entries), ['Uno.mkv', 'Tres.mkv', 'falla.mkv', 'Dos.mkv']);
    assert.equal(r.data.entries[0].name, 'sub');
    r = await api(base, '/api/files?sort=mtime&order=asc');
    assert.deepEqual(fileNames(r.data.entries), ['Dos.mkv', 'falla.mkv', 'Uno.mkv', 'Tres.mkv']);
    assert.equal(r.data.sort, 'mtime');
    assert.equal(r.data.order, 'asc');
    assert.ok(Number.isFinite(r.data.entries[0].mtimeMs));
    r = await api(base, '/api/files?sort=mtime&order=desc');
    assert.deepEqual(fileNames(r.data.entries), ['Tres.mkv', 'Uno.mkv', 'falla.mkv', 'Dos.mkv']);

    // Escaneo previo de un archivo: pistas con nombre y características
    r = await api(base, '/api/scan', { method: 'POST', body: { input: 'Uno.mkv' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.meta.title.audio.length, 2);
    assert.equal(r.data.meta.title.audio[0].name, 'English DTS 5.1');
    assert.equal(r.data.meta.title.audio[1].languageCode, 'fra');
    assert.equal(r.data.meta.title.subtitles.length, 2);
    assert.equal(r.data.meta.title.subtitles[0].name, 'SDH');
    assert.equal(r.data.meta.title.subtitles[1].sourceName, 'PGS');
    assert.deepEqual(r.data.defaults.audioTracks, [1]);
    assert.deepEqual(r.data.defaults.subtitleTracks, [1, 2]);
    assert.equal(r.data.meta.title.chaptersCount, 2);
    // Forzar rescanneo de pistas
    r = await api(base, '/api/scan', { method: 'POST', body: { input: 'Uno.mkv', force: true } });
    assert.equal(r.status, 200);
    assert.equal(r.data.meta.title.audio.length, 2);
    // Recuento de elementos de subtítulos (metadatos + paquetes)
    r = await api(base, '/api/subtitle-counts', { method: 'POST', body: { input: 'Uno.mkv' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.counts, { 1: 12, 2: 5 });
    assert.equal(r.data.tracks[0].source, 'metadata');
    assert.equal(r.data.tracks[1].source, 'packets');
    r = await api(base, '/api/subtitle-counts', { method: 'POST', body: { input: 'noexiste.mkv' } });
    assert.equal(r.status, 404);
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
    for (const badCrf of [14, 26, 22.5, 80, 'abc']) {
      r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', crf: badCrf } });
      assert.equal(r.status, 400, `CRF inválido ${badCrf}`);
    }
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', denoise: 'hq3d' } });
    assert.equal(r.status, 400);
    // pistas inválidas
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', audioTracks: [3] } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', subtitleTracks: [-1] } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'Uno.mkv', output: 'X.mkv', audioTracks: '1' } });
    assert.equal(r.status, 400);
    r = await api(base, '/api/jobs', { method: 'POST', body: { input: 'noexiste.mkv', output: 'X.mkv' } });
    assert.equal(r.status, 404);

    // La cola NO arranca sola
    await sleep(250);
    r = await api(base, '/api/state');
    assert.equal(r.data.queueRunning, false);
    assert.equal(r.data.queuePaused, false);
    assert.equal(r.data.activeId, null);
    assert.equal(r.data.queue.length, 3);
    assert.equal(r.data.counts.pending, 3);
    assert.ok(Number.isFinite(r.data.storage.free) && r.data.storage.free > 0, 'espacio libre informado');
    assert.ok(r.data.storage.total >= r.data.storage.free, 'total de almacenamiento');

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
    assert.equal(j.summary.audio.selectedTracks.join(','), '1');
    assert.equal(j.summary.subtitles.source.length, 2);
    assert.match(j.summary.command, /--nlmeans=medium --nlmeans-tune film -q 22/);
    assert.match(j.summary.command, /-a 1 -E opus -B 256 -6 7point1 --keep-aname -s 1,2 --keep-subname --markers/);

    // Trabajo con selección manual de pistas: solo audio 2 y sin subtítulos
    r = await api(base, '/api/jobs', {
      method: 'POST',
      body: { input: 'Uno.mkv', output: 'Seleccion.mkv', crf: 15, denoise: 'strong', audioTracks: [2], subtitleTracks: [] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const selJob = r.data.job;
    assert.deepEqual(selJob.audioTracks, [2]);
    assert.deepEqual(selJob.subtitleTracks, []);
    assert.match(selJob.summary.command, /-a 2 -E opus -B 256 -6 7point1 --keep-aname -s none --markers/);
    assert.equal(selJob.summary.audio.source.length, 1);
    assert.equal(selJob.summary.audio.source[0].trackNumber, 2);
    assert.equal(selJob.summary.audio.omittedCount, 1);
    assert.equal(selJob.summary.subtitles.source.length, 0);
    assert.equal(selJob.summary.subtitles.omittedCount, 2);
    assert.match(selJob.summary.command, /-q 15/);
    r = await api(base, `/api/jobs/${selJob.id}`, { method: 'DELETE' });
    assert.equal(r.status, 200);
  });

  await t.test('inicio manual, pausa/reanudación de cola, edición y reordenación en curso', async () => {
    let r = await api(base, '/api/queue/start', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.queueRunning, true);
    assert.equal(r.data.queuePaused, false);
    await waitFor(async () => {
      const s = await api(base, '/api/state');
      return s.data.activeId === jobA.id && s.data.queue.find((j) => j.id === jobA.id).status === 'running';
    }, 'A en curso');
    await waitFor(async () => {
      const job = (await api(base, `/api/jobs/${jobA.id}`)).data.job;
      return job.progress && job.progress.percent > 0;
    }, 'progreso A');

    // no se puede eliminar un trabajo en curso
    r = await api(base, `/api/jobs/${jobA.id}`, { method: 'DELETE' });
    assert.equal(r.status, 409);

    // pausar cola pausa el trabajo activo y cambia a estado pausado
    r = await api(base, '/api/queue/pause', { method: 'POST' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.queueRunning, false);
    assert.equal(r.data.queuePaused, true);
    const pausedJob = r.data.queue.find((j) => j.id === jobA.id);
    assert.equal(pausedJob.status, 'paused');
    assert.ok(pausedJob.stats.pausedAt > 0);
    await sleep(350);

    // reanudar cola reanuda el trabajo activo
    r = await api(base, '/api/queue/start', { method: 'POST' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.queueRunning, true);
    assert.equal(r.data.queuePaused, false);
    const resumed = r.data.queue.find((j) => j.id === jobA.id);
    assert.equal(resumed.status, 'running');
    assert.ok(resumed.stats.pausedMs >= 250, `pausedMs=${resumed.stats.pausedMs}`);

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

  await t.test('detener cola: cancela el activo en marcha y en pausa, conserva pendientes', async () => {
    // Detener con A en marcha -> A failed y pendientes intactos
    let r = await api(base, '/api/queue/stop', { method: 'POST' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.queueRunning, false);
    assert.equal(r.data.queuePaused, false);
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === jobA.id && j.status === 'cancelled');
    }, 'A cancelado al detener cola');
    const histA = (await api(base, '/api/history')).data.jobs.find((j) => j.id === jobA.id);
    assert.match(histA.error, /detener la cola/i);
    assert.equal(fs.existsSync(path.join(dst, `.${jobA.output}.${jobA.id}.part.mkv`)), false, 'parcial de A eliminado');
    let st = (await api(base, '/api/state')).data;
    assert.equal(st.activeId, null);
    assert.equal(st.queueRunning, false);
    assert.equal(st.queuePaused, false);
    assert.deepEqual(st.queue.filter((j) => j.status === 'pending').map((j) => j.id), [jobC.id, jobB.id]);

    // Iniciar -> C en marcha; pausar cola -> C paused; detener -> C failed y B sigue pendiente
    r = await api(base, '/api/queue/start', { method: 'POST' });
    assert.equal(r.status, 200);
    await waitFor(async () => {
      const s = await api(base, '/api/state');
      return s.data.activeId === jobC.id && s.data.queue.find((j) => j.id === jobC.id).status === 'running';
    }, 'C en marcha');
    r = await api(base, '/api/queue/pause', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.data.queuePaused, true);
    assert.equal(r.data.queue.find((j) => j.id === jobC.id).status, 'paused');
    // eliminar un trabajo en pausa no está permitido
    r = await api(base, `/api/jobs/${jobC.id}`, { method: 'DELETE' });
    assert.equal(r.status, 409);
    r = await api(base, '/api/queue/stop', { method: 'POST' });
    assert.equal(r.status, 200);
    await waitFor(async () => {
      const h = await api(base, '/api/history');
      return h.data.jobs.some((j) => j.id === jobC.id && j.status === 'cancelled');
    }, 'C cancelado al detener cola en pausa');
    assert.equal(fs.existsSync(path.join(dst, `.${jobC.output}.${jobC.id}.part.mkv`)), false, 'parcial de C eliminado');
    await sleep(200);
    st = (await api(base, '/api/state')).data;
    assert.equal(st.activeId, null);
    assert.equal(st.queueRunning, false);
    assert.equal(st.queuePaused, false);
    assert.deepEqual(st.queue.map((j) => j.id), [jobB.id]);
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
