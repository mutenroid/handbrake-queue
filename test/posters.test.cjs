'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createPosterService, parseName, scoreCandidate } = require('../lib/posters');

function startMockTmdb() {
  const calls = [];
  const image = Buffer.alloc(4096, 0xab);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/3/search/')) {
      calls.push({ path: url.pathname, query: url.searchParams.get('query'), api_key: url.searchParams.get('api_key'), language: url.searchParams.get('language'), year: url.searchParams.get('year') });
      const q = String(url.searchParams.get('query') || '').toLowerCase();
      const kind = url.pathname.endsWith('/tv') ? 'tv' : 'movie';
      let results = [];
      if (kind === 'movie' && q.includes('rocky')) {
        results = [
          { id: 99, title: 'Rocky II', original_title: 'Rocky II', release_date: '1979-06-15', poster_path: '/rocky2.jpg' },
          { id: 1366, title: 'Rocky', original_title: 'Rocky', release_date: '1976-11-21', poster_path: '/rocky.jpg' },
        ];
      } else if (kind === 'movie' && q.includes('rambo iii')) {
        results = [{ id: 1369, title: 'Rambo III', original_title: 'Rambo III', release_date: '1988-05-25', poster_path: '/rambo3.jpg' }];
      } else if (kind === 'tv' && q.includes('breaking bad')) {
        results = [{ id: 1396, name: 'Breaking Bad', original_name: 'Breaking Bad', first_air_date: '2008-01-20', poster_path: '/bb.jpg' }];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
      return;
    }
    if (url.pathname.startsWith('/t/p/w342/')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(image);
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, calls, image });
    });
  });
}

test('parseName extrae películas y series del nombre del fichero', () => {
  assert.deepEqual(parseName('Rocky.1976.2160p.BluRay.REMUX.HEVC.DTS-HD.MA.5.1-FGT.mkv'), { kind: 'movie', title: 'Rocky', year: 1976 });
  assert.deepEqual(parseName('_ENG_Rambo.III.1988.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.Atmos.7.1-SpaceHD13.mkv'), { kind: 'movie', title: 'Rambo III', year: 1988 });
  assert.deepEqual(parseName('_ENG_Saving Private Ryan (1998) [2160p.Blu-Ray.Remux.H265.DV.HDR10+.TrueHD.7.1.Atmos.Hybrid].mkv'), { kind: 'movie', title: 'Saving Private Ryan', year: 1998 });
  assert.deepEqual(parseName('Breaking.Bad.S01E02.1080p.BluRay.mkv'), { kind: 'tv', title: 'Breaking Bad', year: null });
  assert.deepEqual(parseName('Serie - 3x08 - Titulo.mkv'), { kind: 'tv', title: 'Serie', year: null });
  assert.deepEqual(parseName('.Rocky.1976.2160p.mkv.job_abc123.part.mkv'), { kind: 'movie', title: 'Rocky', year: 1976 });
});

test('scoreCandidate combina título y año', () => {
  assert.ok(scoreCandidate('Rocky', '1976-11-21', 'Rocky', 1976) > 1);
  assert.ok(scoreCandidate('Rocky', '1976-11-21', 'Rambo', 1976) < 0.5);
  assert.ok(scoreCandidate('Rocky II', '1979-06-15', 'Rocky', 1976) < scoreCandidate('Rocky', '1976-11-21', 'Rocky', 1976));
});

test('posters: busca en TMDB, descarga imagen y cachea resultados', async () => {
  const mock = await startMockTmdb();
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbq-posters-'));
  try {
    await fsp.writeFile(path.join(dataDir, 'secrets.json'), JSON.stringify({ tmdbApiKey: 'testkey' }));
    const service = createPosterService({
      dataDir,
      apiBase: `http://127.0.0.1:${mock.port}/3`,
      imageBase: `http://127.0.0.1:${mock.port}/t/p/w342`,
      apiKey: null,
      timeoutMs: 3000,
    });
    const rocky = await service.lookup('Rocky.1976.2160p.BluRay.mkv');
    assert.equal(rocky.poster, '/posters/1366.jpg');
    assert.equal(rocky.tmdbId, 1366);
    assert.equal(rocky.matched, 'Rocky');
    assert.equal(rocky.year, '1976');
    assert.equal(rocky.kind, 'movie');
    assert.equal(fs.statSync(path.join(dataDir, 'posters', '1366.jpg')).size, 4096);

    const callsAfterRocky = mock.calls.length;
    assert.ok(callsAfterRocky >= 1);
    const req = mock.calls.find((c) => c.query === 'Rocky');
    assert.equal(req.api_key, 'testkey');
    assert.equal(req.language, 'es-ES');
    assert.equal(req.year, '1976');

    // caché: segunda consulta no llama a la API
    const again = await service.lookup('Rocky.1976.2160p.otroRelease.mkv');
    assert.equal(again.poster, '/posters/1366.jpg');
    assert.equal(mock.calls.length, callsAfterRocky);

    // series
    const bb = await service.lookup('Breaking.Bad.S01E02.1080p.mkv');
    assert.equal(bb.kind, 'tv');
    assert.equal(bb.poster, '/posters/1396.jpg');
    assert.equal(bb.matched, 'Breaking Bad');
    assert.ok(mock.calls.some((c) => c.path === '/3/search/tv' && c.query === 'Breaking Bad'));

    // negativo cacheado
    const miss = await service.lookup('Titulo Inexistente 2025.mkv');
    assert.equal(miss.poster, undefined);
    const callsAfterMiss = mock.calls.length;
    await service.lookup('Titulo Inexistente 2025.mkv');
    assert.equal(mock.calls.length, callsAfterMiss);

    // fichero servible y ruta protegida
    const info = service.fileFor('/posters/1366.jpg');
    assert.ok(info && info.file.endsWith('1366.jpg'));
    assert.equal(service.fileFor('/posters/../secrets.json'), null);
    assert.equal(service.fileFor('/posters/abc.jpg'), null);
  } finally {
    mock.server.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('posters sin clave TMDB no consulta la red', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hbq-posters-nokey-'));
  try {
    const service = createPosterService({
      dataDir,
      apiBase: 'http://127.0.0.1:1/3',
      imageBase: 'http://127.0.0.1:1/t/p/w342',
      apiKey: '',
      fetchImpl: async () => { throw new Error('no debe llamarse a fetch'); },
    });
    const res = await service.lookup('Rocky.1976.mkv');
    assert.equal(res.poster, undefined);
  } finally {
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});
