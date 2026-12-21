#!/usr/bin/env node
'use strict';

// HandBrakeCLI falso para pruebas de integración. Emite los mismos bloques JSON
// "pretty" que el binario real y permite pausar/reanudar/cancelar por stdin.
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}
function has(flag) { return args.includes(flag); }
function hasPrefix(prefix) { return args.some((a) => a.startsWith(prefix)); }

function printBlock(marker, obj) {
  process.stdout.write(`${marker}: ${JSON.stringify(obj, null, 4)}\n`);
}

const version = {
  Arch: 'x86_64',
  Name: 'HandBrake',
  Official: true,
  RepoDate: '2026-12-20 17:45:09',
  RepoHash: 'fake',
  System: 'Linux',
  Type: 'release',
  Version: { Major: 1, Minor: 12, Point: 0 },
  VersionString: '1.12.0',
};

printBlock('Version', version);

if (has('--scan')) {
  const input = arg('-i') || '';
  const base = path.basename(input);
  const titleSet = {
    MainFeature: 0,
    TitleList: [{
      AngleCount: 1,
      AudioList: [
        {
          Attributes: { Default: true },
          BitRate: 1536000,
          ChannelCount: 6,
          ChannelLayout: '5.1',
          CodecName: 'dts',
          Description: 'English (DTS, 5.1 ch)',
          Language: 'English',
          LanguageCode: 'eng',
          LFECount: 1,
          Name: 'English DTS 5.1',
          SampleRate: 48000,
          TrackNumber: 1,
        },
        {
          Attributes: { Default: false },
          BitRate: 384000,
          ChannelCount: 2,
          ChannelLayout: 'stereo',
          CodecName: 'ac3',
          Description: 'Français (AC3, 2.0 ch)',
          Language: 'Français',
          LanguageCode: 'fra',
          LFECount: 0,
          Name: 'Français AC3 2.0',
          SampleRate: 48000,
          TrackNumber: 2,
        },
      ],
      ChapterList: [
        { Duration: { Hours: 0, Minutes: 0, Seconds: 30, Ticks: 0 }, Name: 'Chapter 1' },
        { Duration: { Hours: 0, Minutes: 0, Seconds: 30, Ticks: 0 }, Name: 'Chapter 2' },
      ],
      Color: { BitDepth: 10, ChromaSubsampling: '4:2:0', Transfer: 16, Primaries: 9, Matrix: 9, Range: 1 },
      DolbyVisionConfigurationRecord: { DVProfile: 7, DVLevel: 6, BLSignalCompatibilityId: 6 },
      Crop: [280, 280, 0, 0],
      Duration: { Hours: 0, Minutes: 1, Seconds: 0, Ticks: 0 },
      FrameRate: { Num: 24000, Den: 1001 },
      Geometry: { Height: 2160, PAR: { Den: 1, Num: 1 }, Width: 3840 },
      Index: 1,
      InterlaceDetected: false,
      Name: base.replace(/\.[^.]+$/, ''),
      Path: input,
      SubtitleList: [
        {
          Attributes: { Default: true, Forced: false },
          Format: 'text',
          Language: 'English',
          LanguageCode: 'eng',
          Name: 'SDH',
          SourceName: 'UTF-8',
          TrackNumber: 1,
        },
        {
          Attributes: { Default: false, Forced: true },
          Format: 'bitmap',
          Language: 'Español',
          LanguageCode: 'spa',
          Name: 'Forzados',
          SourceName: 'PGS',
          TrackNumber: 2,
        },
      ],
      Type: 1,
      VideoCodec: 'hevc',
    }],
  };
  printBlock('JSON Title Set', titleSet);
  process.stderr.write('HandBrake has exited.\n');
  process.exit(0);
}

const input = arg('-i');
const output = arg('-o');
const qIdx = args.indexOf('-q');
const crf = qIdx >= 0 ? Number(args[qIdx + 1]) : 20;
if (!input || !output) {
  process.stderr.write('faltan -i o -o\n');
  process.exit(2);
}
if (!fs.existsSync(input)) {
  process.stderr.write(`input no existe: ${input}\n`);
  process.exit(1);
}
if (/fail|falla/i.test(path.basename(input))) {
  process.stderr.write('simulated failure\n');
  process.exit(1);
}

const totalMs = Number(process.env.FAKE_ENCODE_MS || 1300);
const stepMs = 80;
let elapsed = 0;
let paused = false;
let canceled = false;
let finished = false;
let size = 0;

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, Buffer.alloc(1024 * 64));

function progressObj(state, pausedFlag) {
  const fraction = Math.min(1, elapsed / totalMs);
  return {
    State: state,
    Working: {
      ETASeconds: Math.max(0, Math.ceil((totalMs - elapsed) / 1000)),
      Hours: 0,
      Minutes: 0,
      Pass: 1,
      PassCount: 1,
      PassID: 0,
      Paused: pausedFlag ? 1 : 0,
      Progress: fraction,
      Rate: state === 'PAUSED' ? 0 : 24,
      RateAvg: 22.5,
      Seconds: 0,
      SequenceID: 1,
    },
  };
}

function emitProgress() {
  printBlock('Progress', paused ? progressObj('PAUSED', true) : progressObj('WORKING', false));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const ch of chunk) {
    if (ch === 'p' && !paused && !finished) {
      paused = true;
      process.stdout.write("Encoding Paused by user command, 'r' to resume\n");
      emitProgress();
    } else if (ch === 'r' && paused && !finished) {
      paused = false;
      emitProgress();
    } else if (ch === 'q' && !finished) {
      canceled = true;
      finished = true;
      process.stderr.write('Encode canceled.\n');
      process.exit(1);
    }
  }
});

const timer = setInterval(() => {
  if (finished) return;
  if (!paused) {
    elapsed += stepMs;
    size += 24 * 1024;
    if (elapsed >= totalMs) {
      finished = true;
      clearInterval(timer);
      try { fs.writeFileSync(output, Buffer.alloc(size)); } catch { /* ignore */ }
      printBlock('Progress', {
        State: 'WORKDONE',
        WorkDone: { Error: 0, SequenceID: 1 },
      });
      process.stderr.write('Encode done!\nHandBrake has exited.\n');
      process.exit(0);
      return;
    }
    try { fs.writeFileSync(output, Buffer.alloc(size)); } catch { /* ignore */ }
    emitProgress();
  }
}, stepMs);

setTimeout(() => {
  if (!finished) {
    finished = true;
    clearInterval(timer);
    process.stderr.write('fake timeout\n');
    process.exit(3);
  }
}, totalMs * 20 + 30000).unref();

process.stderr.write(`fake HandBrakeCLI: input=${input} output=${output} crf=${crf}\n`);
process.stderr.write(`fake flags: ${args.join(' ')}\n`);
