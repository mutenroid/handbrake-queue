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
    submitting: false,
  };

  // --------------------------------------------------------------- utilidades
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(Number(bytes))) return '—';
    let value = Number(bytes);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    return `${value.toFixed(value >= 10 || i === 0 ? 2 : 2)} ${units[i]}`;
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
    const stateBadge = $('queueStateBadge');
    stateBadge.classList.remove('running', 'paused');
    if (state.queueRunning) {
      stateBadge.textContent = state.activeId ? 'Cola en marcha' : 'Cola iniciando…';
      stateBadge.classList.add('running');
    } else if (state.activeId) {
      stateBadge.textContent = 'Cola detenida · trabajo en curso';
      stateBadge.classList.add('paused');
    } else {
      stateBadge.textContent = 'Cola detenida';
    }

    const btnStart = $('btnStartQueue');
    const btnPause = $('btnPauseQueue');
    const pendingCount = state.counts.pending;
    if (state.queueRunning) {
      btnStart.hidden = true;
      btnPause.hidden = false;
    } else {
      btnStart.hidden = false;
      btnPause.hidden = true;
      btnStart.disabled = pendingCount === 0 && !state.activeId;
      btnStart.textContent = state.activeId ? 'Reanudar cola' : 'Iniciar cola';
    }

    const active = state.queue.find((j) => j.id === state.activeId);
    const qSub = $('queueSubtitle');
    if (active) {
      const pr = active.progress || {};
      const pct = Number.isFinite(Number(pr.percent)) ? `${Number(pr.percent).toFixed(2)} %` : 'en curso';
      qSub.textContent = `${active.output} · ${statusLabel(active.status)} · ${pct}${pendingCount ? ` · ${pendingCount} pendiente${pendingCount === 1 ? '' : 's'}` : ''}`;
    } else if (pendingCount > 0) {
      qSub.textContent = `${pendingCount} trabajo${pendingCount === 1 ? '' : 's'} pendiente${pendingCount === 1 ? '' : 's'} · la cola no arranca hasta pulsar «Iniciar cola»`;
    } else {
      qSub.textContent = 'Sin trabajos en cola';
    }
  }

  function renderFooter() {
    if (!config) return;
    $('appVersion').textContent = `v${config.app.version}`;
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
    return `
      <div class="progress-track"><div class="progress-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
      <div class="progress-line">
        <span>${job.status === 'running' || job.status === 'paused' ? `${pct.toFixed(2)} %` : ''}</span>
        <span>${job.status === 'running' && pr.etaText ? `ETA ${esc(pr.etaText)}` : ''}</span>
      </div>`;
  }

  function queueRowHtml(job, index, pendingList) {
    const selected = job.id === queueSelectedId ? 'selected' : '';
    const activeCls = job.id === state.activeId ? 'active-job' : '';
    const isPending = job.status === 'pending';
    const pIndex = pendingList.findIndex((j) => j.id === job.id);
    let actions = '';
    if (isPending) {
      actions += `<button class="icon-btn" data-action="move-up" data-id="${esc(job.id)}" title="Subir" ${pIndex <= 0 ? 'disabled' : ''}>↑</button>`;
      actions += `<button class="icon-btn" data-action="move-down" data-id="${esc(job.id)}" title="Bajar" ${pIndex < 0 || pIndex >= pendingList.length - 1 ? 'disabled' : ''}>↓</button>`;
      actions += `<button class="icon-btn" data-action="remove" data-id="${esc(job.id)}" title="Quitar de la cola">✕</button>`;
    } else if (job.status === 'running') {
      actions += `<button class="icon-btn" data-action="pause" data-id="${esc(job.id)}" title="Pausar">⏸</button>`;
      actions += `<button class="icon-btn" data-action="cancel" data-id="${esc(job.id)}" title="Cancelar">✕</button>`;
    } else if (job.status === 'paused') {
      actions += `<button class="icon-btn" data-action="resume" data-id="${esc(job.id)}" title="Reanudar">▶</button>`;
      actions += `<button class="icon-btn" data-action="cancel" data-id="${esc(job.id)}" title="Cancelar">✕</button>`;
    }
    const showProgress = ['running', 'paused', 'completed', 'failed'].includes(job.status);
    return `
      <div class="job-row ${selected} ${activeCls}" data-id="${esc(job.id)}" data-kind="queue" role="button" tabindex="0">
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
    if (a.bitRate && a.bitRate > 1000) parts.push(`${a.bitRate} bps`);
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

    let audioHtml = `<span class="line">Salida del preset: <strong>${esc(s.audio.output)}</strong></span>`;
    if (s.audio.source && s.audio.source.length) {
      audioHtml += `<ul class="kv-list">${s.audio.source.map((a) => `<li><span class="track-badge">#${esc(a.trackNumber)}</span> ${esc(audioTrackText(a))}</li>`).join('')}</ul>`;
    } else if (metaStatus === 'scanning') {
      audioHtml += `<span class="sub">Analizando pistas de audio de origen…</span>`;
    } else if (metaStatus === 'error') {
      audioHtml += `<span class="sub">No se pudieron leer las pistas de origen.</span>`;
    }

    let subHtml = '';
    if (s.subtitles.source && s.subtitles.source.length) {
      subHtml += `<ul class="kv-list">${s.subtitles.source.map((x) => `<li><span class="track-badge">#${esc(x.trackNumber)}</span> ${esc(subtitleTrackText(x))}</li>`).join('')}</ul>`;
    } else if (metaStatus === 'scanning') {
      subHtml += `<span class="line sub">Analizando subtítulos de origen…</span>`;
    } else if (metaStatus === 'error') {
      subHtml += `<span class="line sub">No se pudieron leer los subtítulos de origen.</span>`;
    }
    const sel = s.subtitles.selection || {};
    subHtml += `<span class="line sub">Selección: ${esc(sel.behavior || 'none')}${sel.languages && sel.languages.length ? ` (${esc(sel.languages.join(', '))})` : ''} · Quemar: ${esc(sel.burn || 'none')}</span>`;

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
          <div class="summary-val mono">${esc(s.source.path)}</div>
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
    const isActive = status === 'running' || status === 'paused';
    let actions = '<button class="btn btn-small btn-ghost mobile-back" data-action="back">← Volver</button>';
    if (isPending) {
      actions += `<button class="btn btn-small" data-action="edit" data-id="${esc(job.id)}">Editar</button>`;
      actions += `<button class="btn btn-small btn-danger" data-action="remove" data-id="${esc(job.id)}">Quitar de la cola</button>`;
    } else if (status === 'running') {
      actions += `<button class="btn btn-small btn-warn" data-action="pause" data-id="${esc(job.id)}">Pausar</button>`;
      actions += `<button class="btn btn-small btn-danger" data-action="cancel" data-id="${esc(job.id)}">Cancelar</button>`;
    } else if (status === 'paused') {
      actions += `<button class="btn btn-small btn-success" data-action="resume" data-id="${esc(job.id)}">Reanudar</button>`;
      actions += `<button class="btn btn-small btn-danger" data-action="cancel" data-id="${esc(job.id)}">Cancelar</button>`;
    }
    if (location === 'history') {
      actions += `<button class="btn btn-small btn-primary" data-action="duplicate" data-id="${esc(job.id)}">Duplicar como nuevo</button>`;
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
    const pct = status === 'running' || status === 'paused' && Number.isFinite(Number(pr.percent)) ? `${Number(pr.percent).toFixed(2)} %` : '';
    return `
      <div class="detail" data-detail-id="${esc(job.id)}">
        <div class="detail-head">
          <div class="detail-head-top">
            <div style="flex:1;min-width:0">
              <h3 class="detail-title">${esc(job.output)}</h3>
              <div class="detail-sub">${badgeStatus(status)} ${pct ? `<span style="margin-left:5px">${esc(pct)}</span>` : ''} · ${esc(job.input)}</div>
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
    if (queueSelectedId && !state.queue.some((j) => j.id === queueSelectedId)) {
      queueSelectedId = state.activeId || (state.queue[0] ? state.queue[0].id : null);
    }
    if (!queueSelectedId && state.queue.length) {
      queueSelectedId = state.activeId || state.queue[0].id;
    }
    if (document.body.classList.contains('mobile-detail') && view === 'queue' && !selectedQueueJob()) {
      document.body.classList.remove('mobile-detail');
    }
    if (state.counts.history !== lastHistoryCount || !historyLoaded) {
      await refreshHistory();
    }
    if (view === 'history' && !historySelectedId && visibleHistory().length) {
      historySelectedId = visibleHistory()[0].id;
    }
    renderAll();
    if (view === 'history' && historyFilter && historySelectedId && !historyJobs.some((j) => j.id === historySelectedId)) {
      historySelectedId = visibleHistory()[0] ? visibleHistory()[0].id : null;
      renderHistoryDetail();
    }
  }

  async function refreshHistory() {
    const data = await api('/api/history');
    historyJobs = Array.isArray(data.jobs) ? data.jobs : [];
    historyLoaded = true;
    lastHistoryCount = state ? state.counts.history : historyJobs.length;
    if (historySelectedId && !historyJobs.some((j) => j.id === historySelectedId)) {
      historySelectedId = null;
    }
    if (!historySelectedId && historyJobs.length) {
      const visible = visibleHistory();
      if (visible.length && view === 'history') historySelectedId = visible[0].id;
    }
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
        if (!confirm('¿Quitar este trabajo de la cola?')) return;
        await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (queueSelectedId === id) queueSelectedId = null;
        await refreshState();
        toast('Trabajo quitado de la cola');
        return;
      }
      if (action === 'pause' || action === 'resume' || action === 'cancel') {
        const verb = action === 'pause' ? 'pausar' : action === 'resume' ? 'reanudar' : 'cancelar';
        if (action === 'cancel' && !confirm('¿Cancelar el trabajo en curso? Se eliminará el archivo parcial.')) return;
        await api(`/api/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
        await refreshState();
        toast(action === 'pause' ? 'Trabajo pausado' : action === 'resume' ? 'Trabajo reanudado' : 'Cancelación solicitada');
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
        if (!confirm('¿Eliminar este registro del historial? El archivo MKV de salida NO se borra.')) return;
        await api(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (historySelectedId === id) historySelectedId = null;
        await refreshHistory();
        await refreshState();
        toast('Registro eliminado del historial');
        return;
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function switchView(nextView) {
    view = nextView;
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
          if (!historySelectedId) {
            const visible = visibleHistory();
            if (visible.length) historySelectedId = visible[0].id;
          }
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

  function selectQueueJob(id) {
    queueSelectedId = id;
    detailTab = 'summary';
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
  function defaultOutputFor(input) {
    if (!input) return '';
    const base = input.split('/').pop();
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const rawCrf = String(modal.crf == null ? '' : modal.crf).trim();
    const crf = rawCrf === '' || !Number.isFinite(Number(rawCrf)) ? '20' : String(Number(rawCrf));
    return `${stem}.CRF${crf}.${modal.denoise}.mkv`;
  }

  function previewCommand() {
    if (!config) return '';
    const pre = config.preset;
    const source = `${config.sourceLabel.replace(/\/+$/, '')}/${modal.input || '<entrada>'}`;
    const output = `${config.destLabel.replace(/\/+$/, '')}/${$('outputValue').value.trim() || '<salida>'}`;
    const args = ['HandBrakeCLI', '--preset-import-file', '/app/presets/handbrake-preset.json', '-Z', `"${pre.name}"`];
    if (modal.denoise === 'off') args.push('--no-nlmeans');
    else args.push(`--nlmeans=${modal.denoise}`, '--nlmeans-tune', 'film');
    args.push('-q', String(modal.crf == null ? pre.defaultCrf : modal.crf), '--json', '-i', `"${source}"`, '-o', `"${output}"`);
    return args.join(' ');
  }

  function syncModalForm() {
    $('inputDisplay').value = modal.input || '';
    $('inputValue').value = modal.input || '';
    $('outputValue').value = $('outputValue').value;
    $('crfValue').value = modal.crf;
    const range = $('crfRange');
    const crfNum = Number(modal.crf);
    range.value = Number.isFinite(crfNum) ? Math.max(10, Math.min(35, crfNum)) : 20;
    document.querySelectorAll('input[name="denoise"]').forEach((el) => { el.checked = el.value === modal.denoise; });
    $('fileBrowser').hidden = !modal.browserOpen;
    renderBrowser();
    updatePreview();
  }

  function updatePreview() {
    const out = $('outputValue');
    const crfRaw = $('crfValue').value;
    modal.crf = crfRaw === '' ? '' : Number(crfRaw);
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
    modal.crf = job ? job.crf : config.preset.defaultCrf;
    modal.denoise = job ? job.denoise : config.preset.defaultDenoise;
    modal.input = job ? job.input : '';
    modal.outputTouched = Boolean(job);
    $('outputValue').value = job ? job.output : '';
    $('jobModalTitle').textContent = mode === 'edit' ? 'Editar trabajo pendiente' : 'Nuevo trabajo';
    $('jobModalSubmit').textContent = mode === 'edit' ? 'Guardar cambios' : 'Añadir a la cola';
    modal.browserOpen = mode === 'create';
    modal.browserPath = '';
    modal.browserEntries = [];
    $('jobModalBackdrop').hidden = false;
    syncModalForm();
    if (mode === 'create') {
      await loadBrowser('');
    } else {
      modal.crf = Number(job.crf);
      $('crfValue').value = String(job.crf);
      const range = $('crfRange');
      range.value = String(Math.max(10, Math.min(35, Number(job.crf))));
      updatePreview();
    }
    if (mode === 'create') setDetailTabSafe();
  }

  function setDetailTabSafe() { /* no-op */ }

  function closeJobModal() {
    modal.open = false;
    modal.submitting = false;
    $('jobModalBackdrop').hidden = true;
  }

  function renderBrowser() {
    const browser = $('fileBrowser');
    browser.hidden = !modal.browserOpen;
    if (!modal.browserOpen) return;
    $('browserPath').textContent = `${config.sourceLabel.replace(/\/+$/, '')}/${modal.browserPath || ''}`;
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
      if (entry.type === 'dir') {
        return `<button type="button" class="browser-item" data-browser-kind="dir" data-rel="${esc(entry.rel)}"><span class="fi">📁</span><span class="fname">${esc(entry.name)}</span><span class="fsize">carpeta</span></button>`;
      }
      const sel = modal.input === entry.rel ? 'selected' : '';
      return `<button type="button" class="browser-item ${sel}" data-browser-kind="file" data-rel="${esc(entry.rel)}"><span class="fi">🎬</span><span class="fname">${esc(entry.name)}</span><span class="fsize">${esc(formatBytes(entry.size))}</span></button>`;
    }).join('');
  }

  async function loadBrowser(rel) {
    modal.browserPath = rel || '';
    modal.browserLoading = true;
    renderBrowser();
    try {
      const data = await api(`/api/files?path=${encodeURIComponent(modal.browserPath)}`);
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
    const crfRaw = $('crfValue').value.trim();
    const denoise = (document.querySelector('input[name="denoise"]:checked') || {}).value || modal.denoise;
    if (!input) return showFormError('Elige un archivo de entrada.');
    if (!output) return showFormError('Escribe un nombre de salida.');
    if (crfRaw === '' || !Number.isFinite(Number(crfRaw))) return showFormError('El CRF debe ser un número.');
    modal.submitting = true;
    $('jobModalSubmit').disabled = true;
    try {
      const body = { input, output, crf: Number(crfRaw), denoise };
      let res;
      if (modal.mode === 'edit') {
        res = await api(`/api/jobs/${encodeURIComponent(modal.jobId)}`, { method: 'PATCH', body });
      } else {
        res = await api('/api/jobs', { method: 'POST', body });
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
      $('jobModalSubmit').disabled = false;
    }
  }

  // ------------------------------------------------------------------ eventos
  function bindEvents() {
    $('btnNewJob').addEventListener('click', () => openJobModal('create'));
    $('btnStartQueue').addEventListener('click', async () => {
      try {
        await api('/api/queue/start', { method: 'POST' });
        await refreshState();
        toast('Cola iniciada');
      } catch (err) { toast(err.message, 'error'); }
    });
    $('btnPauseQueue').addEventListener('click', async () => {
      try {
        await api('/api/queue/pause', { method: 'POST' });
        await refreshState();
        toast('Cola pausada: no se iniciarán nuevos trabajos');
      } catch (err) { toast(err.message, 'error'); }
    });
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
        doAction(actionEl.dataset.action, actionEl.dataset.id);
        return;
      }
      const row = ev.target.closest('.job-row');
      if (row) selectQueueJob(row.dataset.id);
    });
    $('queueList').addEventListener('keydown', (ev) => {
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
      const row = ev.target.closest('.job-row');
      if (row) selectHistoryJob(row.dataset.id);
    });
    $('historyList').addEventListener('keydown', (ev) => {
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
      renderHistoryList();
      if (historySelectedId && !visibleHistory().some((j) => j.id === historySelectedId)) {
        historySelectedId = visibleHistory()[0] ? visibleHistory()[0].id : null;
        renderHistoryDetail();
      }
    });
    $('historyStatusFilter').addEventListener('change', (ev) => {
      historyFilter.status = ev.target.value;
      renderHistoryList();
      if (historySelectedId && !visibleHistory().some((j) => j.id === historySelectedId)) {
        historySelectedId = visibleHistory()[0] ? visibleHistory()[0].id : null;
        renderHistoryDetail();
      }
    });

    // modal
    $('jobModalClose').addEventListener('click', closeJobModal);
    $('jobModalCancel').addEventListener('click', closeJobModal);
    $('jobModalBackdrop').addEventListener('mousedown', (ev) => {
      if (ev.target === $('jobModalBackdrop')) closeJobModal();
    });
    document.addEventListener('keydown', (ev) => {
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
    $('browserList').addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-browser-kind]');
      if (!item) return;
      const kind = item.dataset.browserKind;
      const rel = item.dataset.rel;
      if (kind === 'dir') {
        loadBrowser(rel);
      } else {
        modal.input = rel;
        modal.browserOpen = false;
        $('inputDisplay').value = rel;
        $('inputValue').value = rel;
        renderBrowser();
        updatePreview();
      }
    });
    $('outputValue').addEventListener('input', () => {
      modal.outputTouched = true;
      updatePreview();
    });
    $('btnResetOutput').addEventListener('click', () => {
      modal.outputTouched = false;
      updatePreview();
    });
    $('crfValue').addEventListener('input', () => {
      const val = $('crfValue').value;
      modal.crf = val === '' ? '' : Number(val);
      if (val !== '' && Number.isFinite(Number(val))) {
        $('crfRange').value = String(Math.max(10, Math.min(35, Number(val))));
      }
      updatePreview();
    });
    $('crfRange').addEventListener('input', () => {
      modal.crf = Number($('crfRange').value);
      $('crfValue').value = String(modal.crf);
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
