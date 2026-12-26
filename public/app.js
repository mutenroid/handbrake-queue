(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

  let config = null;
  let state = null;
  let historyJobs = [];
  let view = 'queue';
  let queueSelectedId = null;
  let historySelectedId = null;
  let detailTab = 'summary';
  let logState = { jobId: null, text: '', fetchedAt: 0 };
  let autoScrollLog = true;
  let historyFilter = { q: '', status: 'all' };
  let polling = false;
  const subtitleCountsCache = new Map();
  let queueDetailSig = '';
  let historyDetailSig = '';
  let lastHistoryCount = -1;
  let historyLoaded = false;
  let toastSeq = 0;
  let pollTimer = null;
  let pollIntervalMs = 10000;
  let settings = { refreshIntervalSeconds: 10 };
  let settingsDefaults = { refreshIntervalSeconds: 10 };
  let settingsLimits = { refreshIntervalSeconds: { min: 1, max: 300 } };
  const NOTIFY_STORAGE_KEY = 'hbq.browserNotify.v1';
  const NOTIFY_CLAIM_KEY = 'hbq.notified.v1';
  let notifyConfig = loadNotifyConfig();
  let knownHistoryIds = new Set();
  let historyBaselineReady = false;
  let lightboxOpen = false;
  let lightboxTrigger = null;

  const modal = {
    open: false,
    mode: 'create',
    jobId: null,
    input: '',
    outputTouched: false,
    crf: 20,
    denoise: 'light',
    browserOpen: false,
    browserPath: '',
    browserEntries: [],
    browserLoading: false,
    browserSort: 'mtime',
    browserOrder: 'desc',
    scanToken: 0,
    scanStatus: 'idle',
    scanError: null,
    meta: null,
    sourceBadges: [],
    audioTracks: [],
    subtitleTracks: [],
    subtitleCounts: {},
    subtitleCountsStatus: 'idle',
    subtitleCountsError: null,
    submitting: false,
  };

  // --------------------------------------------------------------- utilidades
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function renderSourceBadges(badges) {
    if (!Array.isArray(badges) || !badges.length) return '';
    return `<div class="source-badges">${badges.map((b) => `<span class="src-badge ${esc(b.tone || '')}" title="${esc(b.title || b.label || '')}">${esc(b.label || '')}</span>`).join('')}</div>`;
  }

  function formatSpace(bytes) {
    if (!Number.isFinite(Number(bytes))) return '—';
    let value = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    const text = value >= 100 || i === 0 ? String(Math.round(value)) : value.toFixed(1).replace('.', ',');
    return `${text} ${units[i]}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(Number(bytes))) return '—';
    let value = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return `${value.toFixed(value >= 10 || i === 0 ? 2 : 2)} ${units[i]}`;
  }

  // ------------------------------------------------------------- notificaciones
  function defaultNotifyConfig() {
    return { enabled: true };
  }

  function loadNotifyConfig() {
    try {
      const raw = JSON.parse(localStorage.getItem(NOTIFY_STORAGE_KEY) || 'null');
      if (raw && typeof raw === 'object') return { enabled: raw.enabled !== false };
    } catch { /* localStorage no disponible o valor inválido */ }
    return defaultNotifyConfig();
  }

  function notifySupported() {
    return typeof Notification !== 'undefined';
  }

  function updateNotifyStatus(extra = '') {
    const el = $('notifyStatus');
    if (!el) return;
    if (extra) { el.textContent = extra; return; }
    if (!notifySupported()) {
      el.textContent = 'Este navegador no soporta notificaciones.';
      const testBtn = $('btnTestNotify');
      if (testBtn) testBtn.disabled = true;
      return;
    }
    const perm = Notification.permission;
    const state = notifyConfig.enabled ? 'Avisos activados' : 'Avisos desactivados';
    let msg;
    if (perm === 'granted') msg = 'Permiso concedido. Chrome mostrará una notificación al completar o abortar un trabajo.';
    else if (perm === 'denied') msg = 'Permiso bloqueado en Chrome. Actívalo en los ajustes del sitio y pulsa «Permitir notificaciones» o recarga.';
    else msg = 'Permiso sin conceder. Pulsa «Permitir notificaciones» y acepta el diálogo de Chrome.';
    const secure = (typeof window !== 'undefined' && !window.isSecureContext)
      ? ' La página se sirve por HTTP: Chrome puede exigir HTTPS o una excepción de origen seguro.'
      : '';
    el.textContent = `${state}. ${msg}${secure}`;
    const permBtn = $('btnNotifyPermission');
    if (permBtn) {
      permBtn.disabled = perm === 'granted';
      permBtn.textContent = perm === 'granted' ? 'Permiso concedido' : 'Permitir notificaciones';
    }
    const testBtn = $('btnTestNotify');
    if (testBtn) testBtn.disabled = perm !== 'granted';
  }

  function claimNotification(id) {
    if (!id) return false;
    try {
      const raw = JSON.parse(localStorage.getItem(NOTIFY_CLAIM_KEY) || '[]');
      const list = Array.isArray(raw) ? raw : [];
      if (list.includes(id)) return false;
      list.push(id);
      localStorage.setItem(NOTIFY_CLAIM_KEY, JSON.stringify(list.slice(-200)));
      return true;
    } catch {
      return true;
    }
  }

  function notificationForJob(job) {
    const status = job.status;
    const meta = {
      completed: { title: 'HandBrake Queue · Completado', detail: 'Completado correctamente' },
      failed: { title: 'HandBrake Queue · Fallido', detail: 'Fallido' },
      cancelled: { title: 'HandBrake Queue · Cancelado', detail: 'Cancelado' },
      interrupted: { title: 'HandBrake Queue · Interrumpido', detail: 'Interrumpido' },
    }[status] || { title: 'HandBrake Queue · Trabajo finalizado', detail: statusLabel(status) };
    let detail = meta.detail;
    const size = job.stats && (job.stats.finalSize != null ? job.stats.finalSize : job.stats.fileSize);
    if (status === 'completed' && Number(size) > 0) detail += ` · ${formatBytes(size)}`;
    else if (status !== 'completed' && job.error) detail += `: ${job.error}`;
    return { title: meta.title, message: `${job.output}\n${detail}` };
  }

  function showBrowserNotification(title, message, opts = {}) {
    if (!opts.force && !notifyConfig.enabled) return false;
    if (!notifySupported() || Notification.permission !== 'granted') return false;
    try {
      const n = new Notification(title, {
        body: message,
        icon: new URL('/icon.svg', location.href).href,
        tag: `hbq-${opts.jobId || Date.now()}`,
        requireInteraction: Boolean(opts.requireInteraction),
      });
      n.onclick = () => {
        try { window.focus(); n.close(); } catch { /* ignore */ }
      };
      return true;
    } catch {
      return false;
    }
  }

  function notifyTerminalJob(job) {
    if (!job || !notifyConfig.enabled) return;
    const info = notificationForJob(job);
    if (notifySupported() && Notification.permission === 'granted') {
      if (!claimNotification(job.id)) return;
      showBrowserNotification(info.title, info.message, {
        jobId: job.id,
        requireInteraction: job.status !== 'completed',
      });
      return;
    }
    if (typeof document !== 'undefined' && !document.hidden) {
      toast(`${info.title}: ${job.output}`, job.status === 'completed' ? 'success' : 'error');
    }
  }

  function formatDurationMs(ms) {
    if (!Number.isFinite(Number(ms)) || Number(ms) < 0) return '—';
    const total = Math.floor(Number(ms) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(Number(seconds)) || Number(seconds) < 0) return '—';
    return formatDurationMs(Number(seconds) * 1000);
  }

  function formatDateTime(ms) {
    if (!ms) return '—';
    try {
      return new Date(ms).toLocaleString('es-ES', {
        weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
    } catch {
      return new Date(ms).toLocaleString();
    }
  }

  function formatShortDate(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleString('es-ES', {
        day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    } catch {
      return new Date(ms).toLocaleDateString();
    }
  }

  function formatDecimal(n, digits = 2) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return v.toFixed(digits);
  }

  const STATUS_LABELS = {
    pending: 'Pendiente',
    running: 'Codificando',
    paused: 'Pausado',
    completed: 'Completado',
    failed: 'Fallido',
    cancelled: 'Cancelado',
    interrupted: 'Interrumpido',
  };

  function statusLabel(s) { return STATUS_LABELS[s] || s || '—'; }

  function badgeStatus(s) {
    return `<span class="badge-status st-${esc(s)}">${esc(statusLabel(s))}</span>`;
  }

  function denoiseShort(d) {
    return d === 'off' ? 'Off' : d ? d[0].toUpperCase() + d.slice(1) : '—';
  }

  function toast(message, type = '') {
    const wrap = $('toastWrap');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    const id = ++toastSeq;
    el.dataset.toastId = String(id);
    wrap.appendChild(el);
    setTimeout(() => { try { el.remove(); } catch { /* ignore */ } }, 3600);
  }

  let confirmResolver = null;

  function settleConfirm(result) {
    const resolver = confirmResolver;
    confirmResolver = null;
    $('confirmBackdrop').hidden = true;
    if (resolver) resolver(result);
  }

  function uiConfirm({ title = 'Confirmar', message, confirmLabel = 'Aceptar', cancelLabel = 'Cancelar' }) {
    if (confirmResolver) settleConfirm(false);
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message || '';
    $('confirmAccept').textContent = confirmLabel;
    $('confirmCancel').textContent = cancelLabel;
    $('confirmBackdrop').hidden = false;
    setTimeout(() => { try { $('confirmCancel').focus(); } catch { /* ignore */ } }, 0);
    return new Promise((resolve) => { confirmResolver = resolve; });
  }

  function openPosterLightbox(src, caption) {
    if (!src) return;
    lightboxTrigger = document.activeElement;
    const box = $('posterLightbox');
    const img = $('posterLightboxImg');
    const cap = $('posterLightboxCaption');
    img.src = src;
    img.alt = caption ? `Carátula de ${caption}` : 'Carátula';
    cap.textContent = caption || '';
    box.hidden = false;
    lightboxOpen = true;
    document.body.classList.add('lightbox-open');
    setTimeout(() => { try { $('posterLightboxClose').focus(); } catch { /* ignore */ } }, 0);
  }

  function closePosterLightbox() {
    if (!lightboxOpen) return;
    lightboxOpen = false;
    $('posterLightbox').hidden = true;
    $('posterLightboxImg').removeAttribute('src');
    $('posterLightboxCaption').textContent = '';
    document.body.classList.remove('lightbox-open');
    const trigger = lightboxTrigger;
    lightboxTrigger = null;
    if (trigger && document.contains(trigger)) {
      try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  function fpsSummary(progress) {
    const pr = progress || {};
    const fps = Number(pr.fps);
    const avg = Number(pr.avgFps);
    const parts = [];
    if (Number.isFinite(fps) && fps > 0) parts.push(`${fps.toFixed(2)} fps`);
    if (Number.isFinite(avg) && avg > 0) parts.push(`media ${avg.toFixed(2)} fps`);
    return parts.join(' · ');
  }

  async function api(url, options = {}) {
    const opts = { ...options, headers: { ...(options.headers || {}) } };
    if (opts.body && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
      opts.headers['Content-Type'] = 'application/json';
    }
    let resp;
    try {
      resp = await fetch(url, opts);
    } catch (err) {
      throw new Error(`No se pudo conectar con el servidor: ${err.message}`);
    }
    let data = null;
    const text = await resp.text();
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!resp.ok) {
      throw new Error((data && data.error) || `Error HTTP ${resp.status}`);
    }
    return data;
  }

  function selectedQueueJob() {
    if (!state || !queueSelectedId) return null;
    return state.queue.find((j) => j.id === queueSelectedId) || null;
  }

  function selectedHistoryJob() {
    if (!historySelectedId) return null;
    return historyJobs.find((j) => j.id === historySelectedId) || null;
  }

  function selectedJob() {
    return view === 'history' ? selectedHistoryJob() : selectedQueueJob();
  }

  // ------------------------------------------------------------------ cabecera
  function renderHeader() {
    if (!state) return;
    const totalQueue = state.queue.length;
    $('queueCount').textContent = String(totalQueue);
    $('historyCount').textContent = String(state.counts.history);
    const hb = $('handbrakeBadge');
    hb.textContent = `HandBrakeCLI ${state.handbrakeVersion || '—'}${state.handbrakeAvailable ? '' : ' · sin binario'}`;
    const active = state.queue.find((j) => j.id === state.activeId);
    const pendingCount = state.counts.pending;
    const stateBadge = $('queueStateBadge');
    const stateText = $('queueStateText');
    const stateDot = $('queueStateDot');
    stateBadge.classList.remove('running', 'paused');
    stateDot.hidden = true;
    if (active) {
      const pr = active.progress || {};
      const pct = Number.isFinite(Number(pr.percent)) ? ` · ${Number(pr.percent).toFixed(1)} %` : '';
      const paused = active.status === 'paused';
      stateBadge.classList.add(paused ? 'paused' : 'running');
      stateText.textContent = `${paused ? 'En pausa' : 'Codificando'}${pct}`;
      stateDot.hidden = false;
      const fps = fpsSummary(pr);
      stateBadge.title = `${active.output}${fps ? ` · ${fps}` : ''}`;
    } else if (state.queuePaused) {
      stateBadge.classList.add('paused');
      stateText.textContent = 'Cola en pausa';
      stateDot.hidden = false;
      stateBadge.title = 'Cola en pausa';
    } else if (state.queueRunning) {
      stateBadge.classList.add('running');
      stateText.textContent = 'Cola iniciando…';
      stateDot.hidden = false;
      stateBadge.title = 'La cola está en marcha';
    } else {
      stateText.textContent = 'Cola detenida';
      stateBadge.title = 'Cola detenida';
    }

    const storageBadge = $('storageBadge');
    const free = state.storage && state.storage.free;
    const total = state.storage && state.storage.total;
    if (Number.isFinite(Number(free)) && Number(free) > 0) {
      storageBadge.textContent = `${formatSpace(free)} libres`;
      storageBadge.title = `${formatSpace(free)} libres de ${formatSpace(total)} en ${state.storageLabel || (config && config.destLabel) || 'destino'}`;
    } else {
      storageBadge.textContent = '— libres';
      storageBadge.title = 'Espacio libre no disponible';
    }

    const btnToggle = $('btnToggleQueue');
    const btnStop = $('btnStopQueue');
    if (state.queueRunning) {
      btnToggle.textContent = 'Pausar';
      btnToggle.className = 'btn btn-warn';
      btnToggle.disabled = false;
    } else if (state.queuePaused) {
      btnToggle.textContent = 'Reanudar';
      btnToggle.className = 'btn btn-success';
      btnToggle.disabled = false;
    } else {
      btnToggle.textContent = 'Iniciar';
      btnToggle.className = 'btn btn-success';
      btnToggle.disabled = pendingCount === 0;
    }
    btnStop.disabled = !(state.queueRunning || state.queuePaused || Boolean(active));

    const qSub = $('queueSubtitle');
    if (active) {
      const pr = active.progress || {};
      const stats = active.stats || {};
      const pct = Number.isFinite(Number(pr.percent)) ? `${Number(pr.percent).toFixed(2)} %` : 'en curso';
      const size = stats.finalSize != null ? stats.finalSize : stats.fileSize;
      const sizeText = Number.isFinite(Number(size)) ? formatBytes(size) : '';
      const fps = fpsSummary(pr);
      const parts = [active.output, pct];
      if (sizeText) parts.push(sizeText);
      if (fps) parts.push(fps);
      if (pendingCount) parts.push(`${pendingCount} pendiente${pendingCount === 1 ? '' : 's'}`);
      qSub.textContent = parts.join(' · ');
    } else if (pendingCount > 0) {
      qSub.textContent = `${pendingCount} trabajo${pendingCount === 1 ? '' : 's'} pendiente${pendingCount === 1 ? '' : 's'} · la cola no arranca hasta pulsar «Iniciar»`;
    } else {
      qSub.textContent = 'Sin trabajos en cola';
    }
  }

  function renderFooter() {
    if (!config) return;
    $('appVersion').textContent = `v${config.app.version}`;
    $('settingsAppVersion').textContent = `${config.app.name} v${config.app.version}`;
    $('footerHandbrake').textContent = `HandBrakeCLI ${config.app.handbrakeVersion}`;
    $('sourcePrefixLabel').textContent = config.sourceLabel;
    $('destPrefixLabel').textContent = `${config.destLabel.replace(/\/+$/, '')}/`;
    $('defaultCrfHint').textContent = String(config.preset.defaultCrf);
  }

  // ------------------------------------------------------------- lista de cola
  function jobProgressBar(job) {
    const pr = job.progress || {};
    const pct = Number.isFinite(Number(pr.percent)) ? Math.max(0, Math.min(100, Number(pr.percent))) : 0;
    const cls = job.status === 'paused' ? 'paused' : job.status === 'completed' ? 'completed' : job.status === 'failed' ? 'failed' : '';
    const live = job.status === 'running' || job.status === 'paused';
    const fps = live ? fpsSummary(pr) : '';
    return `
      <div class="progress-track"><div class="progress-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
      <div class="progress-line">
        <span>${live ? `${pct.toFixed(2)} %${fps ? ` · ${esc(fps)}` : ''}` : ''}</span>
        <span>${job.status === 'running' && pr.etaText ? `ETA ${esc(pr.etaText)}` : ''}</span>
      </div>`;
  }

  function jobPosterHtml(job) {
    const title = [job.posterTitle, job.posterYear].filter(Boolean).join(' · ');
    if (job.poster) {
      const caption = title || 'Carátula';
      const label = title ? `Ampliar carátula de ${title}` : 'Ampliar carátula';
      return `<button type="button" class="job-poster poster-zoom" data-action="zoom-poster" data-poster="${esc(job.poster)}" data-caption="${esc(caption)}" title="${esc(label)}" aria-label="${esc(label)}"><img src="${esc(job.poster)}" alt="${esc(title ? `Carátula de ${title}` : 'Carátula')}" loading="lazy"></button>`;
    }
    return `<div class="job-poster placeholder" title="${esc(job.posterCheckedAt ? 'Sin carátula en TMDB' : 'Buscando carátula en TMDB…')}" aria-hidden="true">🎞</div>`;
  }

  function queueRowHtml(job, index, pendingList) {
    const selected = job.id === queueSelectedId ? 'selected' : '';
    const activeCls = job.id === state.activeId ? 'active-job' : '';
    const isPending = job.status === 'pending';
    const pIndex = pendingList.findIndex((j) => j.id === job.id);
    let actions = '';
    if (isPending) {
      actions += `<button class="icon-btn" data-action="move-up" data-id="${esc(job.id)}" title="Subir" aria-label="Subir" ${pIndex <= 0 ? 'disabled' : ''}>↑</button>`;
      actions += `<button class="icon-btn" data-action="move-down" data-id="${esc(job.id)}" title="Bajar" aria-label="Bajar" ${pIndex < 0 || pIndex >= pendingList.length - 1 ? 'disabled' : ''}>↓</button>`;
      actions += `<button class="icon-btn" data-action="duplicate" data-id="${esc(job.id)}" title="Duplicar como nuevo" aria-label="Duplicar como nuevo">⧉</button>`;
      actions += `<button class="icon-btn" data-action="remove" data-id="${esc(job.id)}" title="Quitar de la cola" aria-label="Quitar de la cola">✕</button>`;
    }
    const showProgress = ['running', 'paused', 'completed', 'failed'].includes(job.status);
    return `
      <div class="job-row ${selected} ${activeCls}" data-id="${esc(job.id)}" data-kind="queue" role="button" tabindex="0">
        <div class="job-row-main">
          ${jobPosterHtml(job)}
          <div class="job-body">
            <div class="job-row-top">
              <div class="job-name">${esc(job.output)}</div>
              <div class="job-row-actions">${actions}</div>
            </div>
            <div class="job-meta">
              ${badgeStatus(job.status)}
              <span class="chip">CRF ${esc(job.crf)}</span>
              <span class="chip">${esc(denoiseShort(job.denoise))}</span>
              ${job.status === 'paused' ? '<span class="chip">en pausa</span>' : ''}
            </div>
            <div class="detail-sub" style="font-size:11px">${esc(job.input)}</div>
            ${showProgress ? jobProgressBar(job) : ''}
          </div>
        </div>
      </div>`;
  }

  function renderQueueList() {
    if (!state) return;
    const list = $('queueList');
    const pendingList = state.queue.filter((j) => j.status === 'pending');
    $('queueListTitle').textContent = state.queue.length ? `${state.queue.length} trabajo${state.queue.length === 1 ? '' : 's'} en cola` : 'Cola vacía';
    $('queueListHint').textContent = pendingList.length ? `${pendingList.length} pendiente${pendingList.length === 1 ? '' : 's'}` : '';
    if (!state.queue.length) {
      list.innerHTML = `<div class="list-empty"><div class="big">📭</div>No hay trabajos en la cola.<br>Pulsa «Nuevo trabajo» para preparar una codificación.</div>`;
      return;
    }
    const ordered = [];
    const activeJob = state.queue.find((j) => j.id === state.activeId);
    if (activeJob) ordered.push(activeJob);
    for (const j of state.queue) if (j.id !== (activeJob && activeJob.id)) ordered.push(j);
    // pending in queue order; non-pending after active
    list.innerHTML = ordered.map((job) => queueRowHtml(job, 0, pendingList)).join('');
  }

  // ------------------------------------------------------------- lista historial
  function visibleHistory() {
    const q = historyFilter.q.trim().toLowerCase();
    return historyJobs.filter((job) => {
      if (historyFilter.status !== 'all' && job.status !== historyFilter.status) return false;
      if (!q) return true;
      return String(job.output || '').toLowerCase().includes(q)
        || String(job.input || '').toLowerCase().includes(q)
        || String(job.status || '').toLowerCase().includes(q);
    }).sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
  }

  function historyRowHtml(job) {
    const selected = job.id === historySelectedId ? 'selected' : '';
    const started = job.timing && job.timing.startedAt;
    const ended = job.timing && job.timing.endedAt;
    const dur = job.timing && job.timing.encodeMs != null ? formatDurationMs(job.timing.encodeMs) : '—';
    const size = job.stats && (job.stats.finalSize || job.stats.fileSize);
    const date = ended || job.updatedAt || job.createdAt;
    return `
      <div class="job-row ${selected}" data-id="${esc(job.id)}" data-kind="history" role="button" tabindex="0">
        <div class="job-row-main">
          ${jobPosterHtml(job)}
          <div class="job-body">
            <div class="job-row-top">
              <div class="job-name">${esc(job.output)}</div>
            </div>
            <div class="job-meta">
              ${badgeStatus(job.status)}
              <span class="chip">CRF ${esc(job.crf)}</span>
              <span class="chip">${esc(denoiseShort(job.denoise))}</span>
              ${size ? `<span class="chip">${esc(formatBytes(size))}</span>` : ''}
            </div>
            <div class="detail-sub" style="font-size:11px">${esc(job.input)}</div>
            <div class="progress-line"><span>${esc(formatDateTime(date))}</span><span>${started ? esc(dur) : ''}</span></div>
          </div>
        </div>
      </div>`;
  }

  function renderHistoryList() {
    const list = $('historyList');
    $('historyCount').textContent = String(historyJobs.length);
    if (!historyLoaded) {
      list.innerHTML = `<div class="list-empty">Cargando historial…</div>`;
      return;
    }
    const visible = visibleHistory();
    $('historyListTitle').textContent = historyJobs.length ? `${visible.length} de ${historyJobs.length}` : 'Historial vacío';
    $('historySubtitle').textContent = historyJobs.length
      ? `${historyJobs.length} trabajo${historyJobs.length === 1 ? '' : 's'} finalizado${historyJobs.length === 1 ? '' : 's'}`
      : 'Todavía no hay trabajos finalizados';
    $('historyListHint').textContent = '';
    if (!historyJobs.length) {
      list.innerHTML = `<div class="list-empty"><div class="big">🗂️</div>Aún no hay trabajos completados, fallidos o cancelados.</div>`;
      return;
    }
    if (!visible.length) {
      list.innerHTML = `<div class="list-empty">Ningún trabajo coincide con los filtros.</div>`;
      return;
    }
    list.innerHTML = visible.map(historyRowHtml).join('');
  }

  // --------------------------------------------------------------- detalle
  function audioTrackText(a) {
    const parts = [];
    if (a.codecName) parts.push(a.codecName);
    if (a.channelLayout) parts.push(a.channelLayout);
    else if (a.channelCount) parts.push(`${a.channelCount} canales`);
    if (a.bitRate && a.bitRate > 1000) parts.push(`${Math.round(a.bitRate / 1000)} kbps`);
    if (a.sampleRate) parts.push(`${a.sampleRate} Hz`);
    const lang = a.description || a.language || a.languageCode || '';
    return `${lang}${parts.length ? ` · ${parts.join(' · ')}` : ''}${a.name ? ` · ${a.name}` : ''}`;
  }

  function subtitleTrackText(s) {
    const parts = [];
    if (s.language || s.languageCode) parts.push(s.language || s.languageCode);
    if (s.format) parts.push(s.format);
    if (s.sourceName) parts.push(s.sourceName);
    if (s.name) parts.push(s.name);
    return parts.join(' · ') || 'Pista sin descripción';
  }

  function subtitleCountSummary(trackNumber, job) {
    const state = subtitleCountsCache.get(job.input);
    if (!state || state.status === 'loading') return 'calculando…';
    if (state.status === 'error') return '—';
    const count = state.counts ? state.counts[String(trackNumber)] : null;
    return count == null ? '—' : String(count);
  }

  function ensureSubtitleCountsForSummary(job) {
    if (!job || !job.input || detailTab !== 'summary') return;
    const selected = (job.summary && job.summary.subtitles && job.summary.subtitles.source) || [];
    if (!selected.length) return;
    const existing = subtitleCountsCache.get(job.input);
    if (existing && (existing.status === 'loading' || existing.status === 'ready')) return;
    subtitleCountsCache.set(job.input, { status: 'loading', counts: {} });
    api('/api/subtitle-counts', { method: 'POST', body: { input: job.input } })
      .then((res) => {
        subtitleCountsCache.set(job.input, { status: 'ready', counts: res.counts || {} });
        queueDetailSig = '';
        historyDetailSig = '';
        if (view === 'queue') renderQueueDetail();
        else if (view === 'history') renderHistoryDetail();
      })
      .catch((err) => {
        subtitleCountsCache.set(job.input, { status: 'error', counts: {}, error: err.message });
        queueDetailSig = '';
        historyDetailSig = '';
        if (view === 'queue') renderQueueDetail();
        else if (view === 'history') renderHistoryDetail();
      });
  }

  function summaryTabHtml(job) {
    const s = job.summary;
    if (!s) return `<div class="tab-panel">Sin datos de resumen.</div>`;
    const t = s.title;
    const metaStatus = s.metaStatus;
    let titleHtml;
    if (t) {
      titleHtml = `<span class="line">Título ${esc(t.index)} de ${esc(t.titleCount)} · ${esc(t.durationText)}</span>
        <span class="sub">Capítulos: ${esc(t.chaptersText)}${t.fps ? ` · ${esc(t.fps)} fps` : ''}${t.videoCodec ? ` · ${esc(t.videoCodec)}` : ''}${t.bitDepth ? ` · ${esc(t.bitDepth)} bit` : ''}${t.chromaSubsampling ? ` · ${esc(t.chromaSubsampling)}` : ''}</span>`;
    } else if (metaStatus === 'scanning') {
      titleHtml = `<span class="sub">Analizando título con HandBrakeCLI…</span>`;
    } else if (metaStatus === 'error') {
      titleHtml = `<div class="warn-box">No se pudieron leer los metadatos del título: ${esc(s.metaError || 'error desconocido')}</div>`;
    } else {
      titleHtml = `<span class="sub">Metadatos pendientes de análisis</span>`;
    }

    const dims = s.dimensions ? `
      <span class="line">${esc(s.dimensions.cropText)}</span>
      <span class="line">${esc(s.dimensions.storageText)}</span>
      <span class="line">${esc(s.dimensions.pixelAspectText)}</span>
      <span class="line">${esc(s.dimensions.displayAspectText)}</span>` :
      `<span class="sub">${metaStatus === 'scanning' ? 'Analizando dimensiones…' : 'Sin dimensiones disponibles'}</span>`;

    const video = s.video;
    const videoLines = [
      video.encoder,
      `Constant Quality ${esc(video.quality.replace('Constant Quality ', ''))}`,
      `Preset ${esc(video.preset)}, Tune ${esc(video.tune)}, Profile ${esc(video.profile)}, Level ${esc(video.level)}`,
      ...(video.caps || []),
      video.filters && video.filters.length ? video.filters.join(', ') : '',
    ].filter(Boolean);

    let audioHtml = `<span class="line">Salida: <strong>${esc(s.audio.output)}</strong></span>`;
    if (s.audio.source && s.audio.source.length) {
      audioHtml += `<ul class="kv-list">${s.audio.source.map((a) => `<li><span class="track-badge">#${esc(a.trackNumber)}</span> ${esc(audioTrackText(a))}</li>`).join('')}</ul>`;
      if (s.audio.omittedCount > 0) audioHtml += `<span class="line sub">${esc(s.audio.omittedCount)} pista${s.audio.omittedCount === 1 ? '' : 's'} de audio omitida${s.audio.omittedCount === 1 ? '' : 's'}.</span>`;
    } else if (metaStatus === 'scanning') {
      audioHtml += `<span class="sub">Analizando pistas de audio de origen…</span>`;
    } else if (metaStatus === 'error') {
      audioHtml += `<span class="sub">No se pudieron leer las pistas de origen.</span>`;
    } else {
      audioHtml += `<span class="line sub">Sin pistas de audio seleccionadas (-a none).</span>`;
    }

    let subHtml = '';
    if (s.subtitles.source && s.subtitles.source.length) {
      subHtml += `<ul class="kv-list">${s.subtitles.source.map((x) => `<li><span class="track-badge">#${esc(x.trackNumber)}</span> ${esc(subtitleTrackText(x))} · <strong>Elementos:</strong> ${esc(subtitleCountSummary(x.trackNumber, job))}</li>`).join('')}</ul>`;
      if (s.subtitles.omittedCount > 0) subHtml += `<span class="line sub">${esc(s.subtitles.omittedCount)} pista${s.subtitles.omittedCount === 1 ? '' : 's'} de subtítulos omitida${s.subtitles.omittedCount === 1 ? '' : 's'}.</span>`;
    } else if (metaStatus === 'scanning') {
      subHtml += `<span class="line sub">Analizando subtítulos de origen…</span>`;
    } else if (metaStatus === 'error') {
      subHtml += `<span class="line sub">No se pudieron leer los subtítulos de origen.</span>`;
    } else {
      subHtml += `<span class="line sub">Sin subtítulos seleccionados (-s none).</span>`;
    }
    subHtml += `<span class="line sub">Los capítulos del original se conservan siempre (--markers).</span>`;

    const presetChips = s.preset.overrides && s.preset.overrides.length
      ? s.preset.overrides.map((o) => `<span class="ov-chip">${esc(o.label)}: ${esc(o.value)}</span>`).join('')
      : `<span class="ov-chip plain">Ajustes por defecto del preset</span>`;

    return `
      <div class="tab-panel summary-col">
        <div class="summary-row">
          <div class="summary-key">Preset</div>
          <div class="summary-val">
            <span class="line">${esc(s.preset.name)} ${s.preset.modified ? '<strong>(Modificado)</strong>' : ''}</span>
            <div class="detail-overrides" style="margin-top:4px">${presetChips}</div>
          </div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Source</div>
          <div class="summary-val">
            <span class="line mono">${esc(s.source.path)}</span>
            ${renderSourceBadges(s.source.badges)}
          </div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Title</div>
          <div class="summary-val">${titleHtml}</div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Destination</div>
          <div class="summary-val">
            <span class="line mono">${esc(s.destination.path)}</span>
            <span class="line sub">${esc(s.destination.container)} · ${esc(s.destination.chapterText)}${s.destination.metadataPassthru ? ' · Metadatos' : ''}</span>
          </div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Dimensions</div>
          <div class="summary-val">${dims}</div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Video</div>
          <div class="summary-val">
            ${videoLines.map((line) => `<span class="line">${esc(line)}</span>`).join('')}
            ${video.advancedOptions ? `<pre>${esc(video.advancedOptions)}</pre>` : ''}
          </div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Audio</div>
          <div class="summary-val">${audioHtml}</div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Subtitles</div>
          <div class="summary-val">${subHtml}</div>
        </div>
        <div class="summary-row">
          <div class="summary-key">Comando</div>
          <div class="summary-val"><pre>${esc(s.command)}</pre></div>
        </div>
      </div>`;
  }

  function statsTabHtml(job) {
    const timing = job.timing || {};
    const stats = job.stats || {};
    const pr = job.progress || {};
    let pausedMs = Number(stats.pausedMs || 0);
    if (job.status === 'paused' && stats.pausedAt) pausedMs += Math.max(0, Date.now() - stats.pausedAt);
    const size = stats.finalSize != null ? stats.finalSize : stats.fileSize;
    const isLive = job.status === 'running' || job.status === 'paused';
    const pct = Number.isFinite(Number(pr.percent)) ? Number(pr.percent) : 0;
    const progressCard = isLive ? `
      <div class="stats-progress-card">
        <div class="stats-progress-top">
          <strong>${pct.toFixed(2)} %</strong>
          <span>${job.status === 'paused' ? 'Pausado' : 'Codificando'}${pr.etaText ? ` · ETA ${esc(pr.etaText)}` : ''}</span>
        </div>
        <div class="progress-track"><div class="progress-fill ${job.status === 'paused' ? 'paused' : ''}" style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%"></div></div>
        <div class="stats-progress-meta">
          <span>Velocidad: ${esc(formatDecimal(pr.fps, 2))} fps</span>
          <span>Media: ${esc(formatDecimal(pr.avgFps, 2))} fps</span>
          ${pr.passCount ? `<span>Pase: ${esc(pr.pass || 0)} / ${esc(pr.passCount)}</span>` : ''}
        </div>
      </div>` : '';
    const rows = [
      ['Start Time', formatDateTime(timing.startedAt)],
      ['End Time', formatDateTime(timing.endedAt)],
      ['Paused Duration', formatDurationMs(pausedMs)],
      ['Encode Time', timing.encodeMs != null ? formatDurationMs(timing.encodeMs) : '—'],
      ['File Size', size != null ? formatBytes(size) : '—'],
      ['Status', statusLabel(job.status)],
    ];
    if (isLive) {
      rows.push(['Progress', `${pct.toFixed(2)} %`]);
      rows.push(['Speed', `${formatDecimal(pr.fps, 2)} fps (avg ${formatDecimal(pr.avgFps, 2)} fps)`]);
      rows.push(['ETA', pr.etaText || (pr.etaSeconds != null ? formatEta(pr.etaSeconds) : '—')]);
      if (pr.passCount) rows.push(['Pass', `${pr.pass || 0} / ${pr.passCount}`]);
    }
    if (stats.exitCode != null || stats.signal) {
      rows.push(['Exit', `${stats.exitCode != null ? `code ${stats.exitCode}` : ''}${stats.signal ? ` signal ${stats.signal}` : ''}`.trim()]);
    }
    return `
      <div class="tab-panel">
        ${progressCard}
        <div class="stats-grid">
          ${rows.map(([k, v]) => `<div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>`).join('')}
        </div>
        ${job.error ? `<div class="${job.status === 'failed' ? 'error-box' : 'warn-box'}" style="margin-top:12px"><strong>${esc(statusLabel(job.status))}:</strong> ${esc(job.error)}</div>` : ''}
        ${!timing.startedAt ? `<p class="hint" style="margin-top:12px">Este trabajo todavía no ha comenzado; las estadísticas se rellenarán durante la codificación.</p>` : ''}
      </div>`;
  }

  function logTabHtml(job) {
    const hasLog = logState.jobId === job.id ? logState.text : '';
    const logText = hasLog || '';
    return `
      <div class="tab-panel">
        <div class="log-toolbar">
          <label><input type="checkbox" id="logAutoScroll" ${autoScrollLog ? 'checked' : ''}> Auto-scroll</label>
          <span class="muted" id="logStatus" style="font-size:11.5px">${job.status === 'running' || job.status === 'paused' ? 'Actualizando en vivo…' : ''}</span>
          <span style="flex:1"></span>
          <a class="btn btn-small btn-ghost" href="/api/jobs/${esc(job.id)}/log?download=1" download>Descargar log</a>
        </div>
        ${logText
          ? `<pre class="log-box" id="logBox">${esc(logText)}</pre>`
          : `<div class="log-empty" id="logBox">${job.status === 'pending' ? 'El trabajo aún no ha comenzado. El registro aparecerá cuando se inicie.' : 'Sin actividad registrada todavía.'}</div>`}
      </div>`;
  }

  function detailHtml(job, location) {
    const s = job.summary || {};
    const status = job.status;
    const isPending = status === 'pending';
    let actions = '<button class="btn btn-small btn-ghost mobile-back" data-action="back">← Volver</button>';
    if (isPending) {
      actions += `<button class="btn btn-small" data-action="edit" data-id="${esc(job.id)}">Editar</button>`;
    }
    actions += `<button class="btn btn-small btn-primary" data-action="duplicate" data-id="${esc(job.id)}">Duplicar como nuevo</button>`;
    if (isPending) {
      actions += `<button class="btn btn-small btn-danger" data-action="remove" data-id="${esc(job.id)}">Quitar de la cola</button>`;
    }
    if (location === 'history') {
      actions += `<button class="btn btn-small btn-danger" data-action="delete-history" data-id="${esc(job.id)}">Eliminar del historial</button>`;
    }
    const overrides = (s.preset && s.preset.overrides) || [];
    const ovHtml = overrides.length
      ? overrides.map((o) => `<span class="ov-chip">${esc(o.label)}: ${esc(o.value)}</span>`).join('')
      : `<span class="ov-chip plain">CRF ${esc(job.crf)} · ${esc(denoiseShort(job.denoise))}</span>`;
    let panel;
    if (detailTab === 'statistics') panel = statsTabHtml(job);
    else if (detailTab === 'log') panel = logTabHtml(job);
    else panel = summaryTabHtml(job);
    const pr = job.progress || {};
    const live = status === 'running' || status === 'paused';
    const pct = live && Number.isFinite(Number(pr.percent)) ? `${Number(pr.percent).toFixed(2)} %` : '';
    const fps = live ? fpsSummary(pr) : '';
    const eta = status === 'running' && pr.etaText ? `ETA ${pr.etaText}` : '';
    const headerProgress = [pct, fps, eta].filter(Boolean).join(' · ');
    return `
      <div class="detail" data-detail-id="${esc(job.id)}">
        <div class="detail-head">
          <div class="detail-head-top">
            <div style="flex:1;min-width:0">
              <h3 class="detail-title">${esc(job.output)}</h3>
              <div class="detail-sub">${badgeStatus(status)} ${headerProgress ? `<span style="margin-left:5px">${esc(headerProgress)}</span>` : ''} · ${esc(job.input)}</div>
            </div>
          </div>
          <div class="detail-actions">${actions}</div>
          <div class="detail-overrides">${ovHtml}</div>
        </div>
        <div class="tabs" role="tablist">
          <button class="tab-btn ${detailTab === 'summary' ? 'active' : ''}" data-tab="summary" role="tab">Summary</button>
          <button class="tab-btn ${detailTab === 'statistics' ? 'active' : ''}" data-tab="statistics" role="tab">Statistics</button>
          <button class="tab-btn ${detailTab === 'log' ? 'active' : ''}" data-tab="log" role="tab">Activity Log</button>
        </div>
        ${panel}
      </div>`;
  }

  function renderQueueDetail() {
    const job = selectedQueueJob();
    const empty = $('queueDetailEmpty');
    const wrap = $('queueDetail');
    if (!job) {
      empty.hidden = false;
      wrap.hidden = true;
      wrap.innerHTML = '';
      queueDetailSig = '';
      document.body.classList.remove('mobile-detail');
      return;
    }
    empty.hidden = true;
    wrap.hidden = false;
    ensureSubtitleCountsForSummary(job);
    const sig = `${detailTab}|${JSON.stringify(job)}`;
    if (sig === queueDetailSig) {
      restoreDetailInteractions();
      return;
    }
    queueDetailSig = sig;
    const prevBox = wrap.querySelector('.log-box');
    const prevScroll = prevBox && !autoScrollLog ? { top: prevBox.scrollTop, left: prevBox.scrollLeft } : null;
    wrap.innerHTML = detailHtml(job, 'queue');
    if (prevScroll) {
      const box = wrap.querySelector('.log-box');
      if (box) { box.scrollTop = prevScroll.top; box.scrollLeft = prevScroll.left; }
    }
    restoreDetailInteractions();
  }

  function renderHistoryDetail() {
    const job = selectedHistoryJob();
    const empty = $('historyDetailEmpty');
    const wrap = $('historyDetail');
    if (!job) {
      empty.hidden = false;
      wrap.hidden = true;
      wrap.innerHTML = '';
      if (historyJobs.length) {
        empty.querySelector('h3').textContent = 'Selecciona un trabajo';
        empty.querySelector('p').textContent = 'Consulta su resumen, estadísticas y log completo.';
      }
      historyDetailSig = '';
      document.body.classList.remove('mobile-detail');
      return;
    }
    empty.hidden = true;
    wrap.hidden = false;
    ensureSubtitleCountsForSummary(job);
    const sig = `${detailTab}|${JSON.stringify(job)}`;
    if (sig === historyDetailSig) {
      restoreDetailInteractions();
      return;
    }
    historyDetailSig = sig;
    const prevBox = wrap.querySelector('.log-box');
    const prevScroll = prevBox && !autoScrollLog ? { top: prevBox.scrollTop, left: prevBox.scrollLeft } : null;
    wrap.innerHTML = detailHtml(job, 'history');
    if (prevScroll) {
      const box = wrap.querySelector('.log-box');
      if (box) { box.scrollTop = prevScroll.top; box.scrollLeft = prevScroll.left; }
    }
    restoreDetailInteractions();
  }

  function restoreDetailInteractions() {
    const box = document.querySelector('#logBox');
    if (box && box.tagName === 'PRE' && autoScrollLog) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderAll() {
    renderHeader();
    if (view === 'queue') {
      renderQueueList();
      renderQueueDetail();
    } else if (view === 'history') {
      renderHistoryList();
      renderHistoryDetail();
    }
  }

  // ------------------------------------------------------------- carga de datos
  async function loadConfig() {
    config = await api('/api/config');
    settingsDefaults = Object.assign({ refreshIntervalSeconds: 10 }, config.settingsDefaults || {});
    settingsLimits = Object.assign({ refreshIntervalSeconds: { min: 1, max: 300 } }, config.settingsLimits || {});
    settings = Object.assign({}, settingsDefaults, config.settings || {});
    const seconds = Number(settings.refreshIntervalSeconds);
    pollIntervalMs = (Number.isFinite(seconds) && seconds >= settingsLimits.refreshIntervalSeconds.min && seconds <= settingsLimits.refreshIntervalSeconds.max ? seconds : settingsDefaults.refreshIntervalSeconds) * 1000;
    renderFooter();
  }

  function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(poll, pollIntervalMs);
  }

  async function refreshState() {
    const next = await api('/api/state');
    state = next;
    const previousQueueSelected = queueSelectedId;
    if (queueSelectedId && !state.queue.some((j) => j.id === queueSelectedId)) {
      queueSelectedId = state.activeId || (state.queue[0] ? state.queue[0].id : null);
    }
    if (!queueSelectedId && state.queue.length) {
      queueSelectedId = state.activeId || state.queue[0].id;
    }
    if (queueSelectedId !== previousQueueSelected) {
      detailTab = defaultTabForJob(selectedQueueJob());
      queueDetailSig = '';
      logState = { jobId: null, text: '', fetchedAt: 0 };
    }
    if (document.body.classList.contains('mobile-detail') && view === 'queue' && !selectedQueueJob()) {
      document.body.classList.remove('mobile-detail');
    }
    if (state.counts.history !== lastHistoryCount || !historyLoaded) {
      await refreshHistory();
    }
    renderAll();
    if (view === 'history' && historyFilter && historySelectedId && !historyJobs.some((j) => j.id === historySelectedId)) {
      historySelectedId = null;
      renderHistoryDetail();
    }
  }

  async function refreshHistory() {
    const data = await api('/api/history');
    historyJobs = Array.isArray(data.jobs) ? data.jobs : [];
    historyLoaded = true;
    lastHistoryCount = state ? state.counts.history : historyJobs.length;
    const newlyFinished = [];
    if (historyBaselineReady) {
      for (const job of historyJobs) {
        if (!knownHistoryIds.has(job.id)) newlyFinished.push(job);
      }
    }
    for (const job of historyJobs) knownHistoryIds.add(job.id);
    historyBaselineReady = true;
    if (historySelectedId && !historyJobs.some((j) => j.id === historySelectedId)) {
      historySelectedId = null;
    }
    for (const job of newlyFinished) void notifyTerminalJob(job);
  }

  async function fetchLog(jobId, force = false) {
    if (!jobId) return;
    if (!force && logState.jobId === jobId && Date.now() - logState.fetchedAt < 800) return;
    try {
      const resp = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/log`, { cache: 'no-store' });
      if (!resp.ok) return;
      const text = await resp.text();
      const changed = logState.jobId !== jobId || logState.text !== text;
      logState = { jobId, text, fetchedAt: Date.now() };
      if (changed) applyLogDom(jobId, text);
    } catch { /* ignore */ }
  }

  function applyLogDom(jobId, text) {
    if (detailTab !== 'log') return;
    const job = selectedJob();
    if (!job || job.id !== jobId) return;
    const panel = view === 'history' ? $('historyDetail') : $('queueDetail');
    if (!panel) return;
    const old = panel.querySelector('#logBox');
    if (!old) return;
    if (!text) {
      if (old.tagName === 'PRE') {
        const div = document.createElement('div');
        div.className = 'log-empty';
        div.id = 'logBox';
        div.textContent = 'Sin actividad registrada todavía.';
        old.replaceWith(div);
      }
      return;
    }
    if (old.tagName !== 'PRE') {
      const pre = document.createElement('pre');
      pre.className = 'log-box';
      pre.id = 'logBox';
      pre.textContent = text;
      old.replaceWith(pre);
      if (autoScrollLog) pre.scrollTop = pre.scrollHeight;
    } else {
      const nearBottom = old.scrollHeight - old.scrollTop - old.clientHeight < 60;
      old.textContent = text;
      if (autoScrollLog && nearBottom) old.scrollTop = old.scrollHeight;
    }
  }

  async function refreshAll() {
    try {
      if (!config) await loadConfig();
      await refreshState();
      if (!historyLoaded) await refreshHistory();
      renderAll();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ------------------------------------------------------------- acciones
  async function toggleQueue() {
    if (!state) return;
    const wasRunning = state.queueRunning;
    try {
      await api(wasRunning ? '/api/queue/pause' : '/api/queue/start', { method: 'POST' });
      await refreshState();
      toast(wasRunning ? 'Cola pausada' : 'Cola reanudada');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function requestStopQueue() {
    if (!state) return;
    const ok = await uiConfirm({
      title: 'Detener cola',
      message: state.activeId
        ? '¿Detener la cola? Se abortará la codificación en curso y se marcará como fallida. Los trabajos pendientes permanecerán en la cola.'
        : '¿Detener la cola?',
      confirmLabel: 'Detener',
      cancelLabel: 'Cancelar',
    });
    if (!ok) return;
    try {
      await api('/api/queue/stop', { method: 'POST' });
      await refreshState();
      toast('Cola detenida');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function duplicateOutputCandidate(output, n) {
    const text = String(output || '');
    const slash = text.lastIndexOf('/');
    const dir = slash >= 0 ? text.slice(0, slash) : '';
    const base = slash >= 0 ? text.slice(slash + 1) : text;
    const dot = base.lastIndexOf('.');
    const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/ \(\d+\)$/, '');
    const ext = dot > 0 ? base.slice(dot) : '.mkv';
    return `${dir ? `${dir}/` : ''}${stem} (${n})${ext}`;
  }

  function isOutputConflictError(err) {
    return /ya existe|ya hay un trabajo/i.test(String((err && err.message) || ''));
  }

  async function duplicateQueueJob(job) {
    const taken = new Set();
    for (const j of (state && state.queue) || []) if (j && j.output) taken.add(j.output);
    for (const j of historyJobs || []) if (j && j.output) taken.add(j.output);
    const base = { input: job.input, crf: job.crf, denoise: job.denoise };
    if (Array.isArray(job.audioTracks)) base.audioTracks = job.audioTracks;
    if (Array.isArray(job.subtitleTracks)) base.subtitleTracks = job.subtitleTracks;
    let lastErr = null;
    for (let n = 2; n <= 500; n++) {
      const output = duplicateOutputCandidate(job.output, n);
      if (taken.has(output)) continue;
      try {
        return await api('/api/jobs', { method: 'POST', body: { ...base, output } });
      } catch (err) {
        lastErr = err;
        if (isOutputConflictError(err)) { taken.add(output); continue; }
        throw err;
      }
    }
    throw lastErr || new Error('No se pudo encontrar un nombre de salida libre');
  }

  async function doAction(action, id) {
    try {
      if (action === 'back') {
        document.body.classList.remove('mobile-detail');
        return;
      }
      if (action === 'edit') {
        const job = state.queue.find((j) => j.id === id);
        if (job) openJobModal('edit', job);
        return;
      }
      if (action === 'remove') {
        const ok = await uiConfirm({
          title: 'Quitar de la cola',
          message: '¿Quitar este trabajo de la cola? No se ha iniciado y no se generará ningún archivo.',
          confirmLabel: 'Quitar trabajo',
        });
        if (!ok) return;
        await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (queueSelectedId === id) queueSelectedId = null;
        await refreshState();
        toast('Trabajo quitado de la cola');
        return;
      }
      if (action === 'move-up' || action === 'move-down') {
        if (!state) return;
        const pending = state.queue.filter((j) => j.status === 'pending').map((j) => j.id);
        const idx = pending.indexOf(id);
        if (idx < 0) return;
        const swap = action === 'move-up' ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= pending.length) return;
        [pending[idx], pending[swap]] = [pending[swap], pending[idx]];
        await api('/api/queue/reorder', { method: 'POST', body: { ids: pending } });
        await refreshState();
        return;
      }
      if (action === 'duplicate') {
        const queueJob = state && state.queue.find((j) => j.id === id);
        if (queueJob) {
          const res = await duplicateQueueJob(queueJob);
          await refreshState();
          if (res && res.job) queueSelectedId = res.job.id;
          switchView('queue');
          if (res && res.job) {
            detailTab = defaultTabForJob(res.job);
            queueDetailSig = '';
            document.body.classList.add('mobile-detail');
            renderAll();
          }
          toast('Trabajo duplicado en la cola (pendiente de iniciar)', 'success');
          return;
        }
        const res = await api(`/api/history/${encodeURIComponent(id)}/duplicate`, { method: 'POST' });
        await refreshHistory();
        await refreshState();
        switchView('queue');
        if (res.job) {
          queueSelectedId = res.job.id;
          document.body.classList.add('mobile-detail');
        }
        renderAll();
        toast('Trabajo duplicado en la cola (pendiente de iniciar)');
        return;
      }
      if (action === 'delete-history') {
        const ok = await uiConfirm({
          title: 'Eliminar del historial',
          message: '¿Eliminar este registro del historial? El archivo MKV de salida NO se borra.',
          confirmLabel: 'Eliminar registro',
        });
        if (!ok) return;
        await api(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (historySelectedId === id) historySelectedId = null;
        detailTab = 'summary';
        historyDetailSig = '';
        document.body.classList.remove('mobile-detail');
        await refreshHistory();
        await refreshState();
        renderHistoryList();
        renderHistoryDetail();
        toast('Registro eliminado del historial');
        return;
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function switchView(nextView) {
    view = nextView;
    detailTab = 'summary';
    queueDetailSig = '';
    historyDetailSig = '';
    logState = { jobId: null, text: '', fetchedAt: 0 };
    document.body.classList.remove('mobile-detail');
    $('viewQueue').hidden = view !== 'queue';
    $('viewHistory').hidden = view !== 'history';
    $('viewSettings').hidden = view !== 'settings';
    $('navQueue').classList.toggle('active', view === 'queue');
    $('navHistory').classList.toggle('active', view === 'history');
    $('navSettings').classList.toggle('active', view === 'settings');
    if (view === 'settings') {
      renderSettings();
    } else if (view === 'history') {
      refreshHistory()
        .then(() => {
          renderHistoryList();
          renderHistoryDetail();
        })
        .catch((err) => toast(err.message, 'error'));
    } else {
      renderQueueList();
      renderQueueDetail();
    }
  }

  function renderSettings() {
    if (!config) return;
    const current = Number(settings.refreshIntervalSeconds) || Number(settingsDefaults.refreshIntervalSeconds) || 10;
    const input = $('refreshInterval');
    input.min = String(settingsLimits.refreshIntervalSeconds.min);
    input.max = String(settingsLimits.refreshIntervalSeconds.max);
    input.value = String(current);
    const range = $('refreshRange');
    range.min = '1';
    range.max = String(Math.min(60, settingsLimits.refreshIntervalSeconds.max));
    range.value = String(Math.max(1, Math.min(Number(range.max), current)));
    $('refreshDefaultHint').textContent = String(settingsDefaults.refreshIntervalSeconds);
    $('settingsCurrent').textContent = `Valor activo: cada ${current} s · intervalo efectivo de sondeo ${pollIntervalMs / 1000} s.`;
    $('settingsHbVersion').textContent = `${config.app.handbrakeVersion}${config.app.available ? '' : ' (binario no disponible)'}`;
    $('settingsPreset').textContent = config.preset.name;
    $('settingsSource').textContent = config.sourceLabel;
    $('settingsDest').textContent = config.destLabel;
    $('notifyEnabled').checked = Boolean(notifyConfig.enabled);
    updateNotifyStatus();
  }

  async function saveRefreshInterval(seconds, successMessage) {
    const value = Number(seconds);
    const min = settingsLimits.refreshIntervalSeconds.min;
    const max = settingsLimits.refreshIntervalSeconds.max;
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
      toast(`El intervalo debe ser un número entero entre ${min} y ${max} segundos`, 'error');
      return false;
    }
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { refreshIntervalSeconds: value } });
      settings = Object.assign({}, settings, res.settings || { refreshIntervalSeconds: value });
      pollIntervalMs = Number(settings.refreshIntervalSeconds) * 1000;
      if (config) config.settings = Object.assign({}, config.settings, settings);
      restartPolling();
      renderSettings();
      toast(successMessage || `Refresco configurado cada ${settings.refreshIntervalSeconds} s`, 'success');
      return true;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    }
  }

  function defaultTabForJob(job) {
    return job && (job.status === 'running' || job.status === 'paused') ? 'statistics' : 'summary';
  }

  function selectQueueJob(id) {
    queueSelectedId = id;
    const job = state && state.queue.find((j) => j.id === id);
    detailTab = defaultTabForJob(job);
    queueDetailSig = '';
    logState = { jobId: null, text: '', fetchedAt: 0 };
    document.body.classList.add('mobile-detail');
    renderQueueList();
    renderQueueDetail();
  }

  function selectHistoryJob(id) {
    historySelectedId = id;
    detailTab = 'summary';
    historyDetailSig = '';
    logState = { jobId: null, text: '', fetchedAt: 0 };
    document.body.classList.add('mobile-detail');
    renderHistoryList();
    renderHistoryDetail();
  }

  function setDetailTab(tab) {
    detailTab = tab;
    queueDetailSig = '';
    historyDetailSig = '';
    logState = { jobId: null, text: '', fetchedAt: 0 };
    if (view === 'queue') renderQueueDetail();
    else renderHistoryDetail();
    const job = selectedJob();
    if (tab === 'log' && job) fetchLog(job.id, true);
  }

  // ------------------------------------------------------------------ modal
  function crfBounds() {
    const c = (config && config.crf) || {};
    return {
      min: Number.isFinite(Number(c.min)) ? Number(c.min) : 15,
      max: Number.isFinite(Number(c.max)) ? Number(c.max) : 25,
      step: 1,
      default: Number.isFinite(Number(c.default)) ? Number(c.default) : 20,
    };
  }

  function defaultOutputFor(input, crfValue = modal.crf, denoiseValue = modal.denoise) {
    if (!input) return '';
    const base = input.split('/').pop();
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const rawCrf = String(crfValue == null ? '' : crfValue).trim();
    const crf = rawCrf === '' || !Number.isFinite(Number(rawCrf)) ? String(crfBounds().default) : String(Number(rawCrf));
    return `${stem}.CRF${crf}.${denoiseValue}.mkv`;
  }

  function isAutoOutputName(input, output) {
    if (!input || !output || output.includes('/')) return false;
    const base = input.split('/').pop();
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escaped}\\.CRF\\d+(?:\\.\\d+)?\\.(off|light|medium|strong)(?: \\(\\d+\\))?\\.mkv$`);
    return re.test(output);
  }

  function previewCommand() {
    if (!config) return '';
    const pre = config.preset;
    const source = `${config.sourceLabel.replace(/\/+$/, '')}/${modal.input || '<entrada>'}`;
    const output = `${config.destLabel.replace(/\/+$/, '')}/${$('outputValue').value.trim() || '<salida>'}`;
    const args = ['HandBrakeCLI', '--preset-import-file', '/app/presets/handbrake-preset.json', '-Z', `"${pre.name}"`];
    if (modal.denoise === 'off') args.push('--no-nlmeans');
    else args.push(`--nlmeans=${modal.denoise}`, '--nlmeans-tune', 'film');
    args.push('-q', String(modal.crf == null ? pre.defaultCrf : modal.crf));
    if (modal.scanStatus === 'ready') {
      const audio = (config.preset.summary.audio && config.preset.summary.audio[0]) || {};
      if (modal.audioTracks.length) {
        args.push('-a', modal.audioTracks.join(','));
        if (audio.encoder) args.push('-E', audio.encoder);
        if (audio.bitrate) args.push('-B', String(audio.bitrate));
        if (audio.mixdown) args.push('-6', audio.mixdown);
        args.push('--keep-aname');
      } else {
        args.push('-a', 'none');
      }
      args.push('-s', modal.subtitleTracks.length ? modal.subtitleTracks.join(',') : 'none');
      if (modal.subtitleTracks.length) args.push('--keep-subname');
    }
    args.push('--markers', '--json', '-i', `"${source}"`, '-o', `"${output}"`);
    return args.join(' ');
  }

  function updateModalSubmitState() {
    const btn = $('jobModalSubmit');
    if (!btn) return;
    btn.disabled = modal.submitting || modal.scanStatus !== 'ready';
  }

  function renderScanUI() {
    const statusEl = $('scanStatus');
    const editors = $('trackEditors');
    if (!statusEl || !editors) return;
    if (modal.scanStatus === 'scanning') {
      statusEl.hidden = false;
      statusEl.className = 'scan-status scanning';
      statusEl.innerHTML = '<span class="scan-indicator" aria-hidden="true"></span><span>Escaneando pistas de audio, subtítulos y capítulos con HandBrakeCLI…</span>';
      editors.hidden = true;
    } else if (modal.scanStatus === 'error') {
      statusEl.hidden = false;
      statusEl.className = 'scan-status error';
      statusEl.textContent = `No se pudo escanear el archivo: ${modal.scanError || 'error desconocido'}`;
      editors.hidden = true;
    } else if (modal.scanStatus === 'ready') {
      if (modal.subtitleCountsStatus === 'loading') {
        statusEl.hidden = false;
        statusEl.className = 'scan-status counting';
        statusEl.innerHTML = '<span class="scan-indicator" aria-hidden="true"></span><span>Pistas detectadas. Contando los elementos de cada subtítulo; puede tardar unos segundos…</span>';
      } else {
        statusEl.hidden = true;
        statusEl.className = 'scan-status';
        statusEl.textContent = '';
      }
      editors.hidden = false;
      renderTrackEditors();
    } else {
      statusEl.hidden = true;
      statusEl.className = 'scan-status';
      statusEl.textContent = '';
      editors.hidden = true;
    }
    updateModalSubmitState();
  }

  function audioRowHtml(a) {
    const selected = modal.audioTracks.includes(Number(a.trackNumber));
    const name = a.name || a.description || 'Sin nombre';
    const details = [`Nombre: ${a.name || '—'}`];
    if (a.description) details.push(a.description);
    else if (a.language) details.push(a.language);
    if (a.codecName) details.push(`Códec: ${a.codecName}`);
    const layout = [a.channelLayout, a.channelCount ? `(${a.channelCount} can.)` : ''].filter(Boolean).join(' ');
    if (layout) details.push(layout);
    if (a.sampleRate) details.push(`${a.sampleRate} Hz`);
    if (a.bitRate && a.bitRate > 1000) details.push(`Bitrate: ${Math.round(a.bitRate / 1000)} kbps`);
    if (a.attributes && a.attributes.Default) details.push('Predeterminada');
    if (a.attributes && a.attributes.Commentary) details.push('Comentario');
    if (a.attributes && a.attributes.Forced) details.push('Forzada');
    return `<div class="track-row ${selected ? 'selected' : ''}">
      <div class="track-row-info">
        <div class="track-row-name"><span class="track-badge">#${esc(a.trackNumber)}</span>${esc(name)}</div>
        <div class="track-row-detail">${details.map(esc).join(' · ')}</div>
      </div>
      <button type="button" class="btn btn-small ${selected ? 'btn-danger' : 'btn-success'}" data-track-toggle="audio" data-track="${esc(a.trackNumber)}">${selected ? 'Quitar' : 'Añadir'}</button>
    </div>`;
  }

  function subtitleElementsText(sub) {
    if (modal.subtitleCountsStatus === 'loading') return 'calculando…';
    if (modal.subtitleCountsStatus === 'error') return 'no disponible';
    if (modal.subtitleCountsStatus !== 'ready') return '—';
    const key = String(sub.trackNumber);
    const count = modal.subtitleCounts ? modal.subtitleCounts[key] : null;
    return count == null ? '—' : String(count);
  }

  function subtitleElementsHtml(sub) {
    const text = subtitleElementsText(sub);
    if (text === 'calculando…') {
      return '<span class="sub-count-loading"><span class="mini-spinner" aria-hidden="true"></span>calculando…</span>';
    }
    return esc(text);
  }

  function subtitleRowHtml(sub) {
    const selected = modal.subtitleTracks.includes(Number(sub.trackNumber));
    const name = sub.name || sub.language || sub.languageCode || 'Sin nombre';
    const details = [
      `Nombre: ${esc(sub.name || '—')}`,
      `Elementos: ${subtitleElementsHtml(sub)}`,
    ];
    if (sub.language) details.push(esc(sub.language));
    else if (sub.languageCode) details.push(esc(sub.languageCode));
    else details.push('und');
    details.push(esc(sub.format === 'bitmap' ? 'imagen (PGS/DVD)' : 'texto'));
    if (sub.sourceName) details.push(`Fuente: ${esc(sub.sourceName)}`);
    if (sub.attributes && sub.attributes.Default) details.push('Predeterminada');
    if (sub.attributes && sub.attributes.Forced) details.push('Forzada');
    return `<div class="track-row ${selected ? 'selected' : ''}">
      <div class="track-row-info">
        <div class="track-row-name"><span class="track-badge">#${esc(sub.trackNumber)}</span>${esc(name)}</div>
        <div class="track-row-detail">${details.join(' · ')}</div>
      </div>
      <button type="button" class="btn btn-small ${selected ? 'btn-danger' : 'btn-success'}" data-track-toggle="subtitle" data-track="${esc(sub.trackNumber)}">${selected ? 'Quitar' : 'Añadir'}</button>
    </div>`;
  }

  function renderTrackEditors() {
    if (!modal.meta || !modal.meta.title) return;
    const t = modal.meta.title;
    const metaName = t.name || modal.input;
    $('scanMetaLine').innerHTML = `<span class="track-meta-filename" title="${esc(metaName)}">${esc(metaName)}</span>${renderSourceBadges(modal.sourceBadges)}<span class="track-meta-details">${esc(t.durationText)} · ${esc(t.width)}x${esc(t.height)} · Capítulos: ${esc(t.chaptersCount)}</span>`;
    const audioOut = (config.preset.summary.audio && config.preset.summary.audio[0] && config.preset.summary.audio[0].label) || 'Opus · 256 kbps · 7point1';
    $('audioOutputHint').textContent = audioOut;
    const audio = t.audio || [];
    const subs = t.subtitles || [];
    $('audioTrackCount').textContent = `${modal.audioTracks.length} de ${audio.length} seleccionada${audio.length === 1 ? '' : 's'}`;
    $('subtitleTrackCount').textContent = `${modal.subtitleTracks.length} de ${subs.length} seleccionada${subs.length === 1 ? '' : 's'}`;
    $('audioTrackList').innerHTML = audio.length
      ? audio.map(audioRowHtml).join('')
      : `<div class="track-empty">No se detectaron pistas de audio en el archivo.</div>`;
    $('subtitleTrackList').innerHTML = subs.length
      ? subs.map(subtitleRowHtml).join('')
      : `<div class="track-empty">No se detectaron pistas de subtítulos en el archivo.</div>`;
  }

  async function loadSubtitleCountsForModal(inputRel, token) {
    try {
      const res = await api('/api/subtitle-counts', { method: 'POST', body: { input: inputRel } });
      if (!modal.open || token !== modal.scanToken) return;
      modal.subtitleCounts = res.counts || {};
      modal.subtitleCountsStatus = 'ready';
      modal.subtitleCountsError = null;
    } catch (err) {
      if (!modal.open || token !== modal.scanToken) return;
      modal.subtitleCountsStatus = 'error';
      modal.subtitleCountsError = err.message;
    }
    if (modal.scanStatus === 'ready') renderScanUI();
  }

  async function scanInputForModal(inputRel, initial = null, opts = {}) {
    const token = ++modal.scanToken;
    modal.scanStatus = 'scanning';
    modal.scanError = null;
    modal.meta = null;
    modal.sourceBadges = [];
    modal.audioTracks = [];
    modal.subtitleTracks = [];
    modal.subtitleCounts = {};
    modal.subtitleCountsStatus = 'idle';
    modal.subtitleCountsError = null;
    renderScanUI();
    updatePreview();
    try {
      const res = await api('/api/scan', { method: 'POST', body: { input: inputRel, force: Boolean(opts.force) } });
      if (token !== modal.scanToken || !modal.open) return;
      const meta = res.meta;
      const audioTracks = (meta && meta.title && meta.title.audio) || [];
      const subtitleTracks = (meta && meta.title && meta.title.subtitles) || [];
      const audioAvailable = new Set(audioTracks.map((t) => Number(t.trackNumber)));
      const subAvailable = new Set(subtitleTracks.map((t) => Number(t.trackNumber)));
      const initialAudio = initial && Array.isArray(initial.audioTracks) ? initial.audioTracks : null;
      const initialSubs = initial && Array.isArray(initial.subtitleTracks) ? initial.subtitleTracks : null;
      const baseAudio = initialAudio !== null ? initialAudio : ((res.defaults && res.defaults.audioTracks) || []);
      const baseSubs = initialSubs !== null ? initialSubs : ((res.defaults && res.defaults.subtitleTracks) || []);
      modal.meta = meta;
      modal.sourceBadges = Array.isArray(res.badges) ? res.badges : [];
      modal.audioTracks = [...new Set(baseAudio.map(Number).filter((n) => audioAvailable.has(n)))].sort((a, b) => a - b);
      modal.subtitleTracks = [...new Set(baseSubs.map(Number).filter((n) => subAvailable.has(n)))].sort((a, b) => a - b);
      modal.scanStatus = 'ready';
      modal.scanError = null;
      modal.subtitleCounts = {};
      modal.subtitleCountsStatus = subtitleTracks.length ? 'loading' : 'ready';
      modal.subtitleCountsError = null;
      renderScanUI();
      updatePreview();
      if (subtitleTracks.length) loadSubtitleCountsForModal(inputRel, token);
    } catch (err) {
      if (token !== modal.scanToken || !modal.open) return;
      modal.scanStatus = 'error';
      modal.scanError = err.message;
      modal.meta = null;
      modal.sourceBadges = [];
      renderScanUI();
      updatePreview();
    }
  }

  function toggleTrack(kind, number) {
    const n = Number(number);
    if (!Number.isInteger(n)) return;
    const key = kind === 'audio' ? 'audioTracks' : 'subtitleTracks';
    const arr = modal[key];
    const idx = arr.indexOf(n);
    if (idx >= 0) arr.splice(idx, 1);
    else arr.push(n);
    arr.sort((a, b) => a - b);
    renderScanUI();
    updatePreview();
  }

  function syncModalForm() {
    $('inputDisplay').value = modal.input || '';
    $('inputValue').value = modal.input || '';
    const bounds = crfBounds();
    const range = $('crfRange');
    range.min = String(bounds.min);
    range.max = String(bounds.max);
    range.step = '1';
    const crfNum = Number(modal.crf);
    range.value = Number.isFinite(crfNum) ? String(Math.max(bounds.min, Math.min(bounds.max, crfNum))) : String(bounds.default);
    document.querySelectorAll('input[name="denoise"]').forEach((el) => { el.checked = el.value === modal.denoise; });
    $('fileBrowser').hidden = !modal.browserOpen;
    renderBrowser();
    renderScanUI();
    updatePreview();
  }

  function updatePreview() {
    const out = $('outputValue');
    const crfNum = Number(modal.crf);
    $('crfValue').textContent = modal.crf === '' || modal.crf == null || !Number.isFinite(crfNum) ? '—' : String(crfNum);
    if (!modal.outputTouched) out.value = defaultOutputFor(modal.input);
    $('commandPreview').textContent = previewCommand();
  }

  function showFormError(message) {
    const box = $('jobFormError');
    if (!message) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.textContent = message;
  }

  async function openJobModal(mode, job = null) {
    if (!config) return;
    showFormError('');
    modal.open = true;
    modal.mode = mode;
    modal.jobId = job ? job.id : null;
    modal.submitting = false;
    modal.crf = job ? Number(job.crf) : crfBounds().default;
    modal.denoise = job ? job.denoise : config.preset.defaultDenoise;
    modal.input = job ? job.input : '';
    modal.outputTouched = job ? !isAutoOutputName(job.input, job.output) : false;
    modal.scanToken += 1;
    modal.scanStatus = 'idle';
    modal.scanError = null;
    modal.meta = null;
    modal.sourceBadges = [];
    modal.audioTracks = [];
    modal.subtitleTracks = [];
    modal.subtitleCounts = {};
    modal.subtitleCountsStatus = 'idle';
    modal.subtitleCountsError = null;
    $('outputValue').value = job ? job.output : '';
    $('jobModalTitle').textContent = mode === 'edit' ? 'Editar trabajo pendiente' : 'Nuevo trabajo';
    $('jobModalSubmit').textContent = mode === 'edit' ? 'Guardar cambios' : 'Añadir a la cola';
    modal.browserOpen = mode === 'create';
    modal.browserPath = modal.input.includes('/') ? modal.input.split('/').slice(0, -1).join('/') : '';
    modal.browserEntries = [];
    $('jobModalBackdrop').hidden = false;
    syncModalForm();
    if (mode === 'create') {
      await loadBrowser('');
    } else {
      modal.scanStatus = 'scanning';
      renderScanUI();
      await scanInputForModal(job.input, {
        audioTracks: job.audioTracks,
        subtitleTracks: job.subtitleTracks,
      });
    }
  }

  function closeJobModal() {
    modal.open = false;
    modal.scanToken += 1;
    modal.submitting = false;
    $('jobModalBackdrop').hidden = true;
  }

  function renderBrowser() {
    const browser = $('fileBrowser');
    browser.hidden = !modal.browserOpen;
    if (!modal.browserOpen) return;
    $('browserPath').textContent = `${config.sourceLabel.replace(/\/+$/, '')}/${modal.browserPath || ''}`;
    $('browserSort').value = modal.browserSort;
    $('browserOrder').textContent = modal.browserOrder === 'asc' ? '↑ Ascendente' : '↓ Descendente';
    const list = $('browserList');
    if (modal.browserLoading) {
      list.innerHTML = `<div class="list-empty">Cargando carpeta…</div>`;
      return;
    }
    if (!modal.browserEntries.length) {
      list.innerHTML = `<div class="list-empty">No hay archivos de vídeo en esta carpeta.</div>`;
      return;
    }
    list.innerHTML = modal.browserEntries.map((entry) => {
      const date = entry.mtimeMs ? ` · ${formatShortDate(entry.mtimeMs)}` : '';
      if (entry.type === 'dir') {
        return `<button type="button" class="browser-item" data-browser-kind="dir" data-rel="${esc(entry.rel)}"><span class="fi">📁</span><span class="fname">${esc(entry.name)}</span><span class="fsize">carpeta${esc(date)}</span></button>`;
      }
      const sel = modal.input === entry.rel ? 'selected' : '';
      return `<button type="button" class="browser-item ${sel}" data-browser-kind="file" data-rel="${esc(entry.rel)}"><span class="fi">🎬</span><span class="fname">${esc(entry.name)}</span><span class="fsize">${esc(formatBytes(entry.size))}${esc(date)}</span></button>`;
    }).join('');
  }

  async function loadBrowser(rel) {
    modal.browserPath = rel || '';
    modal.browserLoading = true;
    renderBrowser();
    try {
      const data = await api(`/api/files?path=${encodeURIComponent(modal.browserPath)}&sort=${encodeURIComponent(modal.browserSort)}&order=${encodeURIComponent(modal.browserOrder)}`);
      modal.browserEntries = data.entries || [];
      modal.browserPath = data.path || '';
    } catch (err) {
      modal.browserEntries = [];
      showFormError(err.message);
    } finally {
      modal.browserLoading = false;
      renderBrowser();
    }
  }

  async function submitJobForm(ev) {
    ev.preventDefault();
    if (modal.submitting) return;
    showFormError('');
    const input = $('inputValue').value.trim();
    const output = $('outputValue').value.trim();
    const crfRaw = modal.crf === '' || modal.crf == null ? '' : String(modal.crf).trim();
    const denoise = (document.querySelector('input[name="denoise"]:checked') || {}).value || modal.denoise;
    const bounds = crfBounds();
    if (!input) return showFormError('Elige un archivo de entrada.');
    if (!output) return showFormError('Escribe un nombre de salida.');
    if (crfRaw === '' || !Number.isFinite(Number(crfRaw)) || !Number.isInteger(Number(crfRaw))) {
      return showFormError('El CRF debe ser un número entero.');
    }
    const crf = Number(crfRaw);
    if (crf < bounds.min || crf > bounds.max) {
      return showFormError(`El CRF debe estar entre ${bounds.min} y ${bounds.max}.`);
    }
    if (modal.scanStatus !== 'ready') {
      return showFormError('Espera a que termine el escaneo de pistas del archivo.');
    }
    modal.submitting = true;
    updateModalSubmitState();
    try {
      const body = {
        input, output, crf, denoise,
        audioTracks: [...modal.audioTracks],
        subtitleTracks: [...modal.subtitleTracks],
      };
      let res;
      if (modal.mode === 'edit') {
        res = await api(`/api/jobs/${encodeURIComponent(modal.jobId)}`, { method: 'PATCH', body });
      } else {
        res = await api('/api/jobs', { method: 'POST', body });
      }
      if (res.job && modal.subtitleCountsStatus === 'ready') {
        subtitleCountsCache.set(res.job.input, { status: 'ready', counts: { ...(modal.subtitleCounts || {}) } });
      }
      closeJobModal();
      await refreshState();
      if (view !== 'queue') switchView('queue');
      if (res.job) queueSelectedId = res.job.id;
      renderQueueList();
      renderQueueDetail();
      toast(modal.mode === 'edit' ? 'Trabajo actualizado' : 'Trabajo añadido a la cola', 'success');
    } catch (err) {
      showFormError(err.message);
    } finally {
      modal.submitting = false;
      updateModalSubmitState();
    }
  }

  // ------------------------------------------------------------------ eventos
  function bindEvents() {
    $('btnNewJob').addEventListener('click', () => openJobModal('create'));
    $('btnToggleQueue').addEventListener('click', toggleQueue);
    $('btnStopQueue').addEventListener('click', requestStopQueue);
    $('navQueue').addEventListener('click', () => switchView('queue'));
    $('navHistory').addEventListener('click', () => switchView('history'));
    $('navSettings').addEventListener('click', () => switchView('settings'));

    $('refreshInterval').addEventListener('input', () => {
      const n = Number($('refreshInterval').value);
      if (Number.isFinite(n)) $('refreshRange').value = String(Math.max(1, Math.min(Number($('refreshRange').max), n)));
    });
    $('refreshRange').addEventListener('input', () => {
      $('refreshInterval').value = $('refreshRange').value;
    });
    $('settingsForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('btnSaveSettings');
      btn.disabled = true;
      try {
        await saveRefreshInterval($('refreshInterval').value.trim(), null);
      } finally {
        btn.disabled = false;
      }
    });
    $('btnResetSettings').addEventListener('click', async () => {
      const def = Number(settingsDefaults.refreshIntervalSeconds) || 10;
      $('refreshInterval').value = String(def);
      await saveRefreshInterval(def, `Intervalo restaurado a ${def} s`);
    });
    $('notifyEnabled').addEventListener('change', () => {
      notifyConfig = { enabled: Boolean($('notifyEnabled').checked) };
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(notifyConfig)); } catch { /* ignore */ }
      updateNotifyStatus();
    });
    $('btnNotifyPermission').addEventListener('click', async () => {
      if (!notifySupported()) { updateNotifyStatus(); return; }
      try {
        const result = await new Promise((resolve) => {
          const maybe = Notification.requestPermission((p) => resolve(p));
          if (maybe && typeof maybe.then === 'function') maybe.then(resolve, () => resolve(Notification.permission));
        });
        if (result === 'granted') toast('Notificaciones del navegador permitidas', 'success');
        else if (result === 'denied') toast('Chrome ha bloqueado las notificaciones para este sitio', 'error');
      } catch (err) {
        toast(`No se pudo pedir permiso: ${err.message}`, 'error');
      }
      updateNotifyStatus();
    });
    $('btnTestNotify').addEventListener('click', () => {
      const shown = showBrowserNotification('HandBrake Queue', 'Notificación de prueba', { force: true });
      if (shown) toast('Notificación de prueba enviada', 'success');
      else {
        updateNotifyStatus('No se pudo mostrar la notificación. Revisa el permiso de Chrome.');
        toast('No se pudo mostrar la notificación', 'error');
      }
    });
    $('btnCheckUpdate').addEventListener('click', async () => {
      const btn = $('btnCheckUpdate');
      const out = $('updateCheckResult');
      btn.disabled = true;
      out.textContent = 'Consultando GitHub…';
      try {
        const data = await api('/api/handbrake/latest');
        if (data.upToDate) {
          out.textContent = `Última versión: ${data.latest || data.current} · al día`;
        } else {
          out.textContent = `Nueva versión disponible: ${data.latest} (actual ${data.current})`;
        }
      } catch (err) {
        out.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });

    // lista cola (clic y acciones)
    $('queueList').addEventListener('click', (ev) => {
      const actionEl = ev.target.closest('[data-action]');
      if (actionEl) {
        ev.stopPropagation();
        if (actionEl.disabled) return;
        if (actionEl.dataset.action === 'zoom-poster') {
          ev.preventDefault();
          openPosterLightbox(actionEl.dataset.poster, actionEl.dataset.caption);
          return;
        }
        doAction(actionEl.dataset.action, actionEl.dataset.id);
        return;
      }
      const row = ev.target.closest('.job-row');
      if (row) selectQueueJob(row.dataset.id);
    });
    $('queueList').addEventListener('keydown', (ev) => {
      if (ev.target.closest('[data-action]')) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        const row = ev.target.closest('.job-row');
        if (row) { ev.preventDefault(); selectQueueJob(row.dataset.id); }
      }
    });

    $('queueDetail').addEventListener('click', (ev) => {
      const tab = ev.target.closest('[data-tab]');
      if (tab) { setDetailTab(tab.dataset.tab); return; }
      const actionEl = ev.target.closest('[data-action]');
      if (actionEl) {
        ev.stopPropagation();
        doAction(actionEl.dataset.action, actionEl.dataset.id);
        return;
      }
      if (ev.target.closest('#logAutoScroll')) {
        autoScrollLog = ev.target.checked;
        if (autoScrollLog) { const b = document.querySelector('#logBox'); if (b) b.scrollTop = b.scrollHeight; }
      }
    });
    $('queueDetail').addEventListener('change', (ev) => {
      if (ev.target && ev.target.id === 'logAutoScroll') {
        autoScrollLog = ev.target.checked;
        if (autoScrollLog) { const b = document.querySelector('#logBox'); if (b) b.scrollTop = b.scrollHeight; }
      }
    });

    // historial
    $('historyList').addEventListener('click', (ev) => {
      const actionEl = ev.target.closest('[data-action]');
      if (actionEl) {
        ev.stopPropagation();
        if (actionEl.disabled) return;
        if (actionEl.dataset.action === 'zoom-poster') {
          ev.preventDefault();
          openPosterLightbox(actionEl.dataset.poster, actionEl.dataset.caption);
          return;
        }
        doAction(actionEl.dataset.action, actionEl.dataset.id);
        return;
      }
      const row = ev.target.closest('.job-row');
      if (row) selectHistoryJob(row.dataset.id);
    });
    $('historyList').addEventListener('keydown', (ev) => {
      if (ev.target.closest('[data-action]')) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        const row = ev.target.closest('.job-row');
        if (row) { ev.preventDefault(); selectHistoryJob(row.dataset.id); }
      }
    });
    $('historyDetail').addEventListener('click', (ev) => {
      const tab = ev.target.closest('[data-tab]');
      if (tab) { setDetailTab(tab.dataset.tab); return; }
      const actionEl = ev.target.closest('[data-action]');
      if (actionEl) {
        ev.stopPropagation();
        doAction(actionEl.dataset.action, actionEl.dataset.id);
        return;
      }
      if (ev.target.closest('#logAutoScroll')) {
        autoScrollLog = ev.target.checked;
        if (autoScrollLog) { const b = document.querySelector('#logBox'); if (b) b.scrollTop = b.scrollHeight; }
      }
    });
    $('historyDetail').addEventListener('change', (ev) => {
      if (ev.target && ev.target.id === 'logAutoScroll') {
        autoScrollLog = ev.target.checked;
        if (autoScrollLog) { const b = document.querySelector('#logBox'); if (b) b.scrollTop = b.scrollHeight; }
      }
    });
    $('historySearch').addEventListener('input', (ev) => {
      historyFilter.q = ev.target.value;
      if (historySelectedId && !visibleHistory().some((j) => j.id === historySelectedId)) {
        historySelectedId = null;
        document.body.classList.remove('mobile-detail');
      }
      renderHistoryList();
      renderHistoryDetail();
    });
    $('historyStatusFilter').addEventListener('change', (ev) => {
      historyFilter.status = ev.target.value;
      if (historySelectedId && !visibleHistory().some((j) => j.id === historySelectedId)) {
        historySelectedId = null;
        document.body.classList.remove('mobile-detail');
      }
      renderHistoryList();
      renderHistoryDetail();
    });

    // lightbox de carátula
    $('posterLightboxClose').addEventListener('click', closePosterLightbox);
    $('posterLightbox').addEventListener('click', (ev) => {
      if (ev.target === $('posterLightbox') || ev.target.hasAttribute('data-poster-close')) closePosterLightbox();
    });

    // modal
    $('jobModalClose').addEventListener('click', closeJobModal);
    $('jobModalCancel').addEventListener('click', closeJobModal);
    $('jobModalBackdrop').addEventListener('mousedown', (ev) => {
      if (ev.target === $('jobModalBackdrop')) closeJobModal();
    });
    $('confirmAccept').addEventListener('click', () => settleConfirm(true));
    $('confirmCancel').addEventListener('click', () => settleConfirm(false));
    $('confirmBackdrop').addEventListener('mousedown', (ev) => {
      if (ev.target === $('confirmBackdrop')) settleConfirm(false);
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && lightboxOpen) { closePosterLightbox(); return; }
      if (ev.key === 'Escape' && confirmResolver) { settleConfirm(false); return; }
      if (ev.key === 'Escape' && modal.open) closeJobModal();
    });
    $('jobForm').addEventListener('submit', submitJobForm);
    $('btnBrowseInput').addEventListener('click', () => {
      modal.browserOpen = !modal.browserOpen;
      renderBrowser();
      if (modal.browserOpen && !modal.browserEntries.length) loadBrowser(modal.browserPath || '');
    });
    $('browserClose').addEventListener('click', () => { modal.browserOpen = false; renderBrowser(); });
    $('browserUp').addEventListener('click', () => {
      if (!modal.browserPath) return;
      const parts = modal.browserPath.split('/');
      parts.pop();
      loadBrowser(parts.join('/'));
    });
    $('browserSort').addEventListener('change', (ev) => {
      modal.browserSort = ev.target.value === 'mtime' ? 'mtime' : 'name';
      loadBrowser(modal.browserPath || '');
    });
    $('browserOrder').addEventListener('click', () => {
      modal.browserOrder = modal.browserOrder === 'asc' ? 'desc' : 'asc';
      loadBrowser(modal.browserPath || '');
    });
    $('browserRefresh').addEventListener('click', () => loadBrowser(modal.browserPath || ''));
    $('browserList').addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-browser-kind]');
      if (!item) return;
      const kind = item.dataset.browserKind;
      const rel = item.dataset.rel;
      if (kind === 'dir') {
        loadBrowser(rel);
      } else {
        const sameReady = rel === modal.input && modal.scanStatus === 'ready';
        modal.input = rel;
        modal.browserOpen = false;
        $('inputDisplay').value = rel;
        $('inputValue').value = rel;
        renderBrowser();
        updatePreview();
        if (!sameReady) scanInputForModal(rel, null);
      }
    });
    $('trackEditors').addEventListener('click', (ev) => {
      if (ev.target.closest('#btnReloadTracks')) {
        if (!modal.input || modal.scanStatus === 'scanning') return;
        scanInputForModal(modal.input, null, { force: true });
        return;
      }
      const btn = ev.target.closest('[data-track-toggle]');
      if (!btn) return;
      toggleTrack(btn.dataset.trackToggle, btn.dataset.track);
    });
    $('outputValue').addEventListener('input', () => {
      modal.outputTouched = true;
      updatePreview();
    });
    $('btnResetOutput').addEventListener('click', () => {
      modal.outputTouched = false;
      updatePreview();
    });
    $('crfRange').addEventListener('input', () => {
      const bounds = crfBounds();
      const num = Math.round(Number($('crfRange').value));
      modal.crf = Math.max(bounds.min, Math.min(bounds.max, num));
      updatePreview();
    });
    $('denoiseGrid').addEventListener('change', (ev) => {
      if (ev.target && ev.target.name === 'denoise') {
        modal.denoise = ev.target.value;
        updatePreview();
      }
    });
  }

  // ------------------------------------------------------------------ polling
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      await refreshState();
      if (view === 'history' && !document.hidden) {
        const before = historyJobs.length;
        await refreshHistory();
        renderHistoryList();
        renderHistoryDetail();
        if (historyJobs.length !== before) { /* render done */ }
      } else if (view === 'history') {
        renderHistoryList();
      }
      if (detailTab === 'log' && !modal.open) {
        const job = selectedJob();
        if (job) await fetchLog(job.id, job.status === 'running' || job.status === 'paused');
      }
    } catch (err) {
      // no spamear toasts por fallos transitorios de red
    } finally {
      polling = false;
    }
  }

  async function boot() {
    bindEvents();
    try {
      await loadConfig();
      await refreshState();
      await refreshHistory();
      renderAll();
    } catch (err) {
      toast(`Error al cargar la aplicación: ${err.message}`, 'error');
    }
    restartPolling();
  }

  boot();
})();
