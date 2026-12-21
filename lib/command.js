'use strict';

const { formatCrf } = require('./paths');

function buildEncodeArgs(job, { presetFile, presetName, inputAbs, outputAbs }) {
  const args = [
    '--preset-import-file', presetFile,
    '-Z', presetName,
  ];
  if (job.denoise === 'off') {
    args.push('--no-nlmeans');
  } else {
    args.push(`--nlmeans=${job.denoise}`, '--nlmeans-tune', 'film');
  }
  args.push('-q', formatCrf(job.crf), '--json', '-i', inputAbs, '-o', outputAbs);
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
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(s)) return s;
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
};
