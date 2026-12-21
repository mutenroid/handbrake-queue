'use strict';

function normalizeProgress(obj) {
  if (!obj || !obj.State) return null;
  const state = String(obj.State).toUpperCase();
  const working = obj.Working || {};
  if (['WORKING', 'PAUSED', 'SEARCHING'].includes(state)) {
    const progress = Number(working.Progress || 0);
    const percent = Math.max(0, Math.min(100, progress * 100));
    let etaSeconds = Number(working.ETASeconds);
    if (!Number.isFinite(etaSeconds) || etaSeconds < 0) {
      const h = Number(working.Hours);
      const m = Number(working.Minutes);
      const s = Number(working.Seconds);
      etaSeconds = (h >= 0 || m >= 0 || s >= 0) ? Math.max(0, h || 0) * 3600 + Math.max(0, m || 0) * 60 + Math.max(0, s || 0) : null;
    }
    return {
      state,
      percent,
      pass: Number(working.Pass || 0),
      passCount: Number(working.PassCount || 0),
      passId: Number(working.PassID || 0),
      fps: Number(working.Rate || 0),
      avgFps: Number(working.RateAvg || 0),
      etaSeconds: Number.isFinite(etaSeconds) ? etaSeconds : null,
      etaText: formatEta(etaSeconds),
      paused: Boolean(working.Paused) || state === 'PAUSED',
    };
  }
  if (state === 'MUXING') {
    const progress = Number((obj.Muxing || {}).Progress || 0);
    return {
      state,
      percent: Math.max(0, Math.min(100, progress * 100)),
      pass: 0,
      passCount: 0,
      fps: 0,
      avgFps: 0,
      etaSeconds: 0,
      etaText: '00:00:00',
      paused: false,
    };
  }
  if (state === 'WORKDONE') {
    return {
      state,
      percent: 100,
      pass: 0,
      passCount: 0,
      fps: 0,
      avgFps: 0,
      etaSeconds: 0,
      etaText: '00:00:00',
      paused: false,
      error: Number((obj.WorkDone || {}).Error || 0),
    };
  }
  if (state === 'SCANNING' || state === 'SCANDONE') {
    return {
      state,
      percent: null,
      scanning: obj.Scanning || {},
    };
  }
  return { state, percent: null };
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

// El CLI con --json imprime bloques JSON "pretty" con saltos de línea:
//   Progress: {
//       "State": "WORKING",
//       ...
//   }
// Este lector de líneas detecta el marcador, equilibra llaves respetando
// cadenas JSON y entrega el objeto completo cuando termina.
function createJsonBlockReader(onBlock) {
  const markers = ['Progress: ', 'Version: ', 'JSON Title Set: '];
  let capturing = false;
  let kind = '';
  let marker = '';
  let json = '';
  let depth = 0;
  let inString = false;
  let escape = false;
  let started = false;

  function feedJsonChunk(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      json += ch;
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{' || ch === '[') {
        depth++;
        started = true;
      } else if (ch === '}' || ch === ']') {
        depth--;
        if (started && depth <= 0) {
          finishBlock();
          return;
        }
      }
    }
  }

  function finishBlock() {
    const text = json;
    const blockKind = kind || marker;
    capturing = false;
    json = '';
    depth = 0;
    inString = false;
    escape = false;
    started = false;
    kind = '';
    marker = '';
    let obj = null;
    try { obj = JSON.parse(text); } catch { obj = null; }
    if (obj != null) onBlock(blockKind, obj);
  }

  return {
    feed(line) {
      if (!capturing) {
        for (const candidate of markers) {
          if (line.startsWith(candidate)) {
            capturing = true;
            marker = candidate.trim();
            kind = candidate === 'Progress: ' ? 'Progress'
              : candidate === 'Version: ' ? 'Version'
                : 'TitleSet';
            json = '';
            depth = 0;
            inString = false;
            escape = false;
            started = false;
            const rest = line.slice(candidate.length);
            const brace = rest.indexOf('{');
            if (brace >= 0) feedJsonChunk(rest.slice(brace));
            return true;
          }
        }
        return false;
      }
      feedJsonChunk(line + '\n');
      return true;
    },
    flush() {
      if (capturing && depth > 0) {
        // intentar cerrar el bloque al final del flujo
        finishBlock();
      }
    },
    isCapturing() { return capturing; },
  };
}

function extractMarkerJson(text, marker) {
  const idx = String(text).indexOf(marker);
  if (idx < 0) return null;
  const start = text.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

module.exports = {
  normalizeProgress,
  formatEta,
  createJsonBlockReader,
  extractMarkerJson,
};
