'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

function encoderLabel(name) {
  const map = {
    x265_10bit: 'H.265 10-bit (x265)',
    x265: 'H.265 (x265)',
    x264: 'H.264 (x264)',
    x264_10bit: 'H.264 10-bit (x264)',
    svt_av1: 'AV1 (SVT-AV1)',
    svt_av1_10bit: 'AV1 10-bit (SVT-AV1)',
    av_aac: 'AAC (avcodec)',
    opus: 'Opus',
    fdk_aac: 'AAC (FDK)',
  };
  return map[name] || name || '—';
}

function audioSummary(audio) {
  if (!audio) return null;
  const parts = [encoderLabel(audio.AudioEncoder)];
  if (audio.AudioBitrate) parts.push(`${audio.AudioBitrate} kbps`);
  if (audio.AudioMixdown) parts.push(audio.AudioMixdown);
  if (audio.AudioSamplerate && audio.AudioSamplerate !== 'auto') {
    parts.push(`${audio.AudioSamplerate} Hz`);
  }
  if (audio.AudioTrackQualityEnable && audio.AudioTrackQuality) {
    parts.push(`calidad ${audio.AudioTrackQuality}`);
  }
  return {
    encoder: audio.AudioEncoder,
    bitrate: audio.AudioBitrate || null,
    mixdown: audio.AudioMixdown || null,
    samplerate: audio.AudioSamplerate || 'auto',
    label: parts.join(' · '),
    raw: audio,
  };
}

function containerLabel(format) {
  const map = {
    av_mkv: 'Matroska (avformat)',
    av_mp4: 'MP4 (avformat)',
    av_mov: 'QuickTime (avformat)',
    av_webm: 'WebM (avformat)',
  };
  return map[format] || format || '—';
}

function findPreset(nodes, targetName) {
  for (const node of nodes || []) {
    if (node && node.PresetName === targetName && !node.Folder) return node;
    if (node && Array.isArray(node.ChildrenArray)) {
      const found = findPreset(node.ChildrenArray, targetName);
      if (found) return found;
    }
  }
  return null;
}

function loadPreset(file, targetName) {
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw new Error(`preset JSON inválido: ${err.message}`);
  }
  const lists = Array.isArray(doc.PresetList) ? [doc.PresetList] : [doc];
  let raw = null;
  for (const list of lists) {
    raw = findPreset(list, targetName);
    if (raw) break;
  }
  if (!raw) throw new Error(`no se encontró el preset "${targetName}" en ${file}`);

  const denoiseRaw = raw.PictureDenoiseFilter === 'nlmeans' ? raw.PictureDenoisePreset : 'off';
  const defaultDenoise = ['off', 'light', 'medium', 'strong'].includes(String(denoiseRaw).toLowerCase())
    ? String(denoiseRaw).toLowerCase()
    : 'light';
  const defaultCrf = Number.isFinite(Number(raw.VideoQualitySlider))
    ? Number(raw.VideoQualitySlider)
    : 20;

  const audioTracks = Array.isArray(raw.AudioList) ? raw.AudioList : [];
  const summary = {
    name: raw.PresetName,
    description: raw.PresetDescription || '',
    fileFormat: raw.FileFormat || 'av_mkv',
    container: containerLabel(raw.FileFormat),
    chapterMarkers: Boolean(raw.ChapterMarkers),
    metadataPassthru: Boolean(raw.MetadataPassthru),
    optimize: Boolean(raw.Optimize),
    hwDecode: raw.VideoHWDecode ? true : false,
    video: {
      encoder: raw.VideoEncoder,
      encoderLabel: encoderLabel(raw.VideoEncoder),
      preset: raw.VideoPreset || '',
      tune: raw.VideoTune || 'none',
      profile: raw.VideoProfile || '',
      level: raw.VideoLevel || 'auto',
      framerate: raw.VideoFramerate || '',
      framerateMode: raw.VideoFramerateMode || '',
      qualityType: raw.VideoQualityType,
      qualityDefault: defaultCrf,
      avgBitrate: raw.VideoAvgBitrate || null,
      multiPass: Boolean(raw.VideoMultiPass),
      advancedOptions: raw.VideoOptionExtra || raw.x264Option || '',
      denoiseDefault: defaultDenoise,
      denoiseTune: raw.PictureDenoiseTune || 'film',
      deinterlace: raw.PictureDeinterlaceFilter || 'off',
      deinterlacePreset: raw.PictureDeinterlacePreset || '',
      detelecine: raw.PictureDetelecine || 'off',
      combDetect: raw.PictureCombDetectPreset || 'default',
      cropAuto: Boolean(raw.PictureAutoCrop),
      anamorphic: raw.PicturePAR || 'auto',
    },
    audio: audioTracks.map(audioSummary).filter(Boolean),
    audioSelection: {
      behavior: raw.AudioTrackSelectionBehavior || 'all',
      languages: Array.isArray(raw.AudioLanguageList) ? raw.AudioLanguageList : [],
      keepNames: raw.AudioTrackNamePassthru !== false,
    },
    subtitles: {
      behavior: raw.SubtitleTrackSelectionBehavior || 'none',
      languages: Array.isArray(raw.SubtitleLanguageList) ? raw.SubtitleLanguageList : [],
      burn: raw.SubtitleBurnBehavior || 'none',
      keepNames: raw.SubtitleTrackNamePassthru !== false,
      addCC: Boolean(raw.SubtitleAddCC),
    },
    passthruHdrDynamicMetadata: raw.VideoPasshtruHDRDynamicMetadata || 'none',
    grayscale: Boolean(raw.VideoGrayScale),
    colorRange: raw.VideoColorRange || 'limited',
    aspect: {
      keepRatio: raw.PictureKeepRatio !== false,
      allowUpscaling: Boolean(raw.PictureAllowUpscaling),
    },
  };
  return {
    file,
    sha256,
    name: raw.PresetName,
    raw,
    defaultCrf,
    defaultDenoise,
    summary,
  };
}

module.exports = { loadPreset, encoderLabel, audioSummary, containerLabel };
