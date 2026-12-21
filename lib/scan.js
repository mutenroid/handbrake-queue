'use strict';

function formatAspect(width, height, parNum = 1, parDen = 1) {
  if (!width || !height) return '';
  const ratio = (width * (parNum || 1)) / (height * (parDen || 1));
  if (!Number.isFinite(ratio)) return '';
  const known = [
    [4 / 3, '4:3'], [16 / 9, '16:9'], [16 / 10, '16:10'],
    [2.35, '2.35:1'], [2.39, '2.39:1'], [2.40, '2.40:1'],
    [1.85, '1.85:1'], [2.20, '2.20:1'],
  ];
  for (const [value, label] of known) {
    if (Math.abs(ratio - value) < 0.025) return label;
  }
  return `${ratio.toFixed(2)}:1`;
}

function fpsFromRate(rate) {
  const num = Number(rate && rate.Num);
  const den = Number(rate && rate.Den);
  if (!num || !den) return null;
  const fps = num / den;
  return Math.round(fps * 1000) / 1000;
}

function normalizeTitleSet(titleSet, sourceRel) {
  const list = Array.isArray(titleSet && titleSet.TitleList) ? titleSet.TitleList : [];
  if (!list.length) {
    return { mainFeature: null, titleCount: 0, title: null, scannedAt: Date.now() };
  }
  const main = Number(titleSet.MainFeature);
  const byIndex = list.find((t) => Number(t.Index) === main);
  const byDur = [...list].sort((a, b) => Number((b.Duration || {}).Seconds || 0) - Number((a.Duration || {}).Seconds || 0))[0];
  const t = byIndex || list[0] || byDur;
  const dur = t.Duration || {};
  const seconds = Number(dur.Hours || 0) * 3600 + Number(dur.Minutes || 0) * 60 + Number(dur.Seconds || 0);
  const geo = t.Geometry || {};
  const par = geo.PAR || {};
  const width = Number(geo.Width || 0);
  const height = Number(geo.Height || 0);
  const parNum = Number(par.Num || 1);
  const parDen = Number(par.Den || 1);
  const displayW = Math.round(width * parNum / Math.max(1, parDen));
  const crop = Array.isArray(t.Crop) && t.Crop.length === 4 ? t.Crop.map(Number) : [0, 0, 0, 0];
  const color = t.Color || {};
  const chapters = Array.isArray(t.ChapterList) ? t.ChapterList : [];
  const audio = (Array.isArray(t.AudioList) ? t.AudioList : []).map((a) => ({
    trackNumber: Number(a.TrackNumber || 0),
    description: a.Description || a.Language || `Pista ${a.TrackNumber}`,
    name: a.Name || '',
    language: a.Language || '',
    languageCode: a.LanguageCode || '',
    codecName: a.CodecName || '',
    sampleRate: Number(a.SampleRate || 0),
    bitRate: Number(a.BitRate || 0),
    channelLayout: a.ChannelLayout || '',
    channelCount: Number(a.ChannelCount || 0),
    lfeCount: Number(a.LFECount || 0),
    attributes: a.Attributes || {},
  }));
  const subtitles = (Array.isArray(t.SubtitleList) ? t.SubtitleList : []).map((s) => ({
    trackNumber: Number(s.TrackNumber || 0),
    format: s.Format || '',
    sourceName: s.SourceName || '',
    language: s.Language || '',
    languageCode: s.LanguageCode || '',
    name: s.Name || '',
    attributes: s.Attributes || {},
  }));

  return {
    scannedAt: Date.now(),
    sourceRel: sourceRel || '',
    mainFeature: Number.isFinite(main) ? main : Number(t.Index || 1),
    titleCount: list.length,
    title: {
      index: Number(t.Index || 1),
      name: t.Name || '',
      path: t.Path || '',
      type: Number(t.Type || 0),
      durationSeconds: seconds,
      durationText: `${String(dur.Hours || 0).padStart(2, '0')}:${String(dur.Minutes || 0).padStart(2, '0')}:${String(dur.Seconds || 0).padStart(2, '0')}`,
      width,
      height,
      parNum,
      parDen,
      displayWidth: displayW,
      displayHeight: height,
      pixelAspect: parNum === parDen ? '1:1' : `${parNum}:${parDen}`,
      displayAspect: formatAspect(width, height, parNum, parDen),
      crop: { top: crop[0], bottom: crop[1], left: crop[2], right: crop[3] },
      cropText: `${crop[0]}:${crop[1]}:${crop[2]}:${crop[3]} Crop`,
      chromaSubsampling: color.ChromaSubsampling || '',
      bitDepth: Number(color.BitDepth || 0),
      fps: fpsFromRate(t.FrameRate),
      interlaceDetected: Boolean(t.InterlaceDetected),
      videoCodec: t.VideoCodec || '',
      chaptersCount: chapters.length,
      chapters: chapters.map((c, idx) => ({
        index: idx + 1,
        name: c.Name || '',
        hours: Number((c.Duration || {}).Hours || 0),
        minutes: Number((c.Duration || {}).Minutes || 0),
        seconds: Number((c.Duration || {}).Seconds || 0),
      })),
      audio,
      subtitles,
      color: {
        primaries: color.Primary,
        transfer: color.Transfer,
        matrix: color.Matrix,
        range: color.Range,
        format: color.Format,
      },
      dolbyVision: t.DolbyVisionConfigurationRecord || null,
      hdr10Plus: t['HDR10+'] || 0,
      container: t.Container || '',
    },
  };
}


function resolutionInfo(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w && !h) return null;
  let label = 'SD';
  let standard = h ? `${h}p` : `${w}p`;
  if (w >= 3400 || h >= 2000) { label = 'UHD'; standard = '2160p'; }
  else if (w >= 2400 || h >= 1400) { label = 'QHD'; standard = '1440p'; }
  else if (w >= 1800 || h >= 1000) { label = 'FHD'; standard = '1080p'; }
  else if (w >= 1200 || h >= 700) { label = 'HD'; standard = '720p'; }
  return { label, standard, tone: `res-${label.toLowerCase()}` };
}

function codecInfo(codec, bitDepth, chroma) {
  const key = String(codec || '').toLowerCase();
  let label = key ? key.toUpperCase() : null;
  let tone = 'codec-other';
  if (key === 'hevc' || key === 'h265') { label = 'HEVC'; tone = 'codec-hevc'; }
  else if (key === 'h264' || key === 'avc') { label = 'H.264'; tone = 'codec-h264'; }
  else if (key === 'av1') { label = 'AV1'; tone = 'codec-av1'; }
  else if (key === 'vp9' || key === 'vp8') { label = key.toUpperCase(); tone = 'codec-vp9'; }
  else if (key === 'mpeg4') label = 'MPEG-4';
  else if (key === 'mpeg2video') label = 'MPEG-2';
  if (!label) return null;
  const detail = [label];
  if (bitDepth) detail.push(`${bitDepth} bit`);
  if (chroma) detail.push(chroma);
  return { label, tone, title: `Códec de vídeo: ${detail.join(' · ')}` };
}

function hdrBadges(title) {
  const dv = title && title.dolbyVision;
  const color = (title && title.color) || {};
  const transfer = Number(color.transfer);
  const hdr10 = transfer === 16 || transfer === 17;
  const hlg = transfer === 18;
  const hdr10plus = Number(title && title.hdr10Plus) > 0;
  const badges = [];
  if (dv) {
    const profile = dv.DVProfile != null ? ` P${dv.DVProfile}` : '';
    const level = dv.DVLevel != null ? ` · nivel ${dv.DVLevel}` : '';
    const compat = dv.BLSignalCompatibilityId != null ? ` · compatibilidad ${dv.BLSignalCompatibilityId}` : '';
    badges.push({ id: 'dv', label: 'DV', tone: 'hdr-dv', title: `Dolby Vision${profile}${level}${compat}` });
    if (hdr10plus) badges.push({ id: 'hdr10plus', label: 'HDR10+', tone: 'hdr-hdr10plus', title: 'HDR10+' });
  } else if (hdr10plus) {
    badges.push({ id: 'hdr10plus', label: 'HDR10+', tone: 'hdr-hdr10plus', title: 'HDR10+' });
  } else if (hdr10) {
    badges.push({ id: 'hdr10', label: 'HDR10', tone: 'hdr-hdr10', title: 'HDR10 (PQ / SMPTE 2084)' });
  } else if (hlg) {
    badges.push({ id: 'hlg', label: 'HLG', tone: 'hdr-hlg', title: 'HLG (ARIB STD-B67)' });
  }
  return badges;
}

function sourceBadges(title) {
  if (!title) return [];
  const badges = [];
  const res = resolutionInfo(title.width, title.height);
  if (res) {
    badges.push({
      id: 'resolution', label: res.label, tone: res.tone,
      title: `${res.standard} · ${title.width || '?'}×${title.height || '?'}`,
    });
  }
  const codec = codecInfo(title.videoCodec, title.bitDepth, title.chromaSubsampling);
  if (codec) badges.push({ id: 'codec', ...codec });
  badges.push(...hdrBadges(title));
  return badges;
}

module.exports = { normalizeTitleSet, formatAspect, fpsFromRate, sourceBadges, resolutionInfo, codecInfo };
