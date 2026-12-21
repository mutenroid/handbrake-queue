'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadPreset } = require('../lib/preset');
const { defaultAudioSelection, defaultSubtitleSelection, normalizeTrackSelection } = require('../lib/tracks');

const preset = loadPreset(path.join(__dirname, '..', 'presets', 'handbrake-preset.json'), 'NAS H.265 MKV 2160p60 Opus PSY-RD 0');
const meta = {
  title: {
    audio: [
      { trackNumber: 1, languageCode: 'eng' },
      { trackNumber: 2, languageCode: 'deu' },
      { trackNumber: 3, languageCode: 'spa' },
    ],
    subtitles: [
      { trackNumber: 1, languageCode: 'eng' },
      { trackNumber: 2, languageCode: 'deu' },
      { trackNumber: 3, languageCode: 'spa' },
    ],
  },
};

test('selección por defecto según idiomas del preset (spa, eng)', () => {
  assert.deepEqual(defaultAudioSelection(meta, preset), [1, 3]);
  assert.deepEqual(defaultSubtitleSelection(meta, preset), [1, 3]);
});

test('si no hay audio en los idiomas del preset se elige la primera pista', () => {
  const other = { title: { audio: [{ trackNumber: 1, languageCode: 'fra' }, { trackNumber: 2, languageCode: 'deu' }], subtitles: [{ trackNumber: 1, languageCode: 'fra' }] } };
  assert.deepEqual(defaultAudioSelection(other, preset), [1]);
  assert.deepEqual(defaultSubtitleSelection(other, preset), []);
});

test('normalizeTrackSelection valida, ordena y elimina duplicados', () => {
  assert.deepEqual(normalizeTrackSelection([3, 1, 3], meta.title.audio, 'audio'), [1, 3]);
  assert.deepEqual(normalizeTrackSelection([], meta.title.audio, 'audio'), []);
  assert.equal(normalizeTrackSelection(undefined, meta.title.audio, 'audio'), null);
  assert.throws(() => normalizeTrackSelection([4], meta.title.audio, 'audio'), /no existe/);
  assert.throws(() => normalizeTrackSelection([0], meta.title.audio, 'audio'), /inválida/);
  assert.throws(() => normalizeTrackSelection('1', meta.title.audio, 'audio'), /lista/);
  assert.throws(() => normalizeTrackSelection([1.5], meta.title.audio, 'audio'), /inválida/);
});
