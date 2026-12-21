'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildEncodeArgs, buildScanArgs, formatCommand, presetAudioConfig } = require('../lib/command');
const { loadPreset } = require('../lib/preset');

const PRESET_FILE = path.join(__dirname, '..', 'presets', 'handbrake-preset.json');
const PRESET_NAME = 'NAS H.265 MKV 2160p60 Opus PSY-RD 0';

test('preset real: nombre, defaults y ajustes preservados', () => {
  const preset = loadPreset(PRESET_FILE, PRESET_NAME);
  assert.equal(preset.name, PRESET_NAME);
  assert.equal(preset.defaultCrf, 20);
  assert.equal(preset.defaultDenoise, 'light');
  assert.match(preset.sha256, /^[0-9a-f]{64}$/);
  assert.equal(preset.summary.video.encoder, 'x265_10bit');
  assert.equal(preset.summary.video.preset, 'slow');
  assert.equal(preset.summary.video.profile, 'main10');
  assert.equal(preset.summary.video.denoiseTune, 'film');
  assert.equal(preset.summary.video.advancedOptions.includes('psy-rd=0.0'), true);
  assert.equal(preset.summary.audio[0].encoder, 'opus');
  assert.equal(preset.summary.audio[0].bitrate, 256);
  assert.deepEqual(preset.summary.subtitles.languages, ['spa', 'eng']);
  assert.equal(preset.summary.chapterMarkers, true);
  assert.throws(() => loadPreset(PRESET_FILE, 'No existe'), /no se encontró/);
});

test('argumentos de encode: CRF, denoise, pistas, audio del preset y capítulos', () => {
  const preset = loadPreset(PRESET_FILE, PRESET_NAME);
  const base = {
    presetFile: '/app/presets/preset.json',
    presetName: PRESET_NAME,
    inputAbs: '/media/4K/Peli.mkv',
    outputAbs: '/media/converted/.Peli.part.mkv',
    audioConfig: presetAudioConfig(preset),
  };
  for (const d of ['light', 'medium', 'strong']) {
    const args = buildEncodeArgs({ crf: 22, denoise: d, audioTracks: [1, 2], subtitleTracks: [1] }, base);
    assert.equal(args.includes(`--nlmeans=${d}`), true);
    const tuneIdx = args.indexOf('--nlmeans-tune');
    assert.ok(tuneIdx >= 0);
    assert.equal(args[tuneIdx + 1], 'film');
    assert.equal(args.includes('--no-nlmeans'), false);
    const qIdx = args.indexOf('-q');
    assert.equal(args[qIdx + 1], '22');
    assert.equal(args[args.indexOf('-Z') + 1], PRESET_NAME);
    assert.equal(args.includes('--json'), true);
    assert.equal(args.includes('--no-stdin'), false, 'no debe desactivar stdin: rompería la pausa');
    assert.equal(args[args.indexOf('-i') + 1], '/media/4K/Peli.mkv');
    assert.equal(args[args.indexOf('-o') + 1], '/media/converted/.Peli.part.mkv');
    // selección de pistas y configuración de audio del preset
    assert.equal(args[args.indexOf('-a') + 1], '1,2');
    assert.equal(args[args.indexOf('-E') + 1], 'opus');
    assert.equal(args[args.indexOf('-B') + 1], '256');
    assert.equal(args[args.indexOf('-6') + 1], '7point1');
    assert.equal(args.includes('--keep-aname'), true);
    assert.equal(args[args.indexOf('-s') + 1], '1');
    assert.equal(args.includes('--keep-subname'), true);
    // capítulos siempre
    assert.equal(args.includes('--markers'), true);
  }
  const off = buildEncodeArgs({ crf: 20, denoise: 'off', audioTracks: [], subtitleTracks: [] }, base);
  assert.equal(off.includes('--no-nlmeans'), true);
  assert.equal(off.some((a) => a.startsWith('--nlmeans')), false);
  assert.equal(off[off.indexOf('-a') + 1], 'none');
  assert.equal(off[off.indexOf('-s') + 1], 'none');
  assert.equal(off.includes('--keep-aname'), false);
  assert.equal(off.includes('--markers'), true);
  // no se pasan flags ajenos al override
  assert.equal(off.some((a) => ['-e', '--encoder', '--audio-copy-mask'].includes(a)), false);
});

test('argumentos de scan y formato de comando', () => {
  const args = buildScanArgs({
    presetFile: '/app/presets/preset.json',
    presetName: PRESET_NAME,
    inputAbs: '/media/4K/Peli.mkv',
  });
  assert.equal(args.includes('--scan'), true);
  assert.equal(args.includes('--json'), true);
  assert.equal(args[args.indexOf('-i') + 1], '/media/4K/Peli.mkv');
  const cmd = formatCommand('HandBrakeCLI', ['-Z', 'NAS H.265 MKV 2160p60 Opus PSY-RD 0', '-q', '20']);
  assert.match(cmd, /^HandBrakeCLI -Z 'NAS H\.265 MKV 2160p60 Opus PSY-RD 0' -q 20$/);
});
