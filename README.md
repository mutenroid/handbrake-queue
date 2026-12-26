# HandBrake Queue

Gestor web de cola para **HandBrakeCLI 1.12.0** en el NAS. Prepara y ejecuta
codificaciones 4K usando el preset **«NAS H.265 MKV 2160p60 Opus PSY-RD 0»**
sin tocar la interfaz gráfica de HandBrake, permitiendo ajustar por trabajo el
**CRF**, el **denoise NLMeans** y la **selección de pistas de audio y
subtítulos**, conservando siempre los capítulos del original.

![Cola y resumen](docs/screenshots/04-cola-summary.png)

## Qué hace

- **Origen**: navega por `/media/4K` (host
  `/mnt/tank/media/collection/download/4K`, solo lectura).
- **Destino**: `/media/converted` (host
  `/mnt/tank/media/collection/download/converted`, escritura).
- **Preset**: se importa `presets/handbrake-preset.json` y se selecciona
  `NAS H.265 MKV 2160p60 Opus PSY-RD 0`. No se modifica el archivo del preset:
  solo se añaden overrides en la línea de comandos.
- **Ajustes por trabajo**:
  - CRF **entero**, por defecto `20`, rango **15–25** (pasos de 1).
  - Denoise `off`, `light`, `medium` o `strong`; tune fijo `film`.
  - `off` se traduce en `--no-nlmeans`, porque el preset trae NLMeans activo.
  - El resto de ajustes del preset (x265 10-bit, slow, main10, Opus, subtítulos,
    opciones avanzadas x265, etc.) se conservan intactos.
- **Navegador de origen ordenable** por nombre o fecha de modificación,
  ascendente o descendente (por defecto **fecha de modificación descendente**;
  carpetas primero), mostrando tamaño y fecha.
- **Escaneo al seleccionar el archivo**: detecta pistas de audio y subtítulos
  con sus nombres y características (idioma, códec/formato, canales, frecuencia,
  bitrate de audio en **kbps**, fuente) y muestra editores para **añadir o
  quitar** pistas de audio y de subtítulos antes de crear el trabajo.
- **Número de elementos por subtítulo**: se muestra en cada pista (metadatos
  `NUMBER_OF_FRAMES` si existen o recuento de paquetes con `ffprobe` si hay que
  calcularlo, en segundo plano y cacheado). Mientras se escanea el archivo o se
  cuentan los subtítulos se muestra un aviso discreto con indicador animado
  («Escaneando pistas…» / «Contando los elementos de cada subtítulo…») y cada
  pista pendiente indica «calculando…».
- Botón **↻ Recargar pistas**: vuelve a escanear el archivo y restaura todas las
  pistas con la selección por defecto del preset.
- **Badges de la película de origen**: resolución (`UHD`, `QHD`, `FHD`, `HD`, `SD`), códec (`HEVC`, `H.264`, `AV1`, `VP9`…) y HDR (`DV`, `HDR10+`, `HDR10`, `HLG`) en la ficha del archivo y en el Summary.
- **Capítulos siempre conservados**: el comando añade `--markers` y nunca
  recorta capítulos; el resumen lo indica como `Chapter Markers (siempre)`.
- **Nombre de salida editable**; por defecto
  `<original>.CRF<crf>.<off|light|medium|strong>.mkv`. Nunca sobrescribe: si el
  archivo existe se rechaza y hay que elegir otro nombre.
- **Cola manual**: los trabajos nuevos no se ejecutan hasta pulsar **Iniciar
  cola**. Se pueden añadir, quitar, reordenar y editar pendientes mientras otro
  trabajo está codificando.
- **Pausa nativa de HandBrakeCLI**: el trabajo activo se pausa y reanuda por
  `stdin` (`p` / `r`), sin `--no-stdin`. Cancelar envía `q` y limpia el parcial.
- **Historial**: todos los trabajos finalizados (completados, fallidos,
  cancelados, interrumpidos) con resumen, estadísticas, log completo,
  duplicar como nuevo y eliminar del historial (sin borrar el MKV).
- **Detalle por trabajo**: pestañas Summary, Statistics y Activity Log, con los
  mismos datos que muestra HandBrake (preset, origen, título, destino,
  dimensiones, vídeo, audio, subtítulos, opciones avanzadas, tiempos, tamaño,
  progreso, FPS, ETA y log en vivo).
- **Espacio libre** del destino en la cabecera (donde antes estaba la versión de la app; la versión sigue en el pie y en Ajustes).
- **Iniciar / Pausar / Reanudar** (un solo botón en la cabecera y en el detalle del trabajo activo): pausa/reanuda el trabajo en curso y toda la cola.
- **Detener** (botón rojo con confirmación, también en el detalle): aborta el trabajo activo esté codificando o en pausa, lo marca como **cancelado** y conserva los pendientes. El estado **fallido** queda reservado para errores técnicos (OOM, disco lleno, salida inválida, etc.).
- **Eliminar trabajo** solo aparece en trabajos pendientes o del historial (nunca en curso o en pausa). En el historial cada fila tiene una **✕** para eliminar el registro directamente, siempre con confirmación y sin seleccionar la fila.
- **Carátulas de TMDB**: cada trabajo de la cola (y del historial) muestra a la izquierda su carátula, identificando película o serie por el nombre del archivo. Misma API v3 de TMDB (`language=es-ES`, título localizado y original, año) y misma clave que `handbrake-monitor`:
  - clave en `TMDB_API_KEY` o en `data/secrets.json` (`{"tmdbApiKey":"…"}`, nunca en Git);
  - imágenes en `data/posters/<tmdbId>.jpg`, servidas en `/posters/<tmdbId>.jpg` (el navegador no llama a TMDB);
  - caché en `data/posters.json` (negativas 7 días) y consultas serializadas.
- **Zoom de carátula**: pulsar una carátula abre un lightbox a tamaño grande con su título y año; se cierra con el botón ✕, pulsando el fondo o con `Escape`, sin seleccionar la fila.
- **Duplicar como nuevo en cola e historial**: disponible en cualquier trabajo de la cola (pendiente, codificando o en pausa) y del historial, tanto desde el detalle como desde el icono ⧉ de las filas pendientes. Crea un pendiente nuevo con la misma entrada, CRF, denoise y pistas, buscando un nombre de salida libre (`(2).mkv`, `(3).mkv`…) sin interrumpir la codificación activa.
- **Menú de apps del NAS**: el icono superior izquierdo abre el mismo selector flotante que HandBrake Monitor, con favicon e icono de cada app del NAS en rejilla de 3 columnas; al pulsar una app se abre en la misma ventana. Usa `/api/apps` (NasHub con caché de 60 s) y `public/nas-apps.json` como respaldo estático.
- **Estado actual**: la cabecera de la vista principal se titula «Estado actual» y su línea de estado del trabajo activo muestra porcentaje, tamaño actual del archivo, FPS, media y pendientes, sin repetir el literal «Codificando».
- **Notificaciones push con ntfy**: el servidor envía un aviso a ntfy al completar o abortar un trabajo (completado, fallido, interrumpido o cancelado), aunque cierres la web. En **Ajustes → Notificaciones** solo hay una casilla para activar o desactivar los avisos; el servidor (`data/notifications.json`: URL y topic) y el token opcional (`data/secrets.json`, permisos `0600`, fuera de Git) se configuran internamente o mediante `NTFY_URL`, `NTFY_TOPIC` y `NTFY_TOKEN`.
- **Indicador sutil de codificación en curso**: punto animado en la cabecera con «Codificando · %» (estático ámbar en pausa, oculto al terminar).
- **Progreso con FPS**: la cola y la cabecera del detalle muestran porcentaje, FPS actuales, media y ETA.
- **Confirmación de cancelación**: tanto la X de la fila como el botón Cancelar del detalle abren un diálogo de confirmación.
- **Sin desbordamientos horizontales** con nombres de archivo largos en móvil.
- **Interfaz con refresco cada 10 s por defecto**, configurable entre 1 y 300 s desde la pantalla **Ajustes** (afecta a cola, progreso, estadísticas y Activity Log).
- **Móvil primero**, tema claro/oscuro automático y pie de versión
  `HandBrake Queue · v0.12.2` con la versión de HandBrakeCLI.

![Editor de pistas de audio y subtítulos](docs/screenshots/02-nuevo-trabajo.png)
![Historial](docs/screenshots/09-historial-detalle.png)
![Móvil](docs/screenshots/11-movil-detalle.png)

## Arquitectura

```
Navegador (HTML + CSS + JS sin build)
   │ /api/...  (mismo origen)
   ▼
handbrake-queue (Node 26, un contenedor, :30527)
   ├── data/queue.json + data/history.json   (escritura atómica)
   ├── data/settings.json                    (intervalo de refresco, 10 s por defecto)
   ├── data/notifications.json               (URL, topic y activación de ntfy)
   ├── data/secrets.json                     (claves TMDB y token ntfy, 0600)
   ├── data/logs/<job>.log                   (Activity Log)
   ├── data/cache/meta/*.json                (título escaneado)
   └── HandBrakeCLI 1.12.0 + libs (Flatpak oficial autocontenido)
         ├── --preset-import-file … -Z "NAS H.265 MKV 2160p60 Opus PSY-RD 0"
         ├── --no-nlmeans | --nlmeans=<nivel> --nlmeans-tune film
         ├── -q <crf>
         ├── -a <pistas> -E opus -B 256 -6 7point1 --keep-aname
         ├── -s <pistas> --keep-subname
         ├── --markers --json
         └── -i /media/4K/… -o /media/converted/.<salida>.part.mkv → rename
```

Un único proceso Node sirve la SPA y la API con `node:http`, sin framework ni
dependencias de ejecución. HandBrakeCLI se lanza con `spawn` y argumentos
separados (nunca shell). El JSON de `--json` se imprime en formato «pretty» de
varias líneas; el lector de bloques equilibra llaves para extraer `Progress`,
`Version` y `JSON Title Set`.

### Ficheros

- `server.cjs`: API, cola persistente, escaneo de títulos, ejecución y logs.
- `lib/command.js`: construcción de argumentos (`--no-nlmeans`, `--nlmeans=`,
  `-q`, `--json`, etc.).
- `lib/preset.js`: carga y resumen del preset oficial.
- `lib/paths.js`: validación de rutas, CRF, denoise y nombres de salida.
- `lib/logparse.js`: parser de bloques JSON de HandBrakeCLI.
- `lib/scan.js`: normalización de metadatos del título.
- `lib/tracks.js`: selección por defecto y validación de pistas de audio/subtítulos.
- `lib/posters.js`: identificación de película/serie, búsqueda TMDB, descarga y caché de carátulas.
- `lib/notify.js`: configuración de ntfy y envío de notificaciones al finalizar o abortar trabajos.
- `lib/summary.js`: resumen efectivo y estadísticas para la interfaz.
- `public/`: SPA móvil (sin paso de compilación).
- `presets/handbrake-preset.json`: preset original (sin modificar).
- `vendor/`: HandBrakeCLI 1.12.0 autocontenido y `ffprobe` estático (no
  versionado en Git; se regeneran con `scripts/fetch-handbrake.sh` y
  `scripts/fetch-ffprobe.sh`).
- `scripts/fetch-handbrake.sh`: descarga la última release oficial (o una
  concreta), verifica SHA256 y empaqueta CLI + loader + bibliotecas.
- `scripts/fetch-ffprobe.sh`: descarga `ffprobe` estático para el recuento de
  subtítulos.
- `scripts/deploy.sh`: copia el artefacto a `/deploy/handbrake-queue/app`.
- `deploy/compose.yaml`: un servicio `node:26-trixie-slim`, `mem_limit: 14g`
  (x265 4K 10-bit slow + NLMeans necesita ~9–10 GB; con 6 GB el OOM killer
  envía `SIGKILL` al primer frame) y `cpus: 20` para usar los 20 hilos del NAS.

### Recuperación

- Al arrancar, la cola queda detenida (siempre se reanuda a mano).
- Un trabajo que estuviera codificando o pausado al reiniciar se marca como
  **interrumpido**, se mueve al historial y se elimina su `.part.mkv`.
- Los pendientes, el historial y los logs se conservan entre reinicios y
  despliegues.

## API

| Método | Ruta | Uso |
|---|---|---|
| `GET` | `/api/health` | Estado, versión de la app y de HandBrakeCLI |
| `GET` | `/api/config` | Preset, defaults, opciones y etiquetas de rutas |
| `GET` | `/api/apps` | Apps del NAS desde NasHub para el selector de la cabecera |
| `GET` | `/api/state` | Cola, trabajo activo, contadores y estado de la cola |
| `GET` | `/api/files?path=&sort=name|mtime&order=asc|desc` | Listado ordenable de carpetas/vídeos de `/media/4K` |
| `POST` | `/api/scan` | Escanea un archivo (`force: true` fuerza rescanneo) y devuelve título, pistas y selección por defecto |
| `POST` | `/api/subtitle-counts` | Cuenta elementos de cada pista de subtítulos (metadatos o paquetes, cacheado) |
| `POST` | `/api/jobs` | Crea trabajo pendiente (`input`, `output?`, `crf`, `denoise`, `audioTracks`, `subtitleTracks`) |
| `PATCH` | `/api/jobs/:id` | Edita un trabajo pendiente |
| `DELETE` | `/api/jobs/:id` | Quita un trabajo pendiente |
| `POST` | `/api/queue/start` | Inicia/reanuda la cola manualmente |
| `POST` | `/api/queue/pause` | Pausa la cola (no inicia nuevos pendientes) |
| `POST` | `/api/queue/reorder` | Reordena pendientes (`{ ids: [...] }`) |
| `POST` | `/api/jobs/:id/pause` | Pausa el trabajo activo (`p`) |
| `POST` | `/api/jobs/:id/resume` | Reanuda el trabajo activo (`r`) |
| `POST` | `/api/jobs/:id/cancel` | Cancela el trabajo activo y limpia el parcial |
| `GET` | `/api/jobs/:id` | Detalle completo de un trabajo (cola o historial) |
| `GET` | `/api/jobs/:id/log` | Log de actividad (`?download=1` para descargar) |
| `GET` | `/api/history` | Trabajos finalizados |
| `POST` | `/api/history/:id/duplicate` | Duplica en cola como pendiente |
| `DELETE` | `/api/history/:id` | Elimina registro y log (nunca el MKV) |
| `GET` | `/api/settings` | Ajustes persistentes (intervalo de refresco de la interfaz) |
| `PUT` | `/api/settings` | Guarda ajustes (`{ refreshIntervalSeconds: 1..300 }`) |
| `GET` | `/api/notifications` | Configuración pública de ntfy (`enabled`, `url`, `topic`, `hasToken`) |
| `PUT` | `/api/notifications` | Guarda configuración de ntfy; `token` opcional se escribe en `secrets.json` |
| `POST` | `/api/notifications/test` | Envía una notificación de prueba al ntfy configurado |
| `GET` | `/api/handbrake/latest` | Consulta la última release de HandBrake en GitHub |

## Actualizar HandBrakeCLI

El proyecto fija la versión en `handbrake.version` (actualmente `1.12.0`) y el
README del contenedor muestra la versión activa en `/api/health` y en el pie.

```sh
# última release oficial de HandBrake (GitHub)
scripts/fetch-handbrake.sh

# o una versión concreta
scripts/fetch-handbrake.sh 1.12.0

# empaquetar y desplegar la app con el nuevo binario
scripts/deploy.sh --apply
```

El script:

1. Consulta la última release de `HandBrake/HandBrake` si no se indica versión.
2. Descarga el Flatpak oficial `HandBrake-<versión>-x86_64.flatpak` y verifica
   su SHA256 contra el digest publicado por GitHub.
3. Extrae `HandBrakeCLI` y el runtime `org.gnome.Platform` necesario (Flathub),
   empaqueta el loader y las bibliotecas en `vendor/hb`, y crea el lanzador
   `vendor/bin/handbrake-cli`.
4. Comprueba `--version` y que el preset del proyecto se importa correctamente.
5. Sustituye `vendor/` de forma atómica y conserva la copia anterior en
   `.cache/tools/handbrake/<versión>/previous-vendor`.

Antes de actualizar, vacía o pausa la cola: si hay una codificación en curso,
el reinicio la marcaría como interrumpida. La actualización no cambia el preset
ni los datos de la cola/historial.

## Desarrollo y pruebas

```sh
scripts/fetch-ffprobe.sh                # ffprobe estático (si falta)
node --test test/                       # unitarias + integración con HandBrakeCLI falso
NODE_PATH=/workspace/nashub/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
  BASE_URL=http://127.0.0.1:30602 node tools/e2e.cjs

# prueba real de HandBrakeCLI (requiere vendor/ descargado)
scripts/fetch-handbrake.sh 1.12.0
```

Variables de entorno útiles:

| Variable | Defecto | Uso |
|---|---|---|
| `PORT` | `8080` | Puerto HTTP |
| `DATA_DIR` | `/data` | Cola, historial, logs y caché |
| `SOURCE_DIR` | `/media/4K` | Carpeta de origen |
| `DEST_DIR` | `/media/converted` | Carpeta de destino |
| `SOURCE_LABEL` / `DEST_LABEL` | `/media/4K` / `/media/converted` | Rutas mostradas |
| `PRESET_FILE` | `presets/handbrake-preset.json` | Paquete de presets |
| `PRESET_NAME` | `NAS H.265 MKV 2160p60 Opus PSY-RD 0` | Preset activo |
| `BIN_DIR` | `vendor/bin` | Lanzador `handbrake-cli` |
| `HANDBRAKE_CLI` | `$BIN_DIR/handbrake-cli` | Binario alternativo (tests) |
| `FFPROBE_PATH` | `$BIN_DIR/ffprobe` | ffprobe para contar elementos de subtítulos |
| `VERSION` | `0.12.2` | Versión de la app (compose) |
| `HANDBRAKE_VERSION` | `1.12.0` | Versión de HandBrakeCLI (compose) |
| `NTFY_URL` | `http://192.168.1.17:2586` | Servidor ntfy por defecto (se puede cambiar en Ajustes) |
| `NTFY_TOPIC` | `handbrake-queue` | Topic ntfy por defecto |
| `NTFY_TOKEN` | — | Token ntfy por entorno (alternativa a guardarlo en Ajustes) |

## Despliegue

El despliegue ejecuta antes `scripts/check-idle.cjs` y **aborta** si la app tiene
un trabajo activo o en pausa (o la cola en marcha), para no interrumpir una
codificación. Solo en el primer despliegue, si la app aún no responde, continúa.
Se puede forzar conscientemente con `SKIP_IDLE_CHECK=1`.

Puerto `30527`, contenedor `node:26-trixie-slim`, usuario `568:568`.

Montajes:

| Host | Contenedor | Modo |
|---|---|---|
| `/mnt/apps/opencode/deploy/handbrake-queue/app` | `/app` | ro |
| `/mnt/apps/opencode/deploy/handbrake-queue/data` | `/data` | rw |
| `/mnt/tank/media/collection/download/4K` | `/media/4K` | ro |
| `/mnt/tank/media/collection/download/converted` | `/media/converted` | rw |

```sh
scripts/deploy.sh --apply
ssh nas-deploy logs handbrake-queue 80
curl -fsS http://192.168.1.17:30527/api/health
```

Tarjeta en NasHub: **HandBrake Queue** · `http://192.168.1.17:30527` ·
`healthPath: /api/health` · `probeKind: http`.
