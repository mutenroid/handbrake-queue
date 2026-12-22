#!/usr/bin/env node
'use strict';

// Mock mínimo de TMDB para E2E local. Devuelve un resultado que coincide con
// la consulta y el año pedido, y sirve la imagen indicada en MOCK_POSTER_FILE.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const port = Number(process.env.MOCK_TMDB_PORT || 30610);
const imageFile = process.env.MOCK_POSTER_FILE || path.join(__dirname, 'tmp', 'mock-poster.jpg');
let image = null;
try { image = fs.readFileSync(imageFile); } catch { image = null; }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/3/search/')) {
    const kind = url.pathname.endsWith('/tv') ? 'tv' : 'movie';
    const query = url.searchParams.get('query') || 'Sin título';
    const year = url.searchParams.get('year') || '2000';
    const item = kind === 'tv'
      ? { id: 900, name: query, original_name: query, first_air_date: `${year}-01-01`, poster_path: '/mock.jpg' }
      : { id: 900, title: query, original_title: query, release_date: `${year}-01-01`, poster_path: '/mock.jpg' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [item] }));
    return;
  }
  if (url.pathname.startsWith('/t/p/w342/')) {
    if (image) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length });
      res.end(image);
    } else {
      res.writeHead(404); res.end();
    }
    return;
  }
  res.writeHead(404); res.end();
});

server.listen(port, '127.0.0.1', () => console.log(`mock TMDB en http://127.0.0.1:${port}`));
