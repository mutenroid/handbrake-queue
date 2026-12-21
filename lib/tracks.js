'use strict';

const { fail } = require('./paths');

function trackNumbers(tracks) {
  return new Set((tracks || []).map((t) => Number(t.trackNumber)));
}

function defaultAudioSelection(meta, preset) {
  const tracks = (meta && meta.title && meta.title.audio) || [];
  if (!tracks.length) return [];
  const behavior = String((preset.summary.audioSelection || {}).behavior || 'all').toLowerCase();
  if (behavior === 'none') return [];
  const langs = (preset.summary.audioSelection || {}).languages || [];
  const matching = langs.length
    ? tracks.filter((t) => langs.includes(t.languageCode))
    : tracks;
  if (matching.length) {
    return behavior === 'first' ? [matching[0].trackNumber] : matching.map((t) => t.trackNumber);
  }
  // El preset de HandBrake usa la primera pista "any" si no hay coincidencias de idioma.
  return [tracks[0].trackNumber];
}

function defaultSubtitleSelection(meta, preset) {
  const tracks = (meta && meta.title && meta.title.subtitles) || [];
  if (!tracks.length) return [];
  const behavior = String((preset.summary.subtitles || {}).behavior || 'all').toLowerCase();
  if (behavior === 'none') return [];
  const langs = (preset.summary.subtitles || {}).languages || [];
  const matching = langs.length
    ? tracks.filter((t) => langs.includes(t.languageCode))
    : tracks;
  return behavior === 'first' ? matching.slice(0, 1).map((t) => t.trackNumber) : matching.map((t) => t.trackNumber);
}

function normalizeTrackSelection(value, availableTracks, label) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) fail(400, `${label}: la selección debe ser una lista de pistas`);
  const available = trackNumbers(availableTracks);
  const seen = new Set();
  const result = [];
  for (const raw of value) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) fail(400, `${label}: pista inválida "${raw}"`);
    if (!available.has(n)) fail(400, `${label}: la pista ${n} no existe en el archivo`);
    if (seen.has(n)) continue;
    seen.add(n);
    result.push(n);
  }
  result.sort((a, b) => a - b);
  return result;
}

module.exports = { defaultAudioSelection, defaultSubtitleSelection, normalizeTrackSelection };
