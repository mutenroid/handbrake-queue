'use strict';
/* Prueba E2E + capturas. Uso:
 *   NODE_PATH=/workspace/nashub/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
 *     BASE_URL=http://127.0.0.1:30602 node tools/e2e.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:30527';
const OUT = process.env.SHOTS_DIR || path.join(__dirname, '..', 'docs', 'screenshots');
fs.mkdirSync(OUT, { recursive: true });
const LONG_INPUT = '_ENG_Rambo.III.1988.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.Atmos.7.1-SpaceHD13.mkv';
if (process.env.E2E_SOURCE_DIR) {
  fs.writeFileSync(path.join(process.env.E2E_SOURCE_DIR, LONG_INPUT), 'fake video');
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}

async function waitFor(fn, label, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`timeout esperando ${label}`);
}

async function setCrf(page, value) {
  await page.locator('#crfRange').evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  await page.waitForFunction((v) => String(v) === (document.querySelector('#crfValue')?.textContent || '').trim(), value);
}

(async () => {
  const ntfyRequests = [];
  const ntfyServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = { raw }; }
      ntfyRequests.push({ url: req.url, auth: req.headers.authorization || '', contentType: req.headers['content-type'] || '', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'mock-ntfy-' + ntfyRequests.length }));
    });
  });
  await new Promise((resolve) => ntfyServer.listen(0, '127.0.0.1', resolve));
  const ntfyUrl = `http://127.0.0.1:${ntfyServer.address().port}`;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'es-ES' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept());
  let scanDelayMs = 0;
  let subtitleCountDelayMs = 0;
  await page.route('**/api/scan', async (route) => {
    if (scanDelayMs) await new Promise((resolve) => setTimeout(resolve, scanDelayMs));
    await route.continue();
  });
  await page.route('**/api/subtitle-counts', async (route) => {
    if (subtitleCountDelayMs) await new Promise((resolve) => setTimeout(resolve, subtitleCountDelayMs));
    await route.continue();
  });
  await page.route('**/api/apps', async (route) => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'public', 'nas-apps.json'), 'utf8');
    await route.fulfill({ status: 200, contentType: 'application/json', body });
  });

  const seedNotify = await ctx.request.put(`${BASE}/api/notifications`, {
    data: { enabled: true, url: ntfyUrl, topic: 'hbq-e2e', token: 'tk_e2e' },
  });
  assert(seedNotify.ok(), 'configurar ntfy de prueba');

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.topbar');
  const footer = await page.locator('.foot').innerText();
  assert(/HandBrake Queue/.test(footer) && /v0\.12\.2/.test(footer), `footer inesperado: ${footer}`);
  assert(/HandBrakeCLI 1\.12\.0/.test(footer), `versión HandBrake en footer: ${footer}`);
  assert(/libres/.test(await page.locator('#storageBadge').innerText()), 'espacio libre visible donde estaba la versión');
  assert((await page.locator('#viewQueue h2').innerText()).trim() === 'Estado actual', 'cabecera principal renombrada a Estado actual');
  assert((await page.locator('#btnStopQueue').isDisabled()), 'detener cola deshabilitado sin actividad');
  const initialUrl = page.url();
  await page.click('#appSwitcherBtn');
  await page.waitForSelector('#appMenu:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#appMenu .appmenu__item').length === 7);
  const menuItems = await page.locator('#appMenu .appmenu__item').evaluateAll((items) => items.map((item) => ({
    label: item.getAttribute('aria-label'),
    port: item.dataset.appPort,
    hasImg: Boolean(item.querySelector('img.appmenu__img')),
  })));
  assert(menuItems.length === 7, `menú de apps con 7 apps: ${JSON.stringify(menuItems)}`);
  assert(menuItems.some((a) => a.label === 'HandBrake Monitor' && a.port === '30502' && a.hasImg), 'HandBrake Monitor en el menú');
  assert(!menuItems.some((a) => a.label === 'HandBrake Queue'), 'la app actual no aparece en el menú');
  assert(menuItems.every((a) => a.hasImg), 'todas las apps del menú muestran favicon');
  assert((await page.locator('#appSwitcherBtn').getAttribute('aria-expanded')) === 'true', 'aria-expanded abierto');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#appMenu[hidden]', { state: 'hidden' });
  assert((await page.locator('#appSwitcherBtn').getAttribute('aria-expanded')) === 'false', 'aria-expanded cerrado');
  await page.click('#appSwitcherBtn');
  await page.waitForSelector('#appMenu:not([hidden])');
  await page.mouse.click(620, 420);
  await page.waitForSelector('#appMenu[hidden]', { state: 'hidden' });
  await page.click('#appSwitcherBtn');
  await page.waitForSelector('#appMenu:not([hidden])');
  await page.click('#appSwitcherBtn');
  await page.waitForSelector('#appMenu[hidden]', { state: 'hidden' });
  assert(page.url() === initialUrl, 'el menú no navega al abrir/cerrar');
  await page.screenshot({ path: path.join(OUT, '01-cola-vacia.png') });

  // Ajustes: refresco de interfaz 10 s por defecto, configurable (bajamos a 1 s para el E2E)
  await page.click('#navSettings');
  await page.waitForSelector('#viewSettings:not([hidden])');
  assert((await page.inputValue('#refreshInterval')) === '10', 'intervalo por defecto 10 s');
  assert(/por defecto:\s*10\s*s/i.test(await page.locator('#viewSettings').innerText()), 'default 10 s en ajustes');
  await page.waitForFunction(() => document.getElementById('notifyEnabled')?.checked === true);
  assert((await page.locator('#notifyUrl, #notifyTopic, #notifyToken, #notifyStatus, #notifyForm, #btnSaveNotify, #btnTestNotify').count()) === 0, 'Ajustes solo muestra el check de notificaciones');
  assert(/Avisar cuando un trabajo termine o se aborte/.test(await page.locator('#viewSettings').innerText()), 'texto del check de notificaciones');
  await page.uncheck('#notifyEnabled');
  await waitFor(async () => {
    const j = await (await ctx.request.get(`${BASE}/api/notifications`)).json();
    return j.config.enabled === false && j.config.url === ntfyUrl && j.config.topic === 'hbq-e2e' && j.config.hasToken === true;
  }, 'desactivar notificaciones conservando la configuración');
  await page.check('#notifyEnabled');
  await waitFor(async () => {
    const j = await (await ctx.request.get(`${BASE}/api/notifications`)).json();
    return j.config.enabled === true && j.config.url === ntfyUrl && j.config.topic === 'hbq-e2e' && j.config.hasToken === true;
  }, 'reactivar notificaciones conservando la configuración');
  const testResp = await ctx.request.post(`${BASE}/api/notifications/test`);
  assert(testResp.ok(), 'endpoint de prueba ntfy');
  await waitFor(() => ntfyRequests.some((r) => r.body && r.body.title === 'HandBrake Queue' && r.body.message === 'Notificación de prueba'), 'notificación de prueba ntfy');
  const testNtfy = ntfyRequests.find((r) => r.body && r.body.title === 'HandBrake Queue' && r.body.message === 'Notificación de prueba');
  assert(testNtfy.auth === 'Bearer tk_e2e' && testNtfy.body.topic === 'hbq-e2e', `petición ntfy de prueba: ${JSON.stringify(testNtfy)}`);
  await page.screenshot({ path: path.join(OUT, '01b-ajustes.png') });
  await page.fill('#refreshInterval', '1');
  await page.click('#btnSaveSettings');
  await page.waitForFunction(() => /cada 1 s/.test(document.querySelector('#settingsCurrent')?.textContent || ''), null, { timeout: 4000 });
  await page.click('#navQueue');
  await page.waitForSelector('#viewQueue:not([hidden])');

  // Crear primer trabajo mediante la interfaz
  await page.click('#btnNewJob');
  await page.waitForSelector('#jobModalBackdrop:not([hidden])');
  await page.waitForSelector('#browserList .browser-item');
  assert((await page.inputValue('#browserSort')) === 'mtime', 'orden por fecha por defecto');
  assert(/Descendente/.test(await page.locator('#browserOrder').innerText()), 'sentido descendente por defecto');
  await page.click('#browserOrder');
  await page.waitForFunction(() => /Ascendente/.test(document.querySelector('#browserOrder')?.textContent || ''));
  await page.waitForTimeout(150);
  await page.selectOption('#browserSort', 'name');
  await page.waitForTimeout(150);
  await page.click('#browserOrder');
  await page.waitForFunction(() => /Descendente/.test(document.querySelector('#browserOrder')?.textContent || ''));
  await page.waitForTimeout(150);
  // Volver a los valores por defecto para elegir el archivo
  await page.selectOption('#browserSort', 'mtime');
  await page.waitForTimeout(150);
  await page.click('#browserOrder');
  await page.waitForFunction(() => /Ascendente/.test(document.querySelector('#browserOrder')?.textContent || ''));
  await page.waitForTimeout(150);
  await page.click('#browserOrder');
  await page.waitForFunction(() => /Descendente/.test(document.querySelector('#browserOrder')?.textContent || ''));
  await page.waitForTimeout(150);

  scanDelayMs = 450;
  subtitleCountDelayMs = 1100;
  await page.locator('#browserList .browser-item', { hasText: 'Children Of Men' }).click();
  await page.waitForSelector('#scanStatus.scanning:not([hidden])');
  assert(/Escaneando pistas de audio, subtítulos y capítulos con HandBrakeCLI/.test(await page.locator('#scanStatus').innerText()), 'aviso durante el escaneo de pistas');
  const scanIndicator = page.locator('#scanStatus .scan-indicator');
  assert((await scanIndicator.count()) === 1, 'indicador animado durante el escaneo');
  assert((await scanIndicator.evaluate((el) => getComputedStyle(el).animationName)) === 'scan-spin', 'animación del indicador de escaneo');
  await page.waitForSelector('#trackEditors:not([hidden])');
  await page.waitForSelector('#scanStatus.counting:not([hidden])');
  assert(/Pistas detectadas\. Contando los elementos de cada subtítulo/.test(await page.locator('#scanStatus').innerText()), 'aviso durante el recuento de subtítulos');
  assert((await page.locator('#subtitleTrackList .sub-count-loading .mini-spinner').count()) === 2, 'indicador por subtítulo mientras calcula');
  assert(/Elementos: .*calculando…/.test((await page.locator('#subtitleTrackList').innerText()).replace(/\n/g, ' ')), 'cada subtítulo pendiente indica calculando');
  await page.screenshot({ path: path.join(OUT, '14-contando-subtitulos.png') });
  await page.waitForFunction(() => document.getElementById('scanStatus')?.hidden === true, null, { timeout: 5000 });
  scanDelayMs = 0;
  subtitleCountDelayMs = 0;
  assert((await page.locator('#audioTrackList .track-row').count()) === 2, 'deben aparecer 2 pistas de audio');
  assert((await page.locator('#subtitleTrackList .track-row').count()) === 2, 'deben aparecer 2 pistas de subtítulos');
  await page.waitForFunction(() => /Elementos: 12/.test(document.querySelector('#subtitleTrackList')?.innerText || '') && /Elementos: 5/.test(document.querySelector('#subtitleTrackList')?.innerText || ''), null, { timeout: 4000 });
  const metaBadges = await page.locator('#scanMetaLine .src-badge').allInnerTexts();
  for (const b of ['UHD', 'HEVC', 'DV']) assert(metaBadges.includes(b), `badge de origen "${b}" en ${JSON.stringify(metaBadges)}`);
  const tracksText = await page.locator('#trackEditors').innerText();
  for (const needle of ['English DTS 5.1', 'Français AC3 2.0', 'SDH', 'Forzados', '48000 Hz', 'PGS', 'Capítulos: 2', 'Elementos: 12', 'Elementos: 5', '1536 kbps', '384 kbps']) {
    assert(tracksText.includes(needle), `editor de pistas debe mostrar "${needle}": ${tracksText.slice(0, 700)}`);
  }
  assert(!/bps\b/.test(tracksText.replace(/kbps/g, '')), 'el bitrate de audio no debe mostrarse en bps');
  const crfLabel = await page.locator('#crfLabel').innerText();
  assert(!/entero/i.test(crfLabel) && !/15/.test(crfLabel), `etiqueta CRF sin rango: ${crfLabel}`);
  assert((await page.locator('#crfValue').evaluate((el) => el.tagName)) === 'OUTPUT', 'CRF debe ser una etiqueta de solo lectura');
  assert((await page.locator('input#crfValue').count()) === 0, 'no debe haber input de CRF que abra el teclado');
  assert((await page.locator('#btnReloadTracks').innerText()).trim() === '↻', 'recargar pistas solo muestra su icono');
  const filenameStyle = await page.locator('#scanMetaLine .track-meta-filename').evaluate((el) => ({ overflow: getComputedStyle(el).textOverflow, whiteSpace: getComputedStyle(el).whiteSpace, width: el.getBoundingClientRect().width, parentWidth: el.parentElement.getBoundingClientRect().width }));
  assert(filenameStyle.overflow === 'ellipsis' && filenameStyle.whiteSpace === 'nowrap' && filenameStyle.width <= filenameStyle.parentWidth + 1, `nombre de origen debe truncarse: ${JSON.stringify(filenameStyle)}`);
  const inputOverflow = await page.locator('#inputDisplay').evaluate((el) => getComputedStyle(el).textOverflow);
  assert(inputOverflow === 'ellipsis', 'input de origen debe usar elipsis');
  assert((await page.getAttribute('#btnReloadTracks', 'aria-label')) === 'Recargar pistas', 'aria-label de recargar pistas');
  // Quitar/añadir pistas: añadir audio 2 y quitar subtítulo 2 (spa)
  await page.click('[data-track-toggle="audio"][data-track="2"]');
  await page.waitForFunction(() => /2 de 2 seleccionadas/.test(document.querySelector('#audioTrackCount')?.textContent || ''));
  await page.click('[data-track-toggle="subtitle"][data-track="2"]');
  await page.waitForFunction(() => /1 de 2 seleccionada/.test(document.querySelector('#subtitleTrackCount')?.textContent || ''));
  const previewText = await page.locator('#commandPreview').textContent();
  assert(/-a 1,2 -E opus -B 256 -6 7point1 --keep-aname -s 1 --keep-subname --markers/.test(previewText), `preview: ${previewText}`);
  // Recargar pistas: restaura el escaneo y la selección por defecto
  await page.click('#btnReloadTracks');
  await page.waitForFunction(() => /1 de 2 seleccionada/.test(document.querySelector('#audioTrackCount')?.textContent || '') && /2 de 2 seleccionadas/.test(document.querySelector('#subtitleTrackCount')?.textContent || ''), null, { timeout: 5000 });
  await page.waitForFunction(() => /Elementos: 12/.test(document.querySelector('#subtitleTrackList')?.innerText || ''), null, { timeout: 4000 });
  // Volver a dejar la selección usada en el resto de la prueba
  await page.click('[data-track-toggle="audio"][data-track="2"]');
  await page.waitForFunction(() => /2 de 2 seleccionadas/.test(document.querySelector('#audioTrackCount')?.textContent || ''));
  await page.click('[data-track-toggle="subtitle"][data-track="2"]');
  await page.waitForFunction(() => /1 de 2 seleccionada/.test(document.querySelector('#subtitleTrackCount')?.textContent || ''));
  await setCrf(page, 22);
  await page.locator('input[name="denoise"][value="medium"]').check({ force: true });
  const outVal = await page.inputValue('#outputValue');
  assert(/Children Of Men 2006 2160p\.CRF22\.medium\.mkv/.test(outVal), `salida por defecto: ${outVal}`);
  await page.screenshot({ path: path.join(OUT, '02-nuevo-trabajo.png') });
  await page.click('#jobModalSubmit');
  await page.waitForSelector('#jobModalBackdrop[hidden]', { state: 'hidden' });
  await page.waitForSelector('#queueList .job-row');
  if (process.env.EXPECT_POSTERS === '1') {
    await page.waitForFunction(() => {
      const img = document.querySelector('#queueList .job-poster img');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 6000 });
  }
  await page.waitForFunction(() => /3840x2160 storage/.test(document.querySelector('#queueDetail')?.innerText || ''), null, { timeout: 5000 });

  // Segundo trabajo vía UI (off denoise)
  await page.click('#btnNewJob');
  await page.waitForSelector('#browserList .browser-item');
  await page.locator('#browserList .browser-item', { hasText: 'Rocky 1976' }).click();
  await page.waitForSelector('#trackEditors:not([hidden])');
  await setCrf(page, 20);
  await page.locator('input[name="denoise"][value="off"]').check({ force: true });
  await page.waitForFunction(() => /--no-nlmeans/.test(document.querySelector('#commandPreview')?.textContent || ''));
  await page.screenshot({ path: path.join(OUT, '03-nuevo-trabajo-off.png') });
  await page.click('#jobModalSubmit');
  await page.waitForSelector('#jobModalBackdrop[hidden]', { state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('#queueList .job-row').length === 2);

  // Zoom de carátula: lightbox sin seleccionar la fila; cierre con botón, fondo y Escape
  if (process.env.EXPECT_POSTERS === '1') {
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('#queueList .job-poster img')];
      return imgs.length === 2 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    }, null, { timeout: 6000 });
    const selectedBeforeZoom = await page.locator('#queueDetail .detail').getAttribute('data-detail-id');
    const firstRowId = await page.locator('#queueList .job-row').first().getAttribute('data-id');
    assert(firstRowId !== selectedBeforeZoom, 'el segundo trabajo debe quedar seleccionado tras crearlo');
    const firstPoster = page.locator('#queueList .job-row').first().locator('.job-poster[data-action="zoom-poster"]');
    await firstPoster.click();
    await page.waitForSelector('#posterLightbox:not([hidden])');
    await page.waitForFunction(() => {
      const img = document.getElementById('posterLightboxImg');
      return img && img.complete && img.naturalWidth > 0 && /^\/posters\//.test(img.getAttribute('src') || '');
    });
    const lightbox = await page.evaluate(() => ({
      caption: document.getElementById('posterLightboxCaption')?.textContent || '',
      alt: document.getElementById('posterLightboxImg')?.alt || '',
      detailId: document.querySelector('#queueDetail .detail')?.dataset.detailId || '',
      bodyLocked: document.body.classList.contains('lightbox-open'),
    }));
    assert(lightbox.caption.length > 0 && /Carátula/.test(lightbox.alt), `leyenda de la carátula: ${JSON.stringify(lightbox)}`);
    assert(lightbox.detailId === selectedBeforeZoom, 'pulsar la carátula no debe seleccionar la fila');
    assert(lightbox.bodyLocked, 'el lightbox bloquea el desplazamiento');
    await page.screenshot({ path: path.join(OUT, '12-poster-zoom.png') });
    await page.click('#posterLightboxClose');
    await page.waitForSelector('#posterLightbox[hidden]', { state: 'hidden' });
    await firstPoster.click();
    await page.waitForSelector('#posterLightbox:not([hidden])');
    await page.mouse.click(8, 8);
    await page.waitForSelector('#posterLightbox[hidden]', { state: 'hidden' });
    await firstPoster.click();
    await page.waitForSelector('#posterLightbox:not([hidden])');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#posterLightbox[hidden]', { state: 'hidden' });
    assert((await page.locator('#queueDetail .detail').getAttribute('data-detail-id')) === selectedBeforeZoom, 'cerrar el lightbox no cambia la selección');
  }

  // Seleccionar el primero y ver Summary
  await page.locator('#queueList .job-row', { hasText: 'Children Of Men' }).click();
  await page.waitForSelector('#queueDetail .detail');
  await page.screenshot({ path: path.join(OUT, '04-cola-summary.png') });
  const detailText = await page.locator('#queueDetail').innerText();
  assert(/NLMeans Medium/.test(detailText), 'summary debe mostrar NLMeans Medium');
  assert(/Opus/.test(detailText), 'summary debe mostrar audio Opus');
  assert(/Chapter Markers \(siempre\)/.test(detailText), 'summary debe mostrar capítulos siempre');
  assert(/English DTS 5\.1/.test(detailText) && /Français AC3 2\.0/.test(detailText), 'summary debe mostrar las pistas de audio elegidas');
  assert(/SDH/.test(detailText) && !/Forzados/.test(detailText), 'summary debe mostrar las pistas de subtítulos elegidas');
  const summaryBadges = await page.locator('#queueDetail .summary-row .src-badge').allInnerTexts();
  for (const b of ['UHD', 'HEVC', 'DV']) assert(summaryBadges.includes(b), `badge "${b}" en Summary: ${JSON.stringify(summaryBadges)}`);
  await page.waitForFunction(() => /Elementos:\s*12/.test(document.querySelector('#queueDetail')?.innerText || ''), null, { timeout: 5000 });

  // Editar pendiente desde detalle
  await page.locator('#queueDetail [data-action="edit"]').click();
  await page.waitForSelector('#jobModalBackdrop:not([hidden])');
  await page.waitForSelector('#trackEditors:not([hidden])');
  await setCrf(page, 21);
  await page.locator('input[name="denoise"][value="light"]').check({ force: true });
  await page.waitForFunction(() => document.querySelector('#outputValue')?.value === 'Children Of Men 2006 2160p.CRF21.light.mkv', null, { timeout: 3000 });
  await page.click('#jobModalSubmit');
  await page.waitForSelector('#jobModalBackdrop[hidden]', { state: 'hidden' });
  await page.waitForFunction(() => /Constant Quality 21 \(RF\)/.test(document.querySelector('#queueDetail')?.innerText || ''));
  await page.waitForFunction(() => /Denoise \(NLMeans Light\)/.test(document.querySelector('#queueDetail')?.innerText || ''));
  await page.waitForFunction(() => /Children Of Men 2006 2160p\.CRF21\.light\.mkv/.test(document.querySelector('#queueDetail')?.innerText || ''));
  await page.waitForFunction(() => /SDH/.test(document.querySelector('#queueDetail')?.innerText || '') && !/Forzados/.test(document.querySelector('#queueDetail')?.innerText || ''));

  // Duplicar un trabajo pendiente (sin codificar) desde el detalle y desde la fila
  const pendingState = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const pendingOriginal = pendingState.queue.find((j) => j.output === 'Children Of Men 2006 2160p.CRF21.light.mkv');
  assert(pendingOriginal && pendingOriginal.status === 'pending', 'trabajo pendiente original antes de duplicar');
  assert((await page.locator('#queueDetail [data-action="duplicate"]').count()) === 1, 'el detalle pendiente ofrece Duplicar como nuevo');
  await page.click('#queueDetail [data-action="duplicate"]');
  await page.waitForFunction(() => /Children Of Men 2006 2160p\.CRF21\.light \(2\)\.mkv/.test(document.querySelector('#queueList')?.innerText || ''), null, { timeout: 8000 });
  let dupState = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const pendingAfterDup = dupState.queue.find((j) => j.id === pendingOriginal.id);
  const pendingDup = dupState.queue.find((j) => j.output === 'Children Of Men 2006 2160p.CRF21.light (2).mkv');
  assert(pendingAfterDup && pendingAfterDup.status === 'pending', 'el pendiente original sigue pendiente');
  assert(pendingDup && pendingDup.status === 'pending' && pendingDup.crf === 21 && pendingDup.denoise === 'light', 'el duplicado pendiente conserva CRF y denoise');
  assert(JSON.stringify(pendingDup.audioTracks) === JSON.stringify(pendingOriginal.audioTracks) && JSON.stringify(pendingDup.subtitleTracks) === JSON.stringify(pendingOriginal.subtitleTracks), 'el duplicado pendiente conserva las pistas');
  assert((await page.locator('#queueDetail .detail').getAttribute('data-detail-id')) === pendingDup.id, 'el duplicado pendiente queda seleccionado');

  // Duplicar de nuevo un duplicado continúa la numeración (3) en vez de anidar (2)
  await page.click('#queueDetail [data-action="duplicate"]');
  await page.waitForFunction(() => /Children Of Men 2006 2160p\.CRF21\.light \(3\)\.mkv/.test(document.querySelector('#queueList')?.innerText || ''), null, { timeout: 8000 });
  dupState = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const pendingDup3 = dupState.queue.find((j) => j.output === 'Children Of Men 2006 2160p.CRF21.light (3).mkv');
  assert(pendingDup3 && pendingDup3.status === 'pending', 'segundo duplicado pendiente usa (3).mkv');

  // Botón ⧉ de duplicar en la fila de otro trabajo pendiente
  await page.locator('#queueList .job-row', { hasText: 'Rocky 1976' }).locator('[data-action="duplicate"]').click();
  await page.waitForFunction(() => /Rocky 1976 2160p\.CRF20\.off \(2\)\.mkv/.test(document.querySelector('#queueList')?.innerText || ''), null, { timeout: 8000 });
  dupState = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const rockyOrig = dupState.queue.find((j) => j.output === 'Rocky 1976 2160p.CRF20.off.mkv');
  const rockyDup = dupState.queue.find((j) => j.output === 'Rocky 1976 2160p.CRF20.off (2).mkv');
  assert(rockyOrig && rockyOrig.status === 'pending', 'Rocky original sigue pendiente');
  assert(rockyDup && rockyDup.status === 'pending' && rockyDup.denoise === 'off', 'duplicar desde la fila conserva los ajustes');

  // Limpiar los duplicados de prueba y dejar solo los dos trabajos originales
  for (const job of [pendingDup, pendingDup3, rockyDup]) {
    const del = await ctx.request.delete(`${BASE}/api/jobs/${job.id}`);
    assert(del.ok(), `eliminar duplicado de prueba ${job.id}: ${del.status()}`);
  }
  await page.waitForFunction((ids) => ids.every((id) => !document.querySelector(`#queueList .job-row[data-id="${id}"]`)), [pendingDup.id, pendingDup3.id, rockyDup.id], { timeout: 6000 });
  await page.waitForFunction(() => document.querySelectorAll('#queueList .job-row').length === 2, null, { timeout: 6000 });
  await page.locator('#queueList .job-row', { hasText: 'Children Of Men' }).click();
  await page.waitForFunction(() => /Constant Quality 21 \(RF\)/.test(document.querySelector('#queueDetail')?.innerText || ''));

  // Iniciar cola: manual (botón único Iniciar/Pausar/Reanudar)
  assert((await page.locator('#btnToggleQueue').innerText()).trim() === 'Iniciar', 'botón cola debe iniciar');
  await page.click('#btnToggleQueue');
  await page.waitForFunction(() => /codificando/i.test(document.querySelector('#queueDetail')?.innerText || ''), null, { timeout: 6000 });
  await page.waitForFunction(() => /fps/.test(document.querySelector('#queueList .progress-line')?.innerText || '') && /media/.test(document.querySelector('#queueList .progress-line')?.innerText || ''), null, { timeout: 6000 });
  await page.waitForFunction(() => /Codificando/.test(document.querySelector('#queueStateText')?.textContent || '') && !document.querySelector('#queueStateDot')?.hidden);
  await page.waitForFunction(() => {
    const t = document.querySelector('#queueSubtitle')?.textContent || '';
    return /\d+\.\d{2} (KB|MB|GB|TB)/.test(t) && /%/.test(t) && /fps/.test(t) && /pendiente/.test(t);
  }, null, { timeout: 6000 });
  const qSubText = await page.locator('#queueSubtitle').innerText();
  assert(!/Codificando/i.test(qSubText), `el estado general no debe repetir Codificando: ${qSubText}`);
  assert(/\d+\.\d{2} (KB|MB|GB|TB)/.test(qSubText), `el estado general debe mostrar el tamaño actual: ${qSubText}`);
  assert(/\d+\.\d+ %/.test(qSubText) && /fps/.test(qSubText) && /media/.test(qSubText), `el estado general conserva progreso y fps: ${qSubText}`);
  assert((await page.locator('#btnToggleQueue').innerText()).trim() === 'Pausar', 'botón cola debe pasar a Pausar');
  assert((await page.locator('#btnStopQueue').innerText()).trim() === 'Detener', 'botón detener sin la palabra cola');
  assert(!(await page.locator('#btnStopQueue').isDisabled()), 'detener cola habilitado durante codificación');
  const dotAnim = await page.locator('#queueStateDot').evaluate((el) => getComputedStyle(el).animationName);
  assert(dotAnim && dotAnim !== 'none', `punto animado en codificación: ${dotAnim}`);
  const progressLine = await page.locator('#queueList .progress-line').first().innerText();
  assert(/fps/.test(progressLine) && /media/.test(progressLine), `progreso debe mostrar fps actual y media: ${progressLine}`);
  assert(/fps/.test(await page.locator('#queueDetail .detail-sub').innerText()), 'cabecera del detalle debe mostrar fps');
  // No hay pausa ni eliminar por trabajo activo, ni botones de cola dentro del detalle
  assert((await page.locator('#queueList .job-row.active-job [data-action]:not([data-action="zoom-poster"])').count()) === 0, 'fila activa sin acciones por trabajo');
  assert((await page.locator('#queueDetail [data-action="remove"], #queueDetail [data-action="pause"], #queueDetail [data-action="cancel"], #queueDetail [data-action="toggle-queue"], #queueDetail [data-action="stop-queue"]').count()) === 0, 'detalle activo sin acciones de pausa/eliminar/detener');
  // Detener cola (botón global) exige confirmación
  await page.click('#btnStopQueue');
  await page.waitForSelector('#confirmBackdrop:not([hidden])');
  assert(/Detener cola/.test(await page.locator('#confirmTitle').innerText()), 'diálogo de confirmación al detener cola');
  await page.click('#confirmCancel');
  await page.waitForSelector('#confirmBackdrop[hidden]', { state: 'hidden' });
  await page.waitForFunction(() => /codificando/i.test(document.querySelector('#queueDetail')?.innerText || ''));

  // Duplicar el trabajo en curso como nuevo pendiente sin detener la codificación
  const activeStateBefore = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const activeIdBefore = activeStateBefore.activeId;
  const activeJobBefore = activeStateBefore.queue.find((j) => j.id === activeIdBefore);
  assert(activeIdBefore && activeJobBefore && activeJobBefore.status === 'running', 'trabajo activo antes de duplicar');
  await page.waitForSelector('#queueDetail [data-action="duplicate"]');
  await page.click('#queueDetail [data-action="duplicate"]');
  await page.waitForFunction((id) => {
    const activeRow = document.querySelector(`#queueList .job-row[data-id="${id}"]`);
    return activeRow && activeRow.classList.contains('active-job')
      && [...document.querySelectorAll('#queueList .job-row')].some((row) => row.dataset.id !== id && /\(2\)\.mkv/.test(row.innerText));
  }, activeIdBefore, { timeout: 8000 });
  const afterDupState = await (await ctx.request.get(`${BASE}/api/state`)).json();
  const activeAfterDup = afterDupState.queue.find((j) => j.id === activeIdBefore);
  const dupJob = afterDupState.queue.find((j) => j.id !== activeIdBefore && /\(2\)\.mkv/.test(j.output));
  assert(activeAfterDup && activeAfterDup.status === 'running' && afterDupState.activeId === activeIdBefore, 'el trabajo original sigue codificando tras duplicar');
  assert(dupJob && dupJob.status === 'pending', 'el duplicado queda pendiente');
  assert(dupJob.input === activeJobBefore.input && dupJob.crf === activeJobBefore.crf && dupJob.denoise === activeJobBefore.denoise, 'el duplicado conserva entrada y ajustes');
  assert(JSON.stringify(dupJob.audioTracks) === JSON.stringify(activeJobBefore.audioTracks) && JSON.stringify(dupJob.subtitleTracks) === JSON.stringify(activeJobBefore.subtitleTracks), 'el duplicado conserva pistas');
  assert(dupJob.output === activeJobBefore.output.replace(/\.mkv$/i, ' (2).mkv'), `salida duplicada esperada: ${dupJob.output}`);
  assert((await page.locator('#queueDetail .detail').getAttribute('data-detail-id')) === dupJob.id, 'el duplicado queda seleccionado en la cola');
  await page.screenshot({ path: path.join(OUT, '13-duplicar-activo.png') });
  await ctx.request.delete(`${BASE}/api/jobs/${dupJob.id}`);
  await page.waitForFunction((id) => !document.querySelector(`#queueList .job-row[data-id="${id}"]`), dupJob.id, { timeout: 6000 });
  await page.locator('#queueList .job-row.active-job').click();
  await page.waitForFunction(() => /codificando/i.test(document.querySelector('#queueDetail')?.innerText || ''));

  await page.click('#queueDetail [data-tab="statistics"]');
  // Pulsar el trabajo en codificación abre Statistics por defecto
  await page.locator('#queueList .job-row:not(.active-job)').click();
  await page.locator('#queueList .job-row.active-job').click();
  await page.waitForFunction(() => document.querySelector('#queueDetail .tab-btn.active')?.textContent === 'Statistics');
  await page.waitForFunction(() => /Start Time/.test(document.querySelector('#queueDetail')?.innerText || ''));
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, '05-cola-statistics.png') });

  // Pausar cola (botón global) y reanudar
  await page.click('#btnToggleQueue');
  await page.waitForFunction(() => /pausado/i.test(document.querySelector('#queueDetail')?.innerText || ''));
  await page.waitForFunction(() => /En pausa/.test(document.querySelector('#queueStateText')?.textContent || ''));
  assert((await page.locator('#btnToggleQueue').innerText()).trim() === 'Reanudar', 'botón cola debe cambiar a Reanudar');
  assert((await page.locator('#queueDetail [data-action="toggle-queue"], #queueDetail [data-action="stop-queue"]').count()) === 0, 'detalle sin botones de cola');
  assert((await page.locator('#queueDetail [data-action="remove"]').count()) === 0, 'no se puede eliminar un trabajo en pausa');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, '06-cola-pausado.png') });
  await page.click('#btnToggleQueue');
  await page.waitForFunction(() => /codificando/i.test(document.querySelector('#queueDetail')?.innerText || ''));
  assert((await page.locator('#btnToggleQueue').innerText()).trim() === 'Pausar', 'botón cola vuelve a Pausar');

  // Activity Log
  await page.click('#queueDetail [data-tab="log"]');
  await page.waitForFunction(() => /fake flags/.test(document.querySelector('#queueDetail')?.innerText || ''), null, { timeout: 4000 });
  await page.screenshot({ path: path.join(OUT, '07-cola-log.png') });

  // Esperar a que terminen los dos trabajos (el segundo es más corto: fake 5s cada uno)
  await page.waitForFunction(() => document.querySelectorAll('#queueList .job-row').length === 0, null, { timeout: 15000 });
  assert((await page.locator('#queueStateDot').isHidden()), 'indicador oculto al terminar la cola');
  assert((await page.locator('#btnToggleQueue').innerText()).trim() === 'Iniciar', 'botón vuelve a Iniciar');
  assert((await page.locator('#btnStopQueue').isDisabled()), 'detener cola deshabilitado al terminar');
  await waitFor(() => {
    const list = ntfyRequests.filter((r) => r.body && r.body.title === 'HandBrake Queue · Completado');
    return list.length >= 2 && list.some((r) => /Children Of Men 2006/.test(r.body.message || '')) && list.some((r) => /Rocky 1976/.test(r.body.message || ''));
  }, 'notificaciones ntfy de trabajos completados');
  const completedNtfy = ntfyRequests.filter((r) => r.body && r.body.title === 'HandBrake Queue · Completado');
  assert(completedNtfy.length === 2, `dos notificaciones de completado sin duplicados: ${completedNtfy.length}`);
  for (const req of completedNtfy) {
    assert(req.auth === 'Bearer tk_e2e' && req.body.topic === 'hbq-e2e', `autenticación/topic ntfy: ${JSON.stringify(req)}`);
    assert(/Completado correctamente/.test(req.body.message) && /KB|MB|GB/.test(req.body.message) && req.body.priority === 3 && req.body.tags.includes('white_check_mark'), `notificación de completado: ${JSON.stringify(req)}`);
  }
  await page.click('#navHistory');
  await page.waitForFunction(() => document.querySelectorAll('#historyList .job-row').length >= 2, null, { timeout: 5000 });
  if (process.env.EXPECT_POSTERS === '1') {
    await page.waitForFunction(() => {
      const img = document.querySelector('#historyList .job-poster img');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 6000 });
    await page.locator('#historyList .job-poster[data-action="zoom-poster"]').first().click();
    await page.waitForSelector('#posterLightbox:not([hidden])');
    await page.waitForFunction(() => {
      const img = document.getElementById('posterLightboxImg');
      return img && img.complete && img.naturalWidth > 0;
    });
    await page.keyboard.press('Escape');
    await page.waitForSelector('#posterLightbox[hidden]', { state: 'hidden' });
    assert((await page.locator('#historyDetail .detail').count()) === 0, 'pulsar la carátula en el historial no debe seleccionar la fila');
  }
  await page.screenshot({ path: path.join(OUT, '08-historial.png') });
  await page.locator('#historyList .job-row').first().click();
  await page.waitForSelector('#historyDetail .detail');
  await page.click('#historyDetail [data-tab="statistics"]');
  await page.waitForFunction(() => /File Size/.test(document.querySelector('#historyDetail')?.innerText || ''));
  await page.screenshot({ path: path.join(OUT, '09-historial-detalle.png') });
  const histText = await page.locator('#historyDetail').innerText();
  assert(/completado/i.test(histText), 'detalle de historial debe mostrar Completado');
  assert(/Duplicar como nuevo/.test(histText), 'acciones de historial');

  // Duplicar -> vuelve a cola con pendiente sin iniciar
  await page.click('#historyDetail [data-action="duplicate"]');
  await page.waitForFunction(() => !document.querySelector('#viewQueue').hidden, null, { timeout: 4000 });
  await page.waitForSelector('#queueList .job-row');

  // Búsqueda y filtros de historial
  await page.click('#navHistory');
  await page.fill('#historySearch', 'Rocky');
  await page.waitForFunction(() => document.querySelectorAll('#historyList .job-row').length === 1);
  assert(/Rocky/.test(await page.locator('#historyList').innerText()), 'filtro de búsqueda');
  await page.fill('#historySearch', '');
  // En historial, pulsar otro trabajo abre Summary por defecto
  await page.waitForFunction(() => document.querySelectorAll('#historyList .job-row').length >= 2);
  await page.locator('#historyList .job-row').nth(0).click();
  await page.waitForSelector('#historyDetail .detail');
  await page.click('#historyDetail [data-tab="statistics"]');
  await page.locator('#historyList .job-row').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#historyDetail .tab-btn.active')?.textContent === 'Summary');

  // Móvil: cola + detalle + footer + nombres largos sin desbordar
  const longResp = await ctx.request.post(`${BASE}/api/jobs`, { data: { input: LONG_INPUT, crf: 20, denoise: 'light' } });
  assert(longResp.ok(), 'crear trabajo de nombre largo para prueba móvil');
  const mobile = await ctx.newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(BASE, { waitUntil: 'networkidle' });
  await mobile.waitForSelector('.topbar');
  await mobile.waitForFunction(() => document.querySelectorAll('#queueList .job-row').length >= 2);
  const noOverflowList = await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  assert(noOverflowList, 'la lista móvil no debe desbordar horizontalmente con nombres largos');
  await mobile.screenshot({ path: path.join(OUT, '10-movil-cola.png') });
  await mobile.locator('#queueList .job-row', { hasText: '_ENG_Rambo.III' }).click();
  await mobile.waitForSelector('#queueDetail .detail');
  await mobile.waitForFunction(() => document.body.classList.contains('mobile-detail'));
  const noOverflowDetail = await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  assert(noOverflowDetail, 'el detalle móvil no debe desbordar horizontalmente');
  const mfoot = await mobile.locator('.foot').innerText();
  assert(/HandBrake Queue/.test(mfoot) && /v0\.12\.2/.test(mfoot), `footer móvil con versión: ${mfoot}`);
  assert(/HandBrakeCLI 1\.12\.0/.test(mfoot), 'footer móvil con versión HandBrakeCLI');
  const storageBadge = await mobile.locator('#storageBadge').innerText();
  assert(/libres/.test(storageBadge), `espacio libre en cabecera móvil: ${storageBadge}`);
  await mobile.screenshot({ path: path.join(OUT, '11-movil-detalle.png') });
  await mobile.click('#queueDetail [data-action="back"]');
  await mobile.waitForFunction(() => !document.body.classList.contains('mobile-detail'));

  // Eliminar un trabajo del historial en móvil vuelve al listado del historial
  await mobile.click('#navHistory');
  await mobile.waitForFunction(() => document.querySelectorAll('#historyList .job-row').length >= 2);
  const historyBefore = await mobile.locator('#historyList .job-row').count();
  await mobile.locator('#historyList .job-row').first().click();
  await mobile.waitForSelector('#historyDetail .detail');
  await mobile.click('#historyDetail [data-action="delete-history"]');
  await mobile.waitForSelector('#confirmBackdrop:not([hidden])');
  await mobile.click('#confirmAccept');
  await mobile.waitForSelector('#confirmBackdrop[hidden]', { state: 'hidden' });
  await mobile.waitForFunction((n) => document.querySelectorAll('#historyList .job-row').length === n - 1, historyBefore);
  await mobile.waitForFunction(() => !document.body.classList.contains('mobile-detail'));
  assert(!(await mobile.locator('#historyDetailPane').isVisible()), 'el detalle debe ocultarse tras eliminar');
  assert((await mobile.locator('#historyList').isVisible()), 'listado del historial visible tras eliminar');

  // Limpiar el pendiente duplicado para dejar el entorno de prueba limpio
  const st = await (await ctx.request.get(`${BASE}/api/state`)).json();
  for (const j of st.queue.filter((x) => x.status === 'pending')) {
    await ctx.request.delete(`${BASE}/api/jobs/${j.id}`);
  }

  // Aborto automático: HandBrakeCLI falla y debe notificarse como fallido
  if (process.env.E2E_SOURCE_DIR) {
    fs.writeFileSync(path.join(process.env.E2E_SOURCE_DIR, 'falla.mkv'), 'fake video');
    const beforeFail = ntfyRequests.length;
    const failResp = await ctx.request.post(`${BASE}/api/jobs`, { data: { input: 'falla.mkv', crf: 20, denoise: 'off' } });
    assert(failResp.ok(), 'crear trabajo que fallará automáticamente');
    const failJob = (await failResp.json()).job;
    const startFail = await ctx.request.post(`${BASE}/api/queue/start`);
    assert(startFail.ok(), 'iniciar cola para trabajo que falla');
    await waitFor(async () => {
      const h = await (await ctx.request.get(`${BASE}/api/history`)).json();
      return h.jobs.some((j) => j.id === failJob.id && j.status === 'failed');
    }, 'trabajo fallido automáticamente');
    await waitFor(() => ntfyRequests.slice(beforeFail).some((r) => r.body && r.body.title === 'HandBrake Queue · Fallido'), 'notificación ntfy de fallo automático');
    const failNtfy = ntfyRequests.slice(beforeFail).filter((r) => r.body && r.body.title === 'HandBrake Queue · Fallido');
    assert(failNtfy.length === 1, `notificación de fallo única: ${failNtfy.length}`);
    assert(/falla\.CRF20\.off\.mkv/.test(failNtfy[0].body.message || '') && /Fallido/.test(failNtfy[0].body.message || '') && failNtfy[0].body.priority === 4 && failNtfy[0].body.tags.includes('warning'), `notificación de fallo: ${JSON.stringify(failNtfy[0])}`);
  }

  // Eliminar directamente desde la X de una fila del historial (sin seleccionar la fila)
  await page.click('#navHistory');
  await page.waitForFunction(() => [...document.querySelectorAll('#historyList .job-row')].some((row) => /falla\.CRF20\.off\.mkv/.test(row.innerText)), null, { timeout: 5000 });
  const histRowsBefore = await page.locator('#historyList .job-row').count();
  const selectionBeforeDelete = (await page.locator('#historyDetail .detail').count())
    ? await page.locator('#historyDetail .detail').getAttribute('data-detail-id')
    : null;
  const failRow = page.locator('#historyList .job-row', { hasText: 'falla.CRF20.off.mkv' });
  assert((await failRow.locator('[data-action="delete-history"]').count()) === 1, 'X para eliminar en la fila del historial');
  await failRow.locator('[data-action="delete-history"]').click();
  await page.waitForSelector('#confirmBackdrop:not([hidden])');
  assert(/Eliminar del historial/.test(await page.locator('#confirmTitle').innerText()), 'confirmación al eliminar desde la X del historial');
  await page.click('#confirmAccept');
  await page.waitForSelector('#confirmBackdrop[hidden]', { state: 'hidden' });
  await page.waitForFunction((n) => document.querySelectorAll('#historyList .job-row').length === n - 1, histRowsBefore, { timeout: 5000 });
  const selectionAfterDelete = (await page.locator('#historyDetail .detail').count())
    ? await page.locator('#historyDetail .detail').getAttribute('data-detail-id')
    : null;
  assert(selectionAfterDelete === selectionBeforeDelete, 'la X del historial no cambia la fila seleccionada');
  assert(!(await page.locator('#historyList').innerText()).includes('falla.CRF20.off.mkv'), 'fila eliminada del historial');

  if (errors.length) throw new Error(`Errores de navegador:\n${errors.join('\n')}`);
  console.log('E2E OK · capturas en', OUT);
  await browser.close();
  await new Promise((resolve) => ntfyServer.close(resolve));
})().catch((err) => { console.error(err); process.exit(1) });
