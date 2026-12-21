#!/usr/bin/env bash
# Descarga ffprobe estático (para contar elementos de subtítulos) en vendor/bin.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE="$ROOT/.cache/tools/ffmpeg"
DST="$ROOT/vendor/bin/ffprobe"
URL="${FFMPEG_URL:-https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz}"

if [[ -x "$DST" ]] && "$DST" -version >/dev/null 2>&1; then
  echo "ffprobe ya disponible: $("$DST" -version | head -1)"
  exit 0
fi
mkdir -p "$CACHE" "$ROOT/vendor/bin"
if [[ ! -x "$CACHE/ffprobe" ]]; then
  mkdir -p "$CACHE/unpack"
  [[ -f "$CACHE/ffmpeg.tar.xz" ]] || curl -fSL --retry 3 -o "$CACHE/ffmpeg.tar.xz" "$URL"
  tar -xJf "$CACHE/ffmpeg.tar.xz" -C "$CACHE/unpack" --strip-components=1
  install -m 0755 "$CACHE/unpack/ffprobe" "$CACHE/ffprobe"
fi
install -m 0755 "$CACHE/ffprobe" "$DST"
"$DST" -version | head -1
