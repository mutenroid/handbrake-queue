#!/usr/bin/env node
'use strict';

// ffprobe falso para pruebas: el primer subtítulo trae NUMBER_OF_FRAMES en
// metadatos (12) y el segundo obliga a contar paquetes (5).
const args = process.argv.slice(2);
const joined = args.join(' ');

if (joined.includes('stream=index,codec_name:stream_tags=NUMBER_OF_FRAMES')) {
  process.stdout.write(JSON.stringify({
    streams: [
      { index: 3, codec_name: 'subrip', tags: { NUMBER_OF_FRAMES: '12', language: 'eng' } },
      { index: 4, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'spa' } },
    ],
  }, null, 2) + '\n');
  process.exit(0);
}
if (joined.includes('packet=stream_index')) {
  process.stdout.write('4\n4\n4\n4\n4\n3\n');
  process.exit(0);
}
process.stderr.write(`fake ffprobe: argumentos no soportados: ${joined}\n`);
process.exit(1);
