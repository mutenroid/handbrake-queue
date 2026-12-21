#!/usr/bin/env bash
# Descarga HandBrakeCLI (última release oficial o versión indicada) desde el
# Flatpak oficial de HandBrake y lo empaqueta autocontenido en vendor/.
#
# Uso:
#   scripts/fetch-handbrake.sh            # última release estable
#   scripts/fetch-handbrake.sh 1.12.0     # versión concreta
#
# No necesita root: extrae las herramientas de Flatpak/OSTree de Debian en
# .cache/tools/sdk y usa un HOME aislado. La primera vez que se usa una nueva
# versión del runtime org.gnome.Platform descarga dicho runtime de Flathub
# (puede tardar varios minutos); después queda cacheado.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE="$ROOT/.cache/tools"
SDK="$CACHE/sdk"
FROOT="$SDK/flatpak-root"
FP="$SDK/fp-home"
SUITE="${SUITE:-trixie}"
MIRROR="${DEBIAN_MIRROR:-https://deb.debian.org/debian}"

if [[ $# -ge 1 && -n "${1:-}" ]]; then
  VERSION="${1#v}"
else
  VERSION="$(curl -fsSL --retry 3 --max-time 20 'https://api.github.com/repos/HandBrake/HandBrake/releases/latest' \
    | python3 -c 'import sys,json; print(json.load(sys.stdin).get("tag_name","").lstrip("v"))')"
fi
[[ -n "$VERSION" ]] || { echo "no se pudo determinar la versión de HandBrake" >&2; exit 1; }
WORK="$CACHE/handbrake/$VERSION"
mkdir -p "$WORK" "$SDK" "$FP/config" "$FP/data" "$FP/cache"

echo "== HandBrakeCLI $VERSION"

# --- herramientas locales: flatpak + ostree y sus dependencias (sin root)
if [[ ! -x "$FROOT/usr/bin/flatpak" || ! -x "$FROOT/usr/bin/ostree" ]]; then
  echo "== preparando herramientas flatpak/ostree en $FROOT"
  mkdir -p "$FROOT" "$SDK/flatpak-debs"
  python3 - "$MIRROR" "$SUITE" "$FROOT" "$SDK/flatpak-debs" <<'PY'
import lzma, os, re, subprocess, sys, urllib.request
mirror, suite, root, cachedir = sys.argv[1:5]
url = f"{mirror}/dists/{suite}/main/binary-amd64/Packages.xz"
data = lzma.open(urllib.request.urlopen(url)).read().decode("utf-8", "replace")
idx, virtual = {}, {}
for block in data.split("\n\n"):
    entry = {}
    for line in block.split("\n"):
        if line.startswith(" ") or ":" not in line:
            continue
        k, v = line.split(":", 1)
        entry[k.strip()] = v.strip()
    if entry.get("Package"):
        idx[(entry["Package"], entry.get("Architecture"))] = entry
        for prov in entry.get("Provides", "").split(","):
            parts = prov.strip().split()
            if parts:
                virtual.setdefault(parts[0].split("(")[0], []).append(entry)
seen, order = set(), []
def add(name):
    if name in seen:
        return
    entry = idx.get((name, "amd64")) or idx.get((name, "all"))
    if not entry:
        print("aviso: falta índice de", name, file=sys.stderr)
        return
    seen.add(name)
    for attr in ("Pre-Depends", "Depends"):
        for dep in entry.get(attr, "").split(","):
            dep = dep.split("|")[0].strip()
            if not dep:
                continue
            n = re.sub(r"\s*\(.*", "", dep).strip().split(":")[0]
            if (n, "amd64") in idx or (n, "all") in idx:
                add(n)
            elif n in virtual:
                add(virtual[n][0]["Package"])
    order.append(entry)
add("flatpak"); add("ostree")
os.makedirs(cachedir, exist_ok=True)
for entry in order:
    fn = os.path.basename(entry["Filename"])
    dst = os.path.join(cachedir, fn)
    if not os.path.exists(dst):
        urllib.request.urlretrieve(f"{mirror}/{entry['Filename']}", dst)
    subprocess.run(["dpkg-deb", "-x", dst, root], check=True)
print("herramientas extraídas:", len(order), "paquetes")
PY
fi

export LD_LIBRARY_PATH="$FROOT/usr/lib/x86_64-linux-gnu:$FROOT/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PATH="$FROOT/usr/bin:$PATH"
export GIO_EXTRA_MODULES="$FROOT/usr/lib/x86_64-linux-gnu/gio/modules"
OSTREE="$FROOT/usr/bin/ostree"
FLATPAK="$FROOT/usr/bin/flatpak"

# --- bundle oficial de HandBrake
BUNDLE="$WORK/HandBrake-${VERSION}-x86_64.flatpak"
if [[ ! -f "$BUNDLE" ]]; then
  echo "== descargando Flatpak oficial de HandBrake $VERSION"
  URL="https://github.com/HandBrake/HandBrake/releases/download/${VERSION}/HandBrake-${VERSION}-x86_64.flatpak"
  curl -fSL --retry 3 -o "$BUNDLE.part" "$URL"
  mv "$BUNDLE.part" "$BUNDLE"
fi
# Verificar SHA256 contra el digest publicado por la API de GitHub
python3 - "$VERSION" "$BUNDLE" <<'PY'
import hashlib, json, sys, urllib.request
version, path = sys.argv[1:3]
name = f"HandBrake-{version}-x86_64.flatpak"
try:
    req = urllib.request.Request(
        f"https://api.github.com/repos/HandBrake/HandBrake/releases/tags/{version}",
        headers={"User-Agent": "handbrake-queue-updater"})
    release = json.load(urllib.request.urlopen(req, timeout=20))
    asset = next((a for a in release.get("assets", []) if a.get("name") == name), None)
except Exception as exc:
    print(f"aviso: no se pudo consultar el digest en GitHub: {exc}", file=sys.stderr)
    asset = None
if not asset:
    print("aviso: asset sin digest oficial; se omite la verificación SHA256", file=sys.stderr)
    sys.exit(0)
digest = (asset.get("digest") or "").removeprefix("sha256:")
if len(digest) != 64:
    print("aviso: la release no publica digest sha256; se omite la verificación", file=sys.stderr)
    sys.exit(0)
h = hashlib.sha256()
with open(path, "rb") as fh:
    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
        h.update(chunk)
actual = h.hexdigest()
if actual != digest:
    sys.exit(f"ERROR: SHA256 no coincide para {name}\n  esperado {digest}\n  obtenido {actual}")
print("SHA256 verificado:", actual)
PY

# --- importar bundle en repositorio OSTree local y extraer app
if [[ ! -d "$WORK/app-files/files" ]]; then
  rm -rf "$WORK/ostree-repo" "$WORK/app-files"
  mkdir -p "$WORK/ostree-repo"
  "$OSTREE" init --repo="$WORK/ostree-repo" --mode=archive >/dev/null
  "$FLATPAK" build-import-bundle --ref=app/fr.handbrake.ghb/x86_64/stable "$WORK/ostree-repo" "$BUNDLE" >/dev/null
  "$OSTREE" --repo="$WORK/ostree-repo" checkout -U app/fr.handbrake.ghb/x86_64/stable "$WORK/app-files" >/dev/null
  rm -rf "$WORK/ostree-repo"
fi
APP="$WORK/app-files/files"
RUNTIME_REF="$(sed -n 's/^runtime=//p' "$WORK/app-files/metadata" | head -1)"
RUNTIME_ID="${RUNTIME_REF%%/*}"
RUNTIME_ARCH="${RUNTIME_REF#*/}"; RUNTIME_ARCH="${RUNTIME_ARCH%%/*}"
RUNTIME_VER="${RUNTIME_REF##*/}"
[[ -n "$RUNTIME_ID" && -n "$RUNTIME_VER" ]] || { echo "no se pudo leer el runtime de HandBrake" >&2; exit 1; }
echo "== runtime requerido: $RUNTIME_ID/$RUNTIME_ARCH/$RUNTIME_VER"
RUNTIME_BASE="$FP/data/flatpak/runtime/$RUNTIME_ID/$RUNTIME_ARCH/$RUNTIME_VER/active/files"
RT="$(readlink -f "$RUNTIME_BASE" 2>/dev/null || true)"
if [[ ! -d "$RT/lib/x86_64-linux-gnu" ]]; then
  echo "== instalando runtime $RUNTIME_ID/$RUNTIME_ARCH/$RUNTIME_VER desde Flathub"
  export XDG_CONFIG_HOME="$FP/config" XDG_DATA_HOME="$FP/data" XDG_CACHE_HOME="$FP/cache" HOME="$FP"
  "$FLATPAK" --user remote-add --if-not-exists --no-gpg-verify flathub https://dl.flathub.org/repo/flathub.flatpakrepo >/dev/null
  "$FLATPAK" --user install --no-deps -y flathub "$RUNTIME_ID/$RUNTIME_ARCH/$RUNTIME_VER" >/dev/null
  RT="$(readlink -f "$RUNTIME_BASE")"
fi
[[ -x "$RT/lib64/ld-linux-x86-64.so.2" || -L "$RT/lib64/ld-linux-x86-64.so.2" ]] || { echo "runtime incompleto: falta loader" >&2; exit 1; }

# --- comprobar HandBrakeCLI con el runtime y calcular bibliotecas necesarias
LOADER="$RT/lib64/ld-linux-x86-64.so.2"
VERSION_OUT="$("$LOADER" --library-path "$APP/lib:$RT/lib/x86_64-linux-gnu" "$APP/bin/HandBrakeCLI" --version 2>&1 || true)"
echo "$VERSION_OUT" | grep -q "HandBrake ${VERSION}" || {
  echo "HandBrakeCLI no informa de la versión esperada $VERSION:" >&2
  echo "$VERSION_OUT" | tail -5 >&2
  exit 1
}

STAGE="$WORK/stage"
rm -rf "$STAGE"; mkdir -p "$STAGE/hb/bin" "$STAGE/hb/lib" "$STAGE/bin"
cp "$APP/bin/HandBrakeCLI" "$STAGE/hb/bin/HandBrakeCLI"
cp -L "$LOADER" "$STAGE/hb/lib/ld-linux-x86-64.so.2"
LIST="$WORK/ldd.txt"
"$LOADER" --list --library-path "$APP/lib:$RT/lib/x86_64-linux-gnu" "$APP/bin/HandBrakeCLI" > "$LIST" 2>&1 || true
python3 - "$LIST" "$STAGE/hb/lib" <<'PY'
import os, re, shutil, sys
listing, dst = sys.argv[1:3]
copied = set()
for line in open(listing, encoding="utf-8", errors="replace"):
    m = re.search(r"=>\s+(.+?)\s+\(0x", line)
    if not m:
        continue
    src = m.group(1).strip()
    name = os.path.basename(src)
    if name.startswith("linux-vdso") or name == "ld-linux-x86-64.so.2":
        continue
    if name in copied:
        continue
    if not os.path.exists(src):
        sys.exit(f"no se encontró la biblioteca {src}")
    shutil.copy2(src, os.path.join(dst, name))
    copied.add(name)
print("bibliotecas empaquetadas:", len(copied))
PY
cat > "$STAGE/bin/handbrake-cli" <<'WRAP'
#!/bin/sh
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec "$DIR/hb/lib/ld-linux-x86-64.so.2" --library-path "$DIR/hb/lib" "$DIR/hb/bin/HandBrakeCLI" "$@"
WRAP
chmod +x "$STAGE/bin/handbrake-cli"
"$STAGE/bin/handbrake-cli" --version 2>&1 | grep -q "HandBrake ${VERSION}" || {
  echo "la verificación del HandBrakeCLI empaquetado falló" >&2; exit 1
}
# El preset debe seguir siendo legible por la nueva versión del CLI
"$STAGE/bin/handbrake-cli" --preset-import-file "$ROOT/presets/handbrake-preset.json" -z >/dev/null 2>"$WORK/presets-check.txt"
grep -q "NAS H.265 MKV 2160p60 Opus PSY-RD 0" "$WORK/presets-check.txt" || {
  echo "ERROR: la nueva versión de HandBrakeCLI no reconoce el preset del proyecto" >&2
  exit 1
}
echo "preset compatible con HandBrakeCLI ${VERSION}"

# --- instalar en vendor/ de forma atómica (conservando una copia de seguridad)
OLD="$WORK/previous-vendor"
rm -rf "$OLD"; mkdir -p "$OLD"
[[ -d "$ROOT/vendor/hb" ]] && cp -a "$ROOT/vendor/hb" "$OLD/hb"
[[ -d "$ROOT/vendor/bin" ]] && cp -a "$ROOT/vendor/bin" "$OLD/bin"
rm -rf "$ROOT/vendor.new"; mkdir -p "$ROOT/vendor.new"
[[ -x "$ROOT/vendor/bin/ffprobe" ]] && cp -a "$ROOT/vendor/bin/ffprobe" "$STAGE/bin/ffprobe"
cp -a "$STAGE/hb" "$STAGE/bin" "$ROOT/vendor.new/"
rm -rf "$ROOT/vendor"; mv "$ROOT/vendor.new" "$ROOT/vendor"
printf '%s\n' "$VERSION" > "$ROOT/handbrake.version"
echo "HandBrakeCLI $VERSION empaquetado en $ROOT/vendor"
"$ROOT/vendor/bin/handbrake-cli" --version 2>&1 | tail -2
