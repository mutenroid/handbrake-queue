#!/usr/bin/env node
'use strict';

// Aborta el despliegue si la aplicación tiene una codificación activa o en pausa.
// Uso: APP_STATE_URL=http://192.168.1.17:30527/api/state node scripts/check-idle.cjs

const stateUrl = process.env.APP_STATE_URL || 'http://192.168.1.17:30527/api/state';
const timeoutMs = Number(process.env.APP_STATE_TIMEOUT_MS || 5000);

async function main() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(stateUrl, { signal: controller.signal, headers: { Accept: 'application/json' } });
  } catch (err) {
    clearTimeout(timer);
    const code = err && err.cause && err.cause.code;
    if (code === 'ECONNREFUSED') {
      console.warn(`[deploy] aviso: la aplicación no responde en ${stateUrl} (¿aún no desplegada?); se continúa.`);
      process.exit(0);
    }
    console.error(`[deploy] ABORTADO: no se pudo consultar el estado de la cola en ${stateUrl}: ${err.message}`);
    process.exit(2);
  }
  clearTimeout(timer);
  if (!response.ok) {
    console.error(`[deploy] ABORTADO: ${stateUrl} respondió HTTP ${response.status}; no se puede confirmar que la cola esté inactiva.`);
    process.exit(2);
  }
  let state;
  try {
    state = await response.json();
  } catch {
    console.error('[deploy] ABORTADO: respuesta de estado inválida; no se puede confirmar que la cola esté inactiva.');
    process.exit(2);
  }
  const queue = Array.isArray(state.queue) ? state.queue : [];
  const busy = queue.find((job) => job && (job.status === 'running' || job.status === 'paused'))
    || (state.activeId ? queue.find((job) => job && job.id === state.activeId) : null);
  if (busy || state.activeId) {
    const status = busy ? busy.status : 'active';
    const label = status === 'paused' ? 'en pausa' : 'activo';
    console.error(`[deploy] ABORTADO: hay un trabajo ${label} (${state.activeId || busy.id}${busy && busy.output ? `: ${busy.output}` : ''}).`);
    console.error('[deploy] Espera a que termine o detén la cola antes de desplegar.');
    process.exit(2);
  }
  if (state.queueRunning) {
    console.error('[deploy] ABORTADO: la cola está en marcha; espera a que termine o detenla antes de desplegar.');
    process.exit(2);
  }
  console.log(`[deploy] Comprobación de cola OK: sin trabajo activo ni en pausa (${queue.length} en cola).`);
}

main().catch((err) => {
  console.error(`[deploy] ABORTADO: error comprobando la cola: ${err.message}`);
  process.exit(2);
});
