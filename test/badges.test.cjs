'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sourceBadges } = require('../lib/scan');

function labels(title) { return sourceBadges(title).map((b) => b.label); }

test('badges UHD + HEVC + DV (y HDR10+ si acompaña)', () => {
  const t = {
    width: 3840, height: 2160, videoCodec: 'hevc', bitDepth: 10, chromaSubsampling: '4:2:0',
    color: { transfer: 16, primaries: 9, matrix: 9 },
    dolbyVision: { DVProfile: 7, DVLevel: 6, BLSignalCompatibilityId: 6 },
    hdr10Plus: 0,
  };
  assert.deepEqual(labels(t), ['UHD', 'HEVC', 'DV']);
  assert.match(sourceBadges(t).find((b) => b.id === 'dv').title, /Dolby Vision P7/);
  assert.deepEqual(labels({ ...t, hdr10Plus: 1 }), ['UHD', 'HEVC', 'DV', 'HDR10+']);
});

test('badges FHD + H.264 + HDR10', () => {
  const t = { width: 1920, height: 1080, videoCodec: 'h264', bitDepth: 8, color: { transfer: 16 }, hdr10Plus: 0 };
  assert.deepEqual(labels(t), ['FHD', 'H.264', 'HDR10']);
});

test('badges HD + AV1 + HDR10+ y HLG', () => {
  assert.deepEqual(labels({ width: 1280, height: 720, videoCodec: 'av1', hdr10Plus: 1, color: { transfer: 16 } }), ['HD', 'AV1', 'HDR10+']);
  assert.deepEqual(labels({ width: 1280, height: 720, videoCodec: 'vp9', color: { transfer: 18 } }), ['HD', 'VP9', 'HLG']);
});

test('badges SD y SDR sin badge HDR', () => {
  assert.deepEqual(labels({ width: 720, height: 576, videoCodec: 'mpeg2video', color: { transfer: 1 } }), ['SD', 'MPEG-2']);
  assert.deepEqual(sourceBadges(null), []);
});
