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

module.exports = { normalizeTitleSet, formatAspect, fpsFromRate };
