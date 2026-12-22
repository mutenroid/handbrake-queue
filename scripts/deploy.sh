#!/usr/bin/env bash
# Copia el artefacto a /deploy/handbrake-queue y opcionalmente lo despliega.
# Uso: scripts/deploy.sh [--apply]    |    NO_APPLY=1 scripts/deploy.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="/deploy/handbrake-queue/app"
DATA_DIR="/deploy/handbrake-queue/data"
VERSION="$(node -p "require('$ROOT/package.json').version")"
HB_VERSION="$(tr -d '[:space:]' < "$ROOT/handbrake.version")"

# No desplegar mientras haya una codificación activa o en pausa: el reinicio
# del contenedor la interrumpiría. Se puede omitir conscientemente con
# SKIP_IDLE_CHECK=1.
if [[ "${SKIP_IDLE_CHECK:-0}" != "1" ]]; then
  node "$ROOT/scripts/check-idle.cjs"
fi

[[ -x "$ROOT/vendor/bin/handbrake-cli" && -x "$ROOT/vendor/hb/bin/HandBrakeCLI" ]] || {
  echo "faltan binarios de HandBrakeCLI: ejecuta scripts/fetch-handbrake.sh" >&2; exit 1;
}

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/public" "$APP_DIR/presets" "$APP_DIR/bin" "$APP_DIR/lib" "$APP_DIR/hb" "$DATA_DIR"
chmod 2775 "$DATA_DIR" 2>/dev/null || true

cp "$ROOT/server.cjs" "$ROOT/package.json" "$ROOT/handbrake.version" "$APP_DIR/"
cp -a "$ROOT/lib/." "$APP_DIR/lib/"
cp -a "$ROOT/public/." "$APP_DIR/public/"
cp -a "$ROOT/presets/." "$APP_DIR/presets/"
cp -a "$ROOT/vendor/bin/." "$APP_DIR/bin/"
cp -a "$ROOT/vendor/hb/." "$APP_DIR/hb/"

sed \
  -e "s/__VERSION__/${VERSION}/g" \
  -e "s/__HB_VERSION__/${HB_VERSION}/g" \
  "$ROOT/deploy/compose.yaml" > "/deploy/handbrake-queue/compose.yaml"

echo "artefacto copiado a $APP_DIR (HandBrakeCLI $HB_VERSION, app v$VERSION)"
if [[ "${1:-}" == "--apply" && "${NO_APPLY:-0}" != "1" ]]; then
  ssh nas-deploy apply handbrake-queue
fi
