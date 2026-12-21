'use strict';

const { formatCrf } = require('./paths');

function presetAudioConfig(preset) {
  const a = (preset && preset.raw && Array.isArray(preset.raw.AudioList) && preset.raw.AudioList[0]) || {};
  return {
    encoder: a.AudioEncoder || 'opus',
    bitrate: a.AudioBitrate || 256,
    mixdown: a.AudioMixdown || '7point1',
    samplerate: a.AudioSamplerate || 'auto',
    qualityEnable: Boolean(a.AudioTrackQualityEnable),
    quality: a.AudioTrackQuality,
  };
}

function buildEncodeArgs(job, { presetFile, presetName, inputAbs, outputAbs, audioConfig }) {
  const args = [
    '--preset-import-file', presetFile,
    '-Z', presetName,
  ];
  if (job.denoise === 'off') {
    args.push('--no-nlmeans');
  } else {
    args.push(`--nlmeans=${job.denoise}`, '--nlmeans-tune', 'film');
  }
  args.push('-q', formatCrf(job.crf));

  // Selección de pistas: los flags -a/-s desactivan la selección automática
  // del preset, así que replicamos aquí la configuración de audio del preset
  // (Opus 256 kbps, 7.1) para cada pista seleccionada.
  if (Array.isArray(job.audioTracks)) {
    if (!job.audioTracks.length) {
      args.push('-a', 'none');
    } else {
      args.push('-a', job.audioTracks.join(','));
      const cfg = audioConfig || {};
      if (cfg.encoder) args.push('-E', String(cfg.encoder));
      if (cfg.bitrate) args.push('-B', String(cfg.bitrate));
      if (cfg.mixdown) args.push('-6', String(cfg.mixdown));
      if (cfg.samplerate && cfg.samplerate !== 'auto') args.push('-R', String(cfg.samplerate));
      if (cfg.qualityEnable && cfg.quality != null) args.push('-Q', String(cfg.quality));
      args.push('--keep-aname');
    }
  }
  if (Array.isArray(job.subtitleTracks)) {
    args.push('-s', job.subtitleTracks.length ? job.subtitleTracks.join(',') : 'none');
    if (job.subtitleTracks.length) args.push('--keep-subname');
  }

  // La pista de capítulos del origen se conserva siempre.
  args.push('--markers');
  args.push('--json', '-i', inputAbs, '-o', outputAbs);
  return args;
}

function buildScanArgs({ presetFile, presetName, inputAbs }) {
  return [
    '--preset-import-file', presetFile,
    '-Z', presetName,
    '--scan', '--json',
    '-t', '1',
    '-i', inputAbs,
  ];
}

function shellQuote(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function formatCommand(binary, args) {
  return [binary, ...args].map(shellQuote).join(' ');
}

function denoiseLabel(denoise) {
  if (denoise === 'off') return 'Off (--no-nlmeans)';
  return `NLMeans ${denoise} + tune film`;
}

module.exports = {
  buildEncodeArgs,
  buildScanArgs,
  formatCommand,
  denoiseLabel,
  presetAudioConfig,
};
