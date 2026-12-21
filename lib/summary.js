'use strict';

const { buildEncodeArgs, formatCommand, presetAudioConfig } = require('./command');
const { defaultAudioSelection, defaultSubtitleSelection } = require('./tracks');
const { sourceBadges } = require('./scan');

function capitalize(s) {
  return String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '00:00:00';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes);
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(value >= 10 || i === 0 ? 2 : 3)} ${units[i]}`;
}

function buildSummary(job, preset, options = {}) {
  const sourceLabel = options.sourceLabel || '/media/4K';
  const destLabel = options.destLabel || '/media/converted';
  const sourcePath = `${sourceLabel.replace(/\/+$/, '')}/${job.input}`;
  const destPath = `${destLabel.replace(/\/+$/, '')}/${job.output}`;
  const p = preset.summary;
  const title = job.meta && job.meta.title ? job.meta.title : null;
  const audioTracks = Array.isArray(job.audioTracks)
    ? job.audioTracks
    : (job.meta ? defaultAudioSelection(job.meta, preset) : []);
  const subtitleTracks = Array.isArray(job.subtitleTracks)
    ? job.subtitleTracks
    : (job.meta ? defaultSubtitleSelection(job.meta, preset) : []);
  const selectedAudio = title ? (title.audio || []).filter((a) => audioTracks.includes(Number(a.trackNumber))) : [];
  const selectedSubtitles = title ? (title.subtitles || []).filter((x) => subtitleTracks.includes(Number(x.trackNumber))) : [];
  const modified = Number(job.crf) !== Number(preset.defaultCrf) || job.denoise !== preset.defaultDenoise;
  const denoiseLabel = job.denoise === 'off'
    ? 'Off (--no-nlmeans)'
    : `NLMeans ${capitalize(job.denoise)} · Tune ${capitalize(p.video.denoiseTune || 'film')}`;

  const filters = [];
  if (p.video.detelecine && p.video.detelecine !== 'off') filters.push(`Detelecine (${p.video.detelecine})`);
  if (p.video.deinterlace && p.video.deinterlace !== 'off') filters.push(`Decomb (${p.video.deinterlace})`);
  if (p.video.denoiseDefault !== 'off') {
    if (job.denoise === 'off') filters.push('Denoise (Off)');
    else filters.push(`Denoise (NLMeans ${capitalize(job.denoise)})`);
  } else if (job.denoise !== 'off') {
    filters.push(`Denoise (NLMeans ${capitalize(job.denoise)})`);
  }

  const dimensions = title ? {
    cropText: title.cropText,
    storageText: `${title.width}x${title.height} storage, ${title.displayWidth}x${title.displayHeight} display`,
    pixelAspectText: `${title.pixelAspect} Pixel Aspect Ratio`,
    displayAspectText: `${title.displayAspect} Display Aspect Ratio`,
  } : null;

  const caps = [];
  if (p.video.framerate) {
    const mode = p.video.framerateMode === 'pfr' ? 'Peak Framerate' : (p.video.framerateMode || 'Framerate');
    caps.push(`${mode} ${p.video.framerate} fps${p.video.framerateMode === 'pfr' ? ' (may be lower)' : ''}`);
  }

  const args = buildEncodeArgs({ ...job, audioTracks, subtitleTracks }, {
    presetFile: options.presetFile || preset.file || '/app/presets/handbrake-preset.json',
    presetName: preset.name,
    inputAbs: sourcePath,
    outputAbs: destPath,
    audioConfig: presetAudioConfig(preset),
  });

  return {
    preset: {
      name: p.name,
      description: p.description,
      modified,
      overrides: [
        ...(Number(job.crf) !== Number(preset.defaultCrf) ? [{ label: 'CRF', value: String(job.crf) }] : []),
        ...(job.denoise !== preset.defaultDenoise ? [{ label: 'Denoise', value: denoiseLabel }] : []),
      ],
      sha256: preset.sha256,
    },
    source: {
      rel: job.input,
      path: sourcePath,
      name: job.input.split('/').pop(),
      badges: title ? sourceBadges(title) : [],
    },
    title: title ? {
      index: title.index,
      titleCount: job.meta.titleCount,
      durationText: title.durationText,
      durationSeconds: title.durationSeconds,
      chaptersCount: title.chaptersCount,
      chaptersText: title.chaptersCount ? `1 – ${title.chaptersCount}` : '—',
      fps: title.fps,
      videoCodec: title.videoCodec,
      bitDepth: title.bitDepth,
      chromaSubsampling: title.chromaSubsampling,
      hdr: {
        dolbyVision: title.dolbyVision,
        hdr10Plus: title.hdr10Plus,
      },
    } : null,
    metaStatus: job.metaStatus || 'none',
    metaError: job.metaError || null,
    destination: {
      rel: job.output,
      path: destPath,
      container: p.container,
      chapterMarkers: true,
      metadataPassthru: p.metadataPassthru,
      chapterText: 'Chapter Markers (siempre)',
    },
    dimensions,
    video: {
      encoder: p.video.encoderLabel,
      quality: `Constant Quality ${job.crf} (RF)`,
      preset: p.video.preset || '—',
      tune: p.video.tune || 'none',
      profile: p.video.profile || 'auto',
      level: p.video.level || 'auto',
      framerate: p.video.framerate ? `${p.video.framerate} fps (${p.video.framerateMode || 'auto'})` : 'auto',
      caps,
      multiPass: p.video.multiPass,
      denoise: denoiseLabel,
      denoiseMode: job.denoise,
      filters,
      advancedOptions: p.video.advancedOptions || '',
    },
    audio: {
      source: selectedAudio,
      allSource: title ? title.audio : [],
      selectedTracks: audioTracks,
      omittedCount: title ? Math.max(0, (title.audio || []).length - selectedAudio.length) : 0,
      output: p.audio.map((a) => a.label).join(' · ') || '—',
      selection: p.audioSelection,
    },
    subtitles: {
      source: selectedSubtitles,
      allSource: title ? title.subtitles : [],
      selectedTracks: subtitleTracks,
      omittedCount: title ? Math.max(0, (title.subtitles || []).length - selectedSubtitles.length) : 0,
      selection: p.subtitles,
    },
    command: formatCommand('HandBrakeCLI', args),
    color: title ? title.color : null,
  };
}

function annotateJob(job, preset, options = {}) {
  const startedAt = job.stats && job.stats.startedAt ? job.stats.startedAt : null;
  const endedAt = job.stats && job.stats.endedAt ? job.stats.endedAt : null;
  const pausedMs = job.stats && Number.isFinite(job.stats.pausedMs) ? job.stats.pausedMs : 0;
  let encodeMs = null;
  if (startedAt) {
    let end;
    let pausedSoFar = pausedMs;
    if (endedAt) {
      end = endedAt;
    } else if (job.status === 'paused' && job.stats && job.stats.pausedAt) {
      end = job.stats.pausedAt;
    } else {
      end = Date.now();
    }
    encodeMs = Math.max(0, end - startedAt - pausedSoFar);
  }
  return {
    ...job,
    summary: buildSummary(job, preset, options),
    timing: {
      startedAt,
      endedAt,
      pausedMs,
      encodeMs,
      wallMs: startedAt ? (endedAt || Date.now()) - startedAt : null,
    },
  };
}

module.exports = { buildSummary, annotateJob, formatDuration, formatBytes, capitalize };
