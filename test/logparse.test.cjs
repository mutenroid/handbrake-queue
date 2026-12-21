'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createJsonBlockReader, normalizeProgress, extractMarkerJson } = require('../lib/logparse');
const { normalizeTitleSet } = require('../lib/scan');

test('lector JSON multilínea: Progress, Version y TitleSet', () => {
  const got = [];
  const reader = createJsonBlockReader((kind, obj) => got.push({ kind, obj }));
  const lines = [
    'Version: {',
    '  "Name": "HandBrake",',
    '  "VersionString": "1.12.0"',
    '}',
    'Progress: {',
    '  "State": "WORKING",',
    '  "Working": {',
    '    "Progress": 0.5,',
    '    "Rate": 12.5,',
    '    "RateAvg": 11.2,',
    '    "ETASeconds": 65,',
    '    "Pass": 1, "PassCount": 1',
    '  }',
    '}',
    'linea normal con { llaves }',
    'JSON Title Set: {',
    '  "MainFeature": 0, "TitleList": []',
    '}',
  ];
  const consumed = lines.map((l) => reader.feed(l));
  assert.equal(got.length, 3);
  assert.equal(got[0].kind, 'Version');
  assert.equal(got[1].kind, 'Progress');
  assert.equal(got[1].obj.Working.Progress, 0.5);
  assert.equal(got[2].kind, 'TitleSet');
  assert.equal(consumed[14], false);
  assert.equal(consumed[0], true);
  const p = normalizeProgress(got[1].obj);
  assert.equal(p.percent, 50);
  assert.equal(p.fps, 12.5);
  assert.equal(p.avgFps, 11.2);
  assert.equal(p.etaText, '00:01:05');
});

test('las llaves dentro de cadenas JSON no rompen el lector', () => {
  const got = [];
  const reader = createJsonBlockReader((kind, obj) => got.push({ kind, obj }));
  reader.feed('Progress: { "State": "WORKING", "Working": { "Progress": 0.25 }, "Note": "a } b { c" }');
  assert.equal(got.length, 1);
  assert.equal(got[0].obj.State, 'WORKING');
});

test('extractMarkerJson y normalizeTitleSet', () => {
  const text = `Version: {"VersionString":"1.12.0"}
JSON Title Set: {
  "MainFeature": 0,
  "TitleList": [{
    "Index": 1, "VideoCodec": "hevc", "FrameRate": {"Num": 24000, "Den": 1001},
    "Duration": {"Hours": 1, "Minutes": 2, "Seconds": 3},
    "Geometry": {"Width": 3840, "Height": 2160, "PAR": {"Num": 1, "Den": 1}},
    "Crop": [280, 280, 0, 0], "Color": {"BitDepth": 10, "ChromaSubsampling": "4:2:0"},
    "AudioList": [{"TrackNumber": 1, "LanguageCode": "spa", "CodecName": "dts", "ChannelLayout": "5.1"}],
    "SubtitleList": [{"TrackNumber": 1, "LanguageCode": "spa", "SourceName": "UTF-8"}]
  }]
}`;
  const parsed = extractMarkerJson(text, 'JSON Title Set:');
  assert.ok(parsed);
  const norm = normalizeTitleSet(parsed, 'Peli.mkv');
  assert.equal(norm.title.width, 3840);
  assert.equal(norm.title.height, 2160);
  assert.equal(norm.title.cropText, '280:280:0:0 Crop');
  assert.equal(norm.title.durationText, '01:02:03');
  assert.equal(norm.title.chaptersCount, 0);
  assert.equal(norm.title.audio.length, 1);
  assert.equal(norm.title.audio[0].codecName, 'dts');
  assert.equal(norm.title.subtitles.length, 1);
  assert.equal(norm.title.fps, 23.976);
  assert.equal(norm.title.bitDepth, 10);
});

test('título de prueba real (fixture): JSON pretty con audio/subtítulos', () => {
  const fixture = path.join(__dirname, 'fixtures', 'scan-title.json');
  if (!fs.existsSync(fixture)) return;
  const norm = normalizeTitleSet(JSON.parse(fs.readFileSync(fixture, 'utf8')), 'x.mkv');
  assert.ok(norm.title);
});
