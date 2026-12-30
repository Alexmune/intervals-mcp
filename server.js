import express from "express";
import { randomUUID, timingSafeEqual, webcrypto } from "crypto";
// Node 18 no expone crypto global y el SDK MCP lo usa al inicializar sesión
// (ReferenceError: crypto is not defined -> 400 en el conector de Claude).
globalThis.crypto ??= webcrypto;
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { readFileSync } from "fs";
import { gzipSync, gunzipSync } from "zlib";

// ─── Config ───────────────────────────────────────────────────────────────────
const API_KEY    = process.env.INTERVALS_API_KEY;
const ATHLETE_ID = process.env.INTERVALS_ATHLETE_ID;
const PORT       = process.env.PORT || 3000;
const BASE_URL   = process.env.INTERVALS_BASE_URL || "https://intervals.icu/api/v1";
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || null;          // secreto para proteger el endpoint
// Configuración del atleta: vive SOLO en variables de entorno del despliegue,
// nunca en el código. Sin valores personales por defecto.
const VERSION    = "7.84.0";
// Tirada larga: UN solo criterio en formulario, detalle, panel de riesgo
// y herramientas (v7.81.0). Por debajo es solo la carrera más larga de la
// semana: su porcentaje del volumen no suma riesgo por sí solo.
const LONG_RUN_MIN_KM = 15;
const LONG_RUN_MIN_MINUTES = 90;
const isLongRun = (km, minutes) =>
  Number(km) >= LONG_RUN_MIN_KM || Number(minutes) >= LONG_RUN_MIN_MINUTES;
const TZ         = process.env.TIMEZONE || "UTC";               // zona horaria IANA del atleta; fijarla en el despliegue
const TARGET_PACE = (process.env.TARGET_PACE || "").trim() || null; // ritmo objetivo m:ss/km (opcional)
const RACE_DATE  = /^\d{4}-\d{2}-\d{2}$/.test(process.env.RACE_DATE || "") ? process.env.RACE_DATE : null;
const RACE_NAME  = (process.env.RACE_NAME || "").trim() || null;
const INTERVALS_TIMEOUT_MS = Math.max(100, Number(process.env.INTERVALS_TIMEOUT_MS) || 10000);
// Plazo total por lectura a Intervals (cola + intentos). Antes una lectura
// podía tardar 5 intentos x 25 s y bloquear detrás de ella perfil, chat y
// calendario: la app pintaba la copia local y nunca refrescaba.
const INTERVALS_DEADLINE_MS = Math.max(1000, Number(process.env.INTERVALS_DEADLINE_MS) || 15000);
// Última lectura correcta de cada fuente (epoch ms), para el indicador
// "actualizado hace X" de la app. Solo se sella cuando la fuente responde
// bien; si falla, se conserva la hora anterior (o null si nunca respondió).
const lastFetchAt = { garmin: null, intervals: null };

if (!API_KEY || !ATHLETE_ID) {
  console.error("❌ Missing INTERVALS_API_KEY or INTERVALS_ATHLETE_ID");
  process.exit(1);
}

// ─── Intervals API helper ─────────────────────────────────────────────────────
// Cola prioritaria y acotada hacia Intervals. Causa raíz v7.59: una sola
// cola FIFO de 3 huecos, sin límite de espera, con hasta 4 reintentos de
// 25 s por lectura. Los streams de insights/histórico ocupaban los huecos
// y la persistencia ligera (perfil, chat, notas: wellness de fechas
// fijas) esperaba detrás hasta agotar el timeout del cliente en todas las
// pestañas. Ahora: prioridad alta para persistencia y escrituras, baja
// para trabajo pesado en segundo plano, espera en cola con límite y plazo
// total por lectura. Ninguna promesa queda colgada: o responde o falla
// claro en tiempo acotado, y el hueco se libera siempre (finally).
const MAX_CONCURRENT = Math.min(3, Math.max(1,
  Number(process.env.INTERVALS_MAX_CONCURRENT) || 2));
const QUEUE_MAX_WAITERS = 90;
// Ritmo de salida permanente y conservador hacia Intervals: además de la
// concurrencia baja, los arranques de petición se espacian (token bucket
// de un solo token: máx. ~4 arranques/s, muy por debajo del límite
// oficial de 10 llamadas/s por IP). Tras
// un 429 el arranque es suave: el hueco empieza grande y se reduce a la
// mitad con cada respuesta correcta hasta volver al ritmo normal.
const MIN_GAP_MS = Math.max(0,
  process.env.INTERVALS_MIN_GAP_MS == null ? 250
    : Number(process.env.INTERVALS_MIN_GAP_MS) || 0);
const SOFT_START_MS = Math.max(MIN_GAP_MS,
  process.env.INTERVALS_SOFT_START_MS == null ? 2000
    : Number(process.env.INTERVALS_SOFT_START_MS) || 0);
let softGapMs = 0, nextStartAt = 0, paceChain = Promise.resolve();
const currentGapMs = () => Math.max(MIN_GAP_MS, softGapMs);
const PRIORITY = { high: 0, normal: 1, low: 2 };
let inFlight = 0; const waiters = [];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function queueWaitMs(priority, deadlineAt) {
  const base = priority === "high" ? 10000 : priority === "low" ? 6000 : 8000;
  return Math.max(0, Math.min(base, deadlineAt - Date.now()));
}
function acquireSlot(priority, deadlineAt, queueRef) {
  if (inFlight < MAX_CONCURRENT && !waiters.length) { inFlight++; return Promise.resolve(); }
  if (waiters.length >= QUEUE_MAX_WAITERS)
    return Promise.reject(new Error("Intervals está saturado ahora mismo; inténtalo de nuevo en unos segundos."));
  return new Promise((resolve, reject) => {
    const waiter = { priority: PRIORITY[priority] ?? 1, resolve, reject, settled: false, timer: null };
    if (queueRef) queueRef.waiter = waiter;
    const wait = queueWaitMs(priority, deadlineAt);
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error("Intervals tarda demasiado en responder; inténtalo de nuevo en unos segundos."));
    }, wait);
    waiter.timer.unref?.();
    // Inserción ordenada por prioridad; a igualdad, orden de llegada.
    let i = waiters.findIndex(w => w.priority > waiter.priority);
    if (i < 0) i = waiters.length;
    waiters.splice(i, 0, waiter);
  });
}
function releaseSlot() {
  while (waiters.length) {
    const next = waiters.shift();
    if (next.settled) continue;
    next.settled = true;
    clearTimeout(next.timer);
    next.resolve(); // el hueco se transfiere: inFlight no cambia
    return;
  }
  inFlight = Math.max(0, inFlight - 1);
}
// Al abrirse el enfriamiento, lo encolado caduca: nada de cola acumulada
// que salga de golpe al expirar. Solo saldrá la sonda única del atleta y
// después las peticiones nuevas, ya con ritmo limitado.
function discardQueued() {
  while (waiters.length) {
    const w = waiters.shift();
    if (w.settled) continue;
    w.settled = true;
    clearTimeout(w.timer);
    w.reject(rateLimitError());
  }
}
// Persistencia en wellness de fechas fijas (perfil 2000-01-01, notas
// 2000-01-03, chat 2000-02..05): ligera y prioritaria.
const isPersistencePath = (path) =>
  /\/wellness(?:\?|\/)(?:oldest=)?2000-(?:0[1-9]|1[0-2])-/.test(path)
  || /\/wellness\/2000-(?:0[1-9]|1[0-2])-/.test(path);
function inferPriority(path, method, opts = {}) {
  if (opts.priority && opts.priority in PRIORITY) return opts.priority;
  if (method !== "GET" || isPersistencePath(path)) return "high";
  if (path.includes("/streams")) return "low";
  return "normal";
}

// ─── Circuit breaker ante 429 de Intervals ────────────────────────────────
// Evidencia 15/12/2026: ~1.100 respuestas 429 en 24 h. Reintentar por
// petición perpetúa el límite: al primer 429 se abre una ventana global de
// enfriamiento compartida por TODAS las lecturas y escrituras. Durante la
// ventana no sale ninguna petición a Intervals: se sirve la copia en caché
// si existe y, si no, un error claro. Al expirar, una sola sonda prueba la
// recuperación; si vuelve el 429, la ventana se reabre con backoff mayor.
const COOLDOWN_BASE_MS = Number(process.env.INTERVALS_COOLDOWN_MS) || 60000;
const COOLDOWN_MAX_MS = Number(process.env.INTERVALS_COOLDOWN_MAX_MS) || 15 * 60000;
let cooldownUntil = 0, cooldownStreak = 0, cooldownProbes = 0, cooldownDurationMs = 0;
let cooldownOpenedAt = 0, lastEssentialProbeAt = 0;
const intervalsRateLimited = () => Date.now() < cooldownUntil;
// Sonda esencial: perfil/chat son imprescindibles. Tras un enfriamiento
// corto se permite UNA lectura de persistencia cada ventana (sin ráfagas):
// si Intervals ya responde, el enfriamiento se levanta entero; si sigue el
// 429, se espera otra ventana. Un despliegue en frío no deja sin perfil ni
// chat hasta 15 minutos.
const ESSENTIAL_PROBE_MS = Math.max(1000,
  Number(process.env.INTERVALS_ESSENTIAL_PROBE_MS) || 25000);
// Presupuesto diario prudente de peticiones a Intervals (contador en
// memoria, día local del atleta). Al acercarse al tope (90 %) las
// lecturas no esenciales dejan de pedir y se sirven copias con aviso; el
// 10 % restante queda reservado a persistencia y escrituras. El contador
// se expone en /health sin pedir nada a Intervals.
const DAILY_BUDGET = process.env.INTERVALS_DAILY_BUDGET == null ? 4500
  : Math.max(0, Number(process.env.INTERVALS_DAILY_BUDGET) || 0);
let budgetDay = "", budgetCount = 0;
function budgetRoll() {
  const d = new Date().toISOString().split("T")[0]; // reinicio oficial: medianoche UTC
  if (d !== budgetDay) { budgetDay = d; budgetCount = 0; }
}
function dailyBudgetInfo() {
  budgetRoll();
  const soft = DAILY_BUDGET ? Math.ceil(DAILY_BUDGET * 0.9) : 0;
  return { day: budgetDay, count: budgetCount, budget: DAILY_BUDGET,
    soft_limit: soft, remaining: DAILY_BUDGET ? Math.max(0, DAILY_BUDGET - budgetCount) : null,
    near_limit: !!DAILY_BUDGET && budgetCount >= soft };
}
const budgetSoftReached = () => dailyBudgetInfo().near_limit;
function msToUtcMidnight() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60000, next - now.getTime());
}
const dailyResetAt = () => new Date(Date.now() + msToUtcMidnight()).toISOString();
const localTimeText = (iso) => new Date(iso).toLocaleTimeString("es-ES",
  { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
function dailyBudgetError() {
  const err = new Error("Presupuesto diario de peticiones a Intervals alcanzado; " +
    "se muestran los datos guardados hasta mañana.");
  err.rateLimited = true;
  err.dailyBudget = true;
  err.retryAfterMs = msToUtcMidnight();
  return err;
}
function checkDailyBudget(path, method) {
  if (!DAILY_BUDGET) return;
  const info = dailyBudgetInfo();
  const essential = method !== "GET" || isPersistencePath(path);
  if (!essential && info.count >= info.soft_limit) throw dailyBudgetError();
}
// Límites oficiales con API key: 5000/día (reinicio medianoche UTC),
// 2500 por ventana móvil de 15 min y 10 llamadas/s por IP. Cada respuesta
// trae X-RateLimit-Limit y X-RateLimit-Remaining como "<15m>,<diario>".
// Si el restante baja del margen seguro, las lecturas no esenciales dejan
// de pedir (se sirven copias) antes de llegar al límite; la ventana de
// 15 min se sondea como mucho una vez por minuto para refrescar cabeceras.
const QUOTA_MARGIN_15M = Math.max(0,
  process.env.INTERVALS_QUOTA_MARGIN_15M == null ? 250
    : Number(process.env.INTERVALS_QUOTA_MARGIN_15M) || 0);
const QUOTA_MARGIN_DAILY = Math.max(0,
  process.env.INTERVALS_QUOTA_MARGIN_DAILY == null ? 500
    : Number(process.env.INTERVALS_QUOTA_MARGIN_DAILY) || 0);
const QUOTA_PROBE_MS = Math.max(1000,
  Number(process.env.INTERVALS_QUOTA_PROBE_MS) || 60000);
let quota = { limit15: null, limitDaily: null, remaining15: null,
  remainingDaily: null, at: null };
let nextQuotaProbeAt = 0;
function parseQuotaPair(v) {
  if (!v) return [null, null];
  const parts = String(v).split(",").map(x => Number(x.trim()));
  return [Number.isFinite(parts[0]) ? parts[0] : null,
    Number.isFinite(parts[1]) ? parts[1] : null];
}
function noteQuotaHeaders(headers) {
  try {
    const [l15, lDaily] = parseQuotaPair(headers.get("x-ratelimit-limit"));
    const [r15, rDaily] = parseQuotaPair(headers.get("x-ratelimit-remaining"));
    if (r15 == null && rDaily == null) return;
    quota = { limit15: l15 ?? quota.limit15, limitDaily: lDaily ?? quota.limitDaily,
      remaining15: r15, remainingDaily: rDaily, at: new Date().toISOString() };
    // Al detectarse la cuota baja empieza la espera de sonda: la primera
    // lectura no esencial no se cuela como sonda inmediata.
    if (quotaLow15() && nextQuotaProbeAt <= Date.now())
      nextQuotaProbeAt = Date.now() + QUOTA_PROBE_MS;
  } catch (_) {}
}
const quotaLow15 = () => quota.remaining15 != null && quota.remaining15 <= QUOTA_MARGIN_15M;
const quotaLowDaily = () => quota.remainingDaily != null
  && quota.remainingDaily <= QUOTA_MARGIN_DAILY;
function quotaInfo() {
  return { limit_15m: quota.limit15, remaining_15m: quota.remaining15,
    limit_daily: quota.limitDaily, remaining_daily: quota.remainingDaily,
    at: quota.at, margin_15m: QUOTA_MARGIN_15M, margin_daily: QUOTA_MARGIN_DAILY,
    low_15m: quotaLow15(), low_daily: quotaLowDaily(),
    daily_reset_at: dailyResetAt() };
}
// Aviso para respuestas servidas de copia: enfriamiento, cuota baja o
// presupuesto diario casi agotado cuentan igual para el cliente.
function limitedFields() {
  const info = rateLimitInfo();
  const daily = quotaLowDaily() || budgetSoftReached();
  const limited = info.rate_limited || daily || quotaLow15();
  return { rate_limited: limited, daily_budget: daily,
    retry_after_ms: info.rate_limited ? info.retry_after_ms
      : daily ? msToUtcMidnight()
      : quotaLow15() ? Math.max(1000, nextQuotaProbeAt - Date.now()) : 0 };
}
function quotaError(daily) {
  const err = new Error(daily
    ? `Cuota diaria de Intervals casi agotada; se muestran los datos guardados. ` +
      `Se reinicia a las ${localTimeText(dailyResetAt())}.`
    : "Cuota de 15 minutos de Intervals casi agotada; se muestran los datos guardados " +
      "mientras la ventana se libera.");
  err.rateLimited = true;
  err.dailyBudget = !!daily;
  err.quotaLow = true;
  err.retryAfterMs = daily ? msToUtcMidnight()
    : Math.max(1000, nextQuotaProbeAt - Date.now());
  return err;
}
function checkQuota(path, method, probeAlreadyAllowed = false) {
  const essential = method !== "GET" || isPersistencePath(path);
  if (essential) return;
  if (quotaLowDaily()) throw quotaError(true);
  if (quotaLow15() && !probeAlreadyAllowed) {
    if (Date.now() < nextQuotaProbeAt) throw quotaError(false);
    nextQuotaProbeAt = Date.now() + QUOTA_PROBE_MS; // una sonda por minuto
  }
}
function rateLimitInfo() {
  const retry = Math.max(0, cooldownUntil - Date.now());
  return { rate_limited: retry > 0, retry_after_ms: retry,
    retry_at: retry > 0 ? new Date(cooldownUntil).toISOString() : null,
    daily: dailyBudgetInfo(), quota: quotaInfo() };
}
function rateLimitError() {
  // Con sonda en vuelo el enfriamiento ya expiró: reintento corto, nunca 0
  // (un 0 hacía que el cliente reintentara en bucle o diera error seco).
  const retryMs = Math.max(0, cooldownUntil - Date.now()) || 3000;
  const mins = Math.max(1, Math.ceil(retryMs / 60000));
  const err = new Error(`Intervals está limitando las peticiones (429). ` +
    `Se reintentará en unos ${mins} min; mientras tanto se muestran los datos guardados.`);
  err.rateLimited = true;
  err.retryAfterMs = retryMs;
  return err;
}
// Cuerpo de error de la app: el cliente necesita saber que es el límite y
// cuándo reintentar solo, sin que haya que pulsar nada.
function appError(res, err) {
  const info = rateLimitInfo();
  const limited = !!(err?.rateLimited || info.rate_limited);
  return res.status(limited ? 429 : 502).json({
    error: err?.message || "Error inesperado.",
    rate_limited: limited,
    daily_budget: !!err?.dailyBudget,
    retry_after_ms: Math.max(err?.retryAfterMs || 0, info.retry_after_ms || 0),
    retry_at: info.retry_at,
  });
}
function parseRetryAfterMs(v) {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) {
    if (n > 1e12) return n - Date.now();          // epoch en ms
    if (n > 1e9) return n * 1000 - Date.now();    // epoch en s
    return n * 1000;                              // segundos
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t - Date.now() : null;
}
function openCooldown(retryAfterMs) {
  // Una única ventana global: si ya hay enfriamiento activo, otro 429
  // (lecturas simultáneas o una sonda) ni lo extiende ni cuenta como
  // ventana nueva. Solo al expirar y volver a recibir 429 se reabre.
  if (Date.now() < cooldownUntil) return;
  const backoff = Math.min(COOLDOWN_BASE_MS * 2 ** cooldownStreak, COOLDOWN_MAX_MS);
  // Retry-After oficial en segundos: se respeta exacto, sin suelo ni tope
  // (un límite diario puede pedir horas; recortarlo reabriría el 429).
  const duration = retryAfterMs != null && retryAfterMs > 0
    ? retryAfterMs : backoff;
  cooldownStreak++;
  cooldownDurationMs = duration;
  cooldownProbes = 0;
  softGapMs = SOFT_START_MS; // arranque suave al recuperarse
  if (Date.now() >= cooldownUntil) cooldownOpenedAt = Date.now();
  cooldownUntil = Math.max(cooldownUntil, Date.now() + duration);
  console.warn(`⏸️ intervals 429: enfriamiento global de ${Math.round(duration / 1000)} s ` +
    `(ventana ${cooldownStreak}); no saldrán peticiones hasta que expire.`);
  discardQueued(); // lo encolado caduca: sin ráfaga al expirar
}
// Puerta del breaker: devuelve true si esta petición es la sonda única tras
// el enfriamiento. Lanza rateLimitError si hay que esperar.
function cooldownGate(path = "", method = "GET", opts = {}) {
  const now = Date.now();
  if (now < cooldownUntil) {
    // El trabajo de fondo (refrescos) nunca sondea: ni siquiera la
    // sonda esencial. Solo una petición del atleta en la app puede.
    // Sonda esencial solo en enfriamientos cortos: con cuota diaria
    // (Retry-After de horas) sondear cada 25 s golpea un límite agotado.
    const essential = !opts.background && method === "GET" && isPersistencePath(path)
      && cooldownDurationMs <= COOLDOWN_MAX_MS;
    if (essential && now - cooldownOpenedAt >= ESSENTIAL_PROBE_MS
        && now - lastEssentialProbeAt >= ESSENTIAL_PROBE_MS) {
      lastEssentialProbeAt = now;
      return "essential";
    }
    throw rateLimitError();
  }
  if (cooldownUntil > 0) {
    // Al expirar, una sola sonda de recuperación y solo de una petición
    // del atleta; el fondo sigue esperando hasta que se levante entero.
    if (opts.background || cooldownProbes >= 1) throw rateLimitError();
    cooldownProbes++;
    return true;
  }
  return false;
}
function cooldownSuccess(wasProbe) {
  if (wasProbe) { cooldownUntil = 0; cooldownStreak = 0; cooldownProbes = 0; cooldownDurationMs = 0; }
  // Arranque suave: cada respuesta correcta acerca el ritmo al normal.
  if (softGapMs > MIN_GAP_MS)
    softGapMs = Math.max(MIN_GAP_MS, Math.floor(softGapMs / 2));
}
// Espaciado de arranques (token bucket FIFO). Si el enfriamiento se abre
// mientras se espera turno, la petición caduca en vez de salir en ráfaga
// al expirar; solo la sonda (esencial o de recuperación) puede pasar.
async function waitPaceTurn(deadlineAt, probe) {
  let release;
  const prev = paceChain;
  paceChain = new Promise(r => { release = r; });
  await prev;
  try {
    if (!probe && (intervalsRateLimited() || cooldownUntil > 0))
      throw rateLimitError();
    const now = Date.now();
    const startAt = Math.max(now, nextStartAt);
    if (startAt > deadlineAt)
      throw new Error("Intervals tarda demasiado en responder; inténtalo de nuevo en unos segundos.");
    nextStartAt = startAt + currentGapMs();
    if (startAt > now) await sleep(startAt - now);
    if (!probe && (intervalsRateLimited() || cooldownUntil > 0))
      throw rateLimitError();
  } finally { release(); }
}
function cooldownProbeFailed(wasProbe) {
  if (wasProbe === true) cooldownProbes = Math.max(0, cooldownProbes - 1);
}
// Copia de lecturas GET para servir durante el enfriamiento (y caché breve
// en caliente). La persistencia 2000-* no entra: tiene su propia caché.
const getResponseCache = new Map(); // path -> {at, data}
function getCacheTtlMs(path) {
  if (isPersistencePath(path)) return 0;
  if (/\/sport-settings/.test(path)) return 10 * 60000;
  if (/\/streams|\/intervals(\?|$)/.test(path)) return 10 * 60000;
  if (/\/activity\//.test(path)) return 10 * 60000;
  if (/\/events\/[^/?]+/.test(path)) return 0; // editar: siempre fresco
  if (/\/(activities|events|wellness|gear)(\?|$)/.test(path)) {
    const m = path.match(/oldest=([\d-]+)&newest=([\d-]+)/);
    if (m && m[1] === m[2]) return 0; // un solo día: base de escrituras
    return 120000;
  }
  if (/\/athlete\/[^/?]+$/.test(path)) return 5 * 60000;
  return 0;
}
const cloneData = (d) => { try { return structuredClone(d); } catch (_) { return d; } };

async function callIntervalsRaw(path, method = "GET", body = null, opts = {}) {
  const priority = inferPriority(path, method, opts);
  const deadlineAt = Date.now() + Math.max(500, opts.deadlineMs || INTERVALS_DEADLINE_MS);
  const credentials = Buffer.from(`API_KEY:${API_KEY}`).toString("base64");
  const options = {
    method,
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/json",
    },
  };
  if (body) options.body = JSON.stringify(body);
  // Solo se reintentan lecturas, y como máximo una vez: reintentar una
  // escritura podría duplicar eventos, y reintentar un timeout solo
  // satura más la cola que ya va lenta.
  const MAX_RETRIES = method === "GET" ? Math.min(1, opts.retries ?? 1) : 0;
  for (let attempt = 0; ; attempt++) {
    if (Date.now() >= deadlineAt)
      throw new Error("Intervals tarda demasiado en responder; inténtalo de nuevo en unos segundos.");
    let probe = cooldownGate(path, method, opts);
    await acquireSlot(priority, deadlineAt, opts._queueRef);
    try {
      // El enfriamiento pudo abrirse mientras esperábamos en cola: en ese
      // caso no se pide nada, aunque ya tengamos hueco.
      if (!probe) probe = cooldownGate(path, method, opts);
    } catch (e) { releaseSlot(); throw e; }
    let res = null, text = "", retryWait = 0;
    try {
      checkDailyBudget(path, method); checkQuota(path, method);
      await waitPaceTurn(deadlineAt, probe);
      checkDailyBudget(path, method); checkQuota(path, method, true);
      budgetRoll(); budgetCount++; // cada intento real cuenta
      const remaining = Math.max(100, deadlineAt - Date.now());
      res = await fetch(`${BASE_URL}${path}`, { ...options,
        signal: AbortSignal.timeout(Math.min(INTERVALS_TIMEOUT_MS, remaining)) });
      noteQuotaHeaders(res.headers);
      text = await res.text();
    } catch (e) {
      if (e.rateLimited) { cooldownProbeFailed(probe); throw e; }
      const timedOut = e.name === "TimeoutError" || e.name === "AbortError";
      const msg = timedOut ? `timeout tras ${INTERVALS_TIMEOUT_MS} ms` : e.message;
      if (!timedOut && attempt < MAX_RETRIES && Date.now() < deadlineAt - 300) {
        retryWait = Math.min(500 * 2 ** attempt, Math.max(0, deadlineAt - Date.now() - 200));
      } else {
      cooldownProbeFailed(probe);
      console.warn(`⚠️ intervals ${method} ${path.split("?")[0]}: ${msg}`);
      throw new Error(timedOut
        ? "Intervals tarda demasiado en responder (timeout); inténtalo de nuevo en unos segundos."
        : `Intervals API: ${msg}`);
      }
    } finally {
      releaseSlot();
    }
    if (retryWait > 0) { await sleep(retryWait); continue; }
    if (res.ok) {
      cooldownSuccess(probe); // también acelera el arranque suave
      if (method === "GET") lastFetchAt.intervals = Date.now();
      if (!text || text.trim() === "") return {};
      return JSON.parse(text);
    }
    if (res.status === 429) {
      // Nunca reintentar un 429: abre el enfriamiento global compartido.
      openCooldown(parseRetryAfterMs(res.headers.get("retry-after")));
      throw rateLimitError();
    }
    cooldownProbeFailed(probe);
    const retryable = res.status >= 500;
    if (retryable && attempt < MAX_RETRIES && Date.now() < deadlineAt - 300
        && !intervalsRateLimited()) {
      const wait = Math.min(600 * 2 ** attempt + Math.random() * 300,
        Math.max(0, deadlineAt - Date.now() - 200));
      console.warn(`⏳ intervals ${res.status} en ${path.split("?")[0]} — reintento ${attempt + 1} en ${Math.round(wait)} ms`);
      await sleep(wait);
      continue;
    }
    if (res.status !== 404) console.warn(`⚠️ intervals ${res.status} en ${method} ${path.split("?")[0]}`);
    throw new Error(`Intervals API ${res.status}: ${text}`);
  }
}

// Deduplicación de lecturas idénticas a Intervals en vuelo, solo dentro
// de la misma generación de escritura (v7.80.2). Si una lectura
// prioritaria se suma a otra idéntica ya encolada en baja prioridad, el
// hueco en cola sube de prioridad en vez de esperar detrás del trabajo
// pesado.
const getCache = new Map(); // path -> {promise, queueRef}
let insightsGeneration = 0;
function invalidateReadCaches(path = "", body = null, opts = {}) {
  // Persistencia (perfil/chat/notas) y el snapshot [pred] no cambian
  // los insights: invalidarlos forzaba un recálculo tras cada guardado.
  // El snapshot se marca explícitamente (opts.predSnapshot): detectarlo
  // por «los comentarios contienen [pred]» era la causa raíz de que una
  // molestia registrada hoy no apareciera en el panel — el comentario
  // de hoy ya lleva la línea [pred] del día, así que TODO append de hoy
  // (molestia del chat, app, formulario) se tomaba por snapshot y no
  // invalidaba insights ni subía la generación (v7.80.2).
  if (isPersistencePath(path)) return;
  if (opts.predSnapshot) {
    for (const k of [...getResponseCache.keys()])
      if (/\/wellness(\?|$)/.test(k)) getResponseCache.delete(k);
    return;
  }
  insightsGeneration++;
  try { if (insightsCache) insightsCache.at = 0; } catch (_) {}
  // Ninguna escritura (chat, app o herramienta externa) puede dejar el
  // prefetch del chat sirviendo el estado anterior: briefing, molestias
  // y actividades recientes se releen tras escribir.
  try { chatPrefetchCache.clear(); } catch (_) {}
  // El snapshot diario de predicciones solo se invalida si cambia una
  // actividad o la configuración deportiva; eventos, notas y persistencia
  // no deben hacer que las cifras bailen unos segundos el mismo día.
  if (/\/(activity|sport-settings)(\/|\?|$)/.test(path)) {
    try { predictionInputsCache.clear(); } catch (_) {}
  }
  // Actividades/eventos cambian listados; perfil/chat no deben
  // forzar a recargar actividades en cada guardado.
  if (/\/(activity|events)(\/|\?|$)/.test(path)) {
    try { dataCache.del(k => k.startsWith("acts:") || k.startsWith("mp:")); } catch (_) {}
  }
  const actWrite = path.match(/\/activity\/([^/?]+)/);
  if (actWrite) {
    for (const k of [...getResponseCache.keys()])
      if (k.includes(`/activity/${actWrite[1]}`)) getResponseCache.delete(k);
  }
  if (!isPersistencePath(path)) {
    for (const k of [...getResponseCache.keys()])
      if (/\/(activities|events|wellness|sport-settings|gear)(\?|$)/.test(k)
          || /\/athlete\/[^/?]+$/.test(k)) getResponseCache.delete(k);
  }
}
async function callIntervals(path, method = "GET", body = null, opts = {}) {
  if (method !== "GET") {
    const out = await callIntervalsRaw(path, method, body, opts);
    invalidateReadCaches(path, body, opts);
    return out;
  }
  // Generación de escritura al empezar la lectura: una lectura que
  // empezó antes de una escritura nunca se comparte con quien pide
  // después de ella ni repuebla la caché de respuestas con datos
  // anteriores a la escritura (v7.80.2: era la vía por la que el panel
  // podía seguir sin mostrar una molestia recién registrada).
  const genAtStart = insightsGeneration;
  const hit = getCache.get(path);
  if (hit?.promise && hit.gen === genAtStart) {
    const wanted = PRIORITY[inferPriority(path, method, opts)] ?? 1;
    const waiter = hit.queueRef?.waiter;
    if (waiter && !waiter.settled && wanted < waiter.priority) {
      waiter.priority = wanted;
      const i = waiters.indexOf(waiter);
      if (i >= 0) {
        waiters.splice(i, 1);
        let j = waiters.findIndex(w => w.priority > wanted);
        if (j < 0) j = waiters.length;
        waiters.splice(j, 0, waiter);
      }
    }
    return hit.promise;
  }
  const ttl = getCacheTtlMs(path);
  const copy = ttl ? getResponseCache.get(path) : null;
  // La copia solo vale si es de la generación actual: tras una escritura,
  // servir la anterior como lectura actual esconde lo recién guardado.
  // En enfriamiento se prefiere el error de límite (el panel sirve su
  // copia etiquetada con hora) a disfrazar datos viejos de frescos.
  if (copy && copy.gen === genAtStart && !opts.fresh && Date.now() - copy.at < ttl)
    return cloneData(copy.data);
  if (copy && copy.gen === genAtStart && (intervalsRateLimited() || budgetSoftReached()
      || quotaLow15() || quotaLowDaily()))
    return cloneData(copy.data);
  const queueRef = {};
  const promise = callIntervalsRaw(path, method, body, { ...opts, _queueRef: queueRef })
    .then(data => {
      if (getCache.get(path)?.promise === promise) getCache.delete(path);
      if (ttl && genAtStart === insightsGeneration) {
        getResponseCache.set(path, { at: Date.now(), gen: genAtStart, data: cloneData(data) });
        if (getResponseCache.size > 300)
          getResponseCache.delete(getResponseCache.keys().next().value);
      }
      return data;
    })
    .catch(err => {
      if (getCache.get(path)?.promise === promise) getCache.delete(path);
      // En enfriamiento se sirve la copia aunque esté caducada, pero
      // nunca una anterior a la última escritura.
      if (copy && copy.gen === genAtStart && (err.rateLimited || intervalsRateLimited()))
        return cloneData(copy.data);
      throw err;
    });
  getCache.set(path, { promise, queueRef, gen: genAtStart });
  return promise;
}
// Plazo para trabajo auxiliar (Garmin, histórico en el chat): si no llega,
// se sigue sin él en vez de bloquear la respuesta principal.
function withDeadline(promise, ms, fallback = null) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    sleep(ms).then(() => fallback),
  ]);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
// Fechas siempre en la zona horaria del atleta (evita el desfase UTC de 00:00-02:00)
const localDate = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ });
const today    = () => localDate(Date.now());
const daysAgo  = (n) => localDate(Date.now() - n * 86400000);
const daysAhead= (n) => localDate(Date.now() + n * 86400000);
const addDays  = (ds, n) => { const d = new Date(`${ds}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().split("T")[0]; };
const dayOfWeek= (ds) => new Date(`${ds}T12:00:00Z`).getUTCDay(); // 0=Dom, 6=Sáb
const mondayOf = (ds) => { const d = dayOfWeek(ds); return addDays(ds, d === 0 ? -6 : 1 - d); };

// Validación de entradas: fechas reales YYYY-MM-DD (no solo formato)
const isValidDateStr = (ds) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ds || "")) return false;
  const d = new Date(`${ds}T12:00:00Z`);
  return !isNaN(d) && d.toISOString().split("T")[0] === ds;
};
const dateStr = z.string().refine(isValidDateStr, "Fecha no válida: usa YYYY-MM-DD real");
const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);

function safeRange(oldest, newest, maxDays = 60) {
  let end  = newest || today();
  let start= oldest || daysAgo(maxDays);
  if (start > end) [start, end] = [end, start]; // rango invertido: se ordena, no se pide vacío
  const diff = (new Date(end) - new Date(start)) / 86400000;
  return diff > maxDays ? { oldest: addDays(end, -maxDays), newest: end } : { oldest: start, newest: end };
}

function toArray(data, key) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data[key])) return data[key];
  if (data && typeof data === "object") {
    const found = Object.values(data).find(Array.isArray);
    return found || [];
  }
  return [];
}

const isRideType = (type = "") => /(ride|bike|cycling)/i.test(type || "");
// Velocidad de bici en km/h con un decimal, igual en app y chat.
const fmtKmh = (mps) => (mps > 0 ? `${(mps * 3.6).toFixed(1).replace(".", ",")} km/h` : null);
function fmtPace(mps, type = "") {
  if (!mps || mps <= 0) return null;
  // Bici: velocidad en km/h, nunca ritmo por km.
  if (isRideType(type)) return fmtKmh(mps);
  // Natación: ritmo por 100 m, nunca por km.
  const swim = /swim/i.test(type || "");
  const total = Math.round((swim ? 100 : 1000) / mps);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")} ${swim ? "min/100m" : "min/km"}`;
}
const isSwimType = (type = "") => /swim/i.test(type || "");
// Cadencia de Intervals.icu: rpm de UNA pierna/pedal. En carrera (y al
// caminar) cada ciclo son dos pasos: pasos/min = 2 x rpm. En bici la cifra
// ya es la cadencia de pedaleo: rpm, sin duplicar. En el resto de deportes
// con cadencia (remo, eliptica...) el valor es ciclos completos por minuto,
// asi que tampoco se duplica. Una sola conversion para app y chat: la
// grafica del detalle usa el equivalente en dashboard.html (cadFactor/
// cadUnit/cadValue) y debe dar la misma cifra y unidad que fmtCadence.
const isStepType = (type = "") => /(run|walk|hike)/i.test(type || "");
const cadenceValue = (v, type = "") =>
  (v != null && Number(v) > 0) ? Math.round(Number(v) * (isStepType(type) ? 2 : 1)) : null;
const cadenceUnit = (type = "") =>
  isStepType(type) ? "pasos/min" : isRideType(type) ? "rpm" : "ciclos/min";
const fmtCadence = (v, type = "") => {
  const n = cadenceValue(v, type);
  return n == null ? null : `${n} ${cadenceUnit(type)}`;
};
// Velocidad media canónica de una actividad: distancia / tiempo en
// movimiento, la misma cifra en tarjeta, gráfica, tabla y chat. El
// average_speed de Intervals no siempre es eso (en piscina puede excluir
// paradas dentro del bloque), y la media aritmética de los puntos del
// stream tampoco: ritmo medio es tiempo/distancia, no media de ritmos.
// Distancia manual (bici estática/virtual sin distancia del reloj): se
// guarda como token estructurado en la línea [diario] de la descripción
// (distancia_manual_km=25), la misma persistencia editable del formulario.
// No se escribe el campo distance de Intervals: no consta que la API lo
// acepte de forma fiable para actividades sincronizadas, y un PUT rechazado
// o recalculado dejaría dos verdades. La distancia efectiva es la de
// Intervals si existe; si no, la manual. Una sola cifra en todas las
// superficies (tarjeta, detalle, calendario y chat).
const manualDistanceKm = (a) => {
  const m = String(a?.description || "").match(/distancia_manual_km=(\d+(?:[.,]\d+)?)/);
  const km = m ? Number(m[1].replace(",", ".")) : null;
  return km > 0 && km <= 1000 ? km : null;
};
const distOf = (a) => (a?.distance > 0 ? a.distance
  : (manualDistanceKm(a) != null ? manualDistanceKm(a) * 1000 : null));
const avgSpeedOf = (a) => (distOf(a) > 0 && a?.moving_time > 0)
  ? distOf(a) / a.moving_time
  : (a?.average_speed > 0 ? a.average_speed : null);

function fmtDuration(secs) {
  if (!secs) return "0min";
  const totalMin = Math.round(secs / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}min` : `${m}min`;
}

const fmt1 = (v) => (v != null && !isNaN(v)) ? Number(v).toFixed(1) : "N/A";
const fmt0 = (v) => (v != null && !isNaN(v)) ? Math.round(Number(v)).toString() : "N/A";

// Sueño en formato Xh XXmin (nunca decimales)
function fmtSleep(secs) {
  if (!secs) return "N/A";
  let h = Math.floor(secs / 3600);
  let m = Math.round((secs % 3600) / 60);
  if (m === 60) { h++; m = 0; }
  return `${h}h ${String(m).padStart(2, "0")}min`;
}

// Segundos → m:ss
function fmtSecs(secs) {
  if (secs == null || isNaN(secs)) return "N/A";
  const total = Math.round(secs);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// "5:00" → 3.333 m/s
function paceStrToMps(str) {
  const m = String(str).trim().match(/^(\d+):(\d{1,2})$/);
  if (!m || Number(m[2]) > 59) return null;
  const secs = parseInt(m[1]) * 60 + parseInt(m[2]);
  if (secs < 120 || secs > 1200) return null; // ritmo humano plausible
  return secs > 0 ? 1000 / secs : null;
}

const mean = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
const stdev = (arr) => {
  if (arr.length < 2) return null;
  const mu = mean(arr);
  return Math.sqrt(arr.reduce((a, b) => a + (b - mu) ** 2, 0) / (arr.length - 1));
};
const firstDefined = (...vals) => vals.find(v => v != null && v !== "" && !(typeof v === "number" && isNaN(v)));
const cleanId = (id) => String(id).replace(/^i/, "");

// ─── Zonas de FC dinámicas (leídas de intervals, no fijas en el código) ──────
// Fallback genérico (solo si intervals no devuelve zonas ni LTHR): no es de ningún atleta
const DEFAULT_HR_UPPER = [140, 155, 170, 185, 200];
// Elige la configuración de CORRER: prioridad al tipo exacto "Run", después cualquier tipo "*Run".
// Nunca "Otro" (Walk/Hike…), que tiene zonas por defecto distintas.
function pickRunConfig(configs) {
  const score = (c) => {
    const t = (c.types || []).map(x => String(x).toLowerCase());
    if (t.includes("run")) return 3;
    if (t.some(x => x.endsWith("run"))) return 2;
    return 0;
  };
  const best = [...configs].sort((a, b) => score(b) - score(a))[0];
  return best && score(best) > 0 ? best : null;
}
let zoneCache = { at: 0, upper: null, cfg: null };

async function getRunConfig(force = false) {
  if (!force && zoneCache.cfg && Date.now() - zoneCache.at < 10 * 60 * 1000) return zoneCache.cfg;
  const data = await callIntervals(`/athlete/${ATHLETE_ID}/sport-settings`);
  const configs = Array.isArray(data) ? data : [data];
  const cfg = pickRunConfig(configs);
  zoneCache = { at: Date.now(), cfg, upper: null };
  return cfg;
}

async function getHrZoneUpper() {
  try {
    const cfg = await getRunConfig();
    if (zoneCache.upper) return zoneCache.upper;
    let upper = null;
    if (Array.isArray(cfg?.hr_zones) && cfg.hr_zones.length >= 3) {
      upper = cfg.hr_zones.map(Number);
    } else if (cfg?.lthr) {
      const l = cfg.lthr, max = cfg.max_hr || DEFAULT_HR_UPPER[4];
      upper = [Math.floor(l * 0.76), Math.floor(l * 0.85), Math.floor(l * 0.93), Math.floor(l * 1.02), max];
    }
    zoneCache.upper = upper && upper.every(n => n > 0) ? upper : DEFAULT_HR_UPPER;
    return zoneCache.upper;
  } catch (_) {
    return DEFAULT_HR_UPPER;
  }
}

// Nombres: 7 zonas → Z1-Z4, Z5a, Z5b, Z5c (modelo intervals) · otro nº → Z1…ZN
const zoneNames = (n) => n === 7 ? ["Z1","Z2","Z3","Z4","Z5a","Z5b","Z5c"] : Array.from({ length: n }, (_, i) => `Z${i + 1}`);
const zoneLabels = (u) => zoneNames(u.length).map((name, i) =>
  i === 0 ? `${name} (≤${u[0]})` : i === u.length - 1 ? `${name} (>${u[i - 1]})` : `${name} (${u[i - 1] + 1}-${u[i]})`);
const zoneOf = (hr, u) => { const i = u.findIndex(x => hr <= x); return i === -1 ? u.length - 1 : i; };

// Zonas semanales de la gráfica y de get_consistency_report: todos los
// deportes, tiempos de zona de intervals (icu_hr_zone_times o
// hr_zone_times), Z5 en adelante agrupada en la quinta barra, semanas de
// calendario lunes-domingo terminando en la semana de refDate.
function zoneWeeksFromActs(acts, refDate, nWeeks) {
  const out = [];
  for (let k = nWeeks - 1; k >= 0; k--) {
    const mon = addDays(mondayOf(refDate), -7 * k), sun = addDays(mon, 6);
    const secs = [0, 0, 0, 0, 0];
    for (const a of acts || []) {
      const d = actDate(a);
      if (d < mon || d > sun || d > refDate) continue;
      const zt = a.icu_hr_zone_times || a.hr_zone_times;
      if (Array.isArray(zt)) zt.forEach((v, i) => { secs[Math.min(i, 4)] += Number(v) || 0; });
    }
    out.push({ week: mon, zones_secs: secs,
      zones_h: secs.map(v => Math.round(v / 36) / 100) });
  }
  return out;
}
// Zonas de una sesión: manda el tiempo por zona de intervals; si falta,
// se calcula del stream ponderando por dt. Igual en detalle y en informe.
function sessionZoneSecs(a, st, upper) {
  const zt = a?.icu_hr_zone_times || a?.icu_zone_times;
  if (Array.isArray(zt) && zt.some(v => v > 0))
    return upper.map((_, i) => Math.round(Number(zt[i]) || 0));
  if (!st?.hr?.length) return null;
  const secs = new Array(upper.length).fill(0);
  for (let i = 1; i < st.hr.length; i++) {
    const hr = st.hr[i]; if (!hr) continue;
    const dt = Math.min(10, Math.max(0, (st.time[i] ?? i) - (st.time[i - 1] ?? i - 1)) || 1);
    secs[zoneOf(hr, upper)] += dt;
  }
  return secs.map(v => Math.round(v));
}

// ─── Desacoplamiento aeróbico (Pa:HR) ─────────────────────────────────────────
// Divide el tramo en dos mitades de igual tiempo y compara la eficiencia (velocidad/FC).
// <5% = base aeróbica sólida para ese ritmo · 5-8% = aceptable · >8% = deriva alta
function computeDecoupling(st, fromM = null, toM = null) {
  const { time, hr, vel, dist } = st;
  if (!hr.length || !vel.length) return null;
  const idx = [];
  for (let i = 0; i < hr.length; i++) {
    const d = dist.length ? dist[i] : null;
    if (fromM != null && d != null && d < fromM) continue;
    if (toM != null && d != null && d > toM) continue;
    if (hr[i] > 60 && vel[i] > 1.5) idx.push(i); // descarta paradas y lecturas erróneas
  }
  if (idx.length < 600) return null; // mínimo ~10 min de datos
  const tOf = (i) => time.length ? time[i] : i;
  const tMid = (tOf(idx[0]) + tOf(idx[idx.length - 1])) / 2;
  const h1 = idx.filter(i => tOf(i) <= tMid), h2 = idx.filter(i => tOf(i) > tMid);
  const half = (ids) => {
    const v = mean(ids.map(i => vel[i])), h = mean(ids.map(i => hr[i]));
    return { v, h, ef: v / h };
  };
  const a = half(h1), b = half(h2);
  const decoupling = (a.ef - b.ef) / a.ef * 100;
  return {
    decoupling,
    first:  { pace: fmtPace(a.v), hr: Math.round(a.h) },
    second: { pace: fmtPace(b.v), hr: Math.round(b.h) },
    rating: decoupling < 5 ? "🟢 <5% — acoplado, base aeróbica sólida a este ritmo"
          : decoupling < 8 ? "🟡 5-8% — deriva moderada"
          : "🔴 >8% — deriva alta (fatiga, calor, deshidratación o ritmo por encima de su nivel aeróbico)",
    km: dist.length ? `${((dist[idx[0]]||0)/1000).toFixed(1)}–${((dist[idx[idx.length-1]]||0)/1000).toFixed(1)} km` : null,
  };
}

// ─── Velocidad ajustada por pendiente (GAP aproximado) ───────────────────────
// Pendiente sobre ~30 s; subida: +3.3 % de coste por 1 % de pendiente; bajada: −1.8 % por 1 % (acotado).
function gapVelocity(vel, dist, alt) {
  const n = vel.length, out = new Array(n);
  for (let k = 0; k < n; k++) {
    let f = 1;
    if (alt.length && dist.length && k >= 30) {
      const dd = (dist[k] || 0) - (dist[k - 30] || 0);
      if (dd > 30) {
        const g = Math.max(-15, Math.min(15, ((alt[k] || 0) - (alt[k - 30] || 0)) / dd * 100));
        f = g >= 0 ? 1 + 0.033 * g : 1 + 0.018 * g;
      }
    }
    out[k] = (vel[k] || 0) * f;
  }
  return out;
}

// Deriva de la sesión completa: velocidad GAP y mismas guardas en el
// detalle de la app, el informe post-entreno y el análisis de tirada.
function wholeRunDecoupling(a, st) {
  if (!a || !isRun(a)) return { dec: null, reason: null };
  if (a.trainer || a.type === "VirtualRun")
    return { dec: null, reason: "Sesión en cinta: la deriva no es comparable con la de exterior." };
  if (!st || !st.hr?.some(v => v > 60))
    return { dec: null, reason: "Sin datos de frecuencia cardiaca para calcularla." };
  if (a.elapsed_time && a.moving_time && a.elapsed_time > a.moving_time * 1.15)
    return { dec: null, reason: "Pausas largas durante la sesión: el cálculo no sería fiable." };
  const dec = computeDecoupling({ ...st, vel: gapVelocity(st.vel, st.dist, st.alt) });
  return dec ? { dec, reason: null }
    : { dec: null, reason: "Datos insuficientes para calcularla con fiabilidad." };
}

// ─── Mejor esfuerzo en una distancia (dos punteros sobre distancia/tiempo) ───
// Limpia saltos de GPS: incrementos negativos o > 8 m/s se descartan (conservador)
function cleanDistance(time, dist) {
  const out = new Array(dist.length);
  out[0] = dist[0] || 0;
  for (let i = 1; i < dist.length; i++) {
    const dt  = Math.max(1, (time[i] ?? i) - (time[i - 1] ?? i - 1));
    const inc = (dist[i] || 0) - (dist[i - 1] || 0);
    out[i] = out[i - 1] + (inc > 0 && inc <= 8 * dt ? inc : 0);
  }
  return out;
}

function bestEffort(time, rawDist, targetM) {
  const dist = cleanDistance(time, rawDist);
  if (!time.length || !dist.length || dist[dist.length - 1] < targetM) return null;
  let best = Infinity, j = 0;
  for (let i = 0; i < dist.length; i++) {
    while (j < dist.length && dist[j] - dist[i] < targetM) j++;
    if (j >= dist.length) break;
    const dt = time[j] - time[i];
    if (dt > 0 && dt < best) best = dt;
  }
  return best === Infinity ? null : best;
}

// ─── Macrociclo, test de umbral y adaptación (herramientas genéricas) ────────
// Ninguna escribe en intervals: analizan y proponen. Todo parámetro personal
// (objetivos, fechas, reglas) entra por parámetros de la herramienta.

// Fase genérica según días al objetivo principal. Umbrales orientativos,
// documentados en la descripción de get_macrocycle y en el README.
function macrocyclePhase(daysToGoal, daysSinceLastRace = null) {
  if (daysToGoal < 0) return { key: "recovery", name: "recuperación", focus: "recuperar, sin impacto progresivo hasta estar al 100%" };
  if (daysSinceLastRace != null && daysSinceLastRace >= 0 && daysSinceLastRace <= 14 && daysToGoal > 21)
    return { key: "recovery", name: "recuperación post-carrera", focus: "descanso activo y reconstrucción suave antes de construir" };
  if (daysToGoal <= 21) return { key: "taper", name: "taper / afinamiento", focus: "reducir volumen manteniendo algo de intensidad; llegar fresco" };
  if (daysToGoal <= 56) return { key: "specific", name: "específico", focus: "sesiones clave a ritmo del objetivo y tiradas específicas" };
  if (daysToGoal <= 112) return { key: "build", name: "construcción", focus: "progresión de volumen y carga con semanas de descarga" };
  if (daysToGoal <= 182) return { key: "base", name: "base", focus: "volumen aeróbico, fuerza y consistencia" };
  return { key: "general", name: "preparación general", focus: "base amplia y objetivos intermedios sin interferir con el principal" };
}

const loadOf = (a) => firstDefined(a.icu_training_load, a.tss) || 0;

// Volumen/carga semanales de las últimas N semanas completas o en curso
function weeklyTotals(acts, refDate, nWeeks) {
  const out = [];
  for (let k = nWeeks - 1; k >= 0; k--) {
    const mon = addDays(mondayOf(refDate), -7 * k);
    const sun = addDays(mon, 6);
    const wa = acts.filter(a => { const d = actDate(a); return d >= mon && d <= sun && d <= refDate; });
    out.push({
      mon, km: wa.filter(isRun).reduce((s, a) => s + (a.distance || 0), 0) / 1000,
      load: wa.reduce((s, a) => s + loadOf(a), 0),
      sessions: wa.length, runs: wa.filter(isRun).length,
    });
  }
  return out;
}

// Esfuerzo de test deducido de una actividad: explícito > intervalo principal > actividad completa
async function resolveTestEffort(eff) {
  const a = await fetchActivity(eff.activity_id);
  if (!a || !a.id) throw new Error(`actividad ${eff.activity_id} no encontrada`);
  const iv = await fetchIntervals(a.id).catch(() => null);
  const ivs = usefulIntervals(iv?.icu_intervals);
  // Intervalo principal: el más rápido de al menos 2 min (o el más largo si ninguno llega)
  const cand = ivs.filter(x => ivSecs(x) >= 120);
  const main = (cand.length ? cand : ivs).slice().sort((x, y) =>
    ((y.distance || 0) / Math.max(1, ivSecs(y))) - ((x.distance || 0) / Math.max(1, ivSecs(x))))[0] || null;
  let secs = eff.duration_secs ?? (main ? ivSecs(main) : (a.moving_time || a.elapsed_time || null));
  let dist = eff.distance_m ?? (main ? main.distance : (a.distance || null));
  const source = (eff.duration_secs != null || eff.distance_m != null) ? "parámetros explícitos"
    : main ? "intervalo principal de la actividad" : "actividad completa";
  if (!secs || !dist) throw new Error(`no se puede deducir duración/distancia de la actividad ${eff.activity_id}; pasa duration_secs y distance_m`);
  const hrAvg = main?.average_heartrate ?? a.average_heartrate ?? null;
  const hrMax = main?.max_heartrate ?? a.max_heartrate ?? null;
  return {
    activity_id: String(a.id), label: eff.label || a.name || String(a.id), date: actDate(a),
    secs, dist, speed: dist / secs, pace: secs / (dist / 1000), hrAvg, hrMax, source,
    temp: firstDefined(a.average_temp, a.temp), rpe: firstDefined(a.icu_rpe, a.perceived_exertion),
  };
}

// Zonas de ritmo derivadas de una CS (mismos % que get_athlete)
function paceZonesFromCs(csSecs) {
  const Z = [["Z1", 0, 77.5], ["Z2", 78.5, 87.7], ["Z3", 88.7, 94.3], ["Z4", 95.3, 100], ["Z5a", 101, 103.4], ["Z5b", 104.4, 111.5], ["Z5c", 112.5, 999]];
  return Z.map(([n, lo, hi]) => lo === 0 ? `${n} >${fmtSecs(csSecs / (hi / 100))}`
    : hi >= 999 ? `${n} <${fmtSecs(csSecs / (lo / 100))}`
    : `${n} ${fmtSecs(csSecs / (hi / 100))}-${fmtSecs(csSecs / (lo / 100))}`).join(" · ");
}



// ─── Predicción, fuerza, nutrición, taper, carrera y material (tanda 3) ────
// Herramientas genéricas: ningún objetivo, marca ni protocolo concreto vive
// en el código; todo entra por parámetros o variables de entorno. Los
// modelos son heurísticas orientativas documentadas, no prescripción.
const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const riegelTime = (t, fromM, toM, exp = 1.06) => t * Math.pow(toM / fromM, exp);

// Ajuste por calor orientativo: % de enlentecimiento frente a ~15 °C.
// Heurística genérica y conservadora; la respuesta individual varía mucho.
function heatSlowdownPct(tempC, humidityPct) {
  if (tempC == null) return 0;
  let pct = Math.max(0, tempC - 15) * 0.3;
  if (humidityPct != null && humidityPct > 60) pct += (humidityPct - 60) * 0.02;
  return clampNum(pct, 0, 12);
}

// Recomendación genérica de nutrición/hidratación por duración, temperatura,
// peso e intensidad. Rangos orientativos de literatura deportiva general;
// la tolerancia individual manda y se entrena progresivamente.
function fuelingRecommendation({ durationMins, temperatureC = null, weightKg = null, intensity = "moderate" }) {
  const hours = durationMins / 60;
  let carbsLo, carbsHi;
  if (durationMins < 60) { carbsLo = 0; carbsHi = 30; }
  else if (durationMins < 90) { carbsLo = 30; carbsHi = 45; }
  else if (durationMins < 150) { carbsLo = 45; carbsHi = 75; }
  else { carbsLo = 60; carbsHi = 90; }
  if (intensity === "low") { carbsLo = Math.max(0, carbsLo - 10); carbsHi = Math.max(carbsLo, carbsHi - 15); }
  if (intensity === "high") { carbsLo += 5; carbsHi += 10; }
  const t = temperatureC ?? 18;
  let fluidLo = t < 15 ? 400 : t <= 25 ? 500 : 700;
  let fluidHi = t < 15 ? 600 : t <= 25 ? 800 : 1000;
  if (weightKg) { const f = clampNum(weightKg / 70, 0.8, 1.25); fluidLo = Math.round(fluidLo * f); fluidHi = Math.round(fluidHi * f); }
  if (intensity === "high") { fluidLo += 100; fluidHi += 100; }
  const sodiumLo = t > 25 ? 500 : 300, sodiumHi = t > 25 ? 1000 : 700;
  return {
    hours, carbsPerHour: [carbsLo, carbsHi],
    carbsTotal: [Math.round(carbsLo * hours), Math.round(carbsHi * hours)],
    fluidsPerHourMl: [fluidLo, fluidHi],
    fluidsTotalMl: [Math.round(fluidLo * hours), Math.round(fluidHi * hours)],
    sodiumPerHourMg: [sodiumLo, sodiumHi],
    sodiumTotalMg: [Math.round(sodiumLo * hours), Math.round(sodiumHi * hours)],
  };
}

// Registro de nutrición: misma persistencia que log_pain (línea estructurada
// en el comentario de wellness del día). Formato:
// [fuel] carbs_g=<g> fluids_ml=<ml> sodium_mg=<mg> gi=<0-10> activity=<id> note="..."
function fuelLine({ carbs_g, fluids_ml, sodium_mg, gi_issues, activity_id, note, gels, gel_carbs_g, salt_tablets }) {
  return `[fuel] carbs_g=${carbs_g}` +
    `${gels != null ? ` gels=${gels}` : ""}` +
    `${gel_carbs_g != null ? ` gel_carbs_g=${gel_carbs_g}` : ""}` +
    `${salt_tablets != null ? ` salt_tablets=${salt_tablets}` : ""}` +
    `${fluids_ml != null ? ` fluids_ml=${fluids_ml}` : ""}` +
    `${sodium_mg != null ? ` sodium_mg=${sodium_mg}` : ""}` +
    `${gi_issues != null ? ` gi=${gi_issues}` : ""}` +
    `${activity_id ? ` activity=${String(activity_id).replace(/[^a-zA-Z0-9_-]/g, "")}` : ""}` +
    `${note ? ` note="${sanitizeNote(note)}"` : ""}`;
}
function parseFuelRecords(wellnessEntries) {
  const out = [];
  for (const w of wellnessEntries || []) {
    const text = w.comments || w.notes || "";
    for (const line of text.split("\n")) {
      if (!line.includes("[fuel]")) continue;
      const num = (k) => { const m = line.match(new RegExp(`\\b${k}=(\\d+(?:\\.\\d+)?)`)); return m ? Number(m[1]) : null; };
      const carbs = num("carbs_g"); if (carbs == null) continue;
      const act = line.match(/\bactivity=([a-zA-Z0-9_-]+)/);
      const note = line.match(/\bnote="([^"]*)"/);
      out.push({
        date: w.id, carbs_g: carbs,
        gels: num("gels"), gel_carbs_g: num("gel_carbs_g"), salt_tablets: num("salt_tablets"),
        fluids_ml: num("fluids_ml"), sodium_mg: num("sodium_mg"),
        gi_issues: num("gi"), activity_id: act ? act[1] : null, note: note ? note[1] : null,
      });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
// Nutrición registrada de una actividad: manda el registro de esa
// actividad; si no hay, el del día sin actividad asociada. Igual en el
// detalle de la app y en el informe post-entreno.
async function fuelingForActivity(a) {
  const date = actDate(a);
  if (!date) return null;
  const wl = toArray(await callIntervals(
    `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`)
    .catch(() => []), "wellness");
  const records = parseFuelRecords(wl);
  return records.filter(r => r.activity_id === String(a.id)).at(-1)
    || records.filter(r => !r.activity_id).at(-1) || null;
}
function fuelingText(f) {
  if (!f) return null;
  const bits = [
    f.gels != null ? `${f.gels} geles${f.gel_carbs_g != null ? ` × ${f.gel_carbs_g} g HC` : ""}` : null,
    f.carbs_g != null ? `${f.carbs_g} g HC total` : null,
    f.salt_tablets != null ? `${f.salt_tablets} pastillas de sal` : null,
    f.fluids_ml != null ? `${f.fluids_ml} ml líquidos` : null,
    f.sodium_mg != null ? `${f.sodium_mg} mg sodio` : null,
    f.gi_issues != null ? `molestias GI ${f.gi_issues}/10` : null,
  ].filter(Boolean);
  return bits.length ? bits.join(" · ") : null;
}
// Append de una línea estructurada al comentario de wellness del día,
// leyendo antes para no borrar nada y sin duplicar el registro exacto.
// Escrituras wellness serializadas en proceso: dos appends a la vez
// (review + snapshot, dolor + fueling) no se pisan entre sí.
let wellnessWriteChain = Promise.resolve();
function withWellnessLock(fn) {
  const run = wellnessWriteChain.then(fn, fn);
  wellnessWriteChain = run.catch(() => {});
  return run;
}
async function appendWellnessLines(date, lines) {
  return withWellnessLock(async () => {
    const existing = toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
    const current = existing.comments || existing.notes || "";
    const have = new Set(current.split("\n").map(l => l.trim()));
    const fresh = lines.filter(l => l && !have.has(l.trim()));
    if (!fresh.length) return { duplicate: true, added: 0 };
    const comments = current ? `${current.replace(/\s+$/, "")}\n${fresh.join("\n")}` : fresh.join("\n");
    await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT", { id: date, comments });
    return { duplicate: false, added: fresh.length };
  });
}
const appendWellnessLine = (date, line) => appendWellnessLines(date, [line]);
// Registro de molestia compartido por chat (log_pain), app (/api/pain) y
// formulario post-entreno: UNA sola vía serializada con el resto de
// escrituras wellness. Antes log_pain leía y escribía fuera del cerrojo:
// un append simultáneo (snapshot [pred], formulario, otra molestia)
// podía pisar su línea al guardar el comentario completo, y el chat
// confirmaba algo que ya no estaba en el panel. Duplicado solo si el
// ÚLTIMO registro de esa zona ese día ya es este valor (3 → 0 → 3 debe
// dejar el nuevo 3 como último, no perderse por existir antes).
// Devuelve verified solo si la línea exacta se lee de vuelta dentro del
// mismo cerrojo, desde la misma fuente que muestra el panel.
async function appendPainRecord(date, record) {
  return withWellnessLock(async () => {
    const readDay = async () => toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`),
      "wellness")[0] || {};
    const existing = await readDay();
    const current = existing.comments || existing.notes || "";
    const line = painLine(record);
    const prev = parsePainRecords([{ id: date, comments: current }])
      .filter(r => r.zone === painGroupKey(record.zone));
    const lastPrev = prev[prev.length - 1];
    const duplicate = !!(lastPrev && lastPrev.intensity === Number(record.intensity)
      && (lastPrev.moment || null) === (record.moment || null));
    if (!duplicate) {
      const comments = current ? `${current.replace(/\s+$/, "")}\n${line}` : line;
      await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT",
        { id: date, comments });
    }
    const back = await readDay();
    const backText = back.comments || back.notes || "";
    const saved = parsePainRecords([{ id: date, comments: backText }])
      .filter(r => r.zone === painGroupKey(record.zone));
    const lastSaved = saved[saved.length - 1];
    const verified = !!lastSaved && lastSaved.intensity === Number(record.intensity)
      && (lastSaved.moment || null) === (record.moment || null)
      && backText.split("\n").some(l => l.trim() === line || duplicate);
    return { duplicate, verified, line };
  });
}
// Sustituye la primera línea del comentario que casa con el patrón (o la
// añade si no existe), sin tocar el resto. Para editar el [review] de una
// actividad sin apilar líneas.
async function replaceWellnessLine(date, pattern, line) {
  return withWellnessLock(async () => {
    const existing = toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
    const current = existing.comments || existing.notes || "";
    const lines = current ? current.split("\n") : [];
    const i = lines.findIndex(l => pattern.test(l.trim()));
    if (i >= 0) lines[i] = line; else lines.push(line);
    await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT",
      { id: date, comments: lines.join("\n") });
    return { replaced: i >= 0 };
  });
}
// Foto diaria [pred]: una sola línea por día. Si la de hoy difiere de la
// predicción actual (p. ej. escrita antes de un cambio de modelo), se
// reescribe esa línea conservando el resto de comentarios; si ya coincide
// no se escribe nada. Los días pasados no se tocan nunca.
async function upsertPredSnapshot(date, snap) {
  return withWellnessLock(async () => {
    const existing = toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
    const current = existing.comments || existing.notes || "";
    const isPred = (l) => new RegExp(`^\\[pred\\] date=${date}(\\s|$)`).test(l.trim());
    const lines = current ? current.split("\n") : [];
    const idx = lines.findIndex(isPred);
    if (idx >= 0 && lines[idx].trim() === snap && lines.filter(isPred).length === 1)
      return { duplicate: true, added: 0 };
    let next;
    if (idx >= 0) {
      next = lines.filter((l, i) => i === idx || !isPred(l));
      next[idx] = snap;
    } else {
      next = [...lines.filter(l => l.trim()), snap];
    }
    await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT",
      { id: date, comments: next.join("\n") }, { predSnapshot: true });
    return { duplicate: false, added: 1 };
  });
}

// Editar/borrar UN registro [pain] conservando el resto de comentarios del
// día (y del día destino si cambia la fecha). Identidad: fecha + ocurrencia
// + campos esperados; si el registro ya no está así, no se toca nada.
async function mutatePainRecord(original, replacement) {
  return withWellnessLock(async () => {
    const readDay = async (date) => toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
    const origDay = await readDay(original.date);
    const origText = origDay.comments || origDay.notes || "";
    const records = parsePainRecords([{ id: original.date, comments: origText }]);
    const same = (r) => r && r.zone_raw === original.zone_raw &&
      r.intensity === Number(original.intensity) &&
      (r.moment || null) === (original.moment || null) &&
      (r.note || null) === (original.note || null);
    let idx = records[original.occurrence] && same(records[original.occurrence])
      ? original.occurrence : records.findIndex(same);
    if (idx < 0) return { found: false };
    // Localiza la línea exacta de esa ocurrencia dentro del comentario.
    const lines = origText.split("\n");
    const painLineIdx = [];
    lines.forEach((l, i) => { if (/\[pain\]\s+zone=/.test(l)) painLineIdx.push(i); });
    const lineIdx = painLineIdx[idx];
    if (lineIdx == null) return { found: false };
    const newLine = replacement ? painLine(replacement) : null;
    const targetDate = replacement ? replacement.date : null;
    if (!replacement || targetDate === original.date) {
      const next = lines.filter((_, i) => i !== lineIdx);
      if (newLine && !next.some(l => l.trim() === newLine))
        next.splice(Math.min(lineIdx, next.length), 0, newLine);
      await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${original.date}`, "PUT",
        { id: original.date, comments: next.join("\n").replace(/\n{3,}/g, "\n\n").trim() });
      return { found: true, duplicate: !!newLine && lines.some((l, i) => i !== lineIdx && l.trim() === newLine) };
    }
    const targetDay = await readDay(targetDate);
    const targetText = targetDay.comments || targetDay.notes || "";
    const duplicate = targetText.split("\n").some(l => l.trim() === newLine);
    const nextOrig = lines.filter((_, i) => i !== lineIdx);
    await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${original.date}`, "PUT",
      { id: original.date, comments: nextOrig.join("\n").replace(/\n{3,}/g, "\n\n").trim() });
    if (!duplicate)
      await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${targetDate}`, "PUT",
        { id: targetDate, comments: targetText ? `${targetText.replace(/\s+$/, "")}\n${newLine}` : newLine });
    return { found: true, duplicate };
  });
}

const isStrengthType = (type, name = "") =>
  /weight|strength|gym/i.test(type || "") || /fuerza|strength|gym|gimnasio|pesas/i.test(name || "");
// Inferencia genérica tren inferior / superior desde nombre y descripción
function strengthKind(text) {
  const s = String(text || "").toLowerCase();
  const leg = /(pierna|leg|sentadilla|squat|peso muerto|deadlift|zancada|lunge|gemelo|calf|s[oó]leo|isquio|hamstring|cu[aá]driceps|quad|gl[uú]teo|glute|hip thrust|prensa)/.test(s);
  const upper = /(tren superior|upper|pecho|chest|espalda|back|hombro|shoulder|brazo|arm|b[ií]ceps|tr[ií]ceps|press banca|bench|dominada|pull|remo|row|core|abdomen)/.test(s);
  if (leg && upper) return "mixta";
  if (leg) return "pierna";
  if (upper) return "tren superior";
  return "sin especificar";
}
function gearKind(g) {
  const s = `${g.type || ""} ${g.name || ""}`.toLowerCase();
  if (/(shoe|zapatilla|calzado|trainer|runner)/.test(s)) return "calzado";
  if (/(bike|bici|cadena|chain|rueda|wheel|neumat|tire|tyre)/.test(s)) return "bici";
  return "otro";
}
// Mejores esfuerzos estándar desde streams recientes (compartido por predicción)
async function computeBestEfforts(days = 90, maxActivities = 40, providedActs = null) {
  // En enfriamiento no se piden streams: las predicciones salen de la
  // copia de insights o de la velocidad crítica, sin golpear el límite.
  if (intervalsRateLimited()) return { best: {}, acts: [] };
  const cutoff = daysAgo(Math.min(days, 180));
  const pool = (providedActs || await listActivities(cutoff, today(), { priority: "low" }))
    .filter(a => a.type === "Run" && (a.distance || 0) >= 1000 && !a.trainer
      && actDate(a) >= cutoff);
  const DIST = [1000, 3000, 5000, 10000, 15000, 21097.5, 30000, 42195];
  // Streams solo de candidatas a marca: por distancia, las más rápidas
  // entre las que la cubren. Antes se pedían los streams de las 60
  // actividades recientes, la mayor fuente de peticiones tras desplegar.
  const chosen = new Map();
  for (const m of DIST) {
    pool.filter(a => (a.distance || 0) >= m * 0.98)
      .sort((a, b) => ((b.average_speed || 0) - (a.average_speed || 0))
        || String(b.start_date_local).localeCompare(String(a.start_date_local))
        || String(a.id).localeCompare(String(b.id)))
      .slice(0, 6)
      .forEach(a => chosen.set(String(a.id), a));
  }
  const acts = [...chosen.values()]
    .sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local))
      || String(a.id).localeCompare(String(b.id)))
    .slice(0, Math.min(maxActivities, 80));
  const best = {};
  for (let i = 0; i < acts.length; i += 6) {
    const results = await Promise.all(acts.slice(i, i + 6).map(a =>
      fetchTimeDistance(a.id).then(st => ({ a, st })).catch(() => null)));
    for (const r of results) {
      if (!r) continue;
      for (const m of DIST) {
        const t = bestEffort(r.st.time, r.st.dist, m);
        if (!t || m / t > 6.5) continue;
        if (!best[m] || t < best[m].t - 1e-9
            || (Math.abs(t - best[m].t) <= 1e-9
              && String(r.a.id).localeCompare(String(best[m].a.id)) < 0))
          best[m] = { t, a: r.a, date: actDate(r.a) };
      }
    }
  }
  return { best, acts };
}

// ─── Predicción de carrera unificada (tarjeta de Hoy y herramienta) ───────
// Una sola fuente de verdad: la tarjeta de Hoy (/api/insights) y
// get_race_prediction salen de racePredictionModel con las mismas
// entradas (loadPredictionInputs), así que central y rango coinciden al
// segundo. Modelo elegido: el de la herramienta, más defendible que el
// antiguo de la tarjeta — combinación geométrica ponderada (robusta a
// estimaciones extremas), penalización de resistencia de la CS por
// distancia, ajustes por durabilidad en tiradas, por volumen reciente y
// por tendencia de CTL, y rango según confianza, dispersión y edad de
// las señales, no un porcentaje fijo. El coste cardíaco de un ritmo objetivo
// NO mueve el central ni la confianza: es una valoración aparte del
// objetivo, no de la forma actual; la herramienta lo sigue contando como
// señal informativa. Ventana canónica: mejores esfuerzos de 180 días
// (peso por recencia continuo, v7.84.0: sin escalones que dejen la
// evolución plana semanas y salten un día), volumen de 4 semanas
// (ajuste continuo interpolado y escalado por distancia), durabilidad
// de las últimas tiradas largas de 56 días y CTL actual frente al de
// hace ~4 semanas (ajuste acotado: en recuperación la predicción empeora
// poco a poco en vez de quedarse anclada a la última carrera).
const PREDICTION_DAYS = 180;
// Snapshot diario de entradas (v7.68.0): la primera carga completa del día
// manda hasta mañana. Sin esto, al expirar las cachés cortas (actividades
// 120 s, prefetch del chat 10 min) una segunda consulta podía recalcular
// con wellness/CTL, actividades sincronizadas o streams recién disponibles
// y mover el central unos segundos, obligando al entrenador a corregirse.
// Solo se invalida ante cambios de actividad/configuración deportiva
// (invalidateReadCaches) o al cambiar el día; una carga sin señales
// (p. ej. en enfriamiento) no se cachea para no fijar un vacío todo el día.
const predictionInputsCache = new Map(); // `${fecha}:${days}` -> Promise<inputs>
async function loadPredictionInputs(args = {}) {
  const days = args.days ?? PREDICTION_DAYS;
  const key = `${today()}:${days}`;
  const hit = predictionInputsCache.get(key);
  if (hit) return hit;
  const promise = loadPredictionInputsFresh({ ...args, days });
  predictionInputsCache.set(key, promise);
  try {
    const inputs = await promise;
    const hasSignal = Object.keys(inputs.be?.best || {}).length > 0
      || inputs.cfg?.threshold_pace;
    if (!hasSignal && predictionInputsCache.get(key) === promise)
      predictionInputsCache.delete(key);
    return inputs;
  } catch (err) {
    if (predictionInputsCache.get(key) === promise)
      predictionInputsCache.delete(key);
    throw err;
  }
}
async function loadPredictionInputsFresh({ days = PREDICTION_DAYS, acts = null,
    wellness = null, cfg = undefined, be = null } = {}) {
  const d = today();
  const actsP = acts ? Promise.resolve(acts)
    : listActivities(daysAgo(Math.max(days, 56)), d);
  const cfgP = cfg !== undefined ? Promise.resolve(cfg)
    : getRunConfig().catch(() => null);
  const wellP = wellness ? Promise.resolve(wellness)
    : callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams(
        // 42 días (v7.84.0): misma única petición, ventana suficiente
        // para el CTL de referencia de hace ~28 días.
        { oldest: daysAgo(42), newest: d })}`).catch(() => []);
  const actsRes = await actsP;
  const [beRes, cfgRes, wRes] = await Promise.all([
    be ? Promise.resolve(be) : computeBestEfforts(days, 60, actsRes),
    cfgP, wellP,
  ]);
  // Durabilidad: desacoplamiento medio de las 3 últimas tiradas largas
  // (56 días). Streams completos cacheados 7 días y compartidos entre
  // tarjeta y herramienta: quien llegue segundo no pide nada nuevo.
  const longRuns = actsRes.filter(a => isRun(a) && a.type !== "VirtualRun" && !a.trainer
      && actDate(a) >= daysAgo(56)
      && ((a.distance || 0) >= 15000 || (a.moving_time || 0) >= 4500))
    .sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local))
      || String(a.id).localeCompare(String(b.id)))
    .slice(0, 3);
  const decs = [];
  for (const a of longRuns) {
    const dur = await durabilityOf(a).catch(() => null);
    if (dur?.decoupling != null) decs.push(dur.decoupling);
  }
  return { days, be: beRes, cfg: cfgRes, acts: actsRes, wellness: wRes,
    decMean: decs.length ? mean(decs) : null, decCount: decs.length };
}
// Escala por distancia de los ajustes de forma reciente (v7.84.0): el
// volumen y la tendencia de CTL pesan mucho en maratón y poco en 5K.
const predictionDistanceScale = (distanceKm) =>
  distanceKm <= 7.5 ? 0.2 : distanceKm <= 15 ? 0.35 : distanceKm < 30 ? 0.65 : 1;
// Ajuste base (maratón) por volumen medio de 4 semanas: interpolación
// lineal entre anclas, acotado a los extremos fuera de rango.
const PREDICTION_VOLUME_ANCHORS = [[15, 0.05], [30, 0.03], [45, 0.015], [60, 0], [80, -0.01]];
function predictionVolumeAdjustment(avgKm, distanceKm) {
  const a = PREDICTION_VOLUME_ANCHORS;
  let base;
  if (avgKm <= a[0][0]) base = a[0][1];
  else if (avgKm >= a[a.length - 1][0]) base = a[a.length - 1][1];
  else {
    const i = a.findIndex(([km]) => avgKm <= km);
    const [km0, adj0] = a[i - 1], [km1, adj1] = a[i];
    base = adj0 + (adj1 - adj0) * (avgKm - km0) / (km1 - km0);
  }
  return base * predictionDistanceScale(distanceKm);
}
const predictionPct = (adj) =>
  `${adj > 0 ? "+" : adj < 0 ? "−" : ""}${Math.abs(adj * 100).toFixed(1).replace(".", ",")}%`;

function racePredictionModel(targetM, inputs) {
  const distanceKm = targetM / 1000;
  const { be, cfg, acts, wellness, decMean, decCount, days } = inputs;
  const signals = [], missing = [], estimates = [];
  const beEntries = Object.entries(be.best).map(([m, b]) => ({ m: Number(m), ...b }))
    .filter(b => b.m >= 3000);
  let newestBeAge = null;
  for (const b of beEntries) {
    const ageDays = Math.max(0, daysBetween(b.date, today()));
    if (newestBeAge == null || ageDays < newestBeAge) newestBeAge = ageDays;
    const ratio = targetM / b.m;
    if (ratio > 6 || ratio < 0.2) continue;
    const closeness = 1 / (1 + Math.abs(Math.log(ratio)));
    // Recencia continua (v7.84.0): hoy 1, ~42 días 0,72, ~90 días 0,57,
    // 180 días ~0,48. Sin saltos al cruzar un escalón de edad.
    const recency = 0.45 + 0.55 * Math.exp(-ageDays / 60);
    const exp = ratio > 2 ? 1.08 : 1.06;
    estimates.push({ t: riegelTime(b.t, b.m, targetM, exp), weight: 3 * closeness * recency,
      label: `Riegel desde ${(b.m / 1000).toFixed(b.m % 1000 ? 1 : 0)} km (${fmtSecs(b.t)} el ${b.date})` });
  }
  if (beEntries.length) signals.push(`mejores esfuerzos recientes (${beEntries.length} distancias, ${be.acts.length} carreras analizadas en ${days} días)`);
  else missing.push("mejores esfuerzos recientes (sin carreras con streams en la ventana)");
  const csMps = cfg?.threshold_pace ? parseFloat(cfg.threshold_pace) : null;
  const csSecs = csMps ? (csMps < 20 ? 1000 / csMps : csMps) : null;
  if (csSecs) {
    const csV = 1000 / csSecs, dPrime = cfg.w_prime || 0;
    let t = Math.max(60, (targetM - dPrime) / csV);
    const endurancePenalty = distanceKm <= 10 ? 1.0 : distanceKm <= 21.1 ? 1.04 : distanceKm <= 42.2 ? 1.10 : 1.14;
    t *= endurancePenalty;
    estimates.push({ t, weight: 1.5, label: `CS ${fmtSecs(csSecs)}/km${dPrime ? ` y D' ${Math.round(dPrime)} m` : ""} de la configuración (penalización de resistencia ×${endurancePenalty})` });
    signals.push("Critical Speed/D' configurados");
  } else missing.push("Critical Speed configurada en intervals");
  if (!estimates.length)
    return { ok: false, distance_m: targetM, secs: null, low: null, high: null,
      pace_secs: null, confidence: null, signals, missing, estimates, adjustments: [] };
  const wSum = estimates.reduce((s, e) => s + e.weight, 0);
  let central = Math.exp(estimates.reduce((s, e) => s + e.weight * Math.log(e.t), 0) / wSum);
  const spread = estimates.length > 1 ? stdev(estimates.map(e => Math.log(e.t))) : null;
  const adjustments = [];
  if (distanceKm >= 15) {
    if (decMean != null) {
      const adj = decMean < 4 ? -0.01 : decMean < 6 ? 0 : decMean < 8 ? 0.015 : 0.03;
      if (adj) { central *= (1 + adj); adjustments.push(`durabilidad en tiradas (desacoplamiento medio ${fmt1(decMean)}%): ${adj > 0 ? "+" : ""}${(adj * 100).toFixed(1)}%`); }
      signals.push(`durabilidad de ${decCount} tirada(s) larga(s), desacoplamiento medio ${fmt1(decMean)}%`);
    } else missing.push("tiradas largas recientes con streams para valorar durabilidad");
  }
  const weeks = weeklyTotals(acts, today(), 4);
  const avgKm = mean(weeks.map(w => w.km));
  // CTL actual y de referencia (~28 días atrás, el valor más cercano a
  // esa fecha a ±7 días; sin referencia no se inventa tendencia).
  const wl = toArray(wellness, "wellness")
    .filter(w => w.ctl != null && w.id <= today())
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const ctl = wl.length ? wl[wl.length - 1].ctl : null;
  let ctlVariation = null;
  if (ctl != null && ctl > 0) {
    const refDate = daysAgo(28);
    const ref = wl
      .map(w => ({ ctl: w.ctl, gap: Math.abs(daysBetween(refDate, w.id)) }))
      .filter(x => x.ctl > 0 && x.gap <= 7)
      .sort((a, b) => a.gap - b.gap)[0];
    if (ref) ctlVariation = Math.max(-0.3, Math.min(0.3, (ctl - ref.ctl) / ref.ctl));
  }
  if (avgKm != null) {
    signals.push(`volumen reciente ${avgKm.toFixed(0)} km/semana (4 semanas)${ctl != null
      ? ` y CTL ${fmt1(ctl)}${ctlVariation != null
        ? ` (${ctlVariation > 0 ? "+" : ctlVariation < 0 ? "−" : ""}${Math.abs(ctlVariation * 100).toFixed(0)}% en 4 semanas)` : ""}`
      : ""}`);
    // Volumen continuo (v7.84.0): sin interruptor a 45/70 km/semana.
    const volAdj = predictionVolumeAdjustment(avgKm, distanceKm);
    if (volAdj) {
      central *= (1 + volAdj);
      if (Math.abs(volAdj) >= 0.002)
        adjustments.push(`volumen reciente (${avgKm.toFixed(0)} km/semana): ${predictionPct(volAdj)}`);
    }
  } else missing.push("volumen reciente");
  // Tendencia de CTL (v7.84.0): mueve el central de forma acotada
  // (tope ±1,5% en maratón, escalado por distancia). CTL cayendo en
  // recuperación empeora la predicción poco a poco; subiendo, la mejora.
  if (ctlVariation != null) {
    const scale = predictionDistanceScale(distanceKm);
    const ctlAdj = Math.max(-0.015 * scale,
      Math.min(0.015 * scale, -ctlVariation * 0.05 * scale));
    if (ctlAdj) {
      central *= (1 + ctlAdj);
      if (Math.abs(ctlAdj) >= 0.002)
        adjustments.push(`tendencia de CTL en 4 semanas (${ctlVariation > 0 ? "+" : "−"}${Math.abs(ctlVariation * 100).toFixed(0)}%): ${predictionPct(ctlAdj)}`);
    }
  }
  let confScore = 0;
  if (beEntries.some(b => Math.abs(Math.log(targetM / b.m)) < 0.7)) confScore += 2;
  else if (beEntries.length) confScore += 1;
  if (csSecs) confScore += 1;
  if (distanceKm >= 15 && decMean != null) confScore += 1;
  if (spread != null && spread < 0.03) confScore += 1;
  else if (spread != null && spread > 0.08) confScore -= 1;
  const confidence = confScore >= 4 ? "alta" : confScore >= 2 ? "media" : "baja";
  const halfWidth = confidence === "alta" ? 0.02 : confidence === "media" ? 0.035 : 0.06;
  const distFactor = distanceKm >= 30 ? 1.3 : distanceKm <= 10 ? 0.8 : 1;
  // Señales viejas, rango más ancho (v7.84.0): el mejor esfuerzo más
  // reciente envejece y la incertidumbre crece poco a poco (tope ×1,5),
  // sin que la confianza salte de un día para otro.
  const ageFactor = newestBeAge == null ? 1
    : 1 + Math.min(0.5, Math.max(0, newestBeAge - 42) / 180);
  const hw = halfWidth * distFactor * ageFactor;
  // Redondeo único: tarjeta y herramienta muestran estos enteros tal cual.
  const secs = Math.round(central);
  return { ok: true, distance_m: targetM, secs,
    low: Math.round(central * (1 - hw)), high: Math.round(central * (1 + hw)),
    pace_secs: Math.round(secs / distanceKm), confidence,
    signals, missing, estimates, adjustments };
}

// ─── MCP Server factory ───────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════
// v7 — CACHÉ, ANÁLISIS DE ENTRENOS, TRAMOS A RITMO MARATÓN Y SEMÁFORO
// ═══════════════════════════════════════════════════════════════════════════
const HOUR = 3600 * 1000;

// ─── Caché LRU en memoria ─────────────────────────────────────────────────────
// Streams e intervalos de una actividad terminada no cambian → se piden una sola vez.
// Se guarda la promesa: dos herramientas que piden lo mismo a la vez comparten la petición.
class LRU {
  constructor(max) { this.max = max; this.m = new Map(); this.hits = 0; this.miss = 0; }
  get(k) {
    const e = this.m.get(k);
    if (!e) { this.miss++; return undefined; }
    if (Date.now() > e.exp) { this.m.delete(k); this.miss++; return undefined; }
    this.m.delete(k); this.m.set(k, e); this.hits++;
    return e.v;
  }
  set(k, v, ttl) {
    this.m.delete(k); this.m.set(k, { v, exp: Date.now() + ttl });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value);
  }
  del(pred) { for (const k of [...this.m.keys()]) if (pred(k)) this.m.delete(k); }
  get size() { return this.m.size; }
}
const streamCache = new LRU(Number(process.env.STREAM_CACHE_MAX) || 200); // pesados
const dataCache   = new LRU(1000);                                        // ligeros

async function cached(store, key, ttl, fn) {
  const hit = store.get(key);
  if (hit !== undefined) return hit;
  const p = Promise.resolve().then(fn);
  store.set(key, p, ttl);
  try { return await p; }
  catch (e) { store.del(k => k === key); throw e; }
}

// GET sobre /activity/{id}{suffix}: prueba el ID tal cual y, ante 404, sin la "i"
async function activityGet(activity_id, suffix = "", opts = {}) {
  const id = encodeURIComponent(String(activity_id));
  try { return await callIntervals(`/activity/${id}${suffix}`, "GET", null, opts); }
  catch (e) {
    if (String(activity_id) === cleanId(activity_id) || !/ 404/.test(e.message)) throw e;
    return await callIntervals(`/activity/${encodeURIComponent(cleanId(activity_id))}${suffix}`, "GET", null, opts);
  }
}

// ─── Actividad completa (cualquier fecha) ────────────────────────────────────
async function fetchActivity(activity_id) {
  return cached(dataCache, `act:${cleanId(activity_id)}`, 2 * 60 * 1000, () => activityGet(activity_id));
}

// Streams: siempre el conjunto completo, en caché 24 h (el parámetro types se ignora)
const STREAM_TYPES = "time,heartrate,velocity_smooth,distance,cadence,altitude,watts,temp,grade_smooth";
async function fetchStreams(activity_id, types) {
  // Pedir solo tiempo/distancia usa la vía ligera compartida con
  // mejores esfuerzos, no el conjunto completo.
  if (types && String(types).split(",").every(t => ["time", "distance"].includes(t.trim()))) {
    const td = await fetchTimeDistance(activity_id);
    return { time: td.time, dist: td.dist, hr: [], vel: [], cad: [], alt: [],
      pwr: [], temp: [], grade: [], types: ["time", "distance"] };
  }
  return cached(streamCache, `st:${cleanId(activity_id)}`, 7 * 24 * HOUR, async () => {
    const raw = await activityGet(activity_id, `/streams?${new URLSearchParams({ types: STREAM_TYPES })}`);
    const streams = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const byType = {};
    streams.forEach(s => { if (s.type) byType[s.type] = s.data || []; });
    return {
      time: byType.time || [],
      hr:   byType.heartrate || byType.heart_rate || [],
      vel:  byType.velocity_smooth || byType.speed || byType.velocity || [],
      dist: byType.distance || [],
      cad:  byType.cadence || [],
      alt:  byType.altitude || [],
      pwr:  byType.watts || byType.power || [],
      temp: byType.temp || byType.temperature || [],
      grade: byType.grade_smooth || [],
      types: Object.keys(byType),
    };
  });
}

// Streams ligeros (solo tiempo y distancia) para mejores esfuerzos: pedir el
// conjunto completo de 60 actividades con la caché fría tras un despliegue
// dejaba las predicciones en "Calculando..." durante minutos.
async function fetchTimeDistance(activity_id) {
  return cached(streamCache, `bst:${cleanId(activity_id)}`, 7 * 24 * HOUR, async () => {
    const raw = await activityGet(activity_id, `/streams?${new URLSearchParams({ types: "time,distance" })}`, { priority: "low", retries: 0 });
    const streams = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const byType = {};
    streams.forEach(x => { if (x.type) byType[x.type] = x.data || []; });
    return { time: byType.time || [], dist: byType.distance || [] };
  });
}

// Intervalos (pasos del entreno estructurado / vueltas). null si no hay (404). Caché 6 h.
async function fetchIntervals(activity_id) {
  return cached(dataCache, `iv:${cleanId(activity_id)}`, 6 * HOUR, async () => {
    try { return await activityGet(activity_id, "/intervals"); }
    catch (e) { if (/ 404/.test(e.message)) return null; throw e; }
  });
}

// Lista de actividades de un rango (caché 60 s: evita pedirla dos veces en la misma consulta)
async function listActivities(oldest, newest, opts = {}) {
  if (opts.fresh) dataCache.del(k => k === `acts:${oldest}:${newest}`);
  return cached(dataCache, `acts:${oldest}:${newest}`, 120 * 1000, async () =>
    toArray(await callIntervals(`/athlete/${ATHLETE_ID}/activities?${new URLSearchParams({ oldest, newest })}`, "GET", null, opts), "activities")
      .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local))));
}

function invalidateActivity(activity_id) {
  const id = cleanId(activity_id);
  dataCache.del(k => k === `act:${id}` || k === `iv:${id}` || k.startsWith("acts:") || k.startsWith("mp:"));
  streamCache.del(k => k === `st:${id}`);
}

// ─── Utilidades de ritmo ─────────────────────────────────────────────────────
const paceToSecs = (s) => { const m = String(s).trim().match(/^(\d{1,3}):(\d{2})$/); if (!m || +m[2] > 59) return null; const t = +m[1] * 60 + +m[2]; return t >= 60 && t <= 7200 ? t : null; };
const pS = (mps) => (mps > 0 ? fmtSecs(1000 / mps) : "-");            // m/s → "m:ss"
const kmBuckets = (m) => { const t = m || 0; const n = Math.ceil(t / 1000); return Math.max(1, t - (n - 1) * 1000 < 100 ? n - 1 : n); };
const actDate = (a) => (a.start_date_local || a.date || "").split("T")[0];
const isRun = (a) => /run/i.test(a.type || "");
const DOW = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const dayLabel = (ds) => `${DOW[dayOfWeek(ds)]} ${Number(ds.slice(8))}`;

// ─── Parser del formato de entreno de intervals.icu ──────────────────────────
// "- 2km 5:20-5:40 Pace intensity=warmup" · "8x" abre un bloque que termina en línea en blanco
function parseLenToken(tok) {
  let m;
  if ((m = tok.match(/^(\d+(?:[.,]\d+)?)km$/i))) return { meters: parseFloat(m[1].replace(",", ".")) * 1000 };
  if ((m = tok.match(/^(\d+)mtrs?$/i))) return { meters: +m[1] };
  if ((m = tok.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i)) && (m[1] || m[2] || m[3]))
    return { secs: (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0)) };
  return {};
}
// Objetivos de FC: "Z2 HR" · "Z1-Z2 HR" · "140-150bpm" · "75-85% LTHR" · "70-80% HR" (% FC máx)
function parseHrTarget(body) {
  let m;
  if ((m = body.match(/\bZ(\d)\s*(?:-\s*Z?(\d))?\s+HR\b/i))) {
    const a = +m[1], b = m[2] ? +m[2] : a;
    return { hr: { kind: "zone", from: Math.min(a, b), to: Math.max(a, b), label: a === b ? `Z${a}` : `Z${Math.min(a, b)}-Z${Math.max(a, b)}` } };
  }
  if ((m = body.match(/(\d{2,3})\s*(?:-\s*(\d{2,3}))?\s*bpm/i))) {
    const a = +m[1], b = m[2] ? +m[2] : a;
    return { hr: { kind: "bpm", lo: Math.min(a, b) - (m[2] ? 0 : 3), hi: Math.max(a, b) + (m[2] ? 0 : 3) } };
  }
  if ((m = body.match(/(\d{2,3})\s*(?:-\s*(\d{2,3}))?\s*%\s*(LTHR|HR)\b/i))) {
    const a = +m[1], b = m[2] ? +m[2] : a;
    return { hr: { kind: /LTHR/i.test(m[3]) ? "lthr" : "max", lo: Math.min(a, b), hi: Math.max(a, b) } };
  }
  return {};
}
// Convierte el objetivo de FC de un paso a ppm con las zonas actuales (u = límites superiores)
function resolveHr(st, u) {
  const h = st.hr;
  if (!h || st.hrLo != null) return st;
  const cfg = zoneCache.cfg || {};
  let lo = null, hi = null, label = null;
  if (h.kind === "zone" && u?.length) {
    const f = Math.min(h.from, u.length), t = Math.min(h.to, u.length);
    lo = f <= 1 ? 0 : u[f - 2] + 1; hi = u[t - 1]; label = h.label;
  } else if (h.kind === "bpm") { lo = h.lo; hi = h.hi; }
  else if (h.kind === "lthr" && cfg.lthr) { lo = Math.round(cfg.lthr * h.lo / 100); hi = Math.round(cfg.lthr * h.hi / 100); }
  else if (h.kind === "max" && cfg.max_hr) { lo = Math.round(cfg.max_hr * h.lo / 100); hi = Math.round(cfg.max_hr * h.hi / 100); }
  if (lo == null || hi == null) return st;
  return { ...st, hrLo: lo, hrHi: hi, hrLabel: label };
}
const hasPace = (s) => s.fast != null;
const hasHr = (s) => s.hrLo != null;
// Pasos que se evalúan: los de ritmo salvo calentamiento/recuperación/enfriamiento;
// los de FC también en calentamiento/enfriamiento (no en recuperaciones entre series)
const isEvalStep = (s) => hasPace(s) ? !isRestStep(s) : hasHr(s) ? !/recovery|rest/.test(s.intensity) : false;
const targetKey = (st) => hasPace(st) ? `p${st.fast}-${st.slow}` : `h${st.hrLo}-${st.hrHi}`;
const targetLabel = (st) => hasPace(st) ? `${fmtSecs(st.fast)}-${fmtSecs(st.slow)}`
  : `${st.hrLabel ? st.hrLabel + " " : ""}${st.hrLo <= 0 ? "≤" + st.hrHi : st.hrLo + "-" + st.hrHi} ppm`;

function parseWorkoutText(text) {
  const out = []; let rep = null;
  const flush = () => {
    if (!rep) return;
    for (let i = 0; i < rep.n; i++) rep.steps.forEach(s => out.push({ ...s, rep: i + 1, reps: rep.n }));
    rep = null;
  };
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const r = line.match(/^(\d+)\s*x$/i);
    if (r) { flush(); rep = { n: +r[1], steps: [] }; continue; }
    if (!line.startsWith("-")) continue;
    const body = line.slice(1).trim();
    const st = { ...parseLenToken(body.split(/\s+/)[0]) };
    const im = body.match(/intensity=(\w+)/i);
    st.intensity = (im ? im[1] : "active").toLowerCase();
    const pr = body.match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*Pace/i);
    const p1 = body.match(/(\d{1,2}:\d{2})\s*Pace/i);
    if (pr) { const a = paceToSecs(pr[1]), b = paceToSecs(pr[2]); st.fast = Math.min(a, b); st.slow = Math.max(a, b); }
    else if (p1) { const a = paceToSecs(p1[1]); st.fast = a - 3; st.slow = a + 3; }
    else Object.assign(st, parseHrTarget(body));
    (rep ? rep.steps : out).push(st);
  }
  flush();
  return out;
}
const isRestStep = (s) => /recovery|rest|warmup|cooldown/.test(s.intensity);
const ivSecs = (iv) => iv.moving_time || iv.elapsed_time || 0;
// Intervalos útiles: con distancia y ≥10 s (Garmin mete fragmentos de 1 s al pulsar vuelta)
const usefulIntervals = (arr) => (arr || []).filter(iv => (iv.distance || 0) > 0 && ivSecs(iv) >= 10)
  .sort((x, y) => (x.start_index ?? 0) - (y.start_index ?? 0));
// Intervalos para mostrar (detalle de la app y get_activity_data, misma
// lista en las dos superficies): fuera los fragmentos ínfimos en cualquier
// posición (<10 s y <25 m) y el resto final tras parar el entreno antes de
// finalizarlo en el reloj. El resto final es la cola de intervalos tras el
// último real que suma ≤180 s parado o casi parado (cada uno ≤25 m y
// ≤1 m/s), sin tocar un enfriamiento etiquetado como tal. Si la sesión no
// trae distancia ni velocidad (rodillo sin sensor), no se puede distinguir
// pedalear suave de estar parado: la cola oculta se limita a ≤60 s.
// Un intervalo real corto marcado a propósito (p. ej. 25 s a tope) lleva
// distancia y velocidad, así que nunca entra en la cola oculta.
function displayIntervals(arr, activityType = "") {
  let ivs = (arr || []).slice()
    .sort((x, y) => (x.start_index ?? 0) - (y.start_index ?? 0))
    .filter(iv => !(ivSecs(iv) < 10 && (iv.distance || 0) < 25));
  // Natación: un bloque continuo entre dos pausas es un solo intervalo.
  // Los WORK seguidos sin descanso entre medias son cortes de la detección
  // automática de Intervals.icu al cambiar el ritmo (p. ej. un largo lento
  // en la pared), no series marcadas: en piscina marcar vuelta crea un
  // descanso. Se fusionan sumando distancia y tiempo; las series separadas
  // por una pausa real (RECOVERY) nunca se fusionan.
  if (isSwimType(activityType)) {
    const merged = [];
    for (const iv of ivs) {
      const prev = merged[merged.length - 1];
      const isWork = String(iv.type || "").toUpperCase() === "WORK";
      if (isWork && prev && String(prev.type || "").toUpperCase() === "WORK") {
        const prevSecs = ivSecs(prev), secs = prevSecs + ivSecs(iv);
        const dist = (prev.distance || 0) + (iv.distance || 0);
        const hrSecs = (prev.average_heartrate ? prevSecs : 0)
          + (iv.average_heartrate ? ivSecs(iv) : 0);
        if (hrSecs > 0) prev.average_heartrate =
          ((prev.average_heartrate || 0) * (prev.average_heartrate ? prevSecs : 0)
            + (iv.average_heartrate || 0) * (iv.average_heartrate ? ivSecs(iv) : 0)) / hrSecs;
        prev.distance = dist;
        prev.moving_time = (prev.moving_time || 0) + (iv.moving_time || 0);
        prev.elapsed_time = (prev.elapsed_time || 0) + (iv.elapsed_time || 0);
        prev.average_speed = secs > 0 ? dist / secs : 0;
        prev.max_heartrate = Math.max(prev.max_heartrate || 0, iv.max_heartrate || 0) || null;
        prev.end_index = iv.end_index ?? prev.end_index;
      } else merged.push({ ...iv });
    }
    ivs = merged;
  }
  const hasMotion = ivs.some(iv => (iv.distance || 0) > 25 || (iv.average_speed || 0) > 1);
  const tailCap = hasMotion ? 180 : 60;
  let tail = 0;
  while (ivs.length > 1) {
    const iv = ivs[ivs.length - 1];
    const secs = ivSecs(iv), dist = iv.distance || 0;
    const speed = iv.average_speed || (secs > 0 ? dist / secs : 0);
    const labelled = /cooldown|warmup/i.test(iv.type || "");
    const realBefore = ivs.slice(0, -1).some(x => ivSecs(x) >= 60 || (x.distance || 0) >= 100);
    if (labelled || !realBefore || secs > tailCap || dist > 25 || speed > 1
        || tail + secs > tailCap) break;
    tail += secs; ivs.pop();
  }
  // Ritmo de cada fila = su distancia / su tiempo, para que la fila cuadre
  // a ojo; el average_speed crudo de Intervals puede excluir paradas
  // dentro del bloque y dar un ritmo que no sale de distancia y tiempo.
  return ivs.map(iv => {
    const secs = ivSecs(iv), dist = iv.distance || 0;
    return dist > 0 && secs > 0 ? { ...iv, average_speed: dist / secs } : iv;
  });
}
const plannedKm = (e) => {
  if (e.distance > 0) return e.distance / 1000;
  const st = parseWorkoutText(e.description);
  return st.length && st.every(s => s.meters) ? st.reduce((a, s) => a + s.meters, 0) / 1000 : null;
};

// ─── Cumplimiento repetición a repetición ────────────────────────────────────
// Empareja los intervalos registrados con los pasos del entreno planificado.
function repCompliance(ivsRaw, stepsRaw, u = null) {
  const ivs = usefulIntervals(ivsRaw);
  const steps = stepsRaw.map(s => resolveHr(s, u));
  const targets = steps.filter(isEvalStep);
  if (!ivs.length || !targets.length) return null;
  const work = ivs.filter(iv => String(iv.type || "").toUpperCase() === "WORK");
  let pairs = [], mode;
  // a) Alineación secuencial: cada paso con el siguiente intervalo de duración/distancia parecida
  //    (tolera vueltas extra al final o en medio)
  const fits = (iv, st) => st.secs ? Math.abs(ivSecs(iv) - st.secs) <= Math.max(10, st.secs * 0.15)
                         : st.meters ? Math.abs(iv.distance - st.meters) <= Math.max(100, st.meters * 0.1) : false;
  let j = 0; const seq = [];
  for (const st of steps) {
    let k = j;
    while (k < ivs.length && k <= j + 2 && !fits(ivs[k], st)) k++;
    if (k < ivs.length && k <= j + 2) { seq.push({ iv: ivs[k], st }); j = k + 1; } else break;
  }
  if (seq.length === steps.length) {
    pairs = seq.filter(p => isEvalStep(p.st)); mode = "exacto";
  } else if (work.length === targets.length) {
    pairs = work.map((iv, i) => ({ iv, st: targets[i] })); mode = "por bloques de trabajo";
  } else {
    // c) Aproximado: cada intervalo de trabajo con el objetivo más cercano (±25 s/km)
    const cand = (work.length ? work : ivs.filter(iv => ivSecs(iv) >= 60));
    const uniq = [...new Map(targets.filter(hasPace).map(t => [targetKey(t), t])).values()];
    pairs = cand.map(iv => {
      const p = 1000 / (iv.average_speed || iv.distance / ivSecs(iv));
      const st = uniq.map(t => ({ t, d: p < t.fast ? t.fast - p : p > t.slow ? p - t.slow : 0 })).sort((a, b) => a.d - b.d)[0];
      return st && st.d <= 25 ? { iv, st: st.t } : null;
    }).filter(Boolean);
    mode = "aproximado";
  }
  if (!pairs.length) return null;
  const rows = pairs.map(({ iv, st }, i) => {
    const secs = iv.moving_time || iv.elapsed_time;
    const pace = 1000 / (iv.average_speed || iv.distance / secs);
    const hr = iv.average_heartrate;
    let status;
    if (hasPace(st)) status = pace < st.fast - 2 ? `⚡${Math.round(st.fast - pace)}s` : pace > st.slow + 2 ? `🐢${Math.round(pace - st.slow)}s` : "✅";
    else status = !(hr > 0) ? "–" : hr > st.hrHi + 2 ? `🔺${Math.round(hr - st.hrHi)}ppm` : hr < st.hrLo - 2 ? `🔻${Math.round(st.hrLo - hr)}ppm` : "✅";
    return { n: i + 1, km: iv.distance / 1000, secs, pace, st, hr, max: iv.max_heartrate, status, byHr: !hasPace(st) };
  });
  const ok = rows.filter(r => r.status === "✅").length;
  const fast = rows.filter(r => r.status.startsWith("⚡")).length, slow = rows.filter(r => r.status.startsWith("🐢")).length;
  const hrHigh = rows.filter(r => r.status.startsWith("🔺")).length, hrLow = rows.filter(r => r.status.startsWith("🔻")).length;
  const paceRows = rows.filter(r => !r.byHr);
  const hrs = rows.filter(r => r.hr > 0);
  return {
    mode, rows, ok, fast, slow, hrHigh, hrLow,
    meanPace: paceRows.length ? mean(paceRows.map(r => r.pace)) : null,
    hrFirst: hrs.length ? hrs[0].hr : null, hrLast: hrs.length ? hrs[hrs.length - 1].hr : null,
    maxHr: Math.max(0, ...rows.map(r => r.max || 0)) || null,
  };
}
function complianceSummary(c) {
  return `${c.ok}/${c.rows.length} en rango${c.fast ? ` · ${c.fast} rápidas` : ""}${c.slow ? ` · ${c.slow} lentas` : ""}` +
    `${c.hrHigh ? ` · ${c.hrHigh} con FC alta` : ""}${c.hrLow ? ` · ${c.hrLow} con FC baja` : ""}${c.meanPace ? ` · media ritmo ${fmtSecs(c.meanPace)}` : ""}` +
    `${c.hrFirst ? ` · FC 1ª→última ${Math.round(c.hrFirst)}→${Math.round(c.hrLast)}` : ""}${c.maxHr ? ` · máx ${Math.round(c.maxHr)}` : ""}`;
}

// Familia deportiva: Swim y OpenWaterSwim son la misma sesión a efectos de
// emparejado; igual Ride/VirtualRide o Run/TrailRun. Antes solo se
// distinguía correr/no correr, así que una natación podía cubrir una
// sesión de fuerza y viceversa.
function sportFamily(type) {
  const t = String(type || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!t) return null;
  if (t.includes("swim")) return "swim";
  if (t.includes("run")) return "run";
  if (/(ride|bike|cycling)/.test(t)) return "ride";
  if (/(weight|strength|gym)/.test(t)) return "strength";
  if (/(walk|hike)/.test(t)) return "walk";
  return t;
}
const normSessionName = (v) => String(v || "").toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
function sameSessionName(a, e) {
  const x = normSessionName(a?.name), y = normSessionName(e?.name);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length < y.length ? x : y, long = x.length < y.length ? y : x;
  if (short.length >= 12 && long.startsWith(short)) return true;
  const wx = x.split(" "), wy = y.split(" ");
  return wx.length >= 3 && wy.length >= 3
    && wx.slice(0, 3).join(" ") === wy.slice(0, 3).join(" ");
}
// Entreno planificado emparejado con una actividad: paired_event_id manda;
// si no, mismo día y misma familia deportiva (el nombre no tiene que
// coincidir: «Natación suave» planificada la cubre «Natación en piscina»).
// Entre varias candidatas manda el nombre y luego la duración/distancia
// más parecida. Deportes distintos nunca se cubren entre sí.
function pairedEvent(a, events) {
  const byId = a.paired_event_id != null ? events.find(e => String(e.id) === String(a.paired_event_id)) : null;
  if (byId) return byId;
  const day = actDate(a), fam = sportFamily(a.type);
  if (!fam) return null;
  const same = events.filter(e => (e.start_date_local || "").startsWith(day)
    && (!e.category || e.category === "WORKOUT" || String(e.category).startsWith("RACE"))
    && sportFamily(e.type || "Run") === fam);
  if (same.length <= 1) return same[0] || null;
  const km = (a.distance || 0) / 1000, mins = (a.moving_time || 0) / 60;
  const closeness = (e) => {
    const pKm = plannedKm(e), pMin = e.moving_time ? e.moving_time / 60 : null;
    return (pKm > 0 && km > 0 ? Math.abs(pKm - km) / pKm : 1)
      + (pMin > 0 && mins > 0 ? Math.abs(pMin - mins) / pMin : 1);
  };
  return same.sort((x, y) =>
    (sameSessionName(a, y) - sameSessionName(a, x)) || closeness(x) - closeness(y))[0];
}

// Adherencia al plan (v7.64.0): planificado frente a hecho por semana,
// reutilizando el emparejado de Entrenos/Calendario (pairedEvent) y la
// misma definición de modificada que get_consistency_report (>25 % de
// desvío en distancia o duración). Sin lecturas nuevas: se calcula de las
// actividades y eventos que insights ya ha leído. Definiciones honestas:
// cumplida = emparejada y parecida a lo planificado; modificada =
// emparejada pero con desvío >25 % o sustituida por otra sesión del mismo
// tipo ese día; saltada = vencida (antes de hoy) sin actividad que la
// cubra. La sesión de hoy aún sin hacer y las futuras no penalizan: van
// como pendientes. Los días de descanso (sin sesión planificada o evento
// de descanso) no cuentan ni penalizan. El % es sesiones hechas
// (cumplidas + modificadas) sobre planificadas ya vencidas.
// v7.74.0: una sesión hecha al día siguiente cuenta como modificada con
// nota «Movida al día siguiente», aunque no se mueva el evento en el
// calendario ni se avise. Solo un día de desplazamiento y sin robar
// actividades: primero se empareja todo lo del mismo día y solo después
// se busca el desplazamiento con actividades que queden libres, así que
// si al día siguiente había otra sesión del mismo deporte, manda la de
// ese día y la anterior queda saltada.
// Resultados por sesión planificada: única verdad de estado (cumplida /
// modificada / saltada / pendiente) para la tarjeta de adherencia de la
// app, get_events, el briefing, la propuesta de adaptación y el contexto
// del chat. Antes get_events devolvía el evento pasado sin cruzar con
// actividades y el entrenador preguntaba si se había hecho una sesión
// que la app ya marcaba hecha (v7.78.2).
function adherenceOutcomes(events, acts, refDate) {
  const evDay = (e) => (e.start_date_local || "").split("T")[0];
  const isRestEvent = (e) => /^\s*(descanso|rest( day)?|día libre|dia libre)\s*$/i.test(e.name || "");
  const planned = (events || [])
    .filter(e => (!e.category || e.category === "WORKOUT" || String(e.category).startsWith("RACE"))
      && evDay(e) && !isRestEvent(e))
    .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
  const evLoad = (e) => firstDefined(e.icu_training_load, e.load)
    ?? (e.moving_time ? Math.round(e.moving_time / 3600 * 60) : 0);
  const usedActs = new Set();
  const freeAct = (e, day) => (acts || []).find(a => !usedActs.has(String(a.id))
      && actDate(a) === day && pairedEvent(a, [e]) === e)
    || (acts || []).find(a => !usedActs.has(String(a.id)) && actDate(a) === day
      && sportFamily(a.type) != null
      && sportFamily(a.type) === sportFamily(e.type || "Run"));
  // Primera pasada: emparejado del mismo día, como siempre.
  const matches = planned.map(e => {
    const match = freeAct(e, evDay(e));
    if (match) usedActs.add(String(match.id));
    return match ? { act: match, moved: false } : null;
  });
  // Segunda pasada: desplazamiento de un día con actividades libres.
  planned.forEach((e, i) => {
    if (matches[i]) return;
    const day = evDay(e), next = addDays(day, 1);
    if (!(day < refDate) || next > refDate) return;
    const match = freeAct(e, next);
    if (match) { usedActs.add(String(match.id)); matches[i] = { act: match, moved: true }; }
  });
  const outcomes = planned.map((e, i) => {
    const day = evDay(e);
    const match = matches[i]?.act || null, moved = !!matches[i]?.moved;
    let status;
    if (match) {
      status = moved ? "modificada" : "cumplida";
      const pKm = plannedKm(e), aKm = (match.distance || 0) / 1000;
      const pMin = e.moving_time ? e.moving_time / 60 : null, aMin = (match.moving_time || 0) / 60;
      if ((pKm > 0 && aKm > 0 && Math.abs(aKm - pKm) / pKm > 0.25)
        || (pMin > 0 && aMin > 0 && Math.abs(aMin - pMin) / pMin > 0.25)) status = "modificada";
    } else status = day < refDate ? "saltada" : "pendiente";
    // Sin emparejar pero con actividad libre ese día o al siguiente de
    // otro tipo: duda de emparejamiento, no un «no la hiciste» rotundo.
    const possible = !match && day < refDate
      ? (acts || []).find(a => !usedActs.has(String(a.id))
          && (actDate(a) === day || actDate(a) === addDays(day, 1))
          && actDate(a) <= refDate) : null;
    return { date: day, name: e.name || e.type || "Sesión", type: e.type || null,
      event_id: e.id ?? null,
      session_type: classifySession(e),
      status, moved, done_date: match ? actDate(match) : null,
      activity_id: match ? match.id ?? null : null,
      activity_name: match ? match.name || match.type || null : null,
      possible_activity: possible ? { date: actDate(possible),
        name: possible.name || possible.type || "Actividad",
        type: possible.type || null } : null,
      note: moved ? "Movida al día siguiente" : null,
      planned_load: Math.round(evLoad(e) || 0),
      actual_load: match ? Math.round(loadOf(match)) : null };
  });
  return outcomes;
}
// Estado en texto para herramientas del entrenador: mismo estado que la
// app, con la fecha en que se hizo si se movió de día.
function eventStatusText(o, refDate) {
  if (!o) return null;
  if (o.status === "cumplida")
    return `✅ hecha el ${o.done_date}${o.activity_name ? ` (${o.activity_name})` : ""}`;
  if (o.status === "modificada")
    return o.moved
      ? `✅ hecha el ${o.done_date} (movida al día siguiente; en la app cuenta como modificada)`
      : `✅ hecha el ${o.done_date} (modificada frente a lo planificado)`;
  if (o.status === "saltada") {
    if (o.possible_activity)
      return `⚠️ sin emparejar en la app, pero hay «${o.possible_activity.name}» (${o.possible_activity.type || "?"}) el ${o.possible_activity.date}: duda de emparejamiento, no afirmar que no se hizo`;
    return "❌ no hecha (sin actividad que la cubra; en la app: saltada)";
  }
  return o.date === refDate
    ? "⏳ pendiente hoy (aún sin actividad emparejada)"
    : "📅 planificada (aún no toca)";
}
function planAdherence(events, acts, refDate, nWeeks = 8) {
  const outcomes = adherenceOutcomes(events, acts, refDate);
  const weeks = [];
  for (let k = nWeeks - 1; k >= 0; k--) {
    const mon = addDays(mondayOf(refDate), -7 * k), sun = addDays(mon, 6);
    const ws = outcomes.filter(o => o.date >= mon && o.date <= sun);
    const due = ws.filter(o => o.status !== "pendiente");
    const done = due.filter(o => o.status === "cumplida").length;
    const modified = due.filter(o => o.status === "modificada").length;
    const missed = due.filter(o => o.status === "saltada").length;
    const wa = (acts || []).filter(a => { const d = actDate(a); return d >= mon && d <= sun && d <= refDate; });
    weeks.push({ week: mon, planned: due.length, done, modified, missed,
      moved: due.filter(o => o.moved).length,
      upcoming: ws.length - due.length,
      adherence_pct: due.length ? Math.round((done + modified) / due.length * 100) : null,
      planned_load: due.reduce((sum, o) => sum + o.planned_load, 0),
      actual_load: Math.round(wa.reduce((sum, a) => sum + loadOf(a), 0)),
      sessions: ws });
  }
  const due = outcomes.filter(o => o.status !== "pendiente"
    && o.date >= weeks[0].week && o.date <= addDays(weeks[weeks.length - 1].week, 6));
  const done = due.filter(o => o.status === "cumplida").length;
  const modified = due.filter(o => o.status === "modificada").length;
  const missed = due.filter(o => o.status === "saltada").length;
  return { weeks, summary: { planned: due.length, done, modified, missed,
    moved: due.filter(o => o.moved).length,
    adherence_pct: due.length ? Math.round((done + modified) / due.length * 100) : null,
    planned_load: weeks.reduce((sum, w) => sum + w.planned_load, 0),
    actual_load: weeks.reduce((sum, w) => sum + w.actual_load, 0) } };
}
// Resumen compacto para el chat: solo de la copia de insights ya calculada,
// sin lecturas extra a Intervals. Sin copia o sin plan, no se inyecta nada.
function adherenceContext() {
  const a = insightsCache?.data?.adherence;
  if (!a?.summary?.planned) return null;
  const s = a.summary;
  // Sesiones recientes una a una, con el mismo estado que la app: sin
  // esto el entrenador solo veía el resumen y podía preguntar si se hizo
  // una sesión pasada que la app ya marcaba hecha.
  const recent = a.weeks.flatMap(w => w.sessions || [])
    .filter(o => o.status !== "pendiente").slice(-8)
    .map(o => `- ${o.date} ${o.name}: ${o.status}${o.moved ? ` (hecha el ${o.done_date}, movida al día siguiente)` : o.done_date && o.done_date !== o.date ? ` (hecha el ${o.done_date})` : ""}`);
  return `Adherencia al plan, últimas 8 semanas: ${s.adherence_pct} % `
    + `(${s.done} cumplidas, ${s.modified} modificadas${s.moved ? ` (${s.moved} movidas al día siguiente)` : ""}, ${s.missed} saltadas de ${s.planned} planificadas vencidas; `
    + `carga real ${s.actual_load} frente a ${s.planned_load} planificada). `
    + "Tenla en cuenta al planificar: si se salta o modifica mucho, ajusta el plan a su disponibilidad real en vez de acumular sesiones."
    + (recent.length ? `\nSesiones vencidas recientes (mismo estado que la app; una cumplida/modificada ya está hecha: no preguntes si se hizo ni ofrezcas moverla o borrarla):\n${recent.join("\n")}` : "");
}

// Cuenta atrás de objetivos para el chat: misma lista que la tarjeta de
// Hoy si el dashboard ya la calculó (perfil + carreras del calendario);
// si no, solo perfil, sin lecturas extra. Días ya calculados: el modelo
// no hace la resta de fechas de cabeza.
function goalsContext(profile) {
  const goals = dashboardCache?.data?.goals?.length
    ? dashboardCache.data.goals
    : goalsCountdown(profile || {}, [], today());
  if (!goals.length) return null;
  return goals.map(g =>
    `- ${g.name}: ${g.date}, faltan ${g.days} días (${String(g.weeks).replace(".", ",")} semanas, fuente: ${g.source})`
  ).join("\n");
}

// ─── Tramos a ritmo objetivo (compartido por get_mp_trend, informe post-entreno y revisión) ──
// El ritmo objetivo sale del parámetro explícito de la herramienta o, en su
// defecto, de TARGET_PACE. Sin ninguno de los dos no hay banda: no se inventa
// ningún ritmo. La banda por defecto se deriva del objetivo (−11 s/km por el
// lado rápido, +9 s/km por el lento) salvo que se pasen límites explícitos.
function resolveTargetPace(explicit) {
  const t = (explicit || TARGET_PACE || "").trim();
  return t && paceStrToMps(t) ? t : null;
}
function mpBand(target, fast, slow, minKm = 2) {
  const t = resolveTargetPace(target);
  if (!t) return null;
  const tSecs = 1000 / paceStrToMps(t);
  const fastStr = (fast || "").trim() || fmtSecs(tSecs - 11);
  const slowStr = (slow || "").trim() || fmtSecs(tSecs + 9);
  const vT = paceStrToMps(t), vF = paceStrToMps(fastStr), vS = paceStrToMps(slowStr);
  if (!vT || !vF || !vS || vF <= vS) return null;
  // Tolerancia de 4 s/km en los bordes de la banda
  const vHi = 1000 / (1000 / vF - 4), vLo = 1000 / (1000 / vS + 4);
  return { vT, vHi, vLo, minKm, target: t, fast: fastStr, slow: slowStr, key: `${t}|${fastStr}|${slowStr}|${minKm}` };
}

// Métricas de un tramo [start..last] (GAP, FC sin retardo, desnivel, desacoplamiento)
function segMetrics(st, gv, start, last) {
  const { hr, dist, alt } = st;
  const tOf = (x) => st.time.length ? st.time[x] : x;
  const segM = (dist[last] || 0) - (dist[start] || 0);
  const secs = tOf(last) - tOf(start);
  if (segM <= 0 || secs <= 0) return null;
  const hrFrom = secs > 300 ? start + Math.min(90, Math.floor((last - start) / 4)) : start;
  const hrVals = []; for (let x = hrFrom; x <= last; x++) if (hr[x] > 60) hrVals.push(hr[x]);
  const gVals = []; for (let x = start; x <= last; x++) gVals.push(gv[x]);
  let up = 0;
  if (alt.length) { for (let x = start + 10; x <= last; x += 10) { const dz = (alt[x] || 0) - (alt[x - 10] || 0); if (dz > 0) up += dz; } }
  const dec = secs >= 1200 ? computeDecoupling({ ...st, vel: gv }, dist[start], dist[last]) : null;
  return { startKm: (dist[start] || 0) / 1000, endKm: (dist[last] || 0) / 1000, km: segM / 1000, v: segM / secs,
           vg: mean(gVals) || segM / secs, hr: hrVals.length >= 60 ? mean(hrVals) : null, up, dec: dec ? dec.decoupling : null };
}

async function computeMpSegments(a, band) {
  const segs = [];
  const push = (m, src) => {
    if (!m || !m.hr) return;
    segs.push({ date: actDate(a), name: a.name || "", src, startKm: m.startKm, endKm: m.endKm ?? m.startKm + m.km, km: m.km,
                pace: 1000 / m.v, gap: 1000 / m.vg, hr: m.hr, hrNorm: m.hr * (band.vT / m.vg), dec: m.dec, up: m.up });
  };
  const inBand = (sp) => sp >= band.vLo && sp <= band.vHi;

  // 1) Intervalos de intervals (pasos del entreno estructurado o vueltas)
  let ivs = [], ivErr = null;
  try { ivs = usefulIntervals((await fetchIntervals(a.id))?.icu_intervals); }
  catch (e) { ivErr = e; }
  const groups = []; let cur = null, before = 0; const startDist = [];
  ivs.forEach(iv => {
    startDist.push(before); before += iv.distance || 0;
    const sp = iv.average_speed || (iv.distance / (iv.moving_time || iv.elapsed_time));
    if (inBand(sp)) (cur = cur || []).push(iv); else { if (cur) groups.push(cur); cur = null; }
  });
  if (cur) groups.push(cur);
  const cands = groups.map(g => {
    const dist = g.reduce((s, iv) => s + (iv.distance || 0), 0);
    const secs = g.reduce((s, iv) => s + (iv.moving_time || iv.elapsed_time || 0), 0);
    const hrW  = g.reduce((s, iv) => s + (iv.average_heartrate || 0) * (iv.moving_time || iv.elapsed_time || 0), 0);
    return { dist, secs, hr: secs ? hrW / secs : null, startIdx: g[0].start_index, endIdx: g[g.length - 1].end_index, startKm: startDist[ivs.indexOf(g[0])] / 1000 };
  }).filter(c => c.dist >= band.minKm * 1000);

  let st = null, gv = null;
  const load = async () => {
    if (st) return st;
    try { st = await fetchStreams(a.id); gv = gapVelocity(st.vel, st.dist, st.alt); } catch (_) { st = null; }
    return st;
  };

  if (cands.length) {
    await load();
    for (const c of cands) {
      const n = st ? Math.min(st.vel.length, st.dist.length, st.hr.length || Infinity) : 0;
      // El último intervalo suele acabar en el último punto (o uno más): se acota al stream
      const end = c.endIdx != null && c.endIdx >= n && c.endIdx - n < 60 ? n - 1 : c.endIdx;
      const ok = st && c.startIdx != null && end != null && end < n && end > c.startIdx;
      const m = ok ? segMetrics(st, gv, c.startIdx, end) : null;
      if (m) push({ ...m, km: c.dist / 1000, v: c.dist / c.secs, hr: m.hr ?? c.hr }, "int");
      else push({ startKm: c.startKm, km: c.dist / 1000, v: c.dist / c.secs, vg: c.dist / c.secs, hr: c.hr, up: 0, dec: null }, "int");
    }
    return { segs, failed: ivErr ? "gps" : null };
  }

  // 2) Respaldo: detección sobre los streams (carreras sin vueltas útiles)
  if (!await load()) return { segs, failed: "full" };
  const n = Math.min(st.vel.length, st.dist.length);
  if (n >= 300 && st.hr.length) {
    const rv = new Array(n); let acc = 0;
    for (let k = 0; k < n; k++) { acc += gv[k] || 0; if (k >= 60) acc -= gv[k - 60] || 0; rv[k] = acc / Math.min(k + 1, 60); }
    let k = 0;
    while (k < n) {
      if (!inBand(rv[k])) { k++; continue; }
      let start = k, last = k, gap = 0; k++;
      while (k < n) { if (inBand(rv[k])) { last = k; gap = 0; } else if (++gap > 45) break; k++; }
      if ((st.dist[last] || 0) - (st.dist[start] || 0) < band.minKm * 1000) continue;
      push(segMetrics(st, gv, start, last), "gps");
    }
  }
  return { segs, failed: ivErr ? "gps" : null };
}

// Con caché de 7 días por actividad: el domingo siguiente solo se procesan las carreras nuevas
async function mpSegmentsFor(a, band) {
  const key = `mp:${cleanId(a.id)}:${band.key}`;
  const hit = dataCache.get(key);
  if (hit !== undefined) return hit;
  const res = await computeMpSegments(a, band);
  if (!res.failed) dataCache.set(key, res, 7 * 24 * HOUR);
  return res;
}

async function computeMpTrend({ target_pace, pace_fast, pace_slow, days = 90, min_km = 2, include_treadmill = false } = {}) {
  if (!resolveTargetPace(target_pace)) return { error: "❌ Falta el ritmo objetivo: pasa target_pace (m:ss/km) o define TARGET_PACE en el servidor." };
  const band = mpBand(target_pace, pace_fast, pace_slow, min_km);
  if (!band) return { error: "❌ Ritmos no válidos (formato m:ss, pace_fast más rápido que pace_slow)." };
  const nDays = Math.min(days, 180);
  const acts = (await listActivities(daysAgo(nDays), today()))
    .filter(a => (a.type === "Run" || (include_treadmill && a.type === "VirtualRun")) && (a.distance || 0) >= min_km * 1000 && !(a.trainer && !include_treadmill))
    .filter(a => { const sp = a.average_speed || 0; return sp === 0 || sp > band.vLo * 0.75; });
  const segs = [], failed = [];
  for (let i = 0; i < acts.length; i += 3) {
    const res = await Promise.all(acts.slice(i, i + 3).map(a => mpSegmentsFor(a, band).then(r => ({ a, r }))));
    res.forEach(({ a, r }) => {
      segs.push(...r.segs);
      if (r.failed === "full") failed.push(actDate(a)); else if (r.failed === "gps") failed.push(`${actDate(a)} (solo GPS)`);
    });
  }
  segs.sort((x, y) => x.date.localeCompare(y.date) || x.startKm - y.startKm);
  return { segs, failed, nDays, target_pace: band.target, pace_fast: band.fast, pace_slow: band.slow, min_km };
}

function mpTrendLines(r, { table = true } = {}) {
  const { segs, failed, nDays, target_pace, pace_fast, pace_slow, min_km } = r;
  const failNote = failed.length ? `⚠️ ${failed.length} actividad(es) no se pudieron leer completas: ${failed.join(", ")}. Repetir en unos minutos.` : null;
  if (!segs.length) return [`No hay tramos de ≥${min_km} km entre ${pace_fast} y ${pace_slow}/km en los últimos ${nDays} días.`, failNote].filter(Boolean);
  const L = [];
  if (table) {
    L.push(`🎯 COSTE CARDÍACO DEL RITMO OBJETIVO — banda ${pace_fast}-${pace_slow}/km · normalizado a ${target_pace}`,
           `   ${segs.length} tramos en ${new Set(segs.map(s => s.date)).size} sesiones (últimos ${nDays} días)`, ``,
           `fecha      | inicio | tramo  | ritmo | GAP  | FC  | FC@${target_pace} | desac | desn+`);
    segs.slice(-25).forEach(s => {
      L.push(`${s.date}${s.src === "gps" ? "*" : " "}| ${s.startKm >= 15 ? "🔋" : "  "}${s.startKm.toFixed(1).padStart(4)} | ${s.km.toFixed(1).padStart(4)}km | ${fmtSecs(s.pace)} | ${fmtSecs(s.gap)} | ${Math.round(s.hr)} | ${Math.round(s.hrNorm).toString().padStart(3)}     | ${s.dec != null ? fmt1(s.dec).padStart(4) + "%" : "   - "} | ${Math.round(s.up)}m`);
    });
    L.push(`   🔋 = tramo iniciado a partir del km 15 · * = detectado por GPS (sin vueltas), menos preciso`);
  }
  // Tendencia: regresión ponderada por km de la FC normalizada frente al tiempo
  const t0 = new Date(`${segs[0].date}T12:00:00Z`).getTime();
  const xs = segs.map(s => (new Date(`${s.date}T12:00:00Z`).getTime() - t0) / 86400000);
  const ws = segs.map(s => s.km), ys = segs.map(s => s.hrNorm);
  const W = ws.reduce((a, b) => a + b, 0);
  const mx = xs.reduce((a, x, i) => a + x * ws[i], 0) / W, my = ys.reduce((a, y, i) => a + y * ws[i], 0) / W;
  const sxx = xs.reduce((a, x, i) => a + ws[i] * (x - mx) ** 2, 0);
  const slope = sxx > 0 ? xs.reduce((a, x, i) => a + ws[i] * (x - mx) * (ys[i] - my), 0) / sxx : 0;
  const wavg = (arr) => { const w = arr.reduce((a, s) => a + s.km, 0); return w ? arr.reduce((a, s) => a + s.hrNorm * s.km, 0) / w : null; };
  const cut = daysAgo(28);
  const recent = segs.filter(s => s.date >= cut), older = segs.filter(s => s.date < cut);
  const fresh = recent.filter(s => s.startKm < 15), tired = recent.filter(s => s.startKm >= 15);
  const decs = recent.filter(s => s.dec != null).map(s => s.dec);
  const nSessions = new Set(segs.map(s => s.date)).size;
  const span = xs[xs.length - 1] - xs[0];
  L.push(table ? `` : null, `📉 TENDENCIA RITMO OBJETIVO${table ? "" : ` (${segs.length} tramos, ${nDays} días)`}`);
  if (nSessions >= 3 && span >= 21) L.push(`   FC a ${target_pace}: ${slope <= 0 ? "▼" : "▲"} ${Math.abs(slope * 28).toFixed(1)} bpm cada 4 semanas ${slope < -0.5 / 28 ? "🟢 (mejorando)" : slope > 0.5 / 28 ? "🔴 (empeorando)" : "🟡 (estable)"}`);
  else L.push(`   ⚠️ Datos insuficientes para una tendencia fiable (${nSessions} sesiones en ${Math.round(span)} días)`);
  if (older.length && recent.length) L.push(`   Últimas 4 semanas: ${Math.round(wavg(recent))} bpm · antes: ${Math.round(wavg(older))} bpm`);
  if (fresh.length && tired.length) L.push(`   Fresco: ${Math.round(wavg(fresh))} bpm · con fatiga (km 15+): ${Math.round(wavg(tired))} bpm (${wavg(tired) >= wavg(fresh) ? "+" : ""}${Math.round(wavg(tired) - wavg(fresh))})`);
  if (decs.length) L.push(`   Desacoplamiento medio (tramos ≥20 min, 4 semanas): ${fmt1(mean(decs))}%`);
  L.push(`   Km a ritmo objetivo en 4 semanas: ${recent.reduce((a, s) => a + s.km, 0).toFixed(1)} km · tramo más largo: ${Math.max(...recent.map(s => s.km), 0).toFixed(1)} km`);
  if (table) L.push(``, `ℹ️ FC@objetivo = FC × velocidad objetivo / velocidad GAP. Contrastar siempre con calor y sueño del día.`);
  if (failNote) L.push(failNote);
  return L.filter(x => x != null);
}

// ─── Semáforo diario de disposición ──────────────────────────────────────────
function classifySession(e) {
  if (!e) return "rest";
  const name = e.name || "";
  if (String(e.category || "").toUpperCase().startsWith("RACE")) return "race";
  if (/(media marat[oó]n|\b10 ?k\b|carrera|\brace\b)/i.test(name) && !/tirada|rodaje|ritmo marat/i.test(name)) return "race";
  if (/^\W*(media )?marat[oó]n\b/i.test(name)) return "race";
  if (/weight|strength/i.test(e.type || "") || /fuerza|gym|gimnasio/i.test(name)) return "strength";
  if (!/run/i.test(e.type || "Run")) return "other";
  if (/tirada|larga|long/i.test(name) || (e.distance || 0) >= 20000 || (e.moving_time || 0) >= 6000) return "long";
  if (/fartlek|series|tempo|umbral|interval|cuestas|test|vo2|progresi/i.test(name)) return "quality";
  if (parseWorkoutText(e.description).some(s => !isRestStep(s) && s.fast != null && s.fast < 270)) return "quality";
  return "easy";
}
const SESSION_RANK = { race: 6, long: 5, quality: 4, easy: 3, strength: 2, other: 1, rest: 0 };
const SESSION_NAME = { race: "carrera", long: "tirada larga", quality: "calidad", easy: "rodaje", strength: "fuerza", other: "otra", rest: "descanso" };
const READINESS_ACTIONS = {
  race:     { green: "Competir según el plan",                          amber: "Salir en el rango lento del objetivo y decidir a mitad de carrera", red: "Rebajar a ritmo maratón o no competir — decide el entrenador" },
  long:     { green: "Tirada según el plan",                            amber: "Tirada completa en Z2 y bloque a ritmo maratón recortado ~20%",   red: "Posponer la tirada 24-48 h; hoy rodaje corto en Z1 o descanso" },
  quality:  { green: "Mantener la sesión tal cual",                     amber: "Calidad en el borde lento del rango y ~20% menos de trabajo; si el calentamiento va pesado, rodaje Z2", red: "Cambiar la calidad por rodaje Z1-Z2 de 40-50 min o descanso; mover la calidad 24-48 h" },
  easy:     { green: "Rodaje según el plan (Z1-Z2)",                    amber: "Rodaje en Z1-Z2 bajo, recortando ~20%",                            red: "Recortar a 30-40 min en Z1 o descansar" },
  strength: { green: "Fuerza según el plan",                            amber: "Fuerza con cargas −20% y sin llegar al fallo",                     red: "Solo movilidad y fortalecimiento de pie" },
  other:    { green: "Sesión según el plan",                            amber: "Sesión suave y más corta",                                         red: "Descanso" },
  rest:     { green: "Descanso previsto",                               amber: "Descanso: prioridad dormir ≥7h 30min",                             red: "Descanso total: prioridad dormir ≥7h 30min" },
};
const LEVEL = { green: "🟢 VERDE", amber: "🟠 ÁMBAR", red: "🔴 ROJO" };

// HRV estilo reloj, como Garmin: el marcador es la media de los
// últimos 7 días (hoy incluido) y la franja verde con la que se
// compara es el rango de referencia de las últimas 4 semanas. Manda
// el baseline del reloj (balancedLow–balancedUpper) si la lectura lo
// trae, porque ese baseline ya es su rango de 4 semanas, y la media
// semanal del reloj (weeklyAvg) manda sobre la calculada para que el
// punto sea exactamente el del reloj; si no hay lectura del reloj, el
// rango propio de los 28 días previos (media ± DE de Intervals),
// etiquetado como propio. La misma media, franja y estado en Hoy,
// gráfica y briefing del chat. Sin peticiones extra: sale del
// wellness y la lectura del reloj ya descargados.
function hrvBand({ d, wl, garmin }) {
  const todayHrv = wl.find(x => x.id === d)?.hrv ?? null;
  const last7 = wl.filter(x => x.id <= d && x.id > addDays(d, -7))
    .map(x => x.hrv).filter(v => v > 0);
  // Media de 7 días solo con al menos 4 registros: con menos, no se
  // disfraza una media de 2 días de media semanal.
  const weeklyAvg = garmin?.hrv?.find(x => x.fecha === d)?.media_semanal;
  const mean7 = weeklyAvg > 0 ? Math.round(weeklyAvg)
    : last7.length >= 4 ? Math.round(mean(last7)) : null;
  const g = garmin?.hrv?.find(x => x.fecha === d && x.baseline_low > 0 && x.baseline_high > x.baseline_low)
    || [...(garmin?.hrv || [])].reverse()
      .find(x => x.fecha <= d && x.baseline_low > 0 && x.baseline_high > x.baseline_low);
  let low = null, high = null, source = null, n28 = null;
  if (g) { low = Math.round(g.baseline_low); high = Math.round(g.baseline_high); source = "garmin"; }
  else {
    const hist = wl.filter(x => x.id < d && x.id >= addDays(d, -28))
      .map(x => x.hrv).filter(v => v > 0);
    const mu = mean(hist), sd = stdev(hist);
    if (hist.length >= 14 && mu != null && sd) {
      low = Math.round(mu - sd); high = Math.round(mu + sd);
      source = "propio28"; n28 = hist.length;
    }
  }
  if (low == null || high == null || high <= low) return null;
  const state = mean7 == null ? null
    : mean7 < low ? "debajo" : mean7 > high ? "encima" : "dentro";
  const diff = mean7 == null || state === "dentro" ? 0
    : state === "debajo" ? low - mean7 : mean7 - high;
  return { low, high, source, today: todayHrv, mean7, n7: last7.length, n28,
    state, diff,
    label: source === "garmin" ? "Banda 4 semanas" : "Banda propia 4 semanas" };
}
function assessReadiness({ d, wl, sessionType, yRpe, garmin }) {
  const w = wl.find(x => x.id === d) || {};
  // Ventana canónica: 30 días previos, igual en app, briefing y adaptación
  // aunque el llamante traiga más wellness cargado.
  const prev = wl.filter(x => x.id < d && x.id >= addDays(d, -30));
  const reasons = []; let score = 0;
  const weekend = [0, 6].includes(dayOfWeek(d));
  const hrvH = prev.map(x => x.hrv).filter(v => v > 0);
  const mu = mean(hrvH), sd = stdev(hrvH);
  if (!w.hrv) reasons.push("sin HRV de hoy (semáforo con datos parciales)");
  else if (mu != null && sd) {
    if (w.hrv < mu - 2 * sd) { score += 2; reasons.push(`HRV ${w.hrv} muy por debajo de su rango (${Math.round(mu - sd)}-${Math.round(mu + sd)})`); }
    else if (w.hrv < mu - sd) { score += weekend ? 0.5 : 1; reasons.push(`HRV ${w.hrv} bajo su rango (${Math.round(mu - sd)}-${Math.round(mu + sd)})${weekend ? " · fin de semana, patrón habitual" : ""}`); }
    const last7 = wl.filter(x => x.id <= d && x.id > addDays(d, -7)).map(x => x.hrv).filter(v => v > 0);
    const older = prev.filter(x => x.id <= addDays(d, -7)).map(x => x.hrv).filter(v => v > 0);
    if (last7.length >= 4 && older.length >= 7) {
      const m7 = mean(last7), mo = mean(older), so = stdev(older) || sd;
      if (m7 < mo - 0.5 * so) { score += 1; reasons.push(`HRV media 7 días ${Math.round(m7)} vs ${Math.round(mo)} antes — tendencia a la baja`); }
    }
  }
  const rmu = mean(prev.map(x => x.restingHR).filter(v => v > 0));
  if (w.restingHR && rmu) {
    const dv = w.restingHR - rmu;
    if (dv >= 8) { score += 2; reasons.push(`FC reposo ${w.restingHR} (+${Math.round(dv)} sobre su media)`); }
    else if (dv >= 5) { score += 1; reasons.push(`FC reposo ${w.restingHR} (+${Math.round(dv)} sobre su media)`); }
  }
  if (w.sleepSecs) {
    const s = w.sleepSecs;
    const p = s < 21600 ? 1.5 : s < 24300 ? 1 : s < 27000 ? 0.5 : 0;
    if (p) { score += p; reasons.push(`sueño ${fmtSleep(s)}`); }
  }
  const last3 = wl.filter(x => x.id <= d && x.id > addDays(d, -3)).map(x => x.sleepSecs).filter(v => v > 0);
  if (last3.length >= 3 && mean(last3) < 24300) { score += 0.5; reasons.push(`media de sueño 3 noches ${fmtSleep(mean(last3))}`); }
  const le = [...wl].reverse().find(x => x.ctl != null && x.id <= d && x.id >= addDays(d, -30));
  const tsb = le && le.atl != null ? le.ctl - le.atl : null;
  if (tsb != null && tsb < -25) { score += 2; reasons.push(`TSB ${fmt1(tsb)}`); }
  else if (tsb != null && tsb < -18) { score += 1; reasons.push(`TSB ${fmt1(tsb)}`); }
  if (yRpe >= 9 && ["quality", "long", "race"].includes(sessionType)) { score += 0.5; reasons.push(`RPE ${yRpe}/10 ayer`); }
  if (garmin) {
    const bb = garmin.body_battery?.find(x => x.fecha === d)?.despertado_pct;
    if (bb != null && bb < 25) { score += 1.5; reasons.push(`Body Battery al despertar ${bb}%`); }
    else if (bb != null && bb < 50) { score += 0.5; reasons.push(`Body Battery al despertar ${bb}%`); }
    const estres = garmin.diario?.find(x => x.fecha === addDays(d, -1));
    if (estres?.estres_medio >= 51) { score += 1; reasons.push(`estrés de ayer ${estres.estres_nivel} (${estres.estres_medio}/100)`); }
    else if (estres?.estres_medio >= 40) { score += 0.5; reasons.push(`estrés de ayer ${estres.estres_nivel} (${estres.estres_medio}/100)`); }
    const scoreSueno = garmin.sleep?.find(x => x.fecha === d)?.puntuacion;
    if (scoreSueno != null && scoreSueno < 60) { score += 1; reasons.push(`puntuación de sueño ${scoreSueno}/100`); }
    else if (scoreSueno != null && scoreSueno < 75) { score += 0.5; reasons.push(`puntuación de sueño ${scoreSueno}/100`); }
    const estadoHrv = garmin.hrv?.find(x => x.fecha === d)?.estado;
    if (estadoHrv && /UNBALANCED|LOW/i.test(estadoHrv)) { score += 0.5; reasons.push(`HRV Garmin ${estadoHrv.toLowerCase()}`); }
  }
  const level = score >= 3 ? "red" : score >= 1.5 ? "amber" : "green";
  return { level, score, reasons, action: (READINESS_ACTIONS[sessionType] || READINESS_ACTIONS.other)[level] };
}

// Sesión principal del día y RPE de ayer: misma elección en app y briefing.
function mainSessionOf(events, d) {
  const day = (e) => (e.start_date_local || e.date || "").slice(0, 10);
  return (events || [])
    .filter(e => day(e) === d && (!e.category || e.category === "WORKOUT" || String(e.category).startsWith("RACE")))
    .map(e => ({ e, t: classifySession(e) }))
    .sort((x, y) => SESSION_RANK[y.t] - SESSION_RANK[x.t])[0] || null;
}
const yesterdayRpeOf = (acts, d) => Math.max(0,
  ...(acts || []).filter(a => actDate(a) === addDays(d, -1))
    .map(a => firstDefined(a.icu_rpe, a.perceived_exertion) || 0));
// Frescura: misma palabra en app y briefing para el mismo TSB.
function freshnessLabel(tsb) {
  if (tsb == null || !Number.isFinite(tsb)) return null;
  if (tsb > 15) return "Muy fresco";
  if (tsb >= 5) return "Fresco";
  if (tsb >= -10) return "Neutro";
  if (tsb >= -25) return "Cargado";
  return "Muy cargado";
}
// Anillo «Preparación» sin Garmin: puntuación propia desde el semáforo,
// calculada en servidor para que app y entrenador digan el mismo número.
const preparationEstimate = (score) => Math.max(5, Math.round(100 - (score || 0) * 22));
// VO2máx estimado desde la predicción 5K (Daniels): misma fórmula en la
// tarjeta y en get_race_prediction cuando no hay VO2 de Garmin reciente.
function vo2From5k(secs) {
  if (!secs) return null;
  const v5 = 5000 / secs * 60; // m/min
  return +((-4.60 + 0.182258 * v5 + 0.000104 * v5 * v5) /
    (0.8 + 0.1894393 * Math.exp(-0.012778 * (secs / 60)) +
     0.2989558 * Math.exp(-0.1932605 * (secs / 60)))).toFixed(1);
}


// ─── Molestias, riesgo, durabilidad y consistencia (tanda 2, genérico) ──────
// Registro de molestias: línea estructurada y parseable en el comentario de
// wellness del día en intervals. Persiste entre chats sin base de datos
// propia. Formato: [pain] zone=<zona> intensity=<0-10> moment=<momento> note="..."
// Zonas genéricas sugeridas (se acepta texto libre acotado y normalizado):
const PAIN_ZONES = ["pie", "tobillo", "pantorrilla", "rodilla", "muslo", "cadera", "gluteo",
  "espalda_baja", "espalda_alta", "hombro", "brazo", "pecho", "abdomen", "cuello", "cabeza", "otro"];
const PAIN_MOMENTS = ["al_levantarse", "antes", "durante", "despues", "en_reposo", "noche", "otro"];
const normalizeZone = (z) => String(z || "").trim().toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s-]+/g, "_").replace(/[^a-z0-9_]/g, "").slice(0, 40);
// Zona canónica (v7.71.0): el mismo sitio escrito de varias formas
// («tibial», «tibial anterior», «tibial anterior izquierdo», «espinilla»)
// es UNA molestia con su histórico, no varias filas. El lado se conserva
// en el registro guardado; la clave de grupo lo ignora para resumir.
const PAIN_SIDE = /_(izquierdo|izquierda|derecho|derecha|izq|der)$/;
function canonicalZone(z) {
  let zone = normalizeZone(z);
  const side = zone.match(PAIN_SIDE)?.[0] || "";
  const base = side ? zone.slice(0, -side.length) : zone;
  const alias = {
    tibial: "tibial_anterior", espinilla: "tibial_anterior",
    tendon_aquiles: "aquiles", tendon_de_aquiles: "aquiles",
    fascitis_plantar: "fascia_plantar", planta_del_pie: "fascia_plantar",
    gemelo: "pantorrilla", gemelos: "pantorrilla",
    isquiotibial: "isquiotibiales", isquios: "isquiotibiales",
    cuadricep: "cuadriceps", gluteos: "gluteo",
    zona_lumbar: "espalda_baja", lumbar: "espalda_baja",
    soleos: "soleo", peroneos: "peroneo", aductores: "aductor",
    rotula: "tendon_rotuliano", cintilla: "cintilla_iliotibial",
    fascia: "fascia_plantar", trapecios: "trapecio", dorsales: "dorsal",
  }[base] || base;
  return alias + side;
}
const painGroupKey = (z) => canonicalZone(z).replace(PAIN_SIDE, "");
const sanitizeNote = (n) => String(n || "").replace(/[\r\n"[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
function painLine({ zone, intensity, moment, note }) {
  return `[pain] zone=${canonicalZone(zone)} intensity=${intensity}` +
    `${moment ? ` moment=${moment}` : ""}${note ? ` note="${sanitizeNote(note)}"` : ""}`;
}
// Cada registro lleva identidad estable para poder editarlo/borrarlo desde
// la app: fecha + ocurrencia entre las líneas [pain] de ese día, más los
// campos esperados para verificar que sigue siendo el mismo registro.
function parsePainRecords(wellnessEntries) {
  const out = [];
  for (const w of wellnessEntries || []) {
    const text = w.comments || w.notes || "";
    const re = /\[pain\]\s+zone=([a-z0-9_]+)\s+intensity=(\d+(?:\.\d+)?)(?:\s+moment=([a-z0-9_]+))?(?:\s+note="([^"]*)")?/g;
    let m, occurrence = 0;
    while ((m = re.exec(text))) {
      out.push({ id: `${w.id}#${occurrence}`, occurrence, date: w.id,
        zone: painGroupKey(m[1]), zone_raw: m[1], intensity: Number(m[2]),
        moment: m[3] || null, note: m[4] || null });
      occurrence++;
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.occurrence - b.occurrence);
}
// «Sin molestias» declarado tras una sesión (v7.82.0): tercer estado del
// formulario, distinto de «no registrar» (ausencia = no consta) y de una
// zona con nota. Se guarda como bit estructurado al principio de la línea
// [diario] de la actividad (y token en la línea [review] de wellness),
// nunca como línea [pain] ni zona ficticia ni [pain] a 0 por zona:
// como estado efectivo manda sobre registros anteriores de zonas
// conocidas hasta un registro posterior (ver effectivePainZones). Una sola lectura para app, herramientas
// y chat.
const NO_PAIN_DIARY_BIT = "molestias: sin molestias";
function diaryLinesOf(a) {
  return String(a?.description || "").split(/\r?\n/).map(l => l.trim())
    .filter(l => l.startsWith("[diario]"))
    .map(l => l.replace(/^\[diario\]\s*/, ""));
}
function painStatusOfActivity(a) {
  return diaryLinesOf(a).some(l => l.split(" · ").map(x => x.trim())
    .includes(NO_PAIN_DIARY_BIT)) ? "sin_molestias" : null;
}
function stripNoPainBit(text) {
  return String(text || "").split(" · ").map(x => x.trim())
    .filter(x => x && x !== NO_PAIN_DIARY_BIT).join(" · ");
}
function noPainReports(acts, ref, days = 28) {
  return (acts || [])
    .filter(a => {
      const d = actDate(a);
      return d && d > addDays(ref, -days) && d <= ref
        && painStatusOfActivity(a) === "sin_molestias";
    })
    .map(a => ({ date: actDate(a), activity_id: a.id ?? null,
      activity: a.name || a.type || "Actividad", source: "formulario" }))
    .sort((x, y) => y.date.localeCompare(x.date)
      || String(y.activity_id).localeCompare(String(x.activity_id)));
}
// Estado efectivo por zona (v7.82.0, ajuste): si el último «sin
// molestias» es posterior al último registro de una zona, esa zona queda
// efectivamente sin molestia desde ese reporte — manda sobre registros
// anteriores (p. ej. tibial 1/10 y luego «sin molestias»: no se sigue
// preguntando por el tibial) sin escribir [pain] a 0 por zona ni borrar
// el histórico (last/max/records quedan reales). Un registro de zona
// posterior al «sin molestias» vuelve a mandar. Mismo día solo supera si
// el registro fue al levantarse/antes/durante (el «sin molestias» es
// tras la sesión); un registro despues/en reposo/noche del mismo día
// puede ser posterior y manda él.
function effectivePainZones(zones, reports) {
  const latest = (reports || [])[0] || null;
  return (zones || []).map(z => {
    const sup = latest && (latest.date > z.last.date
      || (latest.date === z.last.date
        && ["al_levantarse", "antes", "durante"].includes(z.last.moment)))
      ? latest : null;
    return { ...z,
      effective_intensity: sup ? 0 : z.last.intensity,
      superseded_by_no_pain: sup
        ? { date: sup.date, activity: sup.activity,
            activity_id: sup.activity_id ?? null }
        : null,
      trend: sup
        ? (z.records.some(r => r.intensity > 0) ? "mejora" : "estable")
        : z.trend };
  });
}
// Fusiona o retira el bit en la descripción sin crear una segunda línea
// [diario] que rompa la precarga: al ponerlo va al principio de la última
// línea [diario] existente (o crea una si no hay); al retirarlo sale de
// todas, y una línea que solo llevaba el bit desaparece.
function mergeNoPainBit(description, on) {
  const lines = String(description || "").split(/\r?\n/);
  if (on) {
    if (painStatusOfActivity({ description })) return String(description || "");
    let idx = -1;
    lines.forEach((l, i) => { if (l.trim().startsWith("[diario]")) idx = i; });
    if (idx >= 0) {
      const rest = lines[idx].trim().replace(/^\[diario\]\s*/, "");
      lines[idx] = `[diario] ${NO_PAIN_DIARY_BIT}${rest ? ` · ${rest}` : ""}`;
    } else if (lines.length === 1 && !lines[0].trim()) {
      lines[0] = `[diario] ${NO_PAIN_DIARY_BIT}`;
    } else lines.push(`[diario] ${NO_PAIN_DIARY_BIT}`);
    return lines.join("\n");
  }
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("[diario]")) {
      const rest = stripNoPainBit(t.replace(/^\[diario\]\s*/, ""));
      if (rest) out.push(`[diario] ${rest}`);
    } else out.push(line);
  }
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join("\n");
}
// Notas de entrenos recientes que hablan de molestias/lesiones: descripción
// y diario post-entreno ([diario]) de las actividades ya leídas, sin
// peticiones extra. El entrenador las cruza con el registro [pain].
const PAIN_NOTE_RE = /(molest|dolor|duele|pinch|sobrecarg|lesion|tibial|espinilla|rodilla|tobillo|aquiles|fascitis|fascia plantar|gemelo|pantorrilla|isquio|cuadriceps|gluteo|cadera|espalda|hombro|talon|planta del pie)/i;
function activityPainNotes(acts, ref, days = 28) {
  const out = [], seen = new Set();
  for (const a of [...(acts || [])].sort((x, y) => actDate(y).localeCompare(actDate(x)))) {
    const date = actDate(a);
    if (!date || date <= addDays(ref, -days) || date > ref) continue;
    for (const rawLine of String(a.description || "").split(/\r?\n/)) {
      const raw = rawLine.trim().replace(/^📝\s*/, "");
      // El bit «sin molestias» no es una mención de dolor: fuera antes
      // del regex; si el resto de la línea habla de una molestia, entra
      // ya limpio y sin duplicar el reporte (que va aparte).
      const line = raw.startsWith("[diario]")
        ? `[diario] ${stripNoPainBit(raw.replace(/^\[diario\]\s*/, ""))}`.trim()
        : raw;
      if (!line || line === "[diario]"
          || !PAIN_NOTE_RE.test(line.normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) continue;
      const text = line.replace(/^\[diario\]\s*/, "").slice(0, 200);
      const key = `${date}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ date, activity_id: a.id ?? null, activity: a.name || a.type || "Actividad",
        source: line.startsWith("[diario]") ? "diario" : "nota", text });
      if (out.length >= 8) return out;
    }
  }
  return out;
}
// Resumen por zona: evolución y tendencia (últimos 7 días vs anteriores)
function painByZone(records, ref) {
  const byZone = {};
  records.forEach(r => { (byZone[r.zone] = byZone[r.zone] || []).push(r); });
  return Object.entries(byZone).map(([zone, rs]) => {
    const recent = rs.filter(r => r.date > addDays(ref, -7));
    const older = rs.filter(r => r.date <= addDays(ref, -7));
    const meanRecent = recent.length ? mean(recent.map(r => r.intensity)) : null;
    const meanOlder = older.length ? mean(older.map(r => r.intensity)) : null;
    const last = rs[rs.length - 1];
    let trend = "sin datos suficientes";
    if (meanRecent != null && meanOlder != null)
      trend = meanRecent - meanOlder >= 1 ? "empeora" : meanOlder - meanRecent >= 1 ? "mejora" : "estable";
    else if (rs.length >= 2)
      trend = last.intensity - rs[0].intensity >= 2 ? "empeora" : rs[0].intensity - last.intensity >= 2 ? "mejora" : "estable";
    // Con el último registro a 0/10 la molestia no «va a peor» aunque la
    // media reciente supere a la anterior (v7.79.0): mejora si hubo valores
    // positivos antes, estable si siempre fue 0.
    if (last.intensity === 0)
      trend = rs.some(r => r.intensity > 0) ? "mejora" : "estable";
    return { zone, count: rs.length, first: rs[0], last, max: Math.max(...rs.map(r => r.intensity)),
             meanRecent, meanOlder, trend, daysSinceLast: daysBetween(last.date, ref),
             aliases: [...new Set(rs.map(r => r.zone_raw).filter(z => z && z !== zone))],
             records: rs };
  }).sort((a, b) => b.max - a.max);
}

// Peso de impacto mecánico por familia deportiva (v7.79.0): la carga de
// impacto pondera cuánto castiga cada deporte el aparato locomotor, para
// que una semana de bici/natación no parezca un salto de riesgo como una
// de running con la misma carga total. Genérico, sin datos del atleta.
const IMPACT_WEIGHTS = { run: 1.0, walk: 0.6, strength: 0.45, ride: 0.3, swim: 0.2 };
const impactLoadOf = (a) => loadOf(a) * (IMPACT_WEIGHTS[sportFamily(a.type)] ?? 0.5);

// Monotonía y strain de Foster sobre la carga diaria de una ventana de 7 días.
// loadFn permite calcular lo mismo sobre la carga de impacto.
function fosterMetrics(acts, endDate, loadFn = loadOf) {
  const daily = [];
  for (let k = 6; k >= 0; k--) {
    const ds = addDays(endDate, -k);
    daily.push(acts.filter(a => actDate(a) === ds).reduce((s, a) => s + loadFn(a), 0));
  }
  const total = daily.reduce((a, b) => a + b, 0);
  const mu = mean(daily);
  const sd = Math.sqrt(mean(daily.map(x => (x - mu) ** 2))); // SD poblacional
  const monotony = sd > 0 ? mu / sd : null;
  return { daily, total, monotony, strain: monotony != null ? total * monotony : null };
}

// Estadísticas de un tramo de streams [i0..i1] para análisis de durabilidad
function streamSegmentStats(st, gv, i0, i1) {
  const tOf = (i) => st.time.length ? st.time[i] : i;
  const secs = tOf(i1) - tOf(i0);
  const distM = st.dist.length ? (st.dist[i1] || 0) - (st.dist[i0] || 0) : null;
  const pick = (arr, min) => { const v = []; for (let i = i0; i <= i1; i++) if (arr[i] > min) v.push(arr[i]); return v.length ? mean(v) : null; };
  const hr = pick(st.hr, 60), cad = pick(st.cad, 30);
  const gapV = gv ? pick(gv, 0.5) : null;
  return {
    secs, km: distM != null ? distM / 1000 : null,
    pace: distM > 0 && secs > 0 ? secs / (distM / 1000) : null,
    gap: gapV ? 1000 / gapV : null, hr, cad,
    ef: hr && distM > 0 && secs > 0 ? (distM / secs) / hr : null,
  };
}
// Durabilidad de una actividad: tercios por tiempo + desacoplamiento + caída de cadencia
async function durabilityOf(a) {
  const st = await fetchStreams(a.id);
  const n = Math.min(st.vel.length || Infinity, st.dist.length || Infinity, st.time.length || Infinity);
  if (!isFinite(n) || n < 900) return null;
  const gv = gapVelocity(st.vel, st.dist, st.alt);
  const thirds = [0, 1, 2].map(k => streamSegmentStats(st, gv,
    Math.floor(n * k / 3), Math.min(n - 1, Math.floor(n * (k + 1) / 3))));
  const dec = computeDecoupling({ ...st, vel: gv });
  const cadDrop = thirds[0].cad && thirds[2].cad ? (thirds[0].cad - thirds[2].cad) / thirds[0].cad * 100 : null;
  const hrDrift = thirds[0].hr && thirds[2].hr ? thirds[2].hr - thirds[0].hr : null;
  const paceDrift = thirds[0].pace && thirds[2].pace ? thirds[2].pace - thirds[0].pace : null;
  return { a, st, gv, thirds, decoupling: dec ? dec.decoupling : null, cadDrop, hrDrift, paceDrift };
}

// ─── MCP Server factory ───────────────────────────────────────────────────────
// Conteo dinámico de herramientas registradas: se actualiza al registrar cada
// una, para que el log de arranque y /health nunca se desincronicen de tools/list.
let toolCount = 0;
// Registro de herramientas para reutilizarlas fuera del MCP (chat de la app):
// mismas funciones, misma lógica, sin duplicar. Se rellena al crear el servidor.
const TOOL_REGISTRY = new Map();

// Garmin Personal API (opcional): solo datos que no llegan a intervals.
// Body Battery: la serie intradía de Garmin es [epoch_ms, nivel] (en algunos
// endpoints [epoch_ms, estado, nivel, versión]). Se normaliza a {ts, pct}.
// Un 0 nunca es un nivel real (Garmin no baja de 5): a primera hora, antes
// de calcular el día, la serie puede traer 0 como placeholder (p. ej. la
// muestra de medianoche o una final a cero tras el sueño ya sincronizado) y
// tomarlo como «ahora» pintaba 0% tras dormir toda la noche. Se descartan
// los 0, los >100 y las muestras futuras: «ahora» es la última muestra
// válida y, si no hay ninguna, no hay dato (null), nunca 0%.
function parseBodyBatterySeries(values) {
  if (!Array.isArray(values)) return [];
  const maxTs = Date.now() + 10 * 60e3;
  return values.map(v => {
    if (!Array.isArray(v)) return null;
    const pct = typeof v[1] === "string" ? v[2] : v[1];
    const ts = Number(v[0]);
    const n = Number(pct);
    return Number.isFinite(ts) && ts <= maxTs && Number.isFinite(n) && n > 0 && n <= 100
      ? { ts, pct: n } : null;
  }).filter(Boolean).sort((a, b) => a.ts - b.ts);
}
// Valor al despertar: primera muestra tras el fin del sueño (máx. 2 h después);
// si no hay, la última de la hora previa. Sin hora de despertar fiable -> null
// (nunca se etiqueta el valor actual como "al despertar").
function bodyBatteryAtWake(series, wakeTs) {
  if (!series?.length || !Number.isFinite(wakeTs)) return null;
  const after = series.find(x => x.ts >= wakeTs && x.ts <= wakeTs + 2 * 3600e3);
  if (after) return after.pct;
  const before = [...series].reverse().find(x => x.ts < wakeTs && x.ts >= wakeTs - 3600e3);
  return before ? before.pct : null;
}
const garminTs = (v) => {
  if (v == null) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(String(v).replace(" ", "T"));
  return Number.isFinite(t) ? t : null;
};
const garminCache = new Map(); // "days:to" -> {at, data, promise, refreshErrorAt}
const garminDataAt = new WeakMap(); // datos Garmin -> hora de su lectura buena
async function fetchGarminSummary(days, to) {
  const ckey = `${days}:${to}`;
  const hit = garminCache.get(ckey);
  if (hit?.data !== undefined) {
    if (Date.now() - hit.at > 5 * 60 * 1000 && !hit.promise) {
      hit.promise = fetchGarminSummaryRaw(days, to)
        .then(data => { const at = Date.now();
          if (data) garminDataAt.set(data, at);
          garminCache.set(ckey, { at, data, promise: null, refreshErrorAt: null }); return data; })
        .catch(() => { hit.promise = null; hit.refreshErrorAt = Date.now(); });
    }
    return hit.data;
  }
  if (hit?.promise) return hit.promise;
  const promise = fetchGarminSummaryRaw(days, to)
    .then(data => { const at = Date.now();
      if (data) garminDataAt.set(data, at);
      garminCache.set(ckey, { at, data, promise: null, refreshErrorAt: null }); return data; })
    .catch(err => { garminCache.delete(ckey); throw err; });
  garminCache.set(ckey, { at: 0, data: undefined, promise });
  return promise;
}
async function fetchGarminSummaryRaw(days, to) {
  const key = process.env.GARMIN_API_KEY;
  if (!key) return null;
  const base = process.env.GARMIN_API_BASE || "https://personal.connectapi.garmin.com";
  const tokRes = await fetch(`${base}/personalapitoken-service/personal-api/personal-api-key/token`,
    { method: "POST", headers: { Authorization: `ApiKey ${key}` }, signal: AbortSignal.timeout(6000) });
  if (!tokRes.ok) throw new Error(`Garmin token ${tokRes.status}`);
  const tokText = (await tokRes.text()).trim();
  let token = tokText; try { token = JSON.parse(tokText).access_token || tokText; } catch (_) {}
  const from = addDays(to, -(days - 1));
  const get = async (path) => {
    const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) });
    return r.ok ? r.json().catch(() => ({})) : { error: `${r.status}` };
  };
  const [sleep, battery, daily, hrv] = await Promise.all([
    get(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from}&endDate=${to}`),
    get(`/wellness-service/wellness/bodyBattery/reports/daily?startDate=${from}&endDate=${to}`),
    get(`/usersummary-service/v2/dailysummaries?startDate=${from}&endDate=${to}`),
    get(`/hrv-service/hrv/daily/${from}/${to}`),
  ]);
  if ([sleep, battery, daily, hrv].some(v => v && !v.error)) lastFetchAt.garmin = Date.now();
  const arr = (v) => Array.isArray(v) ? v : (v?.dailySleepDTOs || v?.sleepSummaries || v?.hrvSummaries || v?.data || []);
  const hm = (sec) => { if (sec == null) return null; const t = Math.round(sec / 60);
    return `${Math.floor(t / 60)}h${String(t % 60).padStart(2, "0")}`; };
  const out = {
    sleep: arr(sleep).map(x => { const d = x.dailySleepDTO || x; return {
      fecha: d.calendarDate, sueno: hm(d.sleepTimeSeconds), siesta: hm(d.napTimeSeconds),
      profundo: hm(d.deepSleepSeconds), ligero: hm(d.lightSleepSeconds), rem: hm(d.remSleepSeconds),
      despierto: hm(d.awakeSleepSeconds), despertares: d.awakeCount ?? null,
      puntuacion: d.sleepScores?.overall?.value ?? x.sleepScores?.overall?.value ?? null,
      respiracion_media: d.averageRespirationValue ?? null, estres_sueno: d.avgSleepStress ?? null,
      necesidad_sueno: d.sleepNeed?.actual ?? x.sleepNeed?.actual ?? null,
      fin_sueno_ts: garminTs(d.sleepEndTimestampGMT ?? d.sleepEndTimestampLocal ?? x.sleepEndTimestampGMT ?? x.sleepEndTimestampLocal) }; }),
    body_battery: arr(battery).map(x => {
      const serie = parseBodyBatterySeries(x.bodyBatteryValuesArray);
      return { fecha: x.date || x.calendarDate, cargado: x.charged ?? null,
        drenado: x.drained ?? null, valores: serie.length ? serie.map(v => v.pct) : null,
        actual_pct: serie.length ? serie[serie.length - 1].pct : null,
        actual_ts: serie.length ? new Date(serie[serie.length - 1].ts).toISOString() : null,
        feedback: x.bodyBatteryDynamicFeedbackEvent?.feedbackShortType ?? null, _serie: serie };
    }),
    diario: arr(daily).map(x => ({ fecha: x.calendarDate, pasos: x.steps?.value ?? x.steps ?? null,
      pisos: x.floorsAscended ?? null,
      minutos_intensidad: x.intensityMinutes ? { moderados: x.intensityMinutes.moderateValue ?? x.intensityMinutes.moderate ?? null, vigorosos: x.intensityMinutes.vigorousValue ?? x.intensityMinutes.vigorous ?? null } : null,
      estres_medio: x.stress?.avgLevel ?? null, estres_max: x.stress?.maxLevel ?? null,
      estres_nivel: x.stress?.avgLevel == null ? null : x.stress.avgLevel < 26 ? "bajo" : x.stress.avgLevel < 51 ? "medio" : x.stress.avgLevel < 76 ? "alto" : "muy alto",
      respiracion: x.respiration?.avgValue ?? x.respiration?.average ?? null,
      vo2max: x.vo2Max?.value ?? x.vo2Max ?? x.vo2max?.value ?? x.vo2max
        ?? x.vo2MaxRunning?.value ?? x.vo2MaxRunning ?? x.vo2MaxCycling?.value ?? null })),
    hrv: arr(hrv).map(x => ({ fecha: x.calendarDate, media_semanal: x.weeklyAvg ?? null,
      anoche: x.lastNightAvg ?? null, pico_5min: x.lastNight5MinHigh ?? null,
      estado: x.status ?? null, baseline: x.baseline ? `${x.baseline.balancedLow}-${x.baseline.balancedUpper}` : null,
      baseline_low: x.baseline?.balancedLow ?? null, baseline_high: x.baseline?.balancedUpper ?? null })),
  };
  // Body Battery al despertar: cruza fin del sueño con la serie intradía del
  // mismo día (y del anterior por si el despertar cae antes de medianoche local).
  for (const bbDay of out.body_battery) {
    const sleepDay = out.sleep.find(x => x.fecha === bbDay.fecha);
    const wakeTs = sleepDay?.fin_sueno_ts ?? null;
    let wake = bodyBatteryAtWake(bbDay._serie, wakeTs);
    if (wake == null && wakeTs != null) {
      const prevDay = out.body_battery.find(x => x.fecha === addDays(bbDay.fecha, -1));
      wake = bodyBatteryAtWake(prevDay?._serie, wakeTs);
    }
    bbDay.despertado_pct = wake;
    delete bbDay._serie;
  }
  for (const sl of out.sleep) delete sl.fin_sueno_ts;
  return out;
}

function createServer() {
  const srv = new McpServer({ name: "intervals-mcp", version: VERSION });
  const toolNames = new Set();
  const registerTool = srv.tool.bind(srv);
  srv.tool = (name, description, schema, handler) => {
    toolNames.add(name);
    toolCount = toolNames.size;
    TOOL_REGISTRY.set(name, { name, description, schema, handler });
    // Errores distinguibles por clientes MCP, no solo por el texto ❌.
    return registerTool(name, description, schema, async (args) => {
      const r = await handler(args);
      const text = (r?.content || []).map(c => c.text || "").join("\n");
      return text.startsWith("❌") ? { ...r, isError: true } : r;
    });
  };

  srv.tool("get_daily_briefing",
    "ONE-CALL morning report with a readiness traffic light (green/amber/red + concrete action for today's planned session, from HRV vs range, 7-day HRV trend, resting HR, sleep, TSB and yesterday's RPE), plus today's HRV vs 30-day baseline (mean ± SD), resting HR, sleep (Xh XXmin), CTL/ATL/TSB, ramp rate, today's and tomorrow's planned workouts, last activity, week-to-date km, and automatic alerts. Use this instead of calling wellness+fitness+events+activities separately.",
    { date: dateStr.optional().describe("Fecha YYYY-MM-DD (default: hoy, hora local del atleta)") },
    async ({ date }) => {
      try {
        const d = date || today();
        const wParams = new URLSearchParams({ oldest: addDays(d, -30), newest: d });
        const [wData, evData, actData] = await Promise.all([
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${wParams}`),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: d, newest: addDays(d, 1) })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/activities?${new URLSearchParams({ oldest: [addDays(d, -14), mondayOf(d)].sort()[0], newest: d })}`),
        ]);
        const wl   = toArray(wData, "wellness").sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const w    = wl.find(x => x.id === d) || {};
        const prev = wl.filter(x => x.id < d);
        const hrvHist = prev.map(x => x.hrv).filter(v => v > 0);
        const rhrHist = prev.map(x => x.restingHR).filter(v => v > 0);
        const hrvMu = mean(hrvHist), hrvSd = stdev(hrvHist);
        const rhrMu = mean(rhrHist);

        const loadEntry = [...wl].reverse().find(x => x.ctl != null && x.id >= addDays(d, -30)) || {};
        const tsb = loadEntry.ctl != null && loadEntry.atl != null ? loadEntry.ctl - loadEntry.atl : null;

        const alerts = [];
        const events = toArray(evData, "events");
        const acts = toArray(actData, "activities").sort((a, b) => String(b.start_date_local).localeCompare(String(a.start_date_local)));
        const evToday = events.filter(e => (e.start_date_local || "").startsWith(d));
        const evTom   = events.filter(e => (e.start_date_local || "").startsWith(addDays(d, 1)));
        const main = mainSessionOf(events, d);
        const sessionType = main ? main.t : "rest";
        const yRpe = yesterdayRpeOf(acts, d);
        let garmin = null;
        garmin = await withDeadline(fetchGarminSummary(2, d), 3500, null);
        const rd = assessReadiness({ d, wl, sessionType, yRpe, garmin });
        const L = [`☀️ INFORME — ${d}`, ``,
          `🚦 SEMÁFORO: ${LEVEL[rd.level]} (${rd.score.toFixed(1)} pts) — ${rd.action}`,
          `   Sesión: ${SESSION_NAME[sessionType]}${main ? ` (${main.e.name})` : ""}`,
          `   ${rd.reasons.length ? `Motivos: ${rd.reasons.join(" · ")}` : "Todo dentro de rango"}`,
          ``, `💓 RECUPERACIÓN`];
        const band = hrvBand({ d, wl, garmin });
        if (w.hrv) L.push(`   HRV hoy: ${w.hrv} ms`);
        else L.push(`   HRV hoy: sin dato todavía (¿reloj sincronizado?)`);
        if (band?.mean7 != null) {
          const status = band.state === "debajo" ? ` 🟠 ${band.diff} ms por debajo de la banda de 4 semanas`
            : band.state === "encima" ? ` 🟢 ${band.diff} ms por encima de la banda de 4 semanas`
            : " 🟢 dentro de la banda de 4 semanas";
          L.push(`   HRV media 7 días: ${band.mean7} ms${status}`);
          if (band.state === "debajo") alerts.push(`HRV media 7 días ${band.mean7} ms por debajo de la banda de 4 semanas (${band.low}–${band.high} ms)`);
        }
        if (band) L.push(`   Banda HRV 4 semanas: ${band.low}–${band.high} ms${band.source === "propio28" ? ` (banda propia 4 semanas, media ± DE de 28 días, n=${band.n28})` : ""}`);
        else if (hrvMu != null) L.push(`   Baseline 30d: ${Math.round(hrvMu)} ± ${Math.round(hrvSd || 0)} (n=${hrvHist.length})`);
        if (w.restingHR) {
          L.push(`   FC reposo: ${w.restingHR} bpm${rhrMu ? ` (media 30d ${Math.round(rhrMu)})` : ""}`);
          if (rhrMu && w.restingHR >= rhrMu + 5) alerts.push(`FC reposo ${w.restingHR} bpm, +${Math.round(w.restingHR - rhrMu)} sobre su media`);
        }
        const garminSleepScore = garmin?.sleep?.find(x => x.fecha === d)?.puntuacion ?? null;
        if (w.sleepSecs) {
          L.push(`   Sueño: ${fmtSleep(w.sleepSecs)}${garminSleepScore != null ? ` · puntuación ${garminSleepScore}/100` : ""}`);
          if (w.sleepSecs < 27000) alerts.push(`Sueño ${fmtSleep(w.sleepSecs)} (< 7h 30min)`);
        }
        const nights = prev.slice(-6).concat(w.sleepSecs ? [w] : []).filter(x => x.sleepSecs);
        if (nights.length >= 3) {
          const ok = nights.filter(x => x.sleepSecs >= 27000).length;
          L.push(`   Noches ≥7h 30min (últimos 7 días): ${ok}/${nights.length}`);
        }
        ["fatigue","soreness","mood","motivation"].forEach(k => { if (w[k] != null) L.push(`   ${k}: ${w[k]}`); });
        // Molestias (7 días) con estado efectivo: un «sin molestias»
        // posterior al último registro de una zona la deja sin molestia
        // vigente (sin alerta como si siguiera activa); un registro
        // posterior al «sin molestias» vuelve a mandar. De las
        // actividades ya cargadas, sin peticiones extra; sin reporte no
        // se afirma nada («no registrar» ≠ sin molestias).
        const painRecent = parsePainRecords(wl.filter(x => x.id > addDays(d, -7) && x.id <= d));
        const noPainRecent = noPainReports(acts, d, 28);
        if (painRecent.length) {
          const pz = effectivePainZones(painByZone(painRecent, d), noPainRecent);
          L.push(`   🩹 Molestias (7 días): ${pz.map(z => z.superseded_by_no_pain
            ? `${z.zone} sin molestias desde el ${z.superseded_by_no_pain.date} (último registro ${z.last.intensity}/10 el ${z.last.date}, superado)`
            : `${z.zone} máx ${z.max}/10, último ${z.last.intensity}/10 el ${z.last.date}`).join(" · ")}`);
          pz.filter(z => !z.superseded_by_no_pain && z.max >= 5)
            .forEach(z => alerts.push(`Molestia en ${z.zone} con intensidad ${z.max}/10 esta semana`));
        } else if (noPainRecent.length && noPainRecent[0].date > addDays(d, -7)) {
          L.push(`   🩹 Sin molestias declarado tras entreno: ${noPainRecent[0].date} · ${noPainRecent[0].activity} (estado vigente; manda sobre registros anteriores de zonas conocidas)`);
        }
        const vo2Hist = wl.filter(x => x.vo2max > 0);
        if (vo2Hist.length) {
          const vNow = vo2Hist[vo2Hist.length - 1], vOld = vo2Hist[0];
          const diff = vNow.vo2max - vOld.vo2max;
          L.push(`   VO2max (Garmin): ${vNow.vo2max}${vNow.id !== d ? ` (dato del ${vNow.id})` : ""}${vo2Hist.length > 1 && vOld.id !== vNow.id ? ` · ${diff > 0 ? "+" : ""}${diff} desde ${vOld.id}` : ""}`);
        }

        try {
          const g = garmin;
          if (g) {
            const hoy = g.sleep.find(x => x.fecha === d) || g.sleep[g.sleep.length - 1];
            const ayer = g.diario.find(x => x.fecha === addDays(d, -1));
            const bbAyer = g.body_battery.find(x => x.fecha === addDays(d, -1));
            const hrvHoy = g.hrv.find(x => x.fecha === d) || g.hrv[g.hrv.length - 1];
            L.push(``, `⌚ GARMIN (no llega a intervals)`);
            if (hoy) L.push(`   Fases: profundo ${hoy.profundo} · REM ${hoy.rem} · despertares ${hoy.despertares ?? "—"}${w.sleepSecs ? "" : ` · sueño Garmin ${hoy.sueno} · puntuación ${hoy.puntuacion ?? "—"}`}`);
            const siestaAyer = g.sleep.find(x => x.fecha === addDays(d, -1))?.siesta;
            if (siestaAyer && siestaAyer !== "0h00") L.push(`   Siesta ayer: ${siestaAyer}`);
            const bbHoy = g.body_battery.find(x => x.fecha === d);
            if (bbHoy?.despertado_pct != null) L.push(`   🔋 Body Battery al despertar: ${bbHoy.despertado_pct}%`);
            if (bbHoy?.actual_pct != null) {
              const muestraVieja = bbHoy.actual_ts && Date.now() - Date.parse(bbHoy.actual_ts) > 45 * 60e3;
              L.push(`   🔋 Body Battery ahora: ${bbHoy.actual_pct}%${muestraVieja ? ` (última muestra ${localTimeText(bbHoy.actual_ts)})` : ""}`);
            } else if (bbHoy) L.push(`   🔋 Body Battery ahora: sin dato aún (Garmin aún no lo ha calculado hoy; nunca digas 0%)`);
            if (bbHoy?.actual_pct == null && garminSleepScore == null)
              L.push(`   Preparación estimada (app, sin Garmin): ${preparationEstimate(rd.score)}`);
            if (bbAyer) L.push(`   Body Battery ayer: cargado +${bbAyer.cargado} · drenado -${bbAyer.drenado}`);
            if (ayer?.estres_medio != null) { L.push(`   Estrés ayer: nivel ${ayer.estres_nivel} (${ayer.estres_medio}/100, máx ${ayer.estres_max ?? "—"}) · pasos ${ayer.pasos ?? "—"}`);
              if (ayer.estres_medio >= 40) alerts.push(`Estrés medio ayer alto (${ayer.estres_medio})`); }
            if (hrvHoy?.estado) L.push(`   HRV reloj: anoche ${hrvHoy.anoche} · media 7 días ${hrvHoy.media_semanal ?? "—"} · estado ${hrvHoy.estado} · banda 4 semanas ${hrvHoy.baseline}`);
          }
        } catch (_) { /* Garmin opcional: el briefing sigue sin él */ }
        if (!garmin) L.push(`   Preparación estimada (app, sin Garmin): ${preparationEstimate(rd.score)}`);
        L.push(``, `📊 CARGA`);
        if (loadEntry.ctl != null) {
          L.push(`   CTL ${fmt1(loadEntry.ctl)} · ATL ${fmt1(loadEntry.atl)} · TSB ${fmt1(tsb)} · frescura: ${freshnessLabel(tsb)}`);
          if (loadEntry.rampRate != null) L.push(`   Ramp rate: ${Number(loadEntry.rampRate).toFixed(2)}/semana`);
          if (tsb != null && tsb < -25) alerts.push(`TSB ${fmt1(tsb)} (< -25)`);
          if (loadEntry.rampRate != null && loadEntry.rampRate > 7) alerts.push(`Ramp rate ${Number(loadEntry.rampRate).toFixed(1)} (> 7/semana)`);
        } else L.push(`   Sin datos de carga`);

        const todayStatus = new Map(adherenceOutcomes(evToday, acts, d)
          .map(o => [String(o.event_id), o]));
        const evLine = (e) => `   • ${e.name || "Evento"} (${e.type || e.category || "?"})${e.moving_time ? ` · ${fmtDuration(e.moving_time)}` : ""}${e.distance ? ` · ${(e.distance/1000).toFixed(1)} km` : ""} [ID:${e.id}]${todayStatus.has(String(e.id)) ? ` · ${eventStatusText(todayStatus.get(String(e.id)), d)}` : ""}${e.description ? `\n${e.description.split("\n").map(x => `     ${x}`).join("\n")}` : ""}`;
        L.push(``, `📅 HOY`);
        L.push(evToday.length ? evToday.map(evLine).join("\n") : `   Sin entrenamiento planificado`);
        L.push(`📅 MAÑANA`);
        L.push(evTom.length ? evTom.map(e => `   • ${e.name || "Evento"} (${e.type || e.category || "?"})`).join("\n") : `   Sin entrenamiento planificado`);

        const last = acts.find(a => (a.start_date_local || "") < `${d}T23:59:59`);
        if (last) {
          const dec = firstDefined(last.decoupling, last.icu_decoupling);
          const rpe = firstDefined(last.icu_rpe, last.perceived_exertion);
          const lastDate = (last.start_date_local||"").split("T")[0];
          const gap = Math.round((new Date(`${d}T12:00:00Z`) - new Date(`${lastDate}T12:00:00Z`)) / 86400000);
          L.push(``, `🏃 ÚLTIMA ACTIVIDAD — ${lastDate}${gap >= 3 ? ` (hace ${gap} días — ¿falta sincronizar?)` : ""} [ID:${last.id}]`);
          L.push(`   ${last.name || last.type}: ${last.distance ? (last.distance/1000).toFixed(2) + " km · " : ""}${fmtDuration(last.moving_time)}${avgSpeedOf(last) ? " · " + fmtPace(avgSpeedOf(last), last.type) : ""}${last.average_heartrate ? " · " + fmt0(last.average_heartrate) + " bpm" : ""}`);
          const extra = [
            firstDefined(last.icu_training_load, last.tss) != null ? `carga ${fmt0(firstDefined(last.icu_training_load, last.tss))}` : null,
            dec != null ? `desacoplamiento ${fmt1(dec)}%` : null,
            rpe != null ? `RPE ${rpe}/10` : `⚠️ sin RPE registrado`,
          ].filter(Boolean);
          L.push(`   ${extra.join(" · ")}`);
        }

        const monday = mondayOf(d);
        const weekTotals = weeklyTotals(acts, d, 1)[0];
        L.push(``, `📆 SEMANA (desde ${monday}): ${weekTotals.km.toFixed(1)} km en ${weekTotals.runs} sesiones de carrera`);

        L.push(``, alerts.length ? `🚨 ALERTAS\n${alerts.map(x => `   • ${x}`).join("\n")}` : `✅ Sin alertas`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_daily_briefing: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_post_workout_report",
    "ONE-CALL post-workout analysis (default: latest activity), including the explicit discomfort state of the session (declared no discomfort vs not recorded — never the same thing). Returns metrics, GAP, planned-vs-done, HR zones, rep-by-rep compliance against the planned workout's pace targets and HR targets (Z1-Z2 HR, bpm, %LTHR), target-pace block (auto-detected, or from_km/to_km; target pace from the target_pace parameter or the TARGET_PACE env var) with HR normalised to the target pace and decoupling, whole-run decoupling, compact km splits, RPE/feel/notes.",
    {
      activity_id: z.string().optional().describe("ID de la actividad (default: la última registrada)"),
      mp_from_km:  z.number().min(0).max(500).optional().describe("Inicio del bloque a ritmo objetivo en km (si no, se detecta solo)"),
      mp_to_km:    z.number().min(0).max(500).optional().describe("Fin del bloque a ritmo objetivo en km"),
      target_pace: z.string().optional().describe("Ritmo objetivo m:ss/km (default: variable TARGET_PACE del servidor; sin ritmo objetivo no se detecta bloque)"),
      splits:      z.boolean().optional().describe("Incluir splits por km (default: true)"),
    },
    async ({ activity_id, mp_from_km, mp_to_km, target_pace, splits = true }) => {
      try {
        let id = activity_id;
        if (!id) {
          const acts = await listActivities(daysAgo(10), today());
          if (!acts.length) return { content: [{ type: "text", text: "No hay actividades en los últimos 10 días." }] };
          id = String(acts[acts.length - 1].id);
        }
        const a = await fetchActivity(id);
        if (!a || !a.id) return { content: [{ type: "text", text: `⚠️ Actividad ${id} no encontrada.` }] };
        const day = actDate(a);
        const run = isRun(a);
        const [evData, st, ivRaw, u] = await Promise.all([
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: day, newest: day })}`).catch(() => []),
          run ? fetchStreams(a.id).catch(() => null) : null,
          fetchIntervals(a.id).catch(() => null),
          getHrZoneUpper(),
        ]);
        const sp = avgSpeedOf(a) ?? firstDefined(a.average_speed, a.averageSpeed);
        const gap = firstDefined(a.gap, a.icu_gap);
        const load = firstDefined(a.icu_training_load, a.tss);
        const rpe = firstDefined(a.icu_rpe, a.perceived_exertion);
        const temp = firstDefined(a.average_weather_temp, a.average_temp);
        const FEEL = { 1: "muy fuerte", 2: "fuerte", 3: "normal", 4: "flojo", 5: "muy flojo" };

        const L = [`🏃 ${dayLabel(day)} (${day}) — ${a.name || a.type} [ID:${a.id}]`];
        L.push(`   ${((a.distance || 0) / 1000).toFixed(2)} km · ${fmtDuration(a.moving_time)}${sp ? ` · ${pS(sp)}/km` : ""}${gap ? ` (GAP ${pS(gap)})` : ""}` +
          `${a.average_heartrate ? ` · FC ${fmt0(a.average_heartrate)}/${fmt0(a.max_heartrate)}` : ""}${a.average_cadence ? ` · cad ${fmtCadence(a.average_cadence, a.type)}` : ""}` +
          `${load != null ? ` · carga ${fmt0(load)}` : ""}${temp != null ? ` · ${fmt0(temp)}°C` : ""}`);

        // Plan vs hecho
        const ev = pairedEvent(a, toArray(evData, "events"));
        const steps = ev ? parseWorkoutText(ev.description) : [];
        if (ev) {
          const pk = plannedKm(ev);
          L.push(`📋 Plan: ${ev.name}${pk ? ` · ${pk.toFixed(1)} km → hecho ${((a.distance || 0) / 1000).toFixed(1)} km (${Math.round((a.distance || 0) / 10 / pk)}%)` : ""}`);
        } else L.push(`📋 Sin entrenamiento planificado emparejado`);

        // Zonas
        const zt = sessionZoneSecs(a, st, u) || [];
        if (zt.some(v => v > 0)) {
          const tot = zt.slice(0, u.length).reduce((x, y) => x + (y || 0), 0) || 1;
          const zn = zoneNames(u.length);
          L.push(`❤️ Zonas: ${zt.slice(0, u.length).map((s, i) => [zn[i], Math.round((s || 0) / tot * 100)]).filter(([, p]) => p > 0).map(([n, p]) => `${n} ${p}%`).join(" · ")}`);
        }

        // Cumplimiento repetición a repetición
        let hasCompliance = false;
        if (steps.length && ivRaw?.icu_intervals?.length) {
          const c = repCompliance(ivRaw.icu_intervals, steps, u);
          if (c && c.rows.length === 1 && !c.rows[0].byHr) { /* rodaje de un solo paso por ritmo: sin tabla */ }
          else if (c) {
            hasCompliance = true;
            L.push(`🎯 Cumplimiento (${c.mode}): ${complianceSummary(c)}`);
            if (c.rows.length > 1) c.rows.slice(0, 30).forEach(r => L.push(`   ${String(r.n).padStart(2)} ${r.km.toFixed(2)}km ${fmtSecs(r.secs)} → ${fmtSecs(r.pace)} (obj ${targetLabel(r.st)}) FC ${r.hr ? Math.round(r.hr) : "-"}/${r.max ? Math.round(r.max) : "-"} ${r.status}`));
          }
        }

        // Bloque a ritmo objetivo + desacoplamiento global
        if (run && st && st.hr.length) {
          const gv = gapVelocity(st.vel, st.dist, st.alt);
          const band = mpBand(target_pace); // null si no hay ritmo objetivo configurado ni pasado
          let seg = null;
          if (mp_from_km != null && mp_to_km != null) {
            const idx = []; st.dist.forEach((dd, i) => { if (dd >= mp_from_km * 1000 && dd <= mp_to_km * 1000) idx.push(i); });
            const m = idx.length > 60 ? segMetrics(st, gv, idx[0], idx[idx.length - 1]) : null;
            if (m && m.hr) {
              const dec = computeDecoupling({ ...st, vel: gapVelocity(st.vel, st.dist, st.alt) }, mp_from_km * 1000, mp_to_km * 1000);
              seg = { ...m, pace: 1000 / m.v, gap: 1000 / m.vg, hrNorm: band ? m.hr * (band.vT / m.vg) : null, dec: dec ? dec.decoupling : m.dec };
            }
          } else if (band) {
            const r = await mpSegmentsFor(a, band);
            seg = r.segs.sort((x, y) => y.km - x.km)[0] || null;
          }
          if (seg) {
            const dr = seg.dec == null ? "" : seg.dec < 5 ? " 🟢" : seg.dec < 8 ? " 🟡" : " 🔴";
            L.push(`🎯 Bloque a ritmo objetivo: km ${seg.startKm.toFixed(1)}-${(seg.endKm ?? seg.startKm + seg.km).toFixed(1)} (${seg.km.toFixed(1)} km) · ${fmtSecs(seg.pace)} (GAP ${fmtSecs(seg.gap)}) · FC ${Math.round(seg.hr)}${seg.hrNorm != null && band ? ` · FC@${band.target} ${Math.round(seg.hrNorm)}` : ""}` +
              `${seg.dec != null ? ` · desac ${fmt1(seg.dec)}%${dr}` : " · desac: tramo <20 min"}`);
          }
          const whole = wholeRunDecoupling(a, st).dec;
          if (whole) L.push(`🫀 Desacoplamiento global (GAP): ${fmt1(whole.decoupling)}% ${whole.decoupling < 5 ? "🟢" : whole.decoupling < 8 ? "🟡" : "🔴"} (1ª mitad ${whole.first.pace.replace(" min/km", "")} @ ${whole.first.hr} · 2ª ${whole.second.pace.replace(" min/km", "")} @ ${whole.second.hr})`);

          if (splits && st.dist.length) {
            const n = kmBuckets(st.dist[st.dist.length - 1]);
            const b = Array.from({ length: n }, () => ({ v: [], h: [] }));
            for (let i = 0; i < st.dist.length; i++) {
              const k = Math.min(Math.floor((st.dist[i] || 0) / 1000), n - 1);
              if (k < 0) continue;
              if (st.vel[i] > 0) b[k].v.push(st.vel[i]);
              if (st.hr[i] > 0) b[k].h.push(st.hr[i]);
            }
            const cells = b.map((x, k) => x.v.length ? `${k + 1} ${pS(mean(x.v))}/${x.h.length ? Math.round(mean(x.h)) : "-"}` : null).filter(Boolean);
            L.push(`📊 Splits (km ritmo/FC):`);
            for (let i = 0; i < cells.length; i += 6) L.push(`   ${cells.slice(i, i + 6).join(" · ")}`);
          }
        }

        // Nutrición registrada en tiradas largas: mismo registro que el detalle
        if (run && isLongRun((a.distance || 0) / 1000, (a.moving_time || 0) / 60)) {
          const fuel = fuelingText(await fuelingForActivity(a).catch(() => null));
          L.push(fuel ? `🍌 Nutrición registrada: ${fuel}` : `🍌 Sin nutrición registrada en esta tirada`);
        }
        // Diario
        const diary = [rpe != null ? `RPE ${rpe}/10` : null, a.feel != null ? `sensaciones ${FEEL[a.feel] || a.feel}` : null].filter(Boolean);
        L.push(diary.length ? `😓 ${diary.join(" · ")}` : `⚠️ Sin RPE ni sensaciones → registrarlos con update_activity`);
        L.push(painStatusOfActivity(a) === "sin_molestias"
          ? `🩹 Molestias: sin molestias declarado tras esta sesión (formulario/chat); manda sobre registros anteriores de zonas conocidas`
          : `🩹 Molestias: no consta declaración «sin molestias» en esta sesión («no registrar» no equivale a sin molestias)`);
        if (a.description) L.push(`📝 ${a.description}`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_post_workout_report: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_weekly_review",
    "ONE-CALL Sunday review of a Monday–Sunday week: planned vs done day by day, km/load vs the previous 4 weeks (% change), HRV/sleep/resting-HR vs 30-day baseline, CTL/ATL/TSB change, key sessions (rep compliance, target-pace blocks with HR normalised to the target pace and decoupling), missing RPE, next week's plan status, race countdown (if RACE_DATE is configured) and the target-pace trend summary. Replaces ~9 separate calls.",
    {
      week_start: dateStr.optional().describe("Lunes YYYY-MM-DD (default: semana en curso si hoy es sábado o domingo; si no, la anterior)"),
      include_mp_trend: z.boolean().optional().describe("Añadir el resumen de get_mp_trend (default: true; requiere ritmo objetivo)"),
      target_pace: z.string().optional().describe("Ritmo objetivo m:ss/km (default: variable TARGET_PACE del servidor)"),
    },
    async ({ week_start, include_mp_trend = true, target_pace }) => {
      try {
        const d = today();
        const mon = week_start ? mondayOf(week_start) : ([0, 6].includes(dayOfWeek(d)) ? mondayOf(d) : addDays(mondayOf(d), -7));
        const sun = addDays(mon, 6);
        const [acts, evData, wData] = await Promise.all([
          listActivities(addDays(mon, -28), sun),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: mon, newest: addDays(sun, 7) })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(mon, -31), newest: sun })}`),
        ]);
        const events = toArray(evData, "events").filter(e => !e.category || e.category === "WORKOUT" || String(e.category).startsWith("RACE"));
        const wl = toArray(wData, "wellness").sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const inWeek = (ds, m) => ds >= m && ds <= addDays(m, 6);
        const alerts = [];

        // Volumen: esta semana y las 4 anteriores
        const weeks = weeklyTotals(acts, mon, 5).reverse().map(w => ({
          m: w.mon, km: w.km, runs: w.runs, ld: w.load,
          secs: acts.filter(a => inWeek(actDate(a), w.mon))
            .reduce((s, a) => s + (a.moving_time || 0), 0) }));
        const cw = weeks[0], pw = weeks[1], avg3 = mean(weeks.slice(1, 4).map(w => w.km));
        const pct = (x, y) => y > 0 ? `${x >= y ? "+" : ""}${Math.round((x / y - 1) * 100)}%` : "—";
        const L = [`📋 REVISIÓN SEMANAL ${mon} → ${sun}`, ``,
          `📏 VOLUMEN: ${cw.km.toFixed(1)} km en ${cw.runs} carreras · ${fmtDuration(cw.secs)} · carga ${fmt0(cw.ld)} (${(cw.km ? cw.ld / cw.km : 0).toFixed(1)} TSS/km)`,
          `   vs semana anterior (${pw.km.toFixed(1)} km): ${pct(cw.km, pw.km)} · vs media 3 semanas previas (${avg3.toFixed(1)} km): ${pct(cw.km, avg3)}`,
          `   Últimas semanas: ${weeks.slice().reverse().map(w => `${w.m.slice(5)} ${w.km.toFixed(0)}`).join(" · ")} km`];
        if (avg3 > 0 && cw.km > avg3 * 1.2) alerts.push(`volumen ${pct(cw.km, avg3)} sobre la tendencia (guía ~15%; no aplica al rebote tras semana de carrera)`);

        // Día a día: plan vs hecho
        L.push(``, `📅 PLAN vs HECHO`);
        let plKm = 0, noKm = 0;
        const weekActs = acts.filter(a => inWeek(actDate(a), mon));
        for (let i = 0; i < 7; i++) {
          const day = addDays(mon, i);
          const pl = events.filter(e => (e.start_date_local || "").startsWith(day));
          const dn = weekActs.filter(a => actDate(a) === day);
          pl.forEach(e => { if (/run/i.test(e.type || "Run")) { const pk = plannedKm(e); if (pk) plKm += pk; else noKm++; } });
          if (!pl.length && !dn.length) { L.push(`   ${dayLabel(day)} · descanso`); continue; }
          const used = new Set();
          const parts = pl.map(e => {
            const a = dn.find(x => !used.has(x.id) && pairedEvent(x, [e]) === e);
            if (a) used.add(a.id);
            const pk = plannedKm(e);
            if (!a) return `${e.name}${pk ? ` (${pk.toFixed(0)} km)` : ""} → ${day < d ? "❌ no hecho" : "pendiente"}`;
            const r = pk && isRun(a) ? (a.distance || 0) / 1000 / pk : null;
            const mark = r == null ? "✅" : r >= 0.9 ? "✅" : r >= 0.7 ? "🟡" : "🟠";
            return `${e.name}${pk ? ` (${pk.toFixed(0)})` : ""} → ${isRun(a) ? `${((a.distance || 0) / 1000).toFixed(1)} km ${pS(avgSpeedOf(a))} FC ${fmt0(a.average_heartrate)}` : fmtDuration(a.moving_time)}` +
              `${firstDefined(a.icu_rpe, a.perceived_exertion) != null ? ` RPE ${firstDefined(a.icu_rpe, a.perceived_exertion)}` : ""} ${mark}`;
          });
          dn.filter(a => !used.has(a.id)).forEach(a => parts.push(`➕ ${a.name || a.type} ${isRun(a) ? `${((a.distance || 0) / 1000).toFixed(1)} km ${pS(avgSpeedOf(a))}` : fmtDuration(a.moving_time)}`));
          L.push(`   ${dayLabel(day)} · ${parts.join(" | ")}`);
        }
        if (plKm > 0) L.push(`   Planificado: ${plKm.toFixed(1)} km${noKm ? ` + ${noKm} sesión(es) por tiempo` : ""} · hecho: ${cw.km.toFixed(1)} km`);

        // Sesiones clave: cumplimiento por repetición y bloques a ritmo objetivo
        const band = mpBand(target_pace); // null sin ritmo objetivo: se omiten los bloques
        const runs = weekActs.filter(isRun);
        const keyLines = [];
        for (let i = 0; i < runs.length; i += 3) {
          const res = await Promise.all(runs.slice(i, i + 3).map(async (a) => {
            const out = [];
            const ev = pairedEvent(a, events);
            const steps = ev ? parseWorkoutText(ev.description) : [];
            if (steps.some(s => !isRestStep(s) && s.fast != null && s.fast < 270)) {
              const iv = await fetchIntervals(a.id).catch(() => null);
              const c = iv?.icu_intervals ? repCompliance(iv.icu_intervals, steps, await getHrZoneUpper()) : null;
              if (c) out.push(`${dayLabel(actDate(a))} · ${ev.name}: ${complianceSummary(c)}`);
            }
            if (band && ((a.average_speed || 0) === 0 || a.average_speed > band.vLo * 0.75)) {
              const r = await mpSegmentsFor(a, band).catch(() => ({ segs: [] }));
              r.segs.filter(s => s.km >= 3).forEach(s => out.push(`${dayLabel(actDate(a))} · MP km ${s.startKm.toFixed(1)}-${(s.endKm ?? s.startKm + s.km).toFixed(1)} (${s.km.toFixed(1)} km) ${fmtSecs(s.pace)} · FC ${Math.round(s.hr)} · FC@${band.target} ${Math.round(s.hrNorm)}${s.dec != null ? ` · desac ${fmt1(s.dec)}% ${s.dec < 5 ? "🟢" : s.dec < 8 ? "🟡" : "🔴"}` : ""}`));
            }
            return out;
          }));
          res.forEach(r => keyLines.push(...r));
        }
        if (keyLines.length) L.push(``, `🎯 SESIONES CLAVE`, ...keyLines.map(x => `   ${x}`));
        const noRpe = runs.filter(a => firstDefined(a.icu_rpe, a.perceived_exertion) == null);
        if (noRpe.length) alerts.push(`sin RPE: ${noRpe.map(a => dayLabel(actDate(a))).join(", ")}`);

        // Recuperación
        const base = wl.filter(x => x.id < mon && x.id >= addDays(mon, -30));
        const wk = wl.filter(x => inWeek(x.id, mon));
        const bh = base.map(x => x.hrv).filter(v => v > 0), mu = mean(bh), sd = stdev(bh);
        const wh = wk.map(x => x.hrv).filter(v => v > 0);
        const sl = wk.map(x => x.sleepSecs).filter(v => v > 0);
        const rb = mean(base.map(x => x.restingHR).filter(v => v > 0)), rw = mean(wk.map(x => x.restingHR).filter(v => v > 0));
        L.push(``, `💓 RECUPERACIÓN`);
        if (wh.length && mu != null) {
          const low = sd ? wh.filter(v => v < mu - sd).length : 0;
          L.push(`   HRV media ${Math.round(mean(wh))} vs baseline ${Math.round(mu)} ± ${Math.round(sd || 0)} · ${low} día(s) bajo el rango · valores: ${wk.map(x => x.hrv || "-").join(" ")}`);
          if (low >= 3) alerts.push(`${low} días con HRV bajo el rango`);
        }
        if (sl.length) {
          const ok = sl.filter(s => s >= 27000).length;
          L.push(`   Sueño medio ${fmtSleep(mean(sl))} · noches ≥7h 30min: ${ok}/${sl.length}`);
          if (ok < 5 && sl.length >= 6) alerts.push(`solo ${ok} noches ≥7h 30min (objetivo 5/7)`);
        }
        if (rw) L.push(`   FC reposo media ${Math.round(rw)}${rb ? ` (baseline ${Math.round(rb)})` : ""}`);

        // Carga
        const lStart = [...wl].reverse().find(x => x.ctl != null && x.id < mon);
        const lEnd = [...wl].reverse().find(x => x.ctl != null && x.id <= sun);
        if (lEnd) {
          const tsb = lEnd.ctl - lEnd.atl;
          L.push(``, `📈 CARGA: CTL ${lStart ? `${fmt1(lStart.ctl)} → ` : ""}${fmt1(lEnd.ctl)}${lStart ? ` (${lEnd.ctl >= lStart.ctl ? "+" : ""}${fmt1(lEnd.ctl - lStart.ctl)})` : ""} · ATL ${fmt1(lEnd.atl)} · TSB ${fmt1(tsb)}${lEnd.rampRate != null ? ` · ramp ${Number(lEnd.rampRate).toFixed(1)}` : ""} (${lEnd.id})`);
          if (tsb < -25) alerts.push(`TSB ${fmt1(tsb)}`);
        }

        // Semana siguiente y cuenta atrás
        const nx = events.filter(e => { const ds = (e.start_date_local || "").split("T")[0]; return ds > sun && ds <= addDays(sun, 7); });
        const nxKm = nx.filter(e => /run/i.test(e.type || "Run")).reduce((s, e) => s + (plannedKm(e) || 0), 0);
        const toRace = RACE_DATE ? Math.round((new Date(`${RACE_DATE}T12:00:00Z`) - new Date(`${d}T12:00:00Z`)) / 86400000) : null;
        L.push(``, `🗓️ SIGUIENTE SEMANA: ${nx.length ? `${nx.length} sesiones planificadas · ${nxKm.toFixed(0)} km` : "sin planificar"}${toRace != null && toRace > 0 ? ` · ${RACE_NAME || "Carrera objetivo"} en ${toRace} días (${Math.floor(toRace / 7)} sem ${toRace % 7} d)` : ""}`);

        if (include_mp_trend && resolveTargetPace(target_pace)) {
          const r = await computeMpTrend({ target_pace });
          if (!r.error) L.push(``, ...mpTrendLines(r, { table: false }));
        }
        L.push(``, alerts.length ? `🚨 ALERTAS\n${alerts.map(x => `   • ${x}`).join("\n")}` : `✅ Sin alertas`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_weekly_review: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_athlete",
    "Athlete profile + running settings in one call: weight/age, LTHR, max HR, Critical Speed, D', configured HR zones, pace zones derived from CS, and gear (optional).",
    { include_gear: z.boolean().optional().describe("Incluir material/zapatillas (default: false)") },
    async ({ include_gear = false }) => {
      try {
        const [raw, cfg, gearData] = await Promise.all([
          callIntervals(`/athlete/${ATHLETE_ID}`),
          getRunConfig(true),
          include_gear ? callIntervals(`/athlete/${ATHLETE_ID}/gear`).catch(() => []) : null,
        ]);
        const p = raw.athlete || raw;
        const L = [`👤 ${p.name || p.username || "Atleta"}${p.sex ? ` · ${p.sex}` : ""}${p.dob ? ` · nacido ${p.dob}` : ""}${p.weight || p.icu_weight ? ` · ${p.weight || p.icu_weight} kg` : ""}${p.city ? ` · ${p.city}` : ""}`];
        if (!cfg) L.push(`⚠️ No hay configuración de carrera (Run) en intervals.`);
        else {
          const csMps = cfg.threshold_pace ? parseFloat(cfg.threshold_pace) : null;
          const csSecs = csMps ? (csMps < 20 ? 1000 / csMps : csMps) : null;
          L.push(`🎯 LTHR ${cfg.lthr ?? "?"} · FC máx ${cfg.max_hr ?? "?"}${csSecs ? ` · CS ${fmtSecs(csSecs)}/km` : ""}${cfg.w_prime ? ` · D' ${cfg.w_prime} m` : ""}`);
          if (Array.isArray(cfg.hr_zones) && cfg.hr_zones.length) L.push(`❤️ Zonas FC: ${zoneLabels(cfg.hr_zones.map(Number)).join(" · ")}`);
          if (csSecs) {
            const Z = [["Z1", 0, 77.5], ["Z2", 78.5, 87.7], ["Z3", 88.7, 94.3], ["Z4", 95.3, 100], ["Z5a", 101, 103.4], ["Z5b", 104.4, 111.5], ["Z5c", 112.5, 999]];
            L.push(`🏃 Zonas ritmo: ${Z.map(([n, lo, hi]) => lo === 0 ? `${n} >${fmtSecs(csSecs / (hi / 100))}` : hi >= 999 ? `${n} <${fmtSecs(csSecs / (lo / 100))}` : `${n} ${fmtSecs(csSecs / (hi / 100))}-${fmtSecs(csSecs / (lo / 100))}`).join(" · ")}`);
          }
        }
        if (include_gear) {
          const gear = toArray(gearData, "gear").filter(g => !g.retired).sort((a, b) => (b.distance || 0) - (a.distance || 0));
          L.push(gear.length ? `👟 Material: ${gear.map(g => `${g.name} ${fmt0((g.distance || 0) / 1000)} km`).join(" · ")}` : `👟 Sin material en intervals (Garmin no lo envía)`);
        }
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_athlete: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_activities",
    "List activities (distance incl. manual stationary-bike distance, pace/speed, HR, load, RPE, explicit 'sin molestias (formulario)' marker when declared after that session — its absence means not recorded, never no discomfort — and post-workout diary line when recorded, IDs) — check here before asking the athlete for RPE/feelings/discomfort of a session. Or, with by_week, weekly totals (km, sessions, time, load) Monday–Sunday.",
    {
      oldest:  dateStr.optional().describe("YYYY-MM-DD (default: hace 30 días)"),
      newest:  dateStr.optional().describe("YYYY-MM-DD (default: hoy)"),
      limit:   z.number().int().min(1).max(200).optional().describe("Máximo de actividades (default: 20)"),
      by_week: z.boolean().optional().describe("Totales por semana lunes-domingo en lugar de la lista"),
      weeks:   z.number().int().min(1).max(26).optional().describe("Con by_week: semanas hacia atrás (default: 8, máx: 26)"),
    },
    async ({ oldest, newest, limit = 20, by_week = false, weeks = 8 }) => {
      try {
        if (by_week) {
          const w = Math.min(weeks, 26);
          const acts = await listActivities(addDays(mondayOf(today()), -7 * (w - 1)), today());
          const map = {};
          acts.forEach(a => {
            const k = mondayOf(actDate(a));
            const m = map[k] || (map[k] = { runs: 0, n: 0, km: 0, secs: 0, ld: 0 });
            m.n++; m.secs += a.moving_time || 0; m.ld += firstDefined(a.icu_training_load, a.tss) || 0;
            if (isRun(a)) { m.runs++; m.km += (a.distance || 0) / 1000; }
          });
          const rows = Object.entries(map).sort((a, b) => a[0].localeCompare(b[0]));
          const L = [`📊 SEMANAS (lun-dom) — km de carrera · sesiones · tiempo · carga`];
          rows.forEach(([k, m]) => L.push(`   ${k}: ${m.km.toFixed(1)} km · ${m.runs} carreras (${m.n} total) · ${fmtDuration(m.secs)} · ${fmt0(m.ld)}`));
          return { content: [{ type: "text", text: L.join("\n") }] };
        }
        const range = safeRange(oldest || daysAgo(30), newest, 180);
        const acts = (await listActivities(range.oldest, range.newest)).slice().reverse().slice(0, limit);
        if (!acts.length) return { content: [{ type: "text", text: `No hay actividades (${range.oldest} → ${range.newest}).` }] };
        const L = acts.map(a => `${actDate(a)} ${a.name || a.type} (${a.type}) [ID:${a.id}] · ${distOf(a) > 0 ? `${(distOf(a) / 1000).toFixed(2)} km${manualDistanceKm(a) != null && !(a.distance > 0) ? " (manual)" : ""} · ` : ""}${fmtDuration(a.moving_time)}` +
          `${avgSpeedOf(a) && (isRun(a) || isRideType(a.type) || isSwimType(a.type)) ? ` · ${fmtPace(avgSpeedOf(a), a.type)}` : ""}${a.average_heartrate ? ` · ${fmt0(a.average_heartrate)} bpm` : ""}` +
          `${firstDefined(a.icu_training_load, a.tss) != null ? ` · carga ${fmt0(firstDefined(a.icu_training_load, a.tss))}` : ""}${firstDefined(a.icu_rpe, a.perceived_exertion) != null ? ` · RPE ${firstDefined(a.icu_rpe, a.perceived_exertion)}` : ""}` +
          `${painStatusOfActivity(a) === "sin_molestias" ? " · sin molestias (formulario)" : ""}` +
          `${stripNoPainBit(activityNotes(a)?.diary || "") ? ` · diario: ${stripNoPainBit(activityNotes(a).diary).slice(0, 160)}` : ""}`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_activities: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_activity_data",
    "Raw breakdown of one activity when get_post_workout_report is not enough. view: 'splits' (km by km: pace, HR, cadence), 'intervals' (every interval/lap), 'decoupling' (Pa:HR for from_km–to_km), 'zones' (time in HR zones + elevation per km).",
    {
      activity_id: z.string().describe("ID de la actividad"),
      view:    z.enum(["splits", "intervals", "decoupling", "zones"]).optional().describe("default: splits"),
      from_km: z.number().min(0).max(500).optional().describe("decoupling: inicio del tramo en km"),
      to_km:   z.number().min(0).max(500).optional().describe("decoupling: fin del tramo en km"),
    },
    async ({ activity_id, view = "splits", from_km, to_km }) => {
      try {
        if (view === "intervals") {
          const [raw, act] = await Promise.all([
            fetchIntervals(activity_id), fetchActivity(activity_id).catch(() => null)]);
          // Misma lista que la tabla del detalle: sin fragmentos ni resto final.
          const ivs = displayIntervals(raw?.icu_intervals || [], act?.type);
          if (!ivs.length) return { content: [{ type: "text", text: "No hay intervalos para esta actividad." }] };
          const L = [`🔁 INTERVALOS (${ivs.length})`];
          ivs.forEach((iv, i) => L.push(`${String(i + 1).padStart(2)} ${iv.type || ""} ${((iv.distance || 0) / 1000).toFixed(2)} km · ${fmtSecs(iv.moving_time || iv.elapsed_time)} · ${fmtPace(iv.average_speed, act?.type) || "-"}` +
            `${iv.average_heartrate ? ` · FC ${fmt0(iv.average_heartrate)}/${fmt0(iv.max_heartrate)}` : ""}${iv.average_cadence ? ` · ${fmtCadence(iv.average_cadence, act?.type)}` : ""}`));
          return { content: [{ type: "text", text: L.join("\n") }] };
        }
        const [st, act] = await Promise.all([
          fetchStreams(activity_id), fetchActivity(activity_id).catch(() => null)]);
        if (!st.dist.length) return { content: [{ type: "text", text: "No hay streams para esta actividad." }] };
        if (view === "decoupling") {
          const r = computeDecoupling({ ...st, vel: gapVelocity(st.vel, st.dist, st.alt) }, from_km != null ? from_km * 1000 : null, to_km != null ? to_km * 1000 : null);
          if (!r) return { content: [{ type: "text", text: "⚠️ No hay datos suficientes de FC/ritmo en ese tramo (mínimo ~10 min)." }] };
          return { content: [{ type: "text", text: `🫀 Desacoplamiento${r.km ? ` km ${r.km}` : ""}: ${fmt1(r.decoupling)}% · 1ª mitad ${r.first.pace} @ ${r.first.hr} · 2ª ${r.second.pace} @ ${r.second.hr}\n   ${r.rating}` }] };
        }
        const { time, hr, vel, dist, cad, alt } = st;
        const n = kmBuckets(dist[dist.length - 1]);
        const b = Array.from({ length: n }, () => ({ v: [], h: [], c: [], a0: null, a1: null }));
        for (let i = 0; i < dist.length; i++) {
          const k = Math.min(Math.floor((dist[i] || 0) / 1000), n - 1);
          if (k < 0) continue;
          if (vel[i] > 0) b[k].v.push(vel[i]);
          if (hr[i] > 0) b[k].h.push(hr[i]);
          if (cad[i] > 0) b[k].c.push(cad[i]);
          if (alt.length) { if (b[k].a0 == null) b[k].a0 = alt[i]; b[k].a1 = alt[i]; }
        }
        const L = [`⏱ ${fmtDuration(time[time.length - 1] || 0)} · ${((dist[dist.length - 1] || 0) / 1000).toFixed(2)} km`];
        if (view === "zones" && hr.length) {
          const u = await getHrZoneUpper();
          const z = sessionZoneSecs(null, st, u) || new Array(u.length).fill(0);
          const tot = z.reduce((x, y) => x + y, 0) || 1;
          L.push(`❤️ ${zoneLabels(u).map((lab, i) => `${lab} ${Math.round(z[i] / tot * 100)}%`).join(" · ")}`);
        }
        const paceHead = isRideType(act?.type) ? "km/h" : isSwimType(act?.type) ? "ritmo/100m" : "ritmo";
        L.push(view === "zones" ? `km ${paceHead} FC cad(${cadenceUnit(act?.type)}) desnivel(GPS)` : `km ${paceHead} FC cad(${cadenceUnit(act?.type)})`);
        b.forEach((x, k) => {
          if (!x.v.length && !x.h.length) return;
          const el = view === "zones" && x.a0 != null ? ` ${x.a1 - x.a0 >= 0 ? "+" : ""}${Math.round(x.a1 - x.a0)}m` : "";
          L.push(`${k + 1} ${x.v.length ? (isRideType(act?.type) ? (mean(x.v) * 3.6).toFixed(1).replace(".", ",") : pS(isSwimType(act?.type) ? mean(x.v) * 10 : mean(x.v))) : "-"} ${x.h.length ? Math.round(mean(x.h)) : "-"} ${x.c.length ? cadenceValue(mean(x.c), act?.type) : "-"}${el}`);
        });
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_activity_data: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_wellness",
    "Wellness by day: HRV, resting HR, sleep, VO2max, weight, subjective scores. With raw_date: dump every raw field for that day (debug).",
    {
      start_date: dateStr.optional().describe("YYYY-MM-DD (default: hace 14 días)"),
      end_date:   dateStr.optional().describe("YYYY-MM-DD (default: hoy)"),
      raw_date:   dateStr.optional().describe("YYYY-MM-DD: volcar todos los campos de ese día"),
    },
    async ({ start_date, end_date, raw_date }) => {
      try {
        if (raw_date) {
          const e = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: raw_date, newest: raw_date })}`), "wellness")[0];
          if (!e) return { content: [{ type: "text", text: `No hay wellness para ${raw_date}` }] };
          return { content: [{ type: "text", text: Object.entries(e).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n") }] };
        }
        const range = safeRange(start_date || daysAgo(14), end_date, 180);
        const entries = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: range.oldest, newest: range.newest })}`), "wellness")
          .filter(w => w.hrv || w.restingHR || w.sleepSecs || w.weight || w.vo2max);
        if (!entries.length) return { content: [{ type: "text", text: "No hay datos de wellness en el rango." }] };
        const L = [`fecha      HRV  FCr  sueño      score(ic) VO2  otros  (score(ic) = puntuación de intervals; la app muestra la de Garmin)`];
        entries.forEach(w => L.push(`${w.id} ${String(w.hrv || "-").padStart(4)} ${String(w.restingHR || "-").padStart(4)}  ${(w.sleepSecs ? fmtSleep(w.sleepSecs) : "-").padEnd(10)} ${String(w.sleepScore || "-").padStart(4)} ${String(w.vo2max || "-").padStart(4)}` +
          `${["fatigue", "soreness", "mood", "motivation", "weight"].filter(k => w[k] != null).map(k => ` ${k} ${w[k]}`).join("")}${w.comments || w.notes ? ` 📝 ${w.comments || w.notes}` : ""}`));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_wellness: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_fitness",
    "CTL (fitness), ATL (fatigue), TSB (form) and ramp rate: daily for the last 14 days, or with weeks=N the weekly trend (Sunday values) over N weeks.",
    {
      start_date: dateStr.optional().describe("YYYY-MM-DD (default: hace 42 días)"),
      end_date:   dateStr.optional().describe("YYYY-MM-DD (default: hoy)"),
      weeks:      z.number().int().min(1).max(52).optional().describe("Tendencia semanal de N semanas (máx 52)"),
    },
    async ({ start_date, end_date, weeks }) => {
      try {
        const oldest = weeks ? daysAgo(Math.min(weeks, 52) * 7) : (start_date || daysAgo(42));
        const newest = weeks ? today() : (end_date || today());
        const entries = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest, newest })}`), "wellness")
          .filter(x => x.ctl != null).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        if (!entries.length) return { content: [{ type: "text", text: "No hay datos de CTL/ATL." }] };
        const t = (x) => x.ctl - x.atl;
        const last = entries[entries.length - 1];
        const L = [`📊 ${last.id}: CTL ${fmt1(last.ctl)} · ATL ${fmt1(last.atl)} · TSB ${fmt1(t(last))} · frescura: ${freshnessLabel(t(last))}${last.rampRate != null ? ` · ramp ${Number(last.rampRate).toFixed(2)}/sem` : ""}`];
        if (weeks) {
          const byWeek = {};
          entries.forEach(x => { byWeek[mondayOf(x.id)] = x; });
          Object.entries(byWeek).sort((a, b) => a[0].localeCompare(b[0])).forEach(([m, x]) => L.push(`   sem ${m}: CTL ${fmt1(x.ctl)} · ATL ${fmt1(x.atl)} · TSB ${fmt1(t(x))} · ${freshnessLabel(t(x))}`));
        } else entries.slice(-14).forEach(x => L.push(`   ${x.id}: CTL ${fmt1(x.ctl)} · ATL ${fmt1(x.atl)} · TSB ${fmt1(t(x))}`));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_fitness: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_events",
    "Planned workouts/events from the calendar (with their full workout text), or one event by event_id. Past and today's workout events come crossed with completed activities using the same matching as the app's adherence card: each shows ✅ hecha/modificada (with the date it was done, including moved to the next day), ❌ no hecha, ⚠️ sin emparejar with a nearby activity (pairing doubt), or pendiente/planificada. A planned event staying in the calendar does NOT mean it was not done.",
    {
      start_date: dateStr.optional().describe("YYYY-MM-DD (default: hoy)"),
      end_date:   dateStr.optional().describe("YYYY-MM-DD (default: +21 días)"),
      event_id:   z.string().optional().describe("Un evento concreto por su ID"),
    },
    async ({ start_date, end_date, event_id }) => {
      try {
        const range = safeRange(start_date || today(), end_date || daysAhead(21), 180);
        const evs = event_id
          ? [await callIntervals(`/athlete/${ATHLETE_ID}/events/${encodeURIComponent(event_id)}`)].flat()
          : toArray(await callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: range.oldest, newest: range.newest })}`), "events");
        if (!evs.length || !evs[0]) return { content: [{ type: "text", text: "No hay eventos planificados." }] };
        // Cruce con actividades (v7.78.2): el evento planificado sigue en
        // el calendario aunque esté hecho, así que sin este cruce el
        // entrenador preguntaba si se hizo una sesión ya completada. Solo
        // si el rango toca hoy o el pasado: 1 lectura de actividades
        // (caché compartida de 120 s) hasta hoy, +1 día para la movida.
        const ref = today();
        const evDays = evs.map(e => (e.start_date_local || "").slice(0, 10)).filter(Boolean).sort();
        let statusById = new Map(), crossFailed = false;
        if (evDays.length && evDays[0] <= ref) {
          try {
            const acts = await listActivities(evDays[0],
              [ref, addDays(evDays[evDays.length - 1], 1)].sort()[0]);
            statusById = new Map(adherenceOutcomes(evs, acts, ref)
              .map(o => [String(o.event_id), o]));
          } catch (_) { crossFailed = true; }
        }
        const L = evs.map(e => {
          const pk = plannedKm(e);
          const o = statusById.get(String(e.id));
          const status = o ? ` · ${eventStatusText(o, ref)}` : "";
          return `📅 ${(e.start_date_local || "").replace("T", " ").slice(0, 16)} ${dayLabel((e.start_date_local || "").slice(0, 10))} — ${e.name || "Evento"} (${e.type || e.category || "?"}) [ID:${e.id}]${status}` +
            `${pk ? ` · ${pk.toFixed(1)} km` : ""}${e.moving_time ? ` · ${fmtDuration(e.moving_time)}` : ""}${e.load ? ` · carga ${fmt0(e.load)}` : ""}` +
            `${e.description ? `\n${e.description.split("\n").map(x => `   ${x}`).join("\n")}` : ""}`;
        });
        const head = crossFailed
          ? "⚠️ No se pudo cruzar con las actividades: el estado de las sesiones pasadas queda sin comprobar; no afirmes que no se hicieron.\n\n"
          : statusById.size
            ? "Estado cruzado con las actividades con el mismo emparejado que la app: una sesión ✅ hecha/modificada ya está hecha (no preguntes si se hizo ni ofrezcas moverla o borrarla); el evento sigue en el calendario aunque esté hecho.\n\n"
            : "";
        return { content: [{ type: "text", text: head + L.join("\n\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_events: ${err.message}` }] };
      }
    }
  );

  srv.tool("create_events",
    "Create one or many calendar events in ONE call (a whole week on Sundays). Each event: date, name, type (Run/WeightTraining/…), description in intervals.icu workout text format, optional duration_mins, distance_km, load, time (HH:MM). Default time: Saturday 09:00, other days 19:00. Strength-session duration is fixed automatically.",
    {
      events: z.array(z.object({
        date:          dateStr.describe("YYYY-MM-DD"),
        name:          z.string(),
        type:          z.string().optional().describe("Run (default), WeightTraining, Ride, Swim…"),
        description:   z.string().optional().describe("Estructura del entreno en formato intervals.icu"),
        duration_mins: z.number().positive().max(1440).positive().max(1440).optional(),
        distance_km:   z.number().positive().max(500).optional(),
        load:          z.number().min(0).max(2000).min(0).max(2000).optional(),
        time:          z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("HH:MM para sobrescribir la hora por defecto"),
        category:      z.enum(["WORKOUT", "RACE_A", "RACE_B", "RACE_C", "NOTE"]).optional().describe("default: WORKOUT (carreras: RACE_A/B/C)"),
      })).min(1).max(30),
    },
    async ({ events }) => {
      try {
        // Idempotencia: si un reintento repite la llamada tras perder la
        // respuesta, los eventos ya existentes (fecha+nombre+tipo) se
        // omiten en vez de duplicar la semana entera.
        const dates = events.map(e => e.date).sort();
        const existing = toArray(await callIntervals(
          `/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: dates[0], newest: dates[dates.length - 1] })}`), "events");
        const seen = new Set(existing.map(c =>
          `${String(c.start_date_local || "").slice(0, 10)}|${c.name}|${c.type || ""}`));
        const fresh = [], skipped = [];
        for (const e of events) {
          const k = `${e.date}|${e.name}|${e.type || "Run"}`;
          if (seen.has(k)) skipped.push(e);
          else { seen.add(k); fresh.push(e); }
        }
        if (!fresh.length)
          return { content: [{ type: "text", text:
            `✅ Sin duplicados: los ${skipped.length} eventos ya existían, no se creó ninguno.` }] };
        const bodies = fresh.map(e => {
          const t = e.time ? `${e.time}:00` : (dayOfWeek(e.date) === 6 ? "09:00:00" : "19:00:00");
          return {
            start_date_local: `${e.date}T${t}`,
            name: e.name,
            type: e.type || "Run",
            category: e.category || "WORKOUT",
            description: e.description || "",
            ...(e.duration_mins && { moving_time: e.duration_mins * 60 }),
            ...(e.distance_km   && { distance: Math.round(e.distance_km * 1000) }),
            ...(e.load != null  && { load: e.load }),
          };
        });
        const res = await callIntervals(`/athlete/${ATHLETE_ID}/events/bulk`, "POST", bodies);
        const created = Array.isArray(res) ? res : toArray(res, "events");

        // intervals devuelve los eventos ordenados por fecha → emparejar por fecha + nombre, nunca por posición
        const pool = [...created];
        const matched = fresh.map(e => {
          const k = pool.findIndex(c => (c.start_date_local || "").startsWith(e.date) && c.name === e.name);
          return k === -1 ? null : pool.splice(k, 1)[0];
        });

        // Fijar duración de las sesiones de fuerza
        const durFails = [];
        await Promise.all(fresh.map(async (e, i) => {
          const c = matched[i];
          if (c?.id && e.duration_mins && /weight|strength/i.test(e.type || "")) {
            try { await callIntervals(`/athlete/${ATHLETE_ID}/events/${c.id}`, "PUT", { moving_time: e.duration_mins * 60 }); }
            catch (_) { durFails.push(e.name); }
          }
        }));

        const L = [`✅ ${created.length} eventos creados` +
          (skipped.length ? ` · ${skipped.length} ya existían (omitidos)` : "") +
          (durFails.length ? ` · ⚠️ duración de fuerza no fijada en: ${durFails.join(", ")}` : "")];
        fresh.forEach((e, i) => L.push(`   ${e.date} — ${e.name} (${e.type || "Run"})${matched[i]?.id ? ` [ID:${matched[i].id}]` : ""}`));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ create_events: ${err.message}` }] };
      }
    }
  );

  srv.tool("update_event",
    "Update an existing calendar event: name, description, date, time, type, category, duration, distance or load — every field the app event editor can change. Reads the event back and confirms only what was saved.",
    {
      event_id:      z.string().describe("Event ID to update (from get_events [ID:xxx])"),
      name:          z.string().optional().describe("New workout name"),
      description:   z.string().optional().describe("New description (use intervals.icu workout format with - steps)"),
      date:          dateStr.optional().describe("New date YYYY-MM-DD"),
      time:          z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("New start time HH:MM"),
      type:          z.string().optional().describe("New type (Run, Ride, Swim, WeightTraining…)"),
      category:      z.enum(["WORKOUT", "RACE_A", "RACE_B", "RACE_C", "NOTE"]).optional().describe("New category"),
      load:          z.number().min(0).max(2000).optional().describe("New target TSS/load"),
      duration_mins: z.number().min(0).max(1440).optional().describe("New planned duration in minutes"),
      distance_km:   z.number().min(0).max(500).optional().describe("New planned distance in km"),
    },
    async ({ event_id, name, description, date, time, type, category, load, duration_mins, distance_km }) => {
      try {
        const cur = await callIntervals(`/athlete/${ATHLETE_ID}/events/${encodeURIComponent(event_id)}`)
          .catch(() => null);
        const body = {
          ...(name          && { name }),
          ...(description   != null && { description }),
          ...(type          && { type }),
          ...(category      && { category }),
          ...(load          != null && { load }),
          ...(duration_mins != null && { moving_time: duration_mins * 60 }),
          ...(distance_km   != null && { distance: Math.round(distance_km * 1000) }),
        };
        if (date || time) {
          const curDay = String(cur?.start_date_local || "").slice(0, 10);
          const curTime = String(cur?.start_date_local || "").match(/T(\d{2}:\d{2})/)?.[1];
          const newDate = date || curDay;
          if (!newDate) return { content: [{ type: "text", text: "⚠️ No se pudo leer el evento para cambiar su hora." }] };
          const newTime = time || curTime || (dayOfWeek(newDate) === 6 ? "09:00" : "19:00");
          body.start_date_local = `${newDate}T${newTime}:00`;
        }
        if (!Object.keys(body).length)
          return { content: [{ type: "text", text: "⚠️ No hay nada que actualizar." }] };
        await callIntervals(`/athlete/${ATHLETE_ID}/events/${encodeURIComponent(event_id)}`, "PUT", body);
        const back = await callIntervals(`/athlete/${ATHLETE_ID}/events/${encodeURIComponent(event_id)}`)
          .catch(() => null);
        if (!back?.id)
          return { content: [{ type: "text", text: `❌ update_event: el cambio no se verificó al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text:
          `✅ Evento actualizado y verificado: ${back.name || "Evento"} el ${String(back.start_date_local || "").replace("T", " ").slice(0, 16)} (${back.type || back.category || "?"})` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ update_event: ${err.message}` }] };
      }
    }
  );

  srv.tool("delete_event",
    "Delete a planned event by its ID",
    { event_id: z.string().describe("Event ID") },
    async ({ event_id }) => {
      try {
        try {
          await callIntervals(`/athlete/${ATHLETE_ID}/events/${encodeURIComponent(event_id)}`, "DELETE");
        } catch (e) {
          if (!/ 404/.test(e.message)) throw e;
          return { content: [{ type: "text", text: `✅ Evento ${event_id} ya no existía.` }] };
        }
        return { content: [{ type: "text", text: `✅ Evento ${event_id} borrado.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ ${err.message}` }] };
      }
    }
  );

  srv.tool("update_activity",
    "Write post-workout diary data to a completed activity: RPE (1-10), feel (1=muy fuerte … 5=muy flojo), name, description, a free diary note (append_note), a structured diary line (diary_note, stored as [diario] like the app post-workout form and shown in the session detail) or the explicit no-discomfort declaration for that session (sin_molestias=true merges the 'molestias: sin molestias' bit into the existing [diario] line; false removes it — use this when the athlete says he had no discomfort after a concrete session, never log_pain with an invented zone; as current state it supersedes earlier zone records until a later zone record, without writing per-zone zeroes). Reads the activity back and confirms only what was saved. RPE also lets intervals.icu compute load for strength sessions without HR.",
    {
      activity_id: z.string().describe("Activity ID e.g. i139521833"),
      rpe:         z.number().min(1).max(10).optional().describe("Esfuerzo percibido 1-10"),
      feel:        z.number().min(1).max(5).optional().describe("Sensaciones: 1 muy fuerte, 2 fuerte, 3 normal, 4 flojo, 5 muy flojo"),
      name:        z.string().optional().describe("Nuevo nombre"),
      description: z.string().optional().describe("Sustituye la descripción completa"),
      append_note: z.string().optional().describe("Añade una nota libre al final de la descripción existente"),
      diary_note:  z.string().max(500).optional().describe("Línea de diario post-entreno ([diario], como el formulario de la app): series, grupos, sensaciones, técnica, piernas, comodidad…"),
      sin_molestias: z.boolean().optional().describe("true: declara expresamente «sin molestias» tras esta sesión (bit en el [diario], verificado); false: retira esa declaración. No pone a 0 las zonas del registro"),
    },
    async ({ activity_id, rpe, feel, name, description, append_note, diary_note, sin_molestias }) => {
      try {
        // Compatibilidad: el bit escrito a mano en diary_note equivale a
        // sin_molestias=true (se fusiona igual, sin duplicar).
        if (sin_molestias == null && diary_note
            && sanitizeNote(diary_note).split(" · ").map(x => x.trim())
              .includes(NO_PAIN_DIARY_BIT))
          sin_molestias = true;
        const body = {
          ...(rpe  != null && { icu_rpe: Math.round(rpe) }),
          ...(feel != null && { feel: Math.round(feel) }),
          ...(name && { name }),
        };
        if (description != null) body.description = description;
        if (append_note || diary_note || sin_molestias != null) {
          const current = description != null ? description
            : ((await activityGet(activity_id))?.description || ""); // fresco: append no pisa notas recientes
          // El bit «sin molestias» lo pone/quita sin_molestias, no el
          // texto libre del diario: fuera del diary_note para no duplicar.
          const cleanDiary = diary_note
            ? stripNoPainBit(sanitizeNote(diary_note)) : "";
          const additions = [
            append_note ? `📝 ${append_note}` : null,
            cleanDiary ? `[diario] ${cleanDiary}` : null,
          ].filter(Boolean).join("\n");
          let next = additions
            ? `${current ? current + "\n" : ""}${additions}` : current;
          if (sin_molestias != null) next = mergeNoPainBit(next, sin_molestias);
          if (next !== current || description != null) body.description = next;
        }
        if (!Object.keys(body).length && sin_molestias == null)
          return { content: [{ type: "text", text: "⚠️ No hay nada que actualizar." }] };
        if (Object.keys(body).length) {
          try { await callIntervals(`/activity/${encodeURIComponent(activity_id)}`, "PUT", body); }
          catch (e) {
            if (!/ 404/.test(e.message)) throw e;
            await callIntervals(`/activity/${encodeURIComponent(cleanId(activity_id))}`, "PUT", body);
          }
        }
        invalidateActivity(activity_id);
        const back = await activityGet(activity_id).catch(() => null);
        const cleanDiaryBack = diary_note
          ? stripNoPainBit(sanitizeNote(diary_note)) : "";
        const diaryOk = !cleanDiaryBack
          || String(back?.description || "").includes(cleanDiaryBack);
        const noPainOk = sin_molestias == null
          || (painStatusOfActivity(back) === "sin_molestias") === sin_molestias;
        if (!back?.id || !diaryOk || !noPainOk)
          return { content: [{ type: "text", text: `❌ update_activity: el cambio no se verificó al leer de vuelta; no lo des por hecho.` }] };
        const parts = [rpe != null && `RPE ${rpe}`, feel != null && `feel ${feel}`, name && "nombre", diary_note && "diario",
          sin_molestias === true && "sin molestias declarado",
          sin_molestias === false && "sin molestias retirado",
          (description != null || append_note) && "descripción"].filter(Boolean);
        return { content: [{ type: "text", text: `✅ Actividad actualizada y verificada: ${parts.join(", ")}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ update_activity: ${err.message}` }] };
      }
    }
  );

  srv.tool("update_wellness",
    "Update wellness for a day: HRV, resting HR, sleep, weight, fatigue, mood, motivation, soreness, notes",
    {
      date:        dateStr.describe("Date YYYY-MM-DD"),
      hrv:         z.number().positive().max(500).optional(),
      resting_hr:  z.number().positive().max(220).optional(),
      sleep_secs:  z.number().min(0).max(86400).optional().describe("Seconds (7h=25200)"),
      sleep_score: z.number().min(0).max(100).optional().describe("0-100"),
      weight:      z.number().positive().max(500).optional().describe("kg"),
      fatigue:     z.number().min(1).max(10).optional().describe("1-10"),
      mood:        z.number().min(1).max(10).optional().describe("1-10"),
      motivation:  z.number().min(1).max(10).optional().describe("1-10"),
      soreness:    z.number().min(1).max(10).optional().describe("1-10"),
      notes:       z.string().optional(),
    },
    async ({ date, hrv, resting_hr, sleep_secs, sleep_score, weight, fatigue, mood, motivation, soreness, notes }) => {
      try {
        const body = {
          id: date,
          ...(hrv         != null && { hrv }),
          ...(resting_hr  != null && { restingHR: resting_hr }),
          ...(sleep_secs  != null && { sleepSecs: sleep_secs }),
          ...(sleep_score != null && { sleepScore: sleep_score }),
          ...(weight      != null && { weight }),
          ...(fatigue     != null && { fatigue }),
          ...(mood        != null && { mood }),
          ...(motivation  != null && { motivation }),
          ...(soreness    != null && { soreness }),
          ...(notes                != null && { notes }),
        };
        if (Object.keys(body).length <= 1)
          return { content: [{ type: "text", text: "⚠️ No hay nada que actualizar." }] };
        await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT", body);
        const back = toArray(await callIntervals(
          `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
        const checks = [["hrv", hrv], ["restingHR", resting_hr], ["sleepSecs", sleep_secs],
          ["sleepScore", sleep_score], ["weight", weight], ["fatigue", fatigue],
          ["mood", mood], ["motivation", motivation], ["soreness", soreness]]
          .filter(([, v]) => v != null);
        if (checks.some(([k, v]) => Number(back[k]) !== Number(v)))
          return { content: [{ type: "text", text: `❌ update_wellness: el cambio del ${date} no se verificó al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text: `✅ Wellness actualizado y verificado para ${date}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ ${err.message}` }] };
      }
    }
  );

  srv.tool("update_sport_settings",
    "Update running thresholds in intervals.icu after a test or race: LTHR, max HR, threshold pace / Critical Speed (m:ss per km), D'. HR zones are rescaled proportionally to the new LTHR. All analysis tools use the new zones automatically.",
    {
      lthr:           z.number().positive().max(230).optional().describe("Nueva FC umbral (bpm)"),
      max_hr:         z.number().positive().max(240).optional().describe("Nueva FC máxima (bpm)"),
      threshold_pace: z.string().optional().describe("Nuevo ritmo umbral / CS en formato m:ss por km (ej: '4:02')"),
      d_prime:        z.number().min(0).max(2000).optional().describe("Nuevo D' en metros"),
      rescale_hr_zones: z.boolean().optional().describe("Reescalar zonas FC al nuevo LTHR (default: true)"),
      hr_zones:       z.array(z.number().positive().max(240)).min(3).max(10).optional().describe("Fijar zonas FC explícitas: límites superiores en bpm, el último = FC máx. Ej: [140,155,170,185,200]"),
    },
    async ({ lthr, max_hr, threshold_pace, d_prime, rescale_hr_zones = true, hr_zones }) => {
      try {
        const cfg = await getRunConfig(true);
        if (!cfg?.id) return { content: [{ type: "text", text: "❌ No se encontró la configuración de running en intervals." }] };
        const body = {};
        const before = [], after = [];
        if (lthr != null)   { body.lthr = lthr;     before.push(`LTHR ${cfg.lthr ?? "?"}`);  after.push(`LTHR ${lthr}`); }
        if (max_hr != null) { body.max_hr = max_hr; before.push(`FCmax ${cfg.max_hr ?? "?"}`); after.push(`FCmax ${max_hr}`); }
        if (threshold_pace) {
          const mps = paceStrToMps(threshold_pace);
          if (!mps) return { content: [{ type: "text", text: `❌ Formato de ritmo no válido: "${threshold_pace}" (usa m:ss, ej 4:02)` }] };
          body.threshold_pace = mps;
          before.push(`CS ${cfg.threshold_pace ? fmtSecs(1000 / cfg.threshold_pace) : "?"}/km`);
          after.push(`CS ${threshold_pace}/km`);
        }
        if (d_prime != null) { body.w_prime = d_prime; before.push(`D' ${cfg.w_prime ?? "?"}`); after.push(`D' ${d_prime}`); }
        let newZones = null;
        if (hr_zones?.length) {
          const sorted = [...hr_zones].map(Number);
          if (sorted.some((v, i) => i > 0 && v <= sorted[i - 1])) return { content: [{ type: "text", text: "❌ Las zonas deben ser límites superiores crecientes." }] };
          newZones = sorted;
          body.hr_zones = sorted;
          if (Array.isArray(cfg.hr_zone_names)) {
            const DEF5 = ["Recovery", "Endurance", "Tempo", "Threshold", "Interval"];
            body.hr_zone_names = sorted.length === 5 ? DEF5 : zoneNames(sorted.length);
          }
          before.push(`zonas FC ${(cfg.hr_zones || []).join("/")}`);
          after.push(`zonas FC ${sorted.join("/")}`);
        }
        if (!Object.keys(body).length) return { content: [{ type: "text", text: "⚠️ No hay nada que actualizar." }] };

        const effLthr = lthr ?? cfg.lthr, effMax = max_hr ?? cfg.max_hr;
        if (effLthr != null && effMax != null && effLthr >= effMax)
          return { content: [{ type: "text", text: "❌ El LTHR debe ser menor que la FC máxima." }] };
        if (!newZones && rescale_hr_zones && Array.isArray(cfg.hr_zones) && cfg.hr_zones.length && (lthr != null || max_hr != null)) {
          const ratio = lthr != null && cfg.lthr ? lthr / cfg.lthr : 1;
          newZones = cfg.hr_zones.map((z, i, arr) => i === arr.length - 1 ? (max_hr ?? cfg.max_hr ?? z) : Math.round(z * ratio));
          if (newZones.some((v, i) => i > 0 && v <= newZones[i - 1]))
            return { content: [{ type: "text", text: "❌ Las zonas reescaladas no quedan crecientes: pasa hr_zones explícitas." }] };
          body.hr_zones = newZones;
        }
        await callIntervals(`/athlete/${ATHLETE_ID}/sport-settings/${cfg.id}`, "PUT", body);
        zoneCache = { at: 0, upper: null, cfg: null }; // invalida caché
        const saved = await getRunConfig(true).catch(() => null);
        const verified = saved && (lthr == null || Number(saved.lthr) === Number(lthr))
          && (max_hr == null || Number(saved.max_hr) === Number(max_hr))
          && (d_prime == null || Number(saved.w_prime) === Number(d_prime));
        if (!verified)
          return { content: [{ type: "text", text: `❌ update_sport_settings: el cambio no se verificó al leer de vuelta; no lo des por hecho.` }] };
        const L = [`✅ Umbrales de running actualizados y verificados`, `   Antes:   ${before.join(" · ")}`, `   Después: ${after.join(" · ")}`];
        if (newZones) L.push(`   Zonas FC (límites superiores): ${newZones.join(" / ")}`);
        L.push(`   Sincroniza también el perfil de la app (fc_max, lthr, cs, d_prime, zonas_fc) con update_app_profile para que no queden dos verdades.`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ update_sport_settings: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_best_efforts",
    "Best efforts over standard distances (1k, 3k, 5k, 10k, 15k, half, 30k, marathon) computed from recent run streams. Same calculation and default window (180 days) as the app's best-marks card, so the marks match. For race predictions use get_race_prediction (unified model), not a Riegel extrapolation from here. Slow (~10-30 s): use for monthly load reviews or after races, not daily.",
    {
      days:           z.number().int().min(1).max(180).optional().describe("Días hacia atrás (default: 180, como la app; máx: 180)"),
      max_activities: z.number().int().min(1).max(80).optional().describe("Máximo de actividades a analizar (default: 60, como la app; máx: 80)"),
    },
    async ({ days = 180, max_activities = 60 }) => {
      try {
        const nDays = Math.min(days, 180);
        const { best, acts } = await computeBestEfforts(nDays, max_activities);
        if (!acts.length) return { content: [{ type: "text", text: "No hay carreras en ese periodo." }] };
        const DIST = [[1000,"1 km"],[3000,"3 km"],[5000,"5 km"],[10000,"10 km"],[15000,"15 km"],[21097.5,"Media"],[30000,"30 km"],[42195,"Maratón"]];
        const L = [`🏅 MEJORES ESFUERZOS — últimos ${nDays} días (${acts.length} carreras analizadas)`, ``];
        for (const [m, label] of DIST) {
          const b = best[m];
          if (!b) continue;
          L.push(`   ${label.padEnd(6)} ${fmtSecs(b.t).padStart(8)}  (${fmtSecs(b.t / (m / 1000))}/km)  ${b.date} · ${b.a.name || ""}`);
        }
        L.push(``, `🔮 Para predicciones de carrera usa get_race_prediction: es el modelo unificado de la tarjeta de Hoy.`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_best_efforts: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_mp_trend",
    "Target-pace readiness indicator: every continuous segment inside a grade-adjusted pace band around the target pace (band derived as target -11 s/km to target +9 s/km unless pace_fast/pace_slow are given) over the last N days, with pace, HR, HR normalised to the target pace, decoupling, elevation and start km (fatigue context), plus the trend of the HR cost of the target pace. Target pace comes from target_pace or the TARGET_PACE env var. Cached per activity: only new runs are processed.",
    {
      target_pace: z.string().optional().describe("Ritmo objetivo m:ss/km (default: variable TARGET_PACE del servidor; obligatorio si no está definida)"),
      pace_fast:   z.string().optional().describe("Límite rápido de la banda m:ss/km, ritmo GAP (default: ritmo objetivo −11 s/km)"),
      pace_slow:   z.string().optional().describe("Límite lento de la banda m:ss/km, ritmo GAP (default: ritmo objetivo +9 s/km)"),
      days:        z.number().int().min(1).max(180).optional().describe("Días hacia atrás (default: 90, máx: 180)"),
      min_km:      z.number().positive().max(100).optional().describe("Longitud mínima del tramo en km (default: 2)"),
      include_treadmill: z.boolean().optional().describe("Incluir cinta/VirtualRun (default: false)"),
    },
    async (args) => {
      try {
        const r = await computeMpTrend(args);
        if (r.error) return { content: [{ type: "text", text: r.error }] };
        return { content: [{ type: "text", text: mpTrendLines(r, { table: true }).join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_mp_trend: ${err.message}` }] };
      }
    }
  );

  srv.tool("project_fitness",
    "Project CTL/ATL/TSB day by day until a date (default: next race). Uses actual loads so far, planned calendar events (their load, or estimated from duration with the athlete's own load-per-hour), and for weeks without planned events the weekly loads you pass (weekly_loads) or, by default, the average of the last 4 weeks. Reports the last 8 weeks of real load for calibration, a weekly table and the morning form (CTL/TSB) on key dates.",
    {
      until:        dateStr.optional().describe("Fecha final YYYY-MM-DD (default: variable RACE_DATE del servidor; obligatoria si no está definida)"),
      weekly_loads: z.array(z.number().min(0).max(5000)).max(104).optional().describe("Carga semanal (TSS) para cada semana SIN entrenos planificados, en orden. Si faltan semanas se repite la última"),
      key_dates:    z.array(dateStr).max(20).optional().describe("Fechas clave YYYY-MM-DD para mostrar la forma de esa mañana (carreras)"),
      day_pattern:  z.array(z.number().min(0).max(1)).length(7).optional().describe("Reparto de la carga semanal lun→dom (default: [0.13,0.18,0.05,0.17,0.13,0.34,0])"),
    },
    async ({ until, weekly_loads, key_dates, day_pattern }) => {
      try {
        until = until || RACE_DATE;
        if (!until) return { content: [{ type: "text", text: "❌ Falta la fecha final: pasa until (YYYY-MM-DD) o define RACE_DATE en el servidor." }] };
        const d = today();
        if (until <= d) return { content: [{ type: "text", text: "❌ La fecha final debe ser futura." }] };
        if (daysBetween(d, until) > 730) return { content: [{ type: "text", text: "❌ La fecha final no puede estar a más de 2 años." }] };
        const pattern = day_pattern || [0.13, 0.18, 0.05, 0.17, 0.13, 0.34, 0];
        const psum = pattern.reduce((a, b) => a + b, 0) || 1;
        const histStart = addDays(mondayOf(d), -56);

        const [wData, aData, eData] = await Promise.all([
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(d, -3), newest: d })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/activities?${new URLSearchParams({ oldest: histStart, newest: d })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: histStart, newest: until })}`),
        ]);

        // Punto de partida: CTL/ATL al final de ayer
        const wl = toArray(wData, "wellness").filter(w => w.ctl != null && w.id < d).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const base = wl[wl.length - 1];
        if (!base) return { content: [{ type: "text", text: "❌ No hay CTL/ATL recientes en wellness." }] };
        let ctl = base.ctl, atl = base.atl;
        let cursor = addDays(base.id, 1);

        // Cargas reales y ratio carga/hora por tipo (calibración con sus propios datos)
        const acts = toArray(aData, "activities");
        const actual = {}; const perType = {};
        acts.forEach(a => {
          const day = (a.start_date_local || "").split("T")[0];
          const ld = firstDefined(a.icu_training_load, a.tss) || 0;
          actual[day] = (actual[day] || 0) + ld;
          const key = /run/i.test(a.type || "") ? "Run" : (a.type || "Other");
          if (!perType[key]) perType[key] = { load: 0, secs: 0 };
          perType[key].load += ld; perType[key].secs += a.moving_time || 0;
        });
        const lph = (type) => {
          const key = /run/i.test(type || "Run") ? "Run" : type;
          const p = perType[key];
          return p && p.secs > 1800 ? p.load / (p.secs / 3600) : (key === "Run" ? 60 : 20);
        };

        // Historial semanal (8 semanas completas)
        const weeks = [];
        for (let w = 8; w >= 1; w--) {
          const mon = addDays(mondayOf(d), -7 * w);
          let ld = 0, km = 0;
          acts.forEach(a => {
            const day = (a.start_date_local || "").split("T")[0];
            if (day >= mon && day <= addDays(mon, 6)) { ld += firstDefined(a.icu_training_load, a.tss) || 0; if (/run/i.test(a.type || "")) km += (a.distance || 0) / 1000; }
          });
          weeks.push({ mon, ld, km });
        }
        const avg4 = mean(weeks.slice(-4).map(w => w.ld));

        // Calibración: intervals calcula la carga de los entrenos PLANIFICADOS con otro modelo (por ritmo)
        // que puede diferir mucho de la carga real (por FC). Factor = real / planificado en semanas pasadas.
        const allEvents = toArray(eData, "events").filter(e => !e.category || e.category === "WORKOUT");
        let pastPlanned = 0, pastActual = 0;
        weeks.forEach(w => {
          let pl = 0;
          allEvents.forEach(e => {
            const day = (e.start_date_local || "").split("T")[0];
            if (day >= w.mon && day <= addDays(w.mon, 6)) pl += firstDefined(e.icu_training_load, e.load) || 0;
          });
          if (pl > 0 && w.ld > 0) { pastPlanned += pl; pastActual += w.ld; }
        });
        const calib = pastPlanned > 0 ? Math.max(0.4, Math.min(1.5, pastActual / pastPlanned)) : 1;

        // Entrenos planificados (futuros)
        const planned = {}; let lastPlanned = null, estimated = 0;
        allEvents.forEach(e => {
          const day = (e.start_date_local || "").split("T")[0];
          if (day < d) return;
          let ld = firstDefined(e.icu_training_load, e.load);
          if (ld != null) ld *= calib;
          else if (e.moving_time) { ld = e.moving_time / 3600 * lph(e.type); estimated++; }
          if (ld == null) return;
          planned[day] = (planned[day] || 0) + ld;
          if (!lastPlanned || day > lastPlanned) lastPlanned = day;
        });
        // Semanas genéricas: a partir del lunes siguiente al último entreno planificado (o del lunes que viene)
        const genericFrom = addDays(mondayOf(lastPlanned && lastPlanned >= d ? lastPlanned : d), 7);

        const kc = 1 - Math.exp(-1 / 42), ka = 1 - Math.exp(-1 / 7);
        const series = {}; const weekRows = []; let wkLoad = 0;
        let genericIdx = -1, lastGenericMon = null;
        while (cursor <= until) {
          let ld;
          if (cursor < d) ld = actual[cursor] || 0;
          else if (cursor === d && actual[cursor]) ld = actual[cursor];
          else if (cursor < genericFrom) ld = planned[cursor] || 0;
          else {
            const mon = mondayOf(cursor);
            if (mon !== lastGenericMon) { genericIdx++; lastGenericMon = mon; }
            const wk = weekly_loads?.length ? weekly_loads[Math.min(genericIdx, weekly_loads.length - 1)] : avg4;
            const dow = dayOfWeek(cursor); // 0=dom
            ld = wk * pattern[dow === 0 ? 6 : dow - 1] / psum;
          }
          series[cursor] = { ctlPrev: ctl, atlPrev: atl };
          ctl += (ld - ctl) * kc; atl += (ld - atl) * ka;
          wkLoad += ld;
          if (dayOfWeek(cursor) === 0 || cursor === until) {
            weekRows.push({ end: cursor, ld: wkLoad, ctl, atl, src: cursor < genericFrom ? "plan" : "supuesto" });
            wkLoad = 0;
          }
          cursor = addDays(cursor, 1);
        }

        const L = [`🔮 PROYECCIÓN DE CARGA hasta ${until}`, `   Punto de partida (${base.id}): CTL ${fmt1(base.ctl)} · ATL ${fmt1(base.atl)}`, ``, `📚 CARGA REAL — últimas 8 semanas`];
        weeks.forEach(w => L.push(`   sem ${w.mon}: ${fmt0(w.ld)} TSS · ${w.km.toFixed(0)} km`));
        L.push(`   Media últimas 4 semanas: ${fmt0(avg4)} TSS/semana · carrera ≈ ${fmt0(lph("Run"))} TSS/h`);
        const kmTot = weeks.reduce((a, w) => a + w.km, 0), ldTot = weeks.reduce((a, w) => a + w.ld, 0);
        if (kmTot > 0) L.push(`   Conversión real: ${(ldTot / kmTot).toFixed(1)} TSS por km (útil para traducir km planificados a carga)`);
        L.push(`   Calibración carga planificada → real: ×${calib.toFixed(2)}${pastPlanned > 0 ? "" : " (sin histórico de planificados)"}`);
        L.push(``, `📅 PROYECCIÓN SEMANAL (fin de semana, domingo)`, `   semana      | carga | CTL  | ATL  | TSB   | origen`);
        weekRows.forEach(r => L.push(`   ${r.end} | ${fmt0(r.ld).padStart(5)} | ${fmt1(r.ctl).padStart(4)} | ${fmt1(r.atl).padStart(4)} | ${fmt1(r.ctl - r.atl).padStart(5)} | ${r.src}`));
        const peak = weekRows.reduce((m, r) => r.ctl > m.ctl ? r : m, weekRows[0]);
        L.push(`   Pico de CTL: ${fmt1(peak.ctl)} (semana que acaba el ${peak.end})`);

        const kd = [...new Set([...(key_dates || []), until])].filter(x => series[x]).sort();
        if (kd.length) {
          L.push(``, `🏁 FORMA LA MAÑANA DE LAS FECHAS CLAVE`);
          kd.forEach(x => { const s = series[x]; const tsb = s.ctlPrev - s.atlPrev; L.push(`   ${x}: CTL ${fmt1(s.ctlPrev)} · TSB ${fmt1(tsb)} ${tsb >= 8 && tsb <= 15 ? "🎯" : tsb > 15 ? "🟢 (muy fresco)" : tsb >= 0 ? "🟡" : "🟠"}`); });
        }
        L.push(``, `ℹ️ Semanas "plan" = entrenos del calendario${estimated ? ` (${estimated} con carga estimada por duración)` : ""}; "supuesto" = ${weekly_loads?.length ? "cargas indicadas" : "media de las últimas 4 semanas"}. Modelo exponencial 42/7 días; puede diferir ±1 punto de intervals.`);
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ project_fitness: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_macrocycle",
    "Generic macrocycle view from goals you pass in (nothing is stored server-side): weeks to each goal, suggested phase for the main goal (recovery ≤14 d after a race; taper ≤3 weeks out; specific ≤8; build ≤16; base ≤26; general beyond), recent real volume/load from intervals vs what the phase calls for, current CTL/ATL/TSB, and generic milestones (test, B race, peak week, taper start). Pass goals from the athlete's own plan; without goals it asks for them instead of inventing any.",
    {
      goals: z.array(z.object({
        name: z.string().describe("Nombre del objetivo (lo pone el cliente; no se guarda)"),
        date: dateStr.describe("YYYY-MM-DD"),
        priority: z.enum(["A", "B", "C"]).optional().describe("A = principal (default: B)"),
        type: z.string().optional().describe("Tipo libre: maratón, 10k, triatlón…"),
      })).max(20).optional().describe("Objetivos del atleta, desde su plan privado"),
      reference_date: dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
      last_race_date: dateStr.optional().describe("Última carrera disputada, para detectar recuperación post-carrera"),
    },
    async ({ goals, reference_date, last_race_date }) => {
      try {
        if (!goals?.length) return { content: [{ type: "text", text: "❌ Falta goals: pasa la lista de objetivos [{name, date, priority}] desde el plan del atleta. El servidor no guarda objetivos ni inventa ninguno." }] };
        const ref = reference_date || today();
        const sorted = goals.map(g => ({ ...g, priority: g.priority || "B", days: daysBetween(ref, g.date) }))
          .sort((a, b) => a.date.localeCompare(b.date));
        const future = sorted.filter(g => g.days >= 0);
        const main = future.filter(g => g.priority === "A")[0] || future[0] || sorted[sorted.length - 1];
        const sinceRace = last_race_date ? daysBetween(last_race_date, ref) : null;
        const phase = macrocyclePhase(main.days, sinceRace);

        const [acts, wData] = await Promise.all([
          listActivities(addDays(ref, -35), ref),
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(ref, -7), newest: ref })}`).catch(() => []),
        ]);
        const weeks = weeklyTotals(acts, ref, 5);
        const cur = weeks[weeks.length - 1], prev = weeks.slice(0, -1);
        const avgKm = mean(prev.map(w => w.km)), avgLoad = mean(prev.map(w => w.load));
        const wl = toArray(wData, "wellness").filter(w => w.ctl != null && w.id <= ref).sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const fit = wl[wl.length - 1];

        const L = [`🗓️ MACROCICLO — referencia ${ref}`, ``, `🎯 OBJETIVOS`];
        sorted.forEach(g => L.push(`   ${g.date} · ${g.name}${g.type ? ` (${g.type})` : ""} [${g.priority}] — ${g.days < 0 ? `hace ${-g.days} días` : g.days === 0 ? "HOY" : `en ${g.days} días (${(g.days / 7).toFixed(1)} semanas)`}${g === main ? " ← principal" : ""}`));
        L.push(``, `🧭 FASE SUGERIDA: ${phase.name} — ${phase.focus}`);
        L.push(`   Umbrales genéricos: taper ≤3 sem · específico ≤8 · construcción ≤16 · base ≤26 · general >26 (al objetivo principal).`);

        L.push(``, `📏 VOLUMEN Y CARGA RECIENTES (reales, intervals)`);
        weeks.forEach((w, i) => L.push(`   sem ${w.mon}: ${w.km.toFixed(1)} km · carga ${fmt0(w.load)} · ${w.runs} carreras${i === weeks.length - 1 ? " (en curso)" : ""}`));
        if (fit) L.push(`   CTL ${fmt1(fit.ctl)} · ATL ${fmt1(fit.atl)} · TSB ${fmt1(fit.ctl - fit.atl)} (${fit.id})`);

        // Lectura frente a la fase (reglas genéricas, sin prescribir km concretos)
        const notes = [];
        if (avgLoad > 0 && cur.load > avgLoad * 1.15 && phase.key !== "recovery")
          notes.push(`la carga de la semana en curso ya supera en >15% la media de las 4 anteriores: vigilar progresión`);
        if (phase.key === "taper" && avgLoad > 0 && cur.load > avgLoad * 0.85)
          notes.push(`en taper la carga debería bajar con claridad frente a las semanas previas; de momento no se ve esa descarga`);
        if (phase.key === "recovery" && cur.km > 0)
          notes.push(`en recuperación el volumen debería ser mínimo o sin impacto hasta cumplir los criterios del plan del atleta`);
        if ((phase.key === "base" || phase.key === "build") && avgKm > 0 && cur.km < avgKm * 0.6)
          notes.push(`volumen muy por debajo de la tendencia en fase de ${phase.name}: si no es semana de descarga o interrupción, hay margen de progresión`);
        if (phase.key === "specific")
          notes.push(`en específico, las sesiones que mandan son las clave a ritmo del objetivo y la tirada específica; el resto protege esas sesiones`);
        L.push(``, `🔍 LECTURA`, ...(notes.length ? notes.map(n => `   • ${n}`) : [`   • Sin desvíos evidentes frente a lo esperable en fase de ${phase.name}.`]));

        if (main.days > 0) {
          const ms = [
            ["test de recalibración (si el plan lo contempla)", addDays(main.date, -63)],
            ["carrera B / ensayo", addDays(main.date, -35)],
            ["semana pico", addDays(main.date, -21)],
            ["inicio de taper", addDays(main.date, -18)],
          ].filter(([, d]) => d > ref);
          if (ms.length) L.push(``, `📌 HITOS GENÉRICOS hacia ${main.name}`, ...ms.map(([n, d]) => `   ${d} · ${n}`));
        }
        L.push(``, JSON.stringify({ reference_date: ref, main_goal: { name: main.name, date: main.date, days: main.days }, phase: phase.key, weeks }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_macrocycle: ${err.message}` }] };
      }
    }
  );

  srv.tool("analyze_threshold_test",
    "Analyse one or two maximal test efforts (activity IDs) and PROPOSE thresholds — writes nothing. With two efforts of different duration it computes Critical Speed and D' (CS=(d2-d1)/(t2-t1)), estimates VAM from a short maximal effort, derives pace zones and suggests update_sport_settings parameters, with test-quality warnings (efforts too similar/short/long, implausible D', low HR, heat). Effort duration/distance are taken from explicit parameters, else the main interval of the activity, else the whole activity. With one effort it gives the estimate possible and says which second effort is missing.",
    {
      efforts: z.array(z.object({
        activity_id: z.string().describe("ID de la actividad del test"),
        duration_secs: z.number().positive().max(7200).optional().describe("Duración del esfuerzo máximo si no se deduce bien"),
        distance_m: z.number().positive().max(100000).optional().describe("Distancia del esfuerzo máximo en metros si no se deduce bien"),
        label: z.string().optional().describe("Etiqueta libre, ej. 'corto' / 'largo'"),
      })).min(1).max(2).describe("Uno o dos esfuerzos máximos de test"),
    },
    async ({ efforts }) => {
      try {
        const es = [];
        for (const e of efforts) es.push(await resolveTestEffort(e));
        es.sort((a, b) => a.secs - b.secs);
        const cfg = await getRunConfig().catch(() => null);
        const warnings = [];
        const L = [`🧪 ANÁLISIS DE TEST — propuesta, no se ha escrito nada en intervals`, ``];
        es.forEach(e => L.push(`   ${e.label} (${e.date}) [ID:${e.activity_id}]: ${fmtSecs(e.secs)} · ${(e.dist / 1000).toFixed(2)} km · ${fmtSecs(e.pace)}/km${e.hrAvg ? ` · FC ${fmt0(e.hrAvg)}/${fmt0(e.hrMax)}` : ""} · fuente: ${e.source}`));
        es.forEach(e => {
          if (e.secs < 180) warnings.push(`${e.label}: esfuerzo de ${fmtSecs(e.secs)} demasiado corto para CS (mínimo orientativo 3 min); sirve como referencia de velocidad, no de umbral`);
          if (e.secs > 1800) warnings.push(`${e.label}: esfuerzo de ${fmtSecs(e.secs)} demasiado largo para el modelo CS/D' (máximo orientativo 30 min)`);
          if (e.temp != null && e.temp >= 28) warnings.push(`${e.label}: ${fmt0(e.temp)}°C; el calor deprime el resultado, interpretarlo como suelo, no como techo`);
          if (cfg?.max_hr && e.hrMax && e.hrMax < cfg.max_hr * 0.85) warnings.push(`${e.label}: FC máxima del esfuerzo (${fmt0(e.hrMax)}) muy por debajo de la FC máx configurada (${cfg.max_hr}); ¿esfuerzo realmente máximo?`);
        });

        let proposal = null;
        if (es.length === 2) {
          const [a, b] = es;
          if (b.secs / a.secs < 1.4) warnings.push(`esfuerzos demasiado parecidos en duración (${fmtSecs(a.secs)} vs ${fmtSecs(b.secs)}): el cálculo de CS/D' es inestable; mejor ratio ≥1,8 (ej. 4-6 min y 10-15 min)`);
          if (Math.abs(daysBetween(a.date, b.date)) > 21) warnings.push(`esfuerzos separados ${Math.abs(daysBetween(a.date, b.date))} días: la forma puede haber cambiado entre ambos`);
          if (b.speed >= a.speed) warnings.push(`el esfuerzo largo no es más lento que el corto: o el corto no fue máximo o hay error de distancia/duración`);
          const cs = b.secs > a.secs ? (b.dist - a.dist) / (b.secs - a.secs) : NaN;
          const dPrime = a.dist - cs * a.secs;
          if (Number.isFinite(cs) && cs > 0) {
            const csSecs = 1000 / cs;
            if (csSecs < 150 || csSecs > 480) warnings.push(`CS resultante ${fmtSecs(csSecs)}/km fuera de rango plausible: revisar datos del test`);
            if (dPrime < 0) warnings.push(`D' negativo (${fmt0(dPrime)} m): el esfuerzo corto probablemente no fue máximo o el largo fue demasiado bueno`);
            if (dPrime > 400) warnings.push(`D' muy alto (${fmt0(dPrime)} m): típico si el esfuerzo corto fue desproporcionadamente bueno o el largo flojo`);
            const vam = a.secs >= 180 && a.secs <= 480 ? a.speed : null;
            // LTHR solo desde esfuerzos máximos de 20-30 min: la FC media de un esfuerzo
            // más largo (media maratón, maratón) queda muy por debajo del umbral y
            // aplicarla hundiría las zonas de FC.
            const lthr = b.secs >= 1200 && b.secs <= 1800 && b.hrAvg ? Math.round(b.hrAvg) : null;
            L.push(``, `🎯 RESULTADO`);
            L.push(`   Critical Speed: ${fmtSecs(csSecs)}/km (${cs.toFixed(2)} m/s) · D': ${fmt0(dPrime)} m`);
            if (vam) L.push(`   VAM estimada (esfuerzo corto máximo): ${fmtSecs(1000 / vam)}/km — aproximación; un test VAM dedicado la afina`);
            if (lthr) L.push(`   LTHR sugerida: ~${lthr} bpm (FC media de un esfuerzo máximo de 20-30 min; validar con sensaciones y series conocidas)`);
            else if (b.secs > 1800) L.push(`   LTHR: sin propuesta (el esfuerzo largo dura ${fmtSecs(b.secs)}; la FC media de esfuerzos de más de 30 min subestima el umbral y no debe usarse como LTHR)`);
            else L.push(`   LTHR: sin propuesta (hace falta un esfuerzo máximo de 20-30 min con FC para estimarla)`);
            L.push(`   Zonas de ritmo desde la CS: ${paceZonesFromCs(csSecs)}`);
            if (cfg?.threshold_pace) L.push(`   CS configurada ahora: ${fmtSecs(1000 / cfg.threshold_pace)}/km → propuesta ${fmtSecs(csSecs)}/km`);
            proposal = { threshold_pace: fmtSecs(csSecs), d_prime: Math.max(0, Math.round(dPrime)), ...(lthr ? { lthr } : {}) };
            L.push(``, `📝 Parámetros propuestos para update_sport_settings (aplicar solo tras confirmación):`, `   ${JSON.stringify(proposal)}`);
          } else warnings.push(`CS no calculable con estos datos`);
        } else {
          const e = es[0];
          L.push(``, `🎯 ESTIMACIÓN CON UN SOLO ESFUERZO`);
          if (e.secs <= 480) {
            L.push(`   Velocidad del esfuerzo: ${fmtSecs(e.pace)}/km ≈ VAM si fue máximo y de 3-8 min.`);
            L.push(`   CS orientativa: ${fmtSecs(e.pace / 0.92)}-${fmtSecs(e.pace / 0.88)}/km (88-92% de la VAM; rango amplio, no aplicar como umbral sin segundo esfuerzo).`);
            L.push(`   Falta: un esfuerzo máximo de 10-15 min en los próximos días para cerrar CS y D'.`);
          } else {
            L.push(`   Ritmo del esfuerzo: ${fmtSecs(e.pace)}/km. En esfuerzos de 20-30 min máximos, la CS suele estar en ese ritmo o 1-3% más rápida.`);
            L.push(`   Falta: un esfuerzo máximo corto de 3-6 min para cerrar CS, D' y VAM.`);
          }
        }
        if (warnings.length) L.push(``, `⚠️ CALIDAD DEL TEST`, ...warnings.map(w => `   • ${w}`));
        else L.push(``, `✅ Sin avisos de calidad del test.`);
        L.push(``, JSON.stringify({ efforts: es.map(e => ({ activity_id: e.activity_id, secs: e.secs, dist_m: e.dist, pace: fmtSecs(e.pace) })), proposal, warnings }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ analyze_threshold_test: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_adaptation_proposal",
    "Concrete adaptation proposal for the current week — writes nothing. Crosses readiness (same traffic light as the briefing), planned vs done so far this week, recent load trend and the sessions still to come, and returns numbered changes (move / trim / substitute / keep) each with its reason and the exact update_event/create_events call to apply it after the athlete confirms. Generic rules, parameterisable: untouchable dates are never moved to or from, key event IDs are protected from trimming except on red, missed sessions are not stacked on top of equivalent ones already planned.",
    {
      date: dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
      untouchable_dates: z.array(dateStr).max(31).optional().describe("Fechas que no se pueden mover ni recibir sesiones movidas"),
      key_event_ids: z.array(z.string()).max(31).optional().describe("IDs de eventos clave a proteger de recortes"),
      max_load_increase_pct: z.number().min(0).max(100).optional().describe("Subida máxima de carga semanal tolerada vs media previa (default: 15)"),
    },
    async ({ date, untouchable_dates = [], key_event_ids = [], max_load_increase_pct = 15 }) => {
      try {
        const ref = date || today();
        const mon = mondayOf(ref), sun = addDays(mon, 6);
        const [acts, evData, wData] = await Promise.all([
          listActivities(addDays(mon, -28), sun),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: mon, newest: addDays(sun, 7) })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(ref, -31), newest: ref })}`),
        ]);
        const events = toArray(evData, "events").filter(e => !e.category || e.category === "WORKOUT" || String(e.category).startsWith("RACE"))
          .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
        const wl = toArray(wData, "wellness").sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const evDate = (e) => (e.start_date_local || "").split("T")[0];
        const untouchable = new Set(untouchable_dates);
        const keyIds = new Set(key_event_ids.map(String));

        const main = mainSessionOf(events, ref);
        const yRpe = yesterdayRpeOf(acts, ref);
        const garmin = await fetchGarminSummary(2).catch(() => null);
        const rd = assessReadiness({ d: ref, wl, sessionType: main ? main.t : "rest", yRpe, garmin });

        const weeks = weeklyTotals(acts, ref, 5);
        const curLoad = weeks[weeks.length - 1].load;
        const avgPrevLoad = mean(weeks.slice(0, -1).map(w => w.load));
        const remaining = events.filter(e => evDate(e) >= ref && evDate(e) <= sun);
        const pastPlanned = events.filter(e => evDate(e) >= mon && evDate(e) < ref);
        // Mismo estado que la app: hecha al día siguiente cuenta hecha y
        // una duda de emparejamiento no se propone recuperar como perdida.
        const pastOutcomes = new Map(adherenceOutcomes(pastPlanned, acts, ref)
          .map(o => [String(o.event_id), o]));
        const missed = pastPlanned.filter(e => {
          const o = pastOutcomes.get(String(e.id));
          return o?.status === "saltada" && !o.possible_activity;
        });

        const proposals = [];
        const add = (action, event, reason, apply) => proposals.push({ action, event_id: event?.id ?? null, event: event?.name ?? null, date: event ? evDate(event) : null, reason, apply });
        const busyKeyDay = (ds) => events.some(e => evDate(e) === ds && ["race", "long", "quality"].includes(classifySession(e)));
        const freeMoveDay = (from, minOffset = 1) => {
          for (let k = minOffset; k <= 4; k++) {
            const ds = addDays(from, k);
            if (untouchable.has(ds) || busyKeyDay(ds)) continue;
            return ds;
          }
          return null;
        };

        // 0) Molestias recientes registradas (log_pain): si hay intensidad alta y
        // hoy toca sesión exigente, proponer prudencia aunque el semáforo no sea rojo
        const painRecent = parsePainRecords(wl.filter(x => x.id > addDays(ref, -7) && x.id <= ref));
        // Estado efectivo: zona superada por un «sin molestias» posterior
        // no cuenta como molestia activa para proponer prudencia.
        const painEff = effectivePainZones(painByZone(painRecent, ref),
          noPainReports(acts, ref, 28));
        const painMax = painEff.length
          ? Math.max(...painEff.map(z => z.superseded_by_no_pain ? 0 : z.max)) : 0;
        const painZones = painEff
          .filter(z => !z.superseded_by_no_pain && z.max >= 5).map(z => z.zone);
        if (main && ["quality", "long"].includes(main.t) && painMax >= 7 && rd.level !== "red") {
          const to = untouchable.has(ref) ? null : freeMoveDay(ref, 1);
          if (to) add("mover", main.e, `molestia registrada de ${painMax}/10 esta semana (${painZones.join(", ")}) con ${SESSION_NAME[main.t]} hoy: mover 24-48 h y reevaluar con registro diario`,
            { tool: "update_event", args: { event_id: String(main.e.id), date: to } });
          else add("sustituir", main.e, `molestia registrada de ${painMax}/10 esta semana (${painZones.join(", ")}) y sin día libre para mover: sustituir hoy por rodaje Z1 30-40 min o descanso`,
            { tool: "update_event", args: { event_id: String(main.e.id), name: "Rodaje Z1 (sustituye sesión clave)", duration_mins: 40, description: "- 40m Z1 HR" } });
        } else if (main && ["quality", "long"].includes(main.t) && painMax >= 5 && rd.level === "green" && !keyIds.has(String(main.e.id))) {
          const mins = main.e.moving_time ? Math.round(main.e.moving_time / 60 * 0.8) : null;
          add("recortar", main.e, `molestia registrada de ${painMax}/10 esta semana (${painZones.join(", ")}): mantener la sesión recortando ~20% y parar si la molestia aumenta durante el entreno`,
            { tool: "update_event", args: { event_id: String(main.e.id), ...(mins ? { duration_mins: mins } : {}), ...(main.e.load ? { load: Math.round(main.e.load * 0.8) } : {}) } });
        }

        // 1) Sesión de hoy según semáforo
        if (main && ["quality", "long"].includes(main.t)) {
          if (rd.level === "red") {
            const to = untouchable.has(ref) ? null : freeMoveDay(ref, 1);
            if (to) add("mover", main.e, `semáforo rojo (${rd.reasons.join(" · ") || "readiness baja"}) con ${SESSION_NAME[main.t]} hoy: mover 24-48 h y hoy descanso o rodaje corto Z1`,
              { tool: "update_event", args: { event_id: String(main.e.id), date: to } });
            else add("sustituir", main.e, `semáforo rojo y sin día libre/protegido para mover: sustituir hoy por rodaje Z1 30-40 min o descanso`,
              { tool: "update_event", args: { event_id: String(main.e.id), name: "Rodaje Z1 (sustituye sesión clave)", duration_mins: 40, description: "- 40m Z1 HR" } });
          } else if (rd.level === "amber" && painMax < 7 && !keyIds.has(String(main.e.id))) {
            const mins = main.e.moving_time ? Math.round(main.e.moving_time / 60 * 0.8) : null;
            add("recortar", main.e, `semáforo ámbar (${rd.reasons.join(" · ") || "readiness justa"}): mantener la sesión recortando ~20% el trabajo`,
              { tool: "update_event", args: { event_id: String(main.e.id), ...(mins ? { duration_mins: mins } : {}), ...(main.e.load ? { load: Math.round(main.e.load * 0.8) } : {}) } });
          }
        } else if (main && main.t === "race" && rd.level === "red") {
          add("mantener", main.e, `carrera hoy con semáforo rojo (${rd.reasons.join(" · ")}): decisión del entrenador/atleta — rebajar objetivo o no competir; no se propone mover una carrera`, null);
        }

        // 2) Sesiones perdidas esta semana: recuperar solo si no hay equivalente ya planificada
        for (const e of missed) {
          const t = classifySession(e);
          if (!["quality", "long"].includes(t)) continue;
          const equivalentLeft = remaining.some(x => classifySession(x) === t && String(x.id) !== String(e.id));
          if (equivalentLeft) {
            add("mantener", e, `${SESSION_NAME[t]} del ${evDate(e)} no hecha, pero ya hay otra ${SESSION_NAME[t]} esta semana: no apilar, se da por perdida`, null);
          } else if (rd.level !== "red" && !untouchable.has(evDate(e))) {
            const to = freeMoveDay(ref, 1);
            if (to && to <= sun) add("mover", e, `${SESSION_NAME[t]} del ${evDate(e)} no hecha y sin equivalente el resto de la semana: recuperarla el ${to} si las sensaciones acompañan`,
              { tool: "update_event", args: { event_id: String(e.id), date: to } });
            else add("mantener", e, `${SESSION_NAME[t]} del ${evDate(e)} no hecha y sin hueco limpio esta semana: no compensar volumen a la fuerza`, null);
          } else {
            add("mantener", e, `${SESSION_NAME[t]} del ${evDate(e)} no hecha con readiness baja: no recuperar, proteger la recuperación`, null);
          }
        }

        // 3) Carga semanal disparada: recortar lo accesorio, proteger lo clave
        if (avgPrevLoad > 0 && curLoad > avgPrevLoad * (1 + max_load_increase_pct / 100)) {
          const trimmable = remaining.filter(e => ["easy", "strength", "other"].includes(classifySession(e)) && !keyIds.has(String(e.id)));
          trimmable.slice(0, 2).forEach(e => {
            const mins = e.moving_time ? Math.round(e.moving_time / 60 * 0.7) : null;
            add("recortar", e, `carga de la semana (${fmt0(curLoad)}) ya >${max_load_increase_pct}% sobre la media previa (${fmt0(avgPrevLoad)}): recortar lo accesorio ~30% y proteger las sesiones clave`,
              { tool: "update_event", args: { event_id: String(e.id), ...(mins ? { duration_mins: mins } : {}), ...(e.load ? { load: Math.round(e.load * 0.7) } : {}) } });
          });
          if (!trimmable.length) add("mantener", null, `carga semanal alta pero solo quedan sesiones clave: no recortar lo importante; vigilar la semana siguiente`, null);
        }

        // 4) Sin propuestas de cambio: mantener el plan
        if (!proposals.length) add("mantener", main?.e || null,
          `semáforo ${LEVEL[rd.level]} y sin sesiones clave perdidas ni carga disparada: mantener el plan tal cual`, null);

        const L = [`🧭 PROPUESTA DE ADAPTACIÓN — semana ${mon} → ${sun} (referencia ${ref})`, ``,
          `🚦 Semáforo: ${LEVEL[rd.level]} (${rd.score.toFixed(1)} pts)${rd.reasons.length ? ` — ${rd.reasons.join(" · ")}` : ""}`,
          `📊 Carga semana en curso: ${fmt0(curLoad)} · media 4 semanas previas: ${fmt0(avgPrevLoad || 0)} · sesiones restantes: ${remaining.length} · perdidas esta semana: ${missed.length}`,
          ``, `📝 CAMBIOS PROPUESTOS (no se ha escrito nada; aplicar tras confirmación)`];
        proposals.forEach((p, i) => {
          L.push(`   ${i + 1}. [${p.action.toUpperCase()}] ${p.event ? `${p.event} (${p.date}) [ID:${p.event_id}]` : "plan general"} — ${p.reason}`);
          if (p.apply) L.push(`      Aplicar: ${p.apply.tool} ${JSON.stringify(p.apply.args)}`);
        });
        L.push(``, JSON.stringify({ reference_date: ref, readiness: rd.level, proposals }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_adaptation_proposal: ${err.message}` }] };
      }
    }
  );

  srv.tool("log_pain",
    "Log a structured pain/discomfort record for a day so it persists between chats. It appends a parseable line ([pain] zone=… intensity=… moment=… note=\"…\") to that day's wellness comment in intervals, reading first so existing notes are preserved and the exact same record is never duplicated. Generic body zones (pie, tobillo, pantorrilla, rodilla, muslo, cadera, gluteo, espalda_baja, espalda_alta, hombro, brazo, pecho, abdomen, cuello, cabeza, otro) or bounded free text, normalised to a canonical zone so aliases merge into one discomfort history (tibial/espinilla = tibial_anterior). This is the single editable discomfort registry the app shows: log here whenever the athlete reports a new or changed discomfort in chat, with the intensity he gives (never invent it). Never log a general 'sin molestias' here as a fake zone: that is update_activity sin_molestias=true on the concrete session. Read back with get_injury_risk.",
    {
      date:      dateStr.optional().describe("YYYY-MM-DD (default: hoy)"),
      zone:      z.string().min(2).max(40).describe("Zona corporal genérica o texto libre acotado (se normaliza: minúsculas, sin acentos, espacios→_)"),
      intensity: z.number().min(0).max(10).describe("Intensidad 0-10 (0 = sin dolor, útil como registro de control)"),
      moment:    z.enum(PAIN_MOMENTS).optional().describe("Momento: al_levantarse, antes, durante, despues, en_reposo, noche, otro"),
      note:      z.string().max(200).optional().describe("Nota breve opcional (se sanea y se acota)"),
    },
    async ({ date, zone, intensity, moment, note }) => {
      try {
        const d = date || today();
        const zNorm = canonicalZone(zone);
        if (zNorm.length < 2) return { content: [{ type: "text", text: "❌ Zona no válida: usa una zona corporal genérica o texto libre acotado." }] };
        if (["sin_molestias", "sin_molestia", "ninguna", "ninguno"].includes(zNorm))
          return { content: [{ type: "text", text: "❌ «Sin molestias» no es una zona: regístralo con update_activity sin_molestias=true en la sesión concreta, no con log_pain." }] };
        const { duplicate, verified, line } = await appendPainRecord(d,
          { zone: zNorm, intensity, moment, note });
        if (!verified)
          return { content: [{ type: "text", text:
            `❌ log_pain: la escritura de ${zNorm} ${intensity}/10 del ${d} no se verificó al leer de vuelta; no des por registrado el cambio y dilo así.` }] };
        if (duplicate)
          return { content: [{ type: "text", text:
            `ℹ️ Ese registro ya era el último de ${d} y se ha verificado en el panel, no se duplica:\n   ${line}` }] };
        return { content: [{ type: "text", text:
          `✅ Molestia registrada y verificada ${d}: ${zNorm} ${intensity}/10${moment ? ` (${moment})` : ""}${note ? ` — ${sanitizeNote(note)}` : ""}\n` +
          `   Guardado en el registro de molestias de la app y leído de vuelta desde la misma fuente que muestra el panel. Seguimiento con get_injury_risk.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ log_pain: ${err.message}` }] };
      }
    }
  );

  // Editar/borrar un registro de molestias desde el chat: misma mutación
  // que el panel de la app (mutatePainRecord), identificando el registro
  // por fecha + zona (el último de esa zona ese día si no se dice cuál).
  const findPainRecord = async (date, zone) => {
    const w = toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: date, newest: date })}`), "wellness")[0] || {};
    const records = parsePainRecords([{ id: date, comments: w.comments || w.notes || "" }])
      .filter(r => r.zone === painGroupKey(zone));
    return records[records.length - 1] || null;
  };
  srv.tool("update_pain_record",
    "Edit an existing discomfort record in the app registry (same mutation as the app panel): find it by date + zone (the latest record of that zone that day) and change its date, zone, intensity, moment or note. Only the fields passed change. Reads back and confirms only what was saved. Use when the athlete corrects a record ('en realidad era 2/10', 'fue ayer, no hoy').",
    {
      date:      dateStr.describe("Fecha del registro a editar YYYY-MM-DD"),
      zone:      z.string().min(2).max(40).describe("Zona del registro a editar (se canonicaliza: tibial = tibial_anterior)"),
      new_date:  dateStr.optional().describe("Nueva fecha, si cambia"),
      new_zone:  z.string().min(2).max(40).optional().describe("Nueva zona, si cambia"),
      intensity: z.number().min(0).max(10).optional().describe("Nueva intensidad 0-10"),
      moment:    z.enum(PAIN_MOMENTS).optional().describe("Nuevo momento"),
      note:      z.string().max(200).optional().describe("Nueva nota"),
    },
    async ({ date, zone, new_date, new_zone, intensity, moment, note }) => {
      try {
        const original = await findPainRecord(date, zone);
        if (!original)
          return { content: [{ type: "text", text: `❌ No hay registro de ${canonicalZone(zone)} el ${date}; no se ha cambiado nada.` }] };
        const v = validatePainInput({ date: new_date || date, zone: new_zone || original.zone_raw,
          intensity: intensity ?? original.intensity,
          moment: moment ?? original.moment ?? undefined,
          note: note ?? original.note ?? "" });
        if (v.error) return { content: [{ type: "text", text: `❌ update_pain_record: ${v.error}` }] };
        const r = await mutatePainRecord(original, v);
        if (!r.found)
          return { content: [{ type: "text", text: `❌ Ese registro ya no está así; no se ha cambiado nada.` }] };
        const saved = await findPainRecord(v.date, v.zone);
        if (!saved || saved.intensity !== v.intensity)
          return { content: [{ type: "text", text: `❌ update_pain_record: el cambio no se verificó al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text:
          `✅ Registro de molestia actualizado y verificado: ${v.zone} ${v.intensity}/10 el ${v.date}${v.moment ? ` (${v.moment})` : ""}. Se ve así en el panel de la app.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ update_pain_record: ${err.message}` }] };
      }
    }
  );

  srv.tool("delete_pain_record",
    "Delete an existing discomfort record from the app registry (same mutation as the app panel): find it by date + zone (the latest record of that zone that day). Only when the athlete asks to remove a wrong record; a discomfort that improved is a new log_pain at the new intensity (including 0), not a deletion. Reads back and confirms only if it is gone.",
    {
      date: dateStr.describe("Fecha del registro a borrar YYYY-MM-DD"),
      zone: z.string().min(2).max(40).describe("Zona del registro a borrar (se canonicaliza)"),
    },
    async ({ date, zone }) => {
      try {
        const original = await findPainRecord(date, zone);
        if (!original)
          return { content: [{ type: "text", text: `❌ No hay registro de ${canonicalZone(zone)} el ${date}; no se ha borrado nada.` }] };
        const r = await mutatePainRecord(original, null);
        if (!r.found)
          return { content: [{ type: "text", text: `❌ Ese registro ya no está así; no se ha borrado nada.` }] };
        const left = await findPainRecord(date, zone);
        if (left && left.occurrence === original.occurrence
            && left.intensity === original.intensity && left.zone_raw === original.zone_raw)
          return { content: [{ type: "text", text: `❌ delete_pain_record: el borrado no se verificó al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text:
          `✅ Registro borrado y verificado: ${original.zone} ${original.intensity}/10 del ${date} ya no está en el panel.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ delete_pain_record: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_injury_risk",
    "Injury-risk and discomfort-tracking panel. Same riskPanel calculation as the app's load-and-risk card (default 28 days): log_pain records crossed with Foster monotony/strain (7-day daily load), long-run week-to-week jumps and share of weekly volume (a long run is a run of at least 15 km or 90 min; a shorter longest run of the week scores neither by share nor by jump), consecutive days without rest, TSB and ramp rate, with the same level, score and reasons as the app. It also returns explicit 'sin molestias' declarations after sessions (no_pain_reports, dated, from the post-workout form/chat — distinct from 'no registrar'/absence, which means not recorded and never no discomfort; a later general no-discomfort report supersedes earlier zone records as current effective state (effective_intensity 0, superseded_by_no_pain) without writing per-zone zeroes or deleting history, until a later zone record) and recent workout notes/diary lines mentioning discomfort (activity description and [diario]) so registry, workout notes and chat feedback are read together; the most recent dated source wins if they differ. Subjective wellness trends (fatigue/soreness/mood/motivation) are reported as extra information and do not change the score. Prudent generic recommendations — it does not diagnose. Works without pain records too (load panel only, and says so).",
    {
      days: z.number().int().min(7).max(90).optional().describe("Días hacia atrás para molestias (default: 28, como la app)"),
      date: dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
    },
    async ({ days = 28, date }) => {
      try {
        const ref = date || today();
        // Mismas ventanas que insights para que nivel y motivos coincidan:
        // actividades 252 días y wellness 180 días (1 petición cada una).
        const [acts, wData] = await Promise.all([
          listActivities(addDays(ref, -252), ref),
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(ref, -180), newest: ref })}`),
        ]);
        const wl = toArray(wData, "wellness").sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const panel = riskPanel(acts, wl, ref, days);
        const records = parsePainRecords(wl.filter(w => w.id > addDays(ref, -days) && w.id <= ref));
        const zones = effectivePainZones(painByZone(records, ref),
          panel.no_pain_reports || []);
        const subj = {};
        for (const k of ["fatigue", "soreness", "mood", "motivation"]) {
          const recent = wl.filter(w => w.id > addDays(ref, -7) && w[k] != null).map(w => w[k]);
          const older = wl.filter(w => w.id <= addDays(ref, -7) && w.id > addDays(ref, -28) && w[k] != null).map(w => w[k]);
          if (recent.length >= 3 && older.length >= 5) subj[k] = { recent: mean(recent), older: mean(older) };
        }
        const recs = [];
        if (zones.some(z => !z.superseded_by_no_pain
            && (z.max >= 7 || (z.trend === "empeora" && z.last.intensity >= 5))))
          recs.push("hay señales de alarma genéricas (intensidad alta o empeoramiento): valoración profesional presencial antes de seguir cargando esa zona");
        if (panel.level !== "green") recs.push("reducir carga e impacto unos días y reevaluar con registros diarios (log_pain) antes de retomar sesiones clave");
        if (panel.metrics.monotony != null && panel.metrics.monotony > 1.5) recs.push("introducir variedad real: días muy fáciles o de descanso entre días de carga");
        if (panel.metrics.rest_streak_days >= 7) recs.push("programar un día completo de descanso esta semana");
        if (!recs.length) recs.push("sin acciones especiales: mantener progresión gradual y registrar cualquier molestia nueva");

        const L = [`🩹 RIESGO DE LESIÓN Y MOLESTIAS — últimos ${days} días (referencia ${ref})`, ``,
          `🚦 Riesgo: ${LEVEL[panel.level]} (${panel.score.toFixed(1)} pts)`,
          `   ${panel.reasons.length ? panel.reasons.join(" · ") : "Sin factores de riesgo destacados en carga ni molestias"}`];
        L.push(``, `📍 MOLESTIAS REGISTRADAS`);
        if (!records.length) L.push(`   Sin zonas con molestias registradas en ${days} días (registra con log_pain para hacer seguimiento). Panel de carga igualmente calculado.`);
        else zones.forEach(z => {
          L.push(
            `   ${z.zone}: ${z.count} registro(s) · último ${z.last.intensity}/10 el ${z.last.date}${z.last.moment ? ` (${z.last.moment})` : ""} · máx ${z.max}/10 · tendencia: ${z.trend}` +
            `${z.meanRecent != null ? ` · media 7 días ${fmt1(z.meanRecent)}` : ""}${z.meanOlder != null ? ` vs ${fmt1(z.meanOlder)} antes` : ""}` +
            `${z.aliases.length ? ` · también registrado como ${z.aliases.join(", ")} (misma molestia)` : ""}` +
            `${z.superseded_by_no_pain
              ? ` · estado efectivo: sin molestia desde el ${z.superseded_by_no_pain.date} («sin molestias» tras entreno posterior a ese registro; no preguntar por esta zona como activa)`
              : ` · estado efectivo: ${z.effective_intensity}/10`}`);
          z.records.slice(-5).forEach(r => L.push(
            `      ${r.date}: ${r.intensity}/10${r.moment ? ` (${r.moment})` : ""}${r.note ? ` — ${r.note}` : ""}`));
        });
        const noPain = panel.no_pain_reports || [];
        L.push(``, `✅ SIN MOLESTIAS DECLARADO TRAS ENTRENOS`);
        if (!noPain.length)
          L.push(`   Sin reportes «sin molestias» en ${days} días: eso es «no consta» («no registrar»), no equivale a que no haya molestias.`);
        else noPain.forEach(r => L.push(
          `   ${r.date} · ${r.activity}: sin molestias declarado tras la sesión`));
        if (noPain.length) {
          const supZones = zones.filter(z => z.superseded_by_no_pain);
          const activeZones = zones.filter(z => !z.superseded_by_no_pain
            && z.effective_intensity > 0);
          L.push(activeZones.length
            ? `   Estado vigente: «sin molestias» declarado tras el entreno del ${noPain[0].date} supera los registros anteriores (${supZones.map(z => z.zone).join(", ") || "ninguna zona"}); manda el registro posterior de ${activeZones.map(z => z.zone).join(", ")}.`
            : `   Estado vigente: sin molestias declarado tras el entreno del ${noPain[0].date}; las zonas registradas antes quedan superadas por esa declaración hasta un registro posterior. No preguntar por esas zonas como activas.`);
        }
        L.push(`   «Sin molestias» es declaración expresa tras una sesión y, como estado vigente, manda sobre los registros anteriores de zonas conocidas sin escribir [pain] a 0 por zona ni borrar el histórico; un registro de zona posterior vuelve a mandar. «No registrar» en entrenos posteriores no borra el último «sin molestias» vigente, pero tampoco lo renueva: cita su fecha si importa. «No registrar» o la ausencia = no consta, nunca sin molestias.`);
        const noteMentions = activityPainNotes(acts, ref, days);
        L.push(``, `📝 NOTAS DE ENTRENOS RECIENTES SOBRE MOLESTIAS`);
        if (!noteMentions.length) L.push(`   Sin menciones en notas ni diario de los últimos ${days} días.`);
        else noteMentions.forEach(n => L.push(
          `   ${n.date} · ${n.activity} (${n.source}): ${n.text}`));
        L.push(`   Cruza registro, notas y lo que el atleta cuente en el chat: manda la fuente con fecha más reciente. Si el chat actualiza una molestia, regístrala con log_pain para que quede una sola verdad editable en la app.`);
        const m = panel.metrics;
        L.push(``, `📊 CARGA (Foster, últimos 7 días)`);
        L.push(`   Carga semanal ${m.weekly_load} · monotonía ${m.monotony != null ? fmt1(m.monotony) : "N/A"} · tensión ${m.strain ?? "N/A"}` +
          `${m.strain_prev != null ? ` (semana anterior: tensión ${m.strain_prev})` : ""}`);
        if (m.impact_load != null) {
          const sportNames = { run: "running", ride: "bici", swim: "natación", strength: "fuerza", walk: "caminar" };
          const bySport = Object.entries(m.load_by_sport || {})
            .map(([k, v]) => `${sportNames[k] || k} ${v}`).join(" · ");
          L.push(`   Carga de impacto ${m.impact_load} (anterior ${m.impact_load_prev}) · tensión de impacto ${m.strain_impact ?? "N/A"}` +
            `${m.strain_impact_prev != null ? ` (anterior: ${m.strain_impact_prev})` : ""}` +
            `${bySport ? ` · por deporte: ${bySport}` : ""}`);
          L.push(`   La carga de impacto pondera por deporte (running 1,0 · caminar 0,6 · fuerza 0,45 · bici 0,3 · natación 0,2 · otros 0,5); el punto por salto de tensión usa la de impacto y solo suma con nivel absoluto relevante (actual >= 100 y anterior >= 30).`);
        }
        L.push(`   Días consecutivos sin descanso: ${m.rest_streak_days}`);
        panel.weeks.forEach(w => L.push(`   sem ${w.mon}: ${w.km.toFixed(1)} km · ${w.longest_km > 0
          ? `${w.is_long_run ? "tirada larga" : "carrera más larga"} ${w.longest_km.toFixed(1)} km${w.longest_minutes ? ` · ${w.longest_minutes} min` : ""}${w.share_pct != null ? ` (${w.share_pct}% del volumen)` : ""}`
          : "sin carrera"} · carga ${w.load}`));
        const subjKeys = Object.keys(subj);
        if (subjKeys.length) L.push(`   Subjetivo 7 días vs antes (informativo, no puntúa): ${subjKeys.map(k => `${k} ${fmt1(subj[k].recent)} vs ${fmt1(subj[k].older)}`).join(" · ")}`);
        if (m.tsb != null) L.push(`   TSB ${fmt1(m.tsb)} · frescura: ${freshnessLabel(m.tsb)}${m.ramp_rate != null ? ` · ramp ${m.ramp_rate}/sem` : ""}`);
        L.push(``, `💡 RECOMENDACIONES (genéricas, sin diagnosticar)`, ...recs.map(r => `   • ${r}`));
        L.push(``, JSON.stringify({ reference_date: ref, days, risk: panel.level, score: panel.score,
          reasons: panel.reasons, metrics: m,
          pain: panel.pain_zones, no_pain_reports: panel.no_pain_reports || [],
          activity_notes: noteMentions, weeks: panel.weeks }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_injury_risk: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_long_run_analysis",
    "Durability analysis of a long run: thirds by time (pace, grade-adjusted pace, HR, cadence), cadence drop first→last third, HR/pace drift, whole-run decoupling, final target-pace block if a target pace is configured or passed, and temperature if available. Default: most recent run meeting min_km or min_minutes (treadmill excluded); with compare, benchmarks durability against 2-3 previous comparable long runs. Reuses cached streams.",
    {
      activity_id: z.string().optional().describe("ID de la actividad (default: tirada larga más reciente que cumpla el mínimo)"),
      min_km:      z.number().positive().max(100).optional().describe("Distancia mínima para considerar tirada larga (default: 15)"),
      min_minutes: z.number().positive().max(600).optional().describe("Duración mínima alternativa en minutos (default: 75)"),
      compare:     z.boolean().optional().describe("Comparar con tiradas anteriores comparables (default: true)"),
      target_pace: z.string().optional().describe("Ritmo objetivo m:ss/km para el bloque final (default: TARGET_PACE del servidor)"),
    },
    async ({ activity_id, min_km = 15, min_minutes = 75, compare = true, target_pace }) => {
      try {
        let a = null, candidates = [];
        const isLong = (x) => (x.distance || 0) >= min_km * 1000 || (x.moving_time || 0) >= min_minutes * 60;
        if (activity_id) {
          a = await fetchActivity(activity_id);
          if (!a?.id) return { content: [{ type: "text", text: `❌ Actividad ${activity_id} no encontrada.` }] };
        }
        const acts = (await listActivities(daysAgo(120), today()))
          .filter(x => isRun(x) && x.type !== "VirtualRun" && !x.trainer && isLong(x))
          .sort((x, y) => String(y.start_date_local).localeCompare(String(x.start_date_local)));
        if (!a) {
          a = acts[0];
          if (!a) return { content: [{ type: "text", text: `No hay tiradas de ≥${min_km} km o ≥${min_minutes} min en los últimos 120 días.` }] };
        }
        candidates = acts.filter(x => String(x.id) !== String(a.id) && actDate(x) < actDate(a)
          && Math.abs((x.distance || 0) - (a.distance || 0)) <= 0.3 * (a.distance || 1)).slice(0, 3);

        const d = await durabilityOf(a);
        if (!d) return { content: [{ type: "text", text: `⚠️ Streams insuficientes para analizar la durabilidad de ${a.name || a.id}.` }] };
        const wholeDec = wholeRunDecoupling(a, await fetchStreams(a.id).catch(() => null));
        const L = [`🏃 DURABILIDAD — ${actDate(a)} · ${a.name || a.type} [ID:${a.id}]`,
          `   ${(a.distance / 1000).toFixed(1)} km · ${fmtDuration(a.moving_time)} · ${avgSpeedOf(a) ? fmtPace(avgSpeedOf(a), a.type) : ""}` +
          `${a.average_heartrate ? ` · FC ${fmt0(a.average_heartrate)}` : ""}${firstDefined(a.average_temp, a.temp) != null ? ` · ${fmt0(firstDefined(a.average_temp, a.temp))}°C` : ""}` +
          `${(a.trainer || a.type === "VirtualRun") ? " · ⚠️ cinta: ritmo/cadencia no comparables con calle" : ""}`, ``,
          `   tercio | km   | ritmo | GAP  | FC  | cadencia (${cadenceUnit(a.type)})`];
        d.thirds.forEach((t, i) => L.push(
          `   ${i + 1}º     | ${t.km != null ? t.km.toFixed(1).padStart(4) : "  - "} | ${t.pace ? fmtSecs(t.pace) : "  -  "} | ${t.gap ? fmtSecs(t.gap) : "  -  "} | ${t.hr ? Math.round(t.hr) : " - "} | ${t.cad ? cadenceValue(t.cad, a.type) : "-"}`));
        L.push(``, `📉 DERIVA (1º → 3º tercio)`);
        if (wholeDec.dec) L.push(`   Desacoplamiento (GAP): ${fmt1(wholeDec.dec.decoupling)}% ${wholeDec.dec.decoupling < 5 ? "🟢 acoplado" : wholeDec.dec.decoupling < 8 ? "🟡 deriva moderada" : "🔴 deriva alta"}`);
        else if (wholeDec.reason) L.push(`   Desacoplamiento: ${wholeDec.reason}`);
        if (d.cadDrop != null) L.push(`   Cadencia: ${fmtCadence(d.thirds[0].cad, a.type)} → ${fmtCadence(d.thirds[2].cad, a.type)} (${d.cadDrop >= 0 ? "caída" : "subida"} ${fmt1(Math.abs(d.cadDrop))}%)`);
        if (d.hrDrift != null) L.push(`   FC: ${Math.round(d.thirds[0].hr)} → ${Math.round(d.thirds[2].hr)} (${d.hrDrift >= 0 ? "+" : ""}${Math.round(d.hrDrift)} bpm)`);
        if (d.paceDrift != null) L.push(`   Ritmo: ${fmtSecs(d.thirds[0].pace)} → ${fmtSecs(d.thirds[2].pace)} (${d.paceDrift >= 0 ? "+" : ""}${Math.round(d.paceDrift)} s/km)`);

        const band = mpBand(target_pace, null, null, 2);
        if (band) {
          const { segs } = await mpSegmentsFor(a, band).catch(() => ({ segs: [] }));
          const final = segs.slice().sort((x, y) => (y.endKm ?? 0) - (x.endKm ?? 0))[0];
          if (final) L.push(``, `🎯 BLOQUE FINAL A RITMO OBJETIVO (${band.target}/km): km ${final.startKm.toFixed(1)}-${(final.endKm ?? final.startKm + final.km).toFixed(1)} · ${final.km.toFixed(1)} km a ${fmtSecs(final.pace)} (GAP ${fmtSecs(final.gap)}) · FC ${Math.round(final.hr)} · FC@${band.target} ${Math.round(final.hrNorm)}${final.dec != null ? ` · desac ${fmt1(final.dec)}%` : ""}`);
          else L.push(``, `🎯 Sin bloque continuo ≥2 km en la banda del ritmo objetivo (${band.fast}-${band.slow}/km).`);
        }

        let verdict = null;
        if (compare && candidates.length) {
          const prev = [];
          for (const c of candidates) { const dc = await durabilityOf(c).catch(() => null); if (dc) prev.push(dc); }
          if (prev.length) {
            L.push(``, `🔁 COMPARACIÓN CON TIRADAS ANTERIORES COMPARABLES`);
            prev.forEach(p => L.push(`   ${actDate(p.a)} · ${(p.a.distance / 1000).toFixed(1)} km · desac ${p.decoupling != null ? fmt1(p.decoupling) + "%" : "-"} · caída cadencia ${p.cadDrop != null ? fmt1(p.cadDrop) + "%" : "-"} · deriva FC ${p.hrDrift != null ? Math.round(p.hrDrift) + " bpm" : "-"}`));
            const prevDec = mean(prev.map(p => p.decoupling).filter(v => v != null));
            if (d.decoupling != null && prevDec != null) {
              const diff = d.decoupling - prevDec;
              verdict = diff <= -2 ? "mejora" : diff >= 2 ? "empeora" : "se mantiene";
              L.push(`   Lectura: la durabilidad ${verdict} (desacoplamiento ${fmt1(d.decoupling)}% vs media previa ${fmt1(prevDec)}%). Contrastar con temperatura, recorrido y fatiga previa.`);
            }
          }
        } else if (compare) L.push(``, `🔁 Sin tiradas anteriores comparables en 120 días para contrastar.`);
        L.push(``, JSON.stringify({ activity_id: String(a.id), date: actDate(a), km: (a.distance || 0) / 1000,
          decoupling_pct: wholeDec.dec ? wholeDec.dec.decoupling : null, cadence_drop_pct: d.cadDrop, hr_drift_bpm: d.hrDrift,
          pace_drift_s_km: d.paceDrift, verdict }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_long_run_analysis: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_consistency_report",
    "Consistency and intensity-distribution report over N weeks. Adherence uses the same planAdherence calculation as the app's adherence card (default 8 weeks: done/modified/missed, today's pending session does not count as missed, rest days do not count; a session done the next day with a free same-family activity counts as modified, noted as moved to the next day, without stealing another session's activity), broken down by session type, with streaks and the type dropped most. HR-zone distribution uses the same zoneWeeksFromActs aggregation as the app's zone chart (all sports, intervals zone times, Z5+ grouped, calendar weeks), per week and total, with a generic warning if the middle ('grey', Z3) zone exceeds a parameterisable threshold; a no-races variant is reported separately and labelled. Weekly volume/load with % change.",
    {
      weeks:        z.number().int().min(1).max(26).optional().describe("Semanas hacia atrás, lunes-domingo (default: 8, como la app)"),
      date:         dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
      grey_zone_pct: z.number().min(0).max(100).optional().describe("Umbral de aviso de zona intermedia/gris en % del tiempo (default: 20)"),
    },
    async ({ weeks = 8, date, grey_zone_pct = 20 }) => {
      try {
        const ref = date || today();
        const start = addDays(mondayOf(ref), -7 * (weeks - 1));
        const [acts, evData] = await Promise.all([
          listActivities(start, ref),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: start, newest: ref })}`),
        ]);
        const events = toArray(evData, "events");
        // Adherencia: misma función que la tarjeta de la app.
        const adherence = planAdherence(events, acts, ref, weeks);
        const outcomes = adherence.weeks.flatMap(w => w.sessions)
          .filter(o => o.status !== "pendiente");
        const byType = {};
        for (const o of outcomes) {
          const t = o.session_type || "other";
          const st = byType[t] = byType[t] || { planned: 0, completada: 0, modificada: 0, perdida: 0 };
          st.planned++;
          st[o.status === "cumplida" ? "completada" : o.status === "modificada" ? "modificada" : "perdida"]++;
        }
        const plannedDays = new Set(adherence.weeks.flatMap(w => w.sessions).map(o => o.date));
        const activeDays = new Set(acts.map(actDate));
        let restDays = 0, restKept = 0;
        for (let ds = start; ds <= ref; ds = addDays(ds, 1)) {
          if (!plannedDays.has(ds)) { restDays++; if (!activeDays.has(ds)) restKept++; }
        }
        let longestStreak = 0, runStreak = 0;
        outcomes.forEach(o => { runStreak = o.status === "saltada" ? 0 : runStreak + 1; longestStreak = Math.max(longestStreak, runStreak); });
        const dropped = Object.entries(byType).filter(([, st]) => st.planned >= 2 && st.perdida > 0)
          .sort((a, b) => (b[1].perdida / b[1].planned) - (a[1].perdida / a[1].planned))[0];

        // Zonas: misma agregación que la gráfica de la app.
        const zoneWeeks = zoneWeeksFromActs(acts, ref, weeks);
        const zoneSecs = [0, 0, 0, 0, 0];
        zoneWeeks.forEach(w => w.zones_secs.forEach((v, i) => { zoneSecs[i] += v; }));
        // Variante sin carreras, etiquetada: no es la cifra de la app.
        const raceActs = acts.filter(a => {
          const paired = pairedEvent(a, events);
          return paired ? classifySession(paired) === "race"
            : classifySession({ name: a.name, type: a.type, category: a.category }) === "race";
        });
        const zoneSecsNoRace = [...zoneSecs];
        for (const a of raceActs) {
          const zt = a.icu_hr_zone_times || a.hr_zone_times;
          if (Array.isArray(zt)) zt.forEach((v, i) => { zoneSecsNoRace[Math.min(i, 4)] -= Number(v) || 0; });
        }
        const names = ["Z1", "Z2", "Z3", "Z4", "Z5+"];
        const totalZone = zoneSecs.reduce((a, b) => a + b, 0);
        const pct = (arr, i) => { const t = arr.reduce((a, b) => a + b, 0); return t ? arr[i] / t * 100 : 0; };
        const lowPct = totalZone ? (zoneSecs[0] + zoneSecs[1]) / totalZone * 100 : null;
        const greyPct = totalZone ? zoneSecs[2] / totalZone * 100 : null;
        const totalNoRace = zoneSecsNoRace.reduce((a, b) => a + b, 0);
        const greyPctNoRace = totalNoRace > 0 ? zoneSecsNoRace[2] / totalNoRace * 100 : null;
        const highPct = totalZone ? (zoneSecs[3] + zoneSecs[4]) / totalZone * 100 : null;

        const wkTotals = weeklyTotals(acts, ref, weeks);
        const sum = adherence.summary;
        const L = [`📋 CONSISTENCIA — ${weeks} semanas (${start} → ${ref})`, ``, `✅ ADHERENCIA (planificado vs hecho, como la app)`];
        if (!sum.planned) L.push(`   Sin sesiones planificadas vencidas en el periodo.`);
        else L.push(`   Total: ${sum.adherence_pct}% (${sum.done} cumplidas · ${sum.modified} modificadas · ${sum.missed} saltadas de ${sum.planned} vencidas; carga real ${sum.actual_load} frente a ${sum.planned_load} planificada)`);
        Object.entries(byType).sort((a, b) => SESSION_RANK[b[0]] - SESSION_RANK[a[0]]).forEach(([t, st]) => {
          const done = st.completada + st.modificada;
          L.push(`   ${SESSION_NAME[t]}: ${done}/${st.planned} hechas (${Math.round(done / st.planned * 100)}%) · ${st.completada} completadas · ${st.modificada} modificadas · ${st.perdida} perdidas`);
        });
        const movedSessions = outcomes.filter(o => o.moved);
        if (movedSessions.length) L.push(`   Movidas al día siguiente: ${movedSessions.length} · `
          + movedSessions.slice(0, 10).map(o => `${o.date} «${o.name}» hecha el ${o.done_date}`).join(" · ")
          + (movedSessions.length > 10 ? " · …" : ""));
        L.push(`   descanso: ${restKept}/${restDays} días sin plan realmente descansados`);
        if (outcomes.length) L.push(`   Racha actual de sesiones cumplidas: ${runStreak} · racha más larga: ${longestStreak}`);
        if (dropped) L.push(`   ⚠️ Lo que más se cae: ${SESSION_NAME[dropped[0]]} (${dropped[1].perdida}/${dropped[1].planned} perdidas)`);

        L.push(``, `❤️ DISTRIBUCIÓN DE INTENSIDAD (tiempo en zonas FC, todos los deportes, como la app)`);
        if (totalZone) {
          L.push(`   Total: ${names.map((n, i) => `${n} ${Math.round(pct(zoneSecs, i))}%`).join(" · ")}`);
          L.push(`   Baja (Z1-Z2) ${Math.round(lowPct)}% · intermedia/gris (Z3) ${Math.round(greyPct)}% · alta (Z4+Z5+) ${Math.round(highPct)}%`);
          if (raceActs.length) L.push(`   Sin carreras (${raceActs.length} excluidas, intensidad deliberada; variante, no la cifra de la app): zona gris ${Math.round(greyPctNoRace)}% del tiempo restante.`);
          const greyForWarning = greyPctNoRace ?? greyPct;
          if (greyForWarning > grey_zone_pct) L.push(`   ⚠️ Zona gris por encima del umbral (${Math.round(greyForWarning)}% > ${grey_zone_pct}%${raceActs.length ? ", sin carreras" : ""}): mucho tiempo en intensidad intermedia; en modelos polarizados/piramidales se busca que domine la zona baja y la alta sea deliberada.`);
          zoneWeeks.forEach(w => {
            const t = w.zones_secs.reduce((a, b) => a + b, 0);
            if (t) L.push(`   sem ${w.week}: ${names.map((n, i) => `${n} ${Math.round(pct(w.zones_secs, i))}%`).join(" · ")}`);
          });
        } else L.push(`   Sin tiempos en zonas registrados en el periodo.`);

        L.push(``, `📊 VOLUMEN Y CARGA POR SEMANA`);
        wkTotals.forEach((w, i) => {
          const prev = wkTotals[i - 1];
          const chg = prev && prev.load > 0 ? ` · carga ${w.load >= prev.load ? "+" : ""}${Math.round((w.load / prev.load - 1) * 100)}% vs anterior` : "";
          L.push(`   sem ${w.mon}: ${w.km.toFixed(1)} km · carga ${fmt0(w.load)} · ${w.runs} carreras${chg}${i === wkTotals.length - 1 ? " (en curso)" : ""}`);
        });
        L.push(``, JSON.stringify({ weeks, from: start, reference_date: ref,
          adherence: sum, adherence_by_type: byType,
          moved_sessions: movedSessions.map(o => ({ date: o.date, name: o.name,
            done_date: o.done_date, note: o.note })),
          rest: { days: restDays, kept: restKept },
          streak: { current: runStreak, longest: longestStreak },
          intensity_pct: totalZone ? Object.fromEntries(names.map((n, i) => [n, Math.round(pct(zoneSecs, i))])) : null,
          grey_pct: greyPct != null ? Math.round(greyPct) : null, grey_pct_no_races: greyPctNoRace != null ? Math.round(greyPctNoRace) : null, race_runs_excluded: raceActs.length }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_consistency_report: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_race_prediction",
    "Race-time prediction as a range with confidence, for a target distance. Same unified model as the app's Hoy card, so central time and range match the app exactly. Combines the signals available: recent best efforts (Riegel, continuous recency weighting), Critical Speed/D' from sport settings, long-run durability/decoupling, and continuous adjustments for recent volume and 4-week CTL trend (bounded, scaled by distance; range widens as signals age); HR cost at a target pace, if configured or passed, is reported as an extra signal but does not move the central estimate. Explains which signals were used, which are missing and how that affects confidence; gives conservative/target/optimistic scenarios with paces and what each would require. It predicts current fitness, not race-day fitness. Read-only.",
    {
      distance_km: z.number().positive().max(200).describe("Distancia objetivo en km (p. ej. 5, 10, 21.1, 42.2 o libre)"),
      date:        dateStr.optional().describe("Fecha de la carrera YYYY-MM-DD (opcional; la predicción es de forma actual)"),
      target_pace: z.string().optional().describe("Ritmo objetivo m:ss/km para valorar su coste cardíaco (default: TARGET_PACE del servidor)"),
      days:        z.number().int().min(14).max(180).optional().describe("Ventana de mejores esfuerzos hacia atrás (default: 180, la misma que la tarjeta de la app)"),
    },
    async ({ distance_km, date, target_pace, days = PREDICTION_DAYS }) => {
      try {
        const inputs = await loadPredictionInputs({ days });
        const pred = racePredictionModel(distance_km * 1000, inputs);
        const signals = [...pred.signals], missing = [...pred.missing];
        // Coste cardíaco del ritmo objetivo: señal informativa, no mueve
        // el central (un objetivo arbitrario no cambia la forma actual).
        const pace = resolveTargetPace(target_pace);
        if (pace) {
          const trend = await computeMpTrend({ target_pace: pace, days: Math.min(days, 90) }).catch(() => null);
          const recent = trend?.segs?.filter(s => s.date >= daysAgo(28)) || [];
          if (recent.length && inputs.cfg?.lthr) {
            const w = recent.reduce((s, x) => s + x.km, 0);
            const hrNorm = recent.reduce((s, x) => s + x.hrNorm * x.km, 0) / w;
            const pctLthr = hrNorm / inputs.cfg.lthr * 100;
            signals.push(`coste cardíaco a ${pace}/km: FC normalizada ${Math.round(hrNorm)} (${Math.round(pctLthr)}% de LTHR, ${recent.length} tramos en 28 días)`);
          } else missing.push(`tramos recientes a ritmo objetivo ${pace}/km`);
        } else missing.push("ritmo objetivo (target_pace o TARGET_PACE) para valorar su coste cardíaco");
        if (!pred.ok)
          return { content: [{ type: "text", text:
            `⚠️ Sin datos suficientes para predecir ${distance_km} km: faltan ${missing.join(" y ")}. ` +
            `Con un test de umbral (analyze_threshold_test) o carreras recientes con streams se podrá estimar.` }] };
        const scenarios = [
          { name: "conservador", t: pred.high, req: "salir controlado, sin forzar; es el tiempo si el día no acompaña o falta especificidad" },
          { name: "objetivo", t: pred.secs, req: "ejecución limpia a ritmo medio objetivo, con la forma actual" },
          { name: "optimista", t: pred.low, req: "día perfecto, recorrido favorable y que las señales más optimistas sean las ciertas" },
        ];
        const L = [`🔮 PREDICCIÓN ${distance_km} km — forma actual${date ? ` (carrera el ${date}, en ${daysBetween(today(), date)} días: la forma puede cambiar)` : ""}`,
          `   Rango estimado: ${fmtSecs(pred.low)} – ${fmtSecs(pred.high)} · central ${fmtSecs(pred.secs)} (${fmtSecs(pred.pace_secs)}/km) · confianza ${pred.confidence}`, ``,
          `🎯 ESCENARIOS`];
        scenarios.forEach(s => L.push(`   ${s.name}: ${fmtSecs(s.t)} (${fmtSecs(Math.round(s.t / distance_km))}/km) — ${s.req}`));
        L.push(``, `📡 SEÑALES USADAS`, ...signals.map(s => `   • ${s}`),
          `   Estimaciones base: ${pred.estimates.map(e => `${e.label} → ${fmtSecs(e.t)}`).join(" · ")}`);
        if (pred.adjustments.length) L.push(`   Ajustes: ${pred.adjustments.join(" · ")}`);
        if (missing.length) L.push(``, `⚠️ SEÑALES QUE FALTAN (bajan la confianza)`, ...missing.map(s => `   • ${s}`));
        const vo2est = vo2From5k(racePredictionModel(5000, inputs).secs);
        if (vo2est != null) L.push(`   VO2máx estimado (desde la predicción 5K, como la app sin Garmin): ${vo2est} ml/kg/min`);
        L.push(``, `ℹ️ Modelo orientativo unificado (el mismo de la tarjeta de Hoy): Riegel + CS con penalización de resistencia y ajustes continuos por durabilidad, volumen reciente y tendencia de CTL. Los mejores esfuerzos dentro de entrenos no son marcas a tope; contrastar con sensaciones y carreras de preparación.`,
          ``, JSON.stringify({ distance_km, date: date || null, central_secs: pred.secs,
            range_secs: [pred.low, pred.high], confidence: pred.confidence,
            scenarios: scenarios.map(s => ({ name: s.name, secs: s.t, pace_secs_km: Math.round(s.t / distance_km) })),
            vo2max_estimated: vo2est, signals_used: signals.length, signals_missing: missing }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_race_prediction: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_strength_review",
    "Strength-training review over N weeks: planned vs done adherence for strength sessions, strength load/RPE, temporal interference with quality and long-run sessions (same day, day before, day after), leg vs upper-body split inferred generically from names/descriptions, weekly pattern, and a generic strength-taper recommendation if a goal date is near. Read-only.",
    {
      weeks:     z.number().int().min(1).max(26).optional().describe("Semanas hacia atrás, lunes-domingo (default: 8)"),
      date:      dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
      goal_date: dateStr.optional().describe("Fecha de objetivo para la recomendación de taper de fuerza (default: RACE_DATE si existe)"),
    },
    async ({ weeks = 8, date, goal_date }) => {
      try {
        const ref = date || today();
        const start = addDays(mondayOf(ref), -7 * (weeks - 1));
        const [acts, evData] = await Promise.all([
          listActivities(start, ref),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: start, newest: ref })}`),
        ]);
        const events = toArray(evData, "events").filter(e => (e.start_date_local || "").split("T")[0] <= ref);
        const evDate = (e) => (e.start_date_local || "").split("T")[0];
        const planned = events.filter(e => classifySession(e) === "strength");
        const done = acts.filter(a => isStrengthType(a.type, a.name));
        const matchedDates = new Set();
        let completed = 0;
        for (const e of planned) {
          const m = done.find(a => actDate(a) === evDate(e) && !matchedDates.has(a.id));
          if (m) { completed++; matchedDates.add(m.id); }
        }
        const extra = done.filter(a => !matchedDates.has(a.id));
        const loads = done.map(loadOf).filter(v => v > 0);
        const rpes = done.map(a => firstDefined(a.icu_rpe, a.perceived_exertion)).filter(v => v != null);
        const kinds = {};
        done.forEach(a => { const k = strengthKind(`${a.name || ""} ${a.description || ""}`); kinds[k] = (kinds[k] || 0) + 1; });
        const plannedKinds = {};
        planned.forEach(e => { const k = strengthKind(`${e.name || ""} ${e.description || ""}`); plannedKinds[k] = (plannedKinds[k] || 0) + 1; });

        // Interferencia: fuerza el mismo día / víspera / día después de calidad o tirada
        const hardActs = acts.filter(a => isRun(a) && ((a.distance || 0) >= 18000 || /series|fartlek|tempo|umbral|interval|cuestas|test/i.test(a.name || "")));
        const hardEvents = events.filter(e => ["quality", "long", "race"].includes(classifySession(e)));
        const hardDays = new Map();
        hardActs.forEach(a => hardDays.set(actDate(a), a.name || "sesión exigente"));
        hardEvents.forEach(e => { if (!hardDays.has(evDate(e))) hardDays.set(evDate(e), e.name || "sesión exigente planificada"); });
        const interference = [];
        for (const a of done) {
          const d = actDate(a);
          const kind = strengthKind(`${a.name || ""} ${a.description || ""}`);
          for (const [hd, hname] of hardDays) {
            const diff = daysBetween(d, hd); // >0: la exigente es después de la fuerza
            if (diff === 0) interference.push(`${d}: fuerza (${kind}) el mismo día que «${hname}»`);
            else if (diff === 1) interference.push(`${d}: fuerza (${kind}) la víspera de «${hname}» (${hd})`);
            else if (diff === -1 && kind === "pierna") interference.push(`${d}: fuerza de pierna el día después de «${hname}» (${hd})`);
          }
        }
        const byWeek = weeklyTotals(acts, ref, weeks).map(w => ({
          mon: w.mon,
          strength: done.filter(a => actDate(a) >= w.mon && actDate(a) <= addDays(w.mon, 6)).length,
          plannedStrength: planned.filter(e => evDate(e) >= w.mon && evDate(e) <= addDays(w.mon, 6)).length,
        }));
        const goal = goal_date || RACE_DATE;
        const daysToGoal = goal ? daysBetween(ref, goal) : null;
        const recs = [];
        if (!done.length && !planned.length) recs.push("sin sesiones de fuerza planificadas ni registradas en el periodo: si se hace fuerza sin registrarla, el análisis no la ve");
        if (interference.some(s => s.includes("víspera") || s.includes("mismo día")))
          recs.push("evitar fuerza de pierna pesada la víspera o el mismo día de la calidad/tirada; mejor después de la sesión exigente o separada ≥24 h, dejando la víspera para tren superior/core suave si toca");
        if (daysToGoal != null && daysToGoal >= 0 && daysToGoal <= 7)
          recs.push(`objetivo en ${daysToGoal} días: esta semana, fuerza muy ligera o solo movilidad/core; nada de pierna pesada ni ejercicios nuevos`);
        else if (daysToGoal != null && daysToGoal > 7 && daysToGoal <= 14)
          recs.push(`objetivo en ${daysToGoal} días: reducir volumen/carga de fuerza un 30-50%, mantener algo de intensidad breve y dejar la última sesión de pierna pesada a ≥7 días del objetivo`);
        else if (daysToGoal != null && daysToGoal > 14 && daysToGoal <= 28)
          recs.push(`objetivo en ${daysToGoal} días: mantener fuerza pero sin progresar cargas; priorizar que no interfiera con las sesiones específicas`);
        if (planned.length && completed / planned.length < 0.6)
          recs.push("la adherencia a la fuerza planificada es baja: o se protege el hueco en la semana o se planifica menos y se cumple");
        if (!recs.length) recs.push("sin interferencias claras: mantener la colocación actual de la fuerza respecto a calidad y tirada");

        const L = [`🏋️ FUERZA — ${weeks} semanas (${start} → ${ref})`, ``, `✅ ADHERENCIA`];
        if (planned.length) L.push(`   Planificadas: ${planned.length} · hechas: ${completed} (${Math.round(completed / planned.length * 100)}%)${extra.length ? ` · ${extra.length} extra no planificadas` : ""}`);
        else L.push(`   Sin sesiones de fuerza planificadas en el calendario · registradas: ${done.length}`);
        L.push(`   Sesiones registradas: ${done.length} (${(done.length / weeks).toFixed(1)}/semana)` +
          `${loads.length ? ` · carga media ${fmt0(mean(loads))} (total ${fmt0(loads.reduce((a, b) => a + b, 0))})` : ""}` +
          `${rpes.length ? ` · RPE medio ${fmt1(mean(rpes))}` : " · sin RPE registrado"}`);
        const kindStr = Object.entries(kinds).map(([k, n]) => `${k}: ${n}`).join(" · ");
        if (kindStr) L.push(`   Tipo inferido de lo hecho: ${kindStr}${Object.keys(plannedKinds).length ? ` · planificado: ${Object.entries(plannedKinds).map(([k, n]) => `${k}: ${n}`).join(" · ")}` : ""}`);
        L.push(``, `📅 POR SEMANA`, ...byWeek.map(w => `   sem ${w.mon}: ${w.strength} hecha(s)${w.plannedStrength ? ` de ${w.plannedStrength} planificada(s)` : ""}`));
        L.push(``, `⚡ INTERFERENCIA CON CALIDAD/TIRADA`);
        if (interference.length) interference.slice(0, 12).forEach(s => L.push(`   • ${s}`));
        else L.push(`   Sin coincidencias mismo día/víspera/día después con sesiones exigentes detectadas.`);
        L.push(``, `💡 RECOMENDACIONES (genéricas)`, ...recs.map(r => `   • ${r}`));
        L.push(``, JSON.stringify({ weeks, from: start, reference_date: ref,
          planned: planned.length, completed, done: done.length, extra: extra.length,
          adherence_pct: planned.length ? Math.round(completed / planned.length * 100) : null,
          kinds, interference_count: interference.length, days_to_goal: daysToGoal }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_strength_review: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_fueling_plan",
    "Generic fueling/hydration plan for a session or race: carbohydrate grams per hour and total, fluids and sodium ranges from duration (or distance + pace), temperature, weight and intensity, with explicit assumptions. If recent log_fueling records exist, it reads registered tolerance (GI issues) and adjusts the recommendation. No specific products: amounts only, the athlete's own protocol lives outside this tool. Read-only.",
    {
      duration_mins:  z.number().positive().max(1440).optional().describe("Duración prevista en minutos"),
      distance_km:    z.number().positive().max(300).optional().describe("Distancia en km (con pace para estimar duración)"),
      pace:           z.string().optional().describe("Ritmo previsto m:ss/km (con distance_km)"),
      temperature_c:  z.number().min(-20).max(50).optional().describe("Temperatura prevista °C"),
      humidity_pct:   z.number().min(0).max(100).optional().describe("Humedad prevista %"),
      weight_kg:      z.number().positive().max(300).optional().describe("Peso kg (escala líquidos; si falta se intenta leer de wellness)"),
      intensity:      z.enum(["low", "moderate", "high"]).optional().describe("Intensidad: low, moderate (default), high"),
      use_history:    z.boolean().optional().describe("Leer registros log_fueling recientes y ajustar por tolerancia (default: true)"),
    },
    async ({ duration_mins, distance_km, pace, temperature_c, humidity_pct, weight_kg, intensity = "moderate", use_history = true }) => {
      try {
        let mins = duration_mins;
        if (!mins && distance_km && pace && paceToSecs(pace)) mins = distance_km * paceToSecs(pace) / 60;
        if (!mins) return { content: [{ type: "text", text: "❌ Falta la duración: pasa duration_mins, o distance_km + pace (m:ss/km)." }] };
        let weight = weight_kg || null, records = [];
        if (!weight || use_history) {
          const wl = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: daysAgo(60), newest: today() })}`), "wellness")
            .sort((a, b) => String(a.id).localeCompare(String(b.id)));
          if (!weight) { const w = [...wl].reverse().find(x => x.weight); if (w) weight = w.weight; }
          if (use_history) records = parseFuelRecords(wl);
        }
        const rec = fuelingRecommendation({ durationMins: mins, temperatureC: temperature_c, weightKg: weight, intensity });
        let [carbsLo, carbsHi] = rec.carbsPerHour;
        const notes = [];
        const withGi = records.filter(r => r.gi_issues != null);
        if (withGi.length) {
          const giMean = mean(withGi.map(r => r.gi_issues));
          const tolerated = records.filter(r => r.gi_issues != null && r.gi_issues <= 3);
          notes.push(`histórico: ${records.length} registro(s) de nutrición, molestias GI medias ${fmt1(giMean)}/10` +
            `${tolerated.length ? `; mayor ingesta tolerada registrada: ${Math.max(...tolerated.map(r => r.carbs_g))} g totales` : ""}`);
          if (giMean >= 5) { carbsHi = Math.max(carbsLo, carbsHi - 15); notes.push("molestias GI frecuentes en el histórico: se recorta el techo de carbohidratos/h y conviene progresar la ingesta en entrenos, no estrenarla en carrera"); }
          else if (giMean <= 2 && records.length >= 3) notes.push("buena tolerancia registrada: se puede trabajar en la parte alta del rango si se ha entrenado así");
        } else if (use_history) notes.push("sin registros log_fueling con molestias GI: recomendación genérica sin ajustar por tolerancia");
        const heatPct = heatSlowdownPct(temperature_c, humidity_pct);
        const L = [`⛽ NUTRICIÓN E HIDRATACIÓN — ${fmtDuration(mins * 60)}${distance_km ? ` · ${distance_km} km` : ""}${temperature_c != null ? ` · ${temperature_c}°C` : ""}${humidity_pct != null ? ` · humedad ${humidity_pct}%` : ""} · intensidad ${intensity}${weight ? ` · ${weight} kg` : ""}`,
          ``,
          `   Carbohidratos: ${carbsLo}-${carbsHi} g/h · total ${Math.round(carbsLo * rec.hours)}-${Math.round(carbsHi * rec.hours)} g`,
          `   Líquidos: ${rec.fluidsPerHourMl[0]}-${rec.fluidsPerHourMl[1]} ml/h · total ${(rec.fluidsTotalMl[0] / 1000).toFixed(1)}-${(rec.fluidsTotalMl[1] / 1000).toFixed(1)} L`,
          `   Sodio: ${rec.sodiumPerHourMg[0]}-${rec.sodiumPerHourMg[1]} mg/h · total ${rec.sodiumTotalMg[0]}-${rec.sodiumTotalMg[1]} mg`,
          ``,
          `📋 SUPUESTOS Y LÍMITES`,
          `   • Rangos genéricos según duración/temperatura/intensidad; la tasa de sudoración y la tolerancia individual varían mucho.`,
          `   • Empezar a ingerir pronto y repartir en tomas pequeñas frecuentes; entrenar la ingesta progresivamente en sesiones largas.`,
          `   • Beber según sed dentro del rango; evitar tanto la deshidratación como beber muy por encima de las pérdidas.`,
          ...(temperature_c == null ? [`   • Sin temperatura indicada se asume templado (~18 °C): con calor, líquidos y sodio suben.`] : []),
          ...(heatPct > 0 ? [`   • Calor: enlentecimiento orientativo del ritmo ~${fmt1(heatPct)}% frente a ~15 °C (heurística); ajustar objetivo antes que forzar.`] : []),
          ...notes.map(n => `   • ${n}`),
          ``, JSON.stringify({ duration_mins: Math.round(mins), intensity, temperature_c: temperature_c ?? null,
            carbs_g_per_hour: [carbsLo, carbsHi], carbs_total_g: [Math.round(carbsLo * rec.hours), Math.round(carbsHi * rec.hours)],
            fluids_ml_per_hour: rec.fluidsPerHourMl, sodium_mg_per_hour: rec.sodiumPerHourMg,
            history_records: records.length })];
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_fueling_plan: ${err.message}` }] };
      }
    }
  );

  srv.tool("log_fueling",
    "Log what was actually taken in a session/race (carbs, fluids, sodium, GI issues 0-10) as a structured parseable line ([fuel] carbs_g=… fluids_ml=… sodium_mg=… gi=… activity=… note=\\\"…\\\") appended to that day's wellness comment, reading first so existing notes are preserved and the exact same record is never duplicated. Same persistence as log_pain; read back via get_fueling_plan history.",
    {
      date:        dateStr.optional().describe("YYYY-MM-DD (default: hoy, o la fecha de la actividad si se pasa activity_id)"),
      activity_id: z.string().optional().describe("ID de la actividad asociada (opcional)"),
      carbs_g:     z.number().min(0).max(2000).describe("Carbohidratos totales ingeridos (g)"),
      gels:        z.number().int().min(0).max(50).optional().describe("Número de geles (como el formulario post-entreno de la app)"),
      gel_carbs_g: z.number().min(0).max(200).optional().describe("Gramos de HC por gel"),
      salt_tablets: z.number().int().min(0).max(50).optional().describe("Pastillas de sal"),
      fluids_ml:   z.number().min(0).max(20000).optional().describe("Líquidos totales (ml)"),
      sodium_mg:   z.number().min(0).max(20000).optional().describe("Sodio total (mg)"),
      gi_issues:   z.number().min(0).max(10).optional().describe("Molestias gastrointestinales 0-10 (0 = ninguna)"),
      note:        z.string().max(200).optional().describe("Nota breve opcional (se sanea y se acota)"),
    },
    async ({ date, activity_id, carbs_g, gels, gel_carbs_g, salt_tablets, fluids_ml, sodium_mg, gi_issues, note }) => {
      try {
        let d = date || null;
        if (!d && activity_id) {
          const a = await fetchActivity(activity_id).catch(() => null);
          if (a?.id) d = actDate(a);
        }
        d = d || today();
        const line = fuelLine({ carbs_g, gels, gel_carbs_g, salt_tablets, fluids_ml, sodium_mg, gi_issues, activity_id, note });
        const { duplicate } = await appendWellnessLine(d, line);
        if (duplicate) return { content: [{ type: "text", text: `ℹ️ Ese registro ya existía para ${d}, no se duplica:\n   ${line}` }] };
        const back = toArray(await callIntervals(
          `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: d, newest: d })}`), "wellness")[0] || {};
        if (!String(back.comments || back.notes || "").split("\n").some(l => l.trim() === line))
          return { content: [{ type: "text", text: `❌ log_fueling: el registro del ${d} no se verificó al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text:
          `✅ Nutrición registrada y verificada ${d}: ${carbs_g} g de carbohidratos${fluids_ml != null ? ` · ${fluids_ml} ml` : ""}${sodium_mg != null ? ` · ${sodium_mg} mg de sodio` : ""}${gi_issues != null ? ` · molestias GI ${gi_issues}/10` : ""}${activity_id ? ` · actividad ${activity_id}` : ""}\n` +
          `   Guardado en el registro de la app (append, sin borrar lo anterior) y leído de vuelta. get_fueling_plan lo tendrá en cuenta.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ log_fueling: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_taper_check",
    "Taper check for a goal race: planned volume/load reduction week by week versus the recent peak week, whether short quality intensity is maintained, projected TSB on race morning from planned loads, and a traffic light with reasons. Uses planned calendar events; if the plan is missing or too thin it says so instead of inventing one. Race date from race_date or the RACE_DATE env var. Read-only.",
    {
      race_date: dateStr.optional().describe("Fecha de la carrera YYYY-MM-DD (default: RACE_DATE del servidor)"),
      weeks:     z.number().int().min(1).max(6).optional().describe("Semanas de taper a revisar antes de la carrera (default: 3)"),
      date:      dateStr.optional().describe("Fecha de referencia YYYY-MM-DD (default: hoy)"),
    },
    async ({ race_date, weeks = 3, date }) => {
      try {
        const race = race_date || RACE_DATE;
        if (!race) return { content: [{ type: "text", text: "❌ Falta la fecha de la carrera: pasa race_date (YYYY-MM-DD) o define RACE_DATE en el servidor." }] };
        const ref = date || today();
        const taperStart = addDays(race, -7 * weeks);
        const histStart = addDays(taperStart, -56);
        const [acts, evData, wData] = await Promise.all([
          listActivities(histStart, ref),
          callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: taperStart, newest: race })}`),
          callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: daysAgo(14), newest: ref })}`).catch(() => []),
        ]);
        const events = toArray(evData, "events")
          .filter(e => !String(e.category || "").toUpperCase().startsWith("RACE"))
          .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
        const evDate = (e) => (e.start_date_local || "").split("T")[0];
        const evKm = (e) => plannedKm(e) || (e.distance ? e.distance / 1000 : 0);
        const evLoad = (e) => firstDefined(e.icu_training_load, e.load) ?? (e.moving_time ? e.moving_time / 3600 * 60 : 0);
        // Semana pico reciente (real) como referencia
        const histWeeks = weeklyTotals(acts.filter(a => actDate(a) < taperStart), addDays(taperStart, -1), 8);
        const peakKm = Math.max(...histWeeks.map(w => w.km), 0);
        const peakLoad = Math.max(...histWeeks.map(w => w.load), 0);
        // Bloques de 7 días terminando la víspera de la carrera
        const blocks = [];
        for (let k = weeks; k >= 1; k--) {
          const from = addDays(race, -7 * k), to = addDays(race, -7 * (k - 1) - 1);
          const evs = events.filter(e => evDate(e) >= from && evDate(e) <= to);
          blocks.push({
            label: k === 1 ? "última semana" : `semana -${k}`, from, to, evs,
            km: evs.reduce((s, e) => s + evKm(e), 0),
            load: evs.reduce((s, e) => s + evLoad(e), 0),
            quality: evs.filter(e => classifySession(e) === "quality").length,
            long: evs.filter(e => classifySession(e) === "long").length,
            strength: evs.filter(e => classifySession(e) === "strength").length,
            plannedDays: new Set(evs.map(evDate)).size,
          });
        }
        const plannedTotal = blocks.reduce((s, b) => s + b.evs.length, 0);
        // TSB proyectado la mañana de la carrera con cargas planificadas
        const wl = toArray(wData, "wellness").filter(w => w.ctl != null && w.id <= ref)
          .sort((a, b) => String(a.id).localeCompare(String(b.id)));
        let tsbRace = null, ctlRace = null;
        if (wl.length && race > ref) {
          let { ctl, atl } = wl[wl.length - 1];
          const dailyLoad = {};
          acts.forEach(a => { dailyLoad[actDate(a)] = (dailyLoad[actDate(a)] || 0) + loadOf(a); });
          events.forEach(e => { if (evDate(e) >= ref) dailyLoad[evDate(e)] = (dailyLoad[evDate(e)] || 0) + evLoad(e); });
          const kc = 1 - Math.exp(-1 / 42), ka = 1 - Math.exp(-1 / 7);
          for (let ds = addDays(wl[wl.length - 1].id, 1); ds < race; ds = addDays(ds, 1)) {
            const ld = dailyLoad[ds] || 0;
            ctl += (ld - ctl) * kc; atl += (ld - atl) * ka;
          }
          ctlRace = ctl; tsbRace = ctl - atl;
        }
        const reasons = []; let score = 0;
        const last = blocks[blocks.length - 1];
        const reduction = (v, peak) => peak > 0 ? (1 - v / peak) * 100 : null;
        const lastKmRed = reduction(last.km, peakKm), lastLoadRed = reduction(last.load, peakLoad);
        if (!plannedTotal) { score += 2; reasons.push("no hay sesiones planificadas en el periodo de taper: no se puede comprobar la descarga"); }
        else {
          if (lastKmRed != null && lastKmRed < 25) { score += 1.5; reasons.push(`la última semana solo reduce el volumen un ${Math.round(lastKmRed)}% frente a la semana pico (orientativo: 40-70%)`); }
          else if (lastKmRed != null && lastKmRed > 80) { score += 0.5; reasons.push(`reducción de volumen muy profunda la última semana (${Math.round(lastKmRed)}%): vigilar no perder ritmo/sensaciones`); }
          if (blocks.length >= 2) {
            const prev = blocks[blocks.length - 2];
            if (prev.km > 0 && last.km > prev.km * 1.05) { score += 1; reasons.push("la última semana planifica más km que la anterior: la descarga no es progresiva"); }
          }
          const qualityInTaper = blocks.reduce((s, b) => s + b.quality, 0);
          if (!qualityInTaper) { score += 0.5; reasons.push("sin sesiones de calidad cortas en el taper: se suele mantener algo de intensidad breve para no perder chispa"); }
          if (last.long > 0) { score += 1; reasons.push("hay una tirada larga planificada en la última semana"); }
          if (last.strength > 0 && daysBetween(ref, race) <= 14) { score += 0.5; reasons.push("fuerza planificada en la última semana: que sea muy ligera/movilidad, sin pierna pesada"); }
        }
        if (tsbRace != null) {
          if (tsbRace < 0) { score += 1; reasons.push(`TSB proyectado la mañana de la carrera ${fmt1(tsbRace)} (llegaría con fatiga)`); }
          else if (tsbRace > 25) { score += 0.5; reasons.push(`TSB proyectado ${fmt1(tsbRace)} (muy fresco; posible pérdida de forma si la descarga es excesiva)`); }
        } else reasons.push("sin CTL/ATL recientes o carrera no futura: no se proyecta el TSB");
        const level = score >= 2 ? "red" : score >= 0.5 ? "amber" : "green";
        const L = [`📉 TAPER — carrera el ${race} (en ${daysBetween(ref, race)} días) · revisión de ${weeks} semana(s)`,
          `🚦 ${LEVEL[level]}${reasons.length ? ` — ${reasons.join(" · ")}` : " — descarga e intensidad según lo orientativo"}`,
          ``, `📊 REFERENCIA: semana pico reciente ${peakKm.toFixed(1)} km · carga ${fmt0(peakLoad)}`,
          `   bloque | fechas | km plan | reducción km | carga | reducción carga | calidad | larga | fuerza`];
        blocks.forEach(b => L.push(`   ${b.label} | ${b.from}→${b.to} | ${b.km.toFixed(1)} | ${reduction(b.km, peakKm) != null ? Math.round(reduction(b.km, peakKm)) + "%" : "-"} | ${fmt0(b.load)} | ${reduction(b.load, peakLoad) != null ? Math.round(reduction(b.load, peakLoad)) + "%" : "-"} | ${b.quality} | ${b.long} | ${b.strength}`));
        if (tsbRace != null) L.push(``, `🏁 Mañana de la carrera (proyectado con el plan): CTL ${fmt1(ctlRace)} · TSB ${fmt1(tsbRace)}`);
        if (!plannedTotal) L.push(``, `⚠️ Plan insuficiente: carga las sesiones del taper en el calendario y repite la comprobación.`);
        L.push(``, `ℹ️ Orientativo: reducción progresiva de volumen/carga manteniendo intensidad breve; el TSB objetivo varía por atleta y distancia.`,
          ``, JSON.stringify({ race_date: race, weeks, level, peak_km: Math.round(peakKm * 10) / 10,
            blocks: blocks.map(b => ({ label: b.label, from: b.from, to: b.to, km: Math.round(b.km * 10) / 10, load: Math.round(b.load), quality: b.quality, long: b.long })),
            tsb_race_morning: tsbRace != null ? Math.round(tsbRace * 10) / 10 : null }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_taper_check: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_race_day_plan",
    "Race-day plan from a target time or pace: segment splits with a controlled start (negative-split oriented), documented heat adjustment if a forecast is passed, generic fueling points from a carbs-per-hour target, elevation adjustment if a simplified profile is passed, and a plan B if HR/feel run hot. Read-only unless create_event=true with race_date, in which case it creates the race event with the plan in its description.",
    {
      distance_km:    z.number().positive().max(300).describe("Distancia en km"),
      target_time:    z.string().optional().describe("Tiempo objetivo h:mm:ss o mm:ss (o usa target_pace)"),
      target_pace:    z.string().optional().describe("Ritmo objetivo m:ss/km (o usa target_time)"),
      race_date:      dateStr.optional().describe("Fecha de la carrera YYYY-MM-DD (necesaria solo si create_event)"),
      temperature_c:  z.number().min(-20).max(50).optional().describe("Temperatura prevista °C"),
      humidity_pct:   z.number().min(0).max(100).optional().describe("Humedad prevista %"),
      elevation_profile: z.array(z.object({
        distance_km: z.number().positive().max(300),
        grade_pct:   z.number().min(-30).max(30).optional().describe("Pendiente media del tramo %"),
        gain_m:      z.number().min(-5000).max(5000).optional().describe("Desnivel neto del tramo en m (alternativa a grade_pct)"),
      })).max(50).optional().describe("Perfil simplificado por tramos que suman la distancia"),
      carbs_per_hour: z.number().min(0).max(150).optional().describe("Carbohidratos objetivo g/h (default según duración, ver get_fueling_plan)"),
      dose_carbs_g:   z.number().min(5).max(100).optional().describe("Gramos por toma para espaciar avituallamientos (default: 25)"),
      create_event:   z.boolean().optional().describe("Crear el evento de carrera con el plan (default: false, solo lectura)"),
      race_name:      z.string().max(80).optional().describe("Nombre del evento si create_event (default genérico)"),
    },
    async ({ distance_km, target_time, target_pace, race_date, temperature_c, humidity_pct,
             elevation_profile, carbs_per_hour, dose_carbs_g = 25, create_event = false, race_name }) => {
      try {
        const parseTime = (s) => {
          const m = String(s || "").trim().match(/^(?:(\d+):)?(\d{1,3}):([0-5]\d)$/);
          return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) : null;
        };
        let totalSecs = target_time ? parseTime(target_time) : null;
        if (!totalSecs && target_pace && paceToSecs(target_pace)) totalSecs = paceToSecs(target_pace) * distance_km;
        if (!totalSecs) return { content: [{ type: "text", text: "❌ Falta el objetivo: pasa target_time (h:mm:ss) o target_pace (m:ss/km)." }] };
        if (create_event && !race_date) return { content: [{ type: "text", text: "❌ Para crear el evento hace falta race_date." }] };
        const heatPct = heatSlowdownPct(temperature_c, humidity_pct);
        const adjustedSecs = totalSecs * (1 + heatPct / 100);
        // Tramos: 5 km si la distancia lo permite; si no, cuartos
        const segKm = distance_km >= 20 ? 5 : distance_km / 4;
        const segs = [];
        for (let from = 0; from < distance_km - 1e-9; from += segKm)
          segs.push({ from, to: Math.min(distance_km, from + segKm) });
        // Estrategia: salida controlada (+2% primer tramo, +1% segundo), cierre a objetivo o algo más rápido
        const strategyFactor = (i, n) => i === 0 ? 1.02 : i === 1 && n > 2 ? 1.01 : i === n - 1 && n > 2 ? 0.99 : 1.0;
        // Perfil: factor por pendiente media de cada tramo (mismo modelo GAP del servidor)
        const gradeAt = (fromKm, toKm) => {
          if (!elevation_profile?.length) return 0;
          let acc = 0, weighted = 0, covered = 0;
          for (const p of elevation_profile) {
            const pFrom = acc, pTo = acc + p.distance_km; acc = pTo;
            const overlap = Math.max(0, Math.min(toKm, pTo) - Math.max(fromKm, pFrom));
            if (!overlap) continue;
            const grade = p.grade_pct ?? (p.gain_m != null ? p.gain_m / (p.distance_km * 10) : 0);
            weighted += grade * overlap; covered += overlap;
          }
          return covered ? weighted / covered : 0;
        };
        const raw = segs.map((s, i) => {
          const grade = clampNum(gradeAt(s.from, s.to), -15, 15);
          const gradeFactor = grade >= 0 ? 1 + 0.033 * grade : 1 + 0.018 * grade;
          return { ...s, km: s.to - s.from, grade, factor: strategyFactor(i, segs.length) * gradeFactor };
        });
        const norm = adjustedSecs / raw.reduce((sum, s) => sum + s.km * s.factor, 0); // s/km base
        let cum = 0;
        raw.forEach(s => { s.pace = norm * s.factor; s.secs = s.pace * s.km; cum += s.secs; s.cum = cum; });
        const durationMins = adjustedSecs / 60;
        const fuel = fuelingRecommendation({ durationMins, temperatureC: temperature_c, intensity: "high" });
        const carbsH = carbs_per_hour ?? Math.round(mean(fuel.carbsPerHour));
        const doseEveryMins = carbsH > 0 ? dose_carbs_g / carbsH * 60 : null;
        const fuelPoints = [];
        if (doseEveryMins && durationMins > 45) {
          for (let t = doseEveryMins; t < durationMins - 10; t += doseEveryMins) {
            // km aproximado a ese tiempo según los parciales
            let accT = 0, kmAt = distance_km;
            for (const s of raw) { if (t * 60 <= accT + s.secs) { kmAt = s.from + (t * 60 - accT) / s.pace; break; } accT += s.secs; }
            fuelPoints.push({ mins: Math.round(t), km: Math.round(kmAt * 10) / 10 });
          }
        }
        const L = [`🏁 PLAN DE CARRERA — ${distance_km} km · objetivo ${fmtSecs(totalSecs)} (${fmtSecs(totalSecs / distance_km)}/km)` +
          `${heatPct > 0 ? ` · con calor (${temperature_c}°C${humidity_pct != null ? `, humedad ${humidity_pct}%` : ""}) ajuste orientativo +${fmt1(heatPct)}% → ${fmtSecs(adjustedSecs)} (${fmtSecs(adjustedSecs / distance_km)}/km)` : ""}`,
          ``, `   tramo km | ritmo | parcial | acumulado${elevation_profile?.length ? " | pendiente" : ""}`];
        raw.forEach(s => L.push(`   ${s.from.toFixed(1)}-${s.to.toFixed(1)} | ${fmtSecs(s.pace)} | ${fmtSecs(s.secs)} | ${fmtSecs(s.cum)}${elevation_profile?.length ? ` | ${s.grade >= 0 ? "+" : ""}${fmt1(s.grade)}%` : ""}`));
        L.push(``, `⛽ AVITUALLAMIENTO (genérico, sin productos concretos)`,
          `   Carbohidratos: ~${carbsH} g/h · total ~${Math.round(carbsH * durationMins / 60)} g · líquidos orientativos ${fuel.fluidsPerHourMl[0]}-${fuel.fluidsPerHourMl[1]} ml/h · sodio ${fuel.sodiumPerHourMg[0]}-${fuel.sodiumPerHourMg[1]} mg/h`);
        if (fuelPoints.length) L.push(`   Tomas de ~${dose_carbs_g} g cada ~${Math.round(doseEveryMins)} min: ${fuelPoints.map(p => `min ${p.mins} (km ${p.km})`).join(" · ")} · agua en cada toma y según sed`);
        else if (durationMins > 45) L.push(`   Repartir la ingesta en tomas pequeñas frecuentes desde temprano.`);
        else L.push(`   Duración corta: la ingesta durante la carrera es opcional según sensaciones.`);
        L.push(``, `🅱️ PLAN B`,
          `   • Si en el primer tercio la FC o el RPE van claramente por encima de lo previsto para ese ritmo, bajar 2-3% el ritmo objetivo y proteger el final: es más barato que explotar.`,
          `   • Con calor, priorizar líquidos/sodio y sombra/refresco en avituallamientos antes que defender el parcial.`,
          `   • Molestia que altera la zancada, mareo, confusión o dolor en el pecho: parar y pedir asistencia.`,
          `   • Si se llega sobrado al último cuarto, acelerar progresivamente; no antes.`);
        L.push(``, `ℹ️ Parciales con salida controlada y modelo de pendiente/calor orientativos; el objetivo manda sobre el parcial si las sensaciones dicen otra cosa.`);
        if (create_event) {
          const name = race_name || `Carrera ${distance_km} km`;
          const existing = toArray(await callIntervals(
            `/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: race_date, newest: race_date })}`), "events");
          if (existing.some(e => String(e.start_date_local || "").startsWith(race_date) && e.name === name)) {
            L.push(``, `✅ El evento de carrera ya existía el ${race_date}; no se creó otro.`);
            L.push(``, JSON.stringify({ distance_km, event_created: false, duplicate: true }));
            return { content: [{ type: "text", text: L.join("\n") }] };
          }
          const body = [{
            start_date_local: `${race_date}T09:00:00`,
            name,
            type: "Run", category: "RACE_A",
            description: L.join("\n"),
            moving_time: Math.round(adjustedSecs),
            distance: Math.round(distance_km * 1000),
          }];
          const res = await callIntervals(`/athlete/${ATHLETE_ID}/events/bulk`, "POST", body);
          const created = (Array.isArray(res) ? res : toArray(res, "events"))[0];
          L.push(``, `✅ Evento de carrera creado el ${race_date}${created?.id ? ` [ID:${created.id}]` : ""} con este plan en la descripción.`);
        }
        L.push(``, JSON.stringify({ distance_km, target_secs: Math.round(totalSecs),
          adjusted_secs: Math.round(adjustedSecs), heat_slowdown_pct: Math.round(heatPct * 10) / 10,
          splits: raw.map(s => ({ from_km: Math.round(s.from * 10) / 10, to_km: Math.round(s.to * 10) / 10,
            pace_secs_km: Math.round(s.pace), cumulative_secs: Math.round(s.cum) })),
          carbs_g_per_hour: carbsH, fuel_points: fuelPoints, event_created: !!create_event }));
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ get_race_day_plan: ${err.message}` }] };
      }
    }
  );


  srv.tool("get_app_profile",
    "Read the complete athlete profile the user maintains in the training app, classified by sections (basic data, physiology and thresholds, goals and races, availability and typical week, protocols and limits, nutrition and hydration, sleep and recovery, gear, preferences and coach notes). This profile is the source of truth for athlete data and is maintained only as app inputs, never read from Intervals: if it contradicts coach instructions or memory files, the app profile wins. Call it whenever you need athlete data instead of relying on older instructions; empty fields come back marked as not filled in, so never invent them. Injuries and discomfort are not profile data: they live only in the editable discomfort registry, read with get_injury_risk and written with log_pain.",
    {},
    async () => {
      try {
        const { lines, filled } = formatAppProfile(await readAppProfile(), await garminProfile());
        const head = filled
          ? "Perfil del atleta en la app (fuente de verdad; manda sobre instrucciones y memoria si hay contradicción):"
          : "El perfil del atleta en la app está vacío todavía. No inventes estos datos; sugiere rellenarlo en la pestaña Perfil de la app.";
        return { content: [{ type: "text", text: `${head}\n${lines.join("\n")}` }] };
      } catch (err) { return { content: [{ type: "text", text: `❌ get_app_profile: ${err.message}` }] }; }
    }
  );

  srv.tool("update_app_profile",
    "Update specific fields of the athlete profile maintained in the training app (the source of truth for athlete data). Pass only the fields to change in `fields`, keyed by profile field key (nombre, peso_kg, fc_max, lthr, cs, objetivos_temporada, marcas_personales, semana_tipo, protocolos, limites, nutricion_carrera, nutricion_diaria, objetivo_sueno, protocolos_sueno, zapatillas, material_carrera, preferencias_entrenamiento, notas, etc.; call get_app_profile first to see current values and labels). Each value replaces that field's complete text, so to edit one sentence, read the field, send the full new text of that field without the sentence, and leave every other field untouched. Fields not passed are preserved. Empty text clears a field. Unknown keys are rejected. Injuries/discomfort are not profile fields: never write them here, register them with log_pain instead. Use this whenever the athlete asks to add, change or remove something in his profile; never tell him to edit it by hand in the app. The result is read back and confirmed field by field.",
    {
      fields: z.record(z.string(), z.string()).describe("Campos del perfil a actualizar: clave del campo -> texto nuevo completo de ese campo. Solo los campos que cambian; el resto se conserva."),
    },
    async ({ fields }) => {
      try {
        const { clean, error } = validateProfileInput(fields);
        if (error) return { content: [{ type: "text", text: `❌ update_app_profile: ${error}` }], isError: true };
        await writeAppProfile(clean);
        // Verificación leyendo de vuelta: la confirmación es sobre lo
        // guardado, no sobre lo que se intentó guardar.
        const saved = await readAppProfile(true);
        const lines = Object.keys(clean).map(k => {
          const f = PROFILE_FIELD_MAP.get(k);
          const ok = String(saved[k] ?? "") === clean[k];
          return `- ${f ? f.label : k} (${k}): ${ok ? "actualizado" : "NO coincide al releer"}`;
        });
        return { content: [{ type: "text", text:
          `✅ Perfil actualizado y verificado al releerlo. Campos cambiados:\n${lines.join("\n")}` }] };
      } catch (err) { return { content: [{ type: "text", text: `❌ update_app_profile: ${err.message}` }], isError: true }; }
    }
  );

  srv.tool("update_race_prep_notes",
    "Write or replace the athlete's editable notes/lessons for a past race in the race-preparation history (same notes the app shows and edits). Pass the full new text for that race date; empty text clears it. Reads back and confirms only what was saved. Use when the athlete tells a lesson from a past race in chat so it stays in the history, not only in the conversation.",
    {
      race_date: dateStr.describe("Fecha de la carrera pasada YYYY-MM-DD"),
      notes:     z.string().max(4000).describe("Texto completo nuevo de las notas de esa carrera (vacío = borrar)"),
    },
    async ({ race_date, notes }) => {
      try {
        const text = String(notes || "").trim();
        await writeRacePrepNote(race_date, text);
        racePrepNotesCache = null;
        const saved = (await readRacePrepNotes(true))[race_date] || "";
        if (saved !== text)
          return { content: [{ type: "text", text: `❌ update_race_prep_notes: las notas no se verificaron al leer de vuelta; no lo des por hecho.` }] };
        return { content: [{ type: "text", text: text
          ? `✅ Notas del histórico actualizadas y verificadas para la carrera del ${race_date}. Se ven en el histórico de preparación de la app.`
          : `✅ Notas del histórico borradas y verificado para la carrera del ${race_date}.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `❌ update_race_prep_notes: ${err.message}` }] };
      }
    }
  );

  srv.tool("get_race_prep_history",
    "History of how a past race was prepared, computed from Intervals activities and wellness: weekly run volume and load for the weeks before the race, long runs, quality sessions, strength sessions, CTL progression, peak week, taper and the race result, plus the athlete's own editable lessons/notes for that preparation (maintained in the app). Defaults to the most recent marathon-distance race. Use it when planning running training, especially a marathon block: compare the current preparation with what was done before that race (volume progression, peak week, long runs, taper) instead of planning from scratch, and respect the athlete's notes on what worked.",
    {
      race_date: dateStr.optional().describe("Fecha de la carrera pasada YYYY-MM-DD (opcional; por defecto el maratón más reciente)"),
      weeks: z.number().int().min(6).max(30).optional().describe("Semanas de preparación a resumir (default: 18)"),
    },
    async ({ race_date, weeks = 18 }) => {
      try {
        const { candidates, summary, note } = await racePrepData(race_date || null, weeks);
        if (!summary) return { content: [{ type: "text", text: "No hay ninguna carrera pasada registrada (evento en modo carrera ya disputado o actividad de carrera) para construir el histórico. Pasa race_date si la carrera consta con otra fecha." }] };
        const others = candidates.filter(c => c.date !== summary.race_date)
          .map(c => `${c.date} ${c.name}${c.km ? ` (${c.km} km)` : ""}`).join(" · ");
        const text = racePrepText(summary, note)
          + "\nTenlo en cuenta al planificar: compara volumen, semana pico, tiradas largas y taper con la preparación actual, sobre todo si es un bloque de maratón."
          + (others ? `\nOtras carreras con histórico: ${others}` : "")
          + "\n" + JSON.stringify(summary);
        return { content: [{ type: "text", text }] };
      } catch (err) { return { content: [{ type: "text", text: `❌ get_race_prep_history: ${err.message}` }] }; }
    }
  );

  srv.tool("get_garmin_health",
    "Garmin health data that does not reach intervals, via the official Garmin Personal API (own account, read-only): sleep with stages and score (including naps when Garmin reports them), Body Battery, stress, SpO2 and HRV. Requires GARMIN_API_KEY in the server environment (key created by the user in Garmin Connect web, up to 1 year); without it, explains how to enable it. Raw fields are returned trimmed so the coach can see exactly what Garmin provides.",
    {
      days: z.number().int().min(1).max(28).optional().describe("Días hacia atrás desde hoy (default: 7, máximo 28)"),
      date: dateStr.optional().describe("Fecha final YYYY-MM-DD (default: hoy)"),
    },
    async ({ days = 7, date }) => {
      try {
        if (!process.env.GARMIN_API_KEY) return { content: [{ type: "text", text: "Garmin no está activado: falta GARMIN_API_KEY en el servidor. La clave se crea en Garmin Connect web → Ajustes → Personal API Token (elige 1 año; se muestra una sola vez) y se pega como variable de entorno, nunca en el chat ni en el repo." }] };
        const to = date || today(), from = addDays(to, -(days - 1));
        const g = await fetchGarminSummary(days, to);
        const L = [`⌚ GARMIN (${from} a ${to}) — solo lo que no llega a intervals`,
          ``, `Sueño, siestas y fases:`, JSON.stringify(g.sleep),
          ``, `Body Battery:`, JSON.stringify(g.body_battery),
          ``, `Estrés, pasos e intensidad:`, JSON.stringify(g.diario),
          ``, `HRV (estado y baseline Garmin):`, JSON.stringify(g.hrv)];
        return { content: [{ type: "text", text: L.join("\n") }] };
      } catch (err) { return { content: [{ type: "text", text: `❌ get_garmin_health: ${err.message}` }] }; }
    }
  );

  return srv;
}

// ─── Express ──────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: "8mb" })); // contexto del chat y fotos adjuntas (redimensionadas en cliente)

// CORS
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, mcp-session-id");
  if (req.method === "OPTIONS") { res.sendStatus(200); return; }
  next();
});

// ─── Autenticación ────────────────────────────────────────────────────────────
// Si MCP_AUTH_TOKEN está definido, se exige el token en una de estas formas:
//   https://…/mcp/<TOKEN>        ← recomendada para el conector de Claude
//   https://…/sse/<TOKEN>  o  https://…/sse?token=<TOKEN>
//   cabecera Authorization: Bearer <TOKEN>
function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && timingSafeEqual(A, B);
}
function requireAuth(req, res, next) {
  if (!AUTH_TOKEN) return next();
  const bearer   = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const provided = req.params.token || req.query.token || bearer;
  if (provided && safeEqual(provided, AUTH_TOKEN)) return next();
  console.warn(`🔒 Acceso rechazado: ${req.method} ${req.params.token ? "/mcp/***" : req.path} desde ${req.ip}`);
  res.status(401).json({ error: "Unauthorized" });
}
const MCP_PATHS = ["/sse", "/sse/:token", "/mcp/:token"];

// Session store for stateful MCP connections
const sessions = new Map();

function getOrCreateTransport(sessionId) {
  if (sessionId && sessions.has(sessionId)) {
    return sessions.get(sessionId).transport;
  }
  return null;
}

// ── POST /sse — new MCP Streamable HTTP transport ─────────────────────────────
app.post(MCP_PATHS, requireAuth, async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    let transport = getOrCreateTransport(sessionId);

    // Sesión de antes de un redespliegue: según la especificación MCP se responde 404
    // para que el cliente (Claude) abra una sesión nueva automáticamente.
    if (!transport && sessionId) {
      console.log(`Sesión desconocida (probable redespliegue): ${sessionId}`);
      res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: req.body?.id ?? null });
      return;
    }

    if (!transport) {
      // New session
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport });
          console.log(`Session created: ${id}`);
        },
      });

      transport.onclose = () => {
        const id = [...sessions.entries()].find(([, v]) => v.transport === transport)?.[0];
        if (id) {
          sessions.delete(id);
          console.log(`Session closed: ${id}`);
        }
      };

      const srv = createServer();
      await srv.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("POST /sse error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: err.message }, id: null });
    }
  }
});

// ── GET /sse — SSE stream for server-to-client notifications ──────────────────
app.get(MCP_PATHS, requireAuth, async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    const transport = getOrCreateTransport(sessionId);
    if (!transport) {
      if (sessionId) {
        res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      } else {
        // Sondeo sin sesión (p. ej. la comprobación del conector de Claude):
        // según la especificación Streamable HTTP, 405 indica que este servidor
        // no ofrece stream GET sin sesión y que el cliente debe usar POST.
        res.setHeader("Allow", "POST, DELETE");
        res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: open a session with POST first." }, id: null });
      }
      return;
    }
    await transport.handleRequest(req, res);
  } catch (err) {
    console.error("GET /sse error:", err.message);
    if (!res.headersSent) res.status(500).end();
  }
});

// ── DELETE /sse — close session ───────────────────────────────────────────────
app.delete(MCP_PATHS, requireAuth, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && sessions.has(sessionId)) {
    const { transport } = sessions.get(sessionId);
    try { await transport.close(); } catch (_) {}
    sessions.delete(sessionId);
    console.log(`Session deleted: ${sessionId}`);
  }
  res.status(200).end();
});



// ── Utilidades v7.44.0: objetivos, riesgo, nutrición y modo carrera ────────
// Todo genérico: los objetivos salen del perfil del atleta o de eventos de
// carrera del calendario; ningún dato personal vive en el código.
const MESES_ES = { ene:1, enero:1, feb:2, febrero:2, mar:3, marzo:3, abr:4, abril:4,
  may:5, mayo:5, jun:6, junio:6, jul:7, julio:7, ago:8, agosto:8, sep:9, sept:9,
  septiembre:9, setiembre:9, oct:10, octubre:10, nov:11, noviembre:11, dic:12, diciembre:12 };
function parseGoalLine(line) {
  const text = String(line || "").trim();
  if (!text) return null;
  let m = text.match(/(\d{4})-(\d{2})-(\d{2})/);
  let date = m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  if (!date && (m = text.match(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})\b/)))
    date = `${m[3]}-${String(m[2]).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`;
  // Fechas en español tal como se escriben en el perfil: "20 mar 2027",
  // "5 de diciembre de 2027", "20/03/2027" ya cubierto arriba.
  if (!date && (m = text.toLowerCase().match(
      /\b(\d{1,2})\s+(?:de\s+)?(ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|mayo?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sep(?:t(?:iembre)?)?|setiembre|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)\.?\s+(?:de\s+)?(\d{4})\b/))) {
    const mes = MESES_ES[m[2].replace(".", "")];
    if (mes) date = `${m[3]}-${String(mes).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`;
  }
  if (!date || isNaN(Date.parse(`${date}T12:00:00Z`))) return null;
  const raw = text.replace(new RegExp(m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), " ");
  return { name: shortGoalName(raw), date };
}
// Nombre corto para la cuenta atrás: solo la carrera, sin la parrafada del
// perfil (paréntesis, aclaraciones tras coma/punto y coletillas).
function shortGoalName(raw) {
  let name = String(raw || "")
    .replace(/\([^)]*\)/g, " ")
    .split(/[,;:·•]|\.\s|\s[-–—]\s/)[0]
    .replace(/^[\s\-–—:·•,]+|[\s\-–—:·•,]+$/g, "")
    .replace(/\s{2,}/g, " ").trim();
  if (name.length > 48) name = name.slice(0, 48).replace(/\s+\S*$/, "").trim();
  return name || "Objetivo";
}
function goalsCountdown(profile, raceEvents, ref) {
  const found = [];
  for (const key of ["objetivos_temporada", "objetivo_principal", "proxima_carrera"])
    for (const line of String(profile?.[key] || "").split(/\r?\n|;/)) {
      const g = parseGoalLine(line);
      if (g) found.push({ ...g, source: "perfil" });
    }
  for (const e of raceEvents || []) {
    const date = (e.start_date_local || e.date || "").slice(0, 10);
    if (date) found.push({ name: String(e.name || "Carrera").slice(0, 90), date, source: "calendario" });
  }
  const seen = new Set();
  const calendarDates = new Set(found.filter(g => g.source === "calendario").map(g => g.date));
  return found
    // Si el perfil y el calendario nombran la misma fecha, manda el evento.
    .filter(g => g.source !== "perfil" || !calendarDates.has(g.date))
    .filter(g => { const k = `${g.date}|${g.name.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map(g => ({ ...g, days: daysBetween(ref, g.date) }))
    .filter(g => g.days >= 0)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 6)
    // Solo nombre y cuánto falta: nada de fase, hitos ni texto largo.
    .map(g => ({ name: shortGoalName(g.name), date: g.date, source: g.source,
      days: g.days, weeks: Math.round(g.days / 7 * 10) / 10 }));
}

// ── Histórico de preparación de carrera (v7.50.0) ─────────────────────────
// Resumen genérico de la preparación previa a una carrera pasada, calculado
// desde las actividades y el wellness de Intervals: volumen y carga por
// semana, tiradas largas, sesiones de calidad, progresión de forma (CTL),
// semana pico, taper y resultado. Sirve para que el entrenador tenga en
// cuenta cómo se preparó una carrera (p. ej. un maratón) al planificar la
// siguiente. Las notas/lecciones del atleta se guardan fuera del repo, en
// el comentario wellness de una fecha fija, como el perfil.
const RACE_PREP_NOTES_DATE = "2000-01-03";
let racePrepNotesCache = null; // {at, notes}
async function readRacePrepNotes(strict = false) {
  if (racePrepNotesCache && Date.now() - racePrepNotesCache.at < 5 * 60 * 1000)
    return racePrepNotesCache.notes;
  try {
    const e = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: RACE_PREP_NOTES_DATE, newest: RACE_PREP_NOTES_DATE })}`), "wellness")[0];
    const m = String(e?.comments || "").match(/\[raceprep\] (\{.*\})/s);
    const parsed = m ? JSON.parse(m[1]) : {};
    const notes = parsed && typeof parsed === "object" && parsed.notes ? parsed.notes : {};
    racePrepNotesCache = { at: Date.now(), notes };
    return notes;
  } catch (e) {
    if (racePrepNotesCache) return racePrepNotesCache.notes;
    if (strict) throw e; // guardar sin haber leído borraría las demás notas
    return {};
  }
}
async function writeRacePrepNote(date, text) {
  racePrepDataCache = null; racePrepCache = null;
  const notes = { ...(await readRacePrepNotes(true)) };
  if (text) notes[date] = text; else delete notes[date];
  await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${RACE_PREP_NOTES_DATE}`, "PUT",
    { id: RACE_PREP_NOTES_DATE, comments: `[raceprep] ${JSON.stringify({ notes })}` });
  racePrepCache = null;
  racePrepNotesCache = { at: Date.now(), notes };
  return notes;
}
const isQualityRun = (a) => isRun(a) &&
  ((a.icu_rpe ?? a.rpe ?? 0) >= 7 ||
   /serie|tempo|umbral|fartlek|interval|bloque|ritmo|calidad/i.test(a.name || ""));
function racePrepSummary(acts, wl, raceDate, weeks = 18) {
  const raceMon = mondayOf(raceDate);
  const startMon = addDays(raceMon, -7 * weeks);
  const prep = (acts || []).filter(a => actDate(a) >= startMon && actDate(a) < raceDate);
  const weekly = [];
  for (let k = weeks - 1; k >= 0; k--) {
    const mon = addDays(raceMon, -7 * (k + 1)), sun = addDays(mon, 6);
    const wa = prep.filter(a => actDate(a) >= mon && actDate(a) <= sun);
    const runs = wa.filter(isRun);
    weekly.push({ week: mon, weeks_to_race: k + 1,
      km: Math.round(runs.reduce((s2, a) => s2 + (a.distance || 0), 0) / 100) / 10,
      load: Math.round(wa.reduce((s2, a) => s2 + loadOf(a), 0)),
      runs: runs.length, sessions: wa.length,
      longest_km: runs.length ? Math.round(Math.max(...runs.map(a => (a.distance || 0) / 1000)) * 10) / 10 : 0,
      quality: runs.filter(isQualityRun).length,
      strength: wa.filter(a => isStrengthType(a.type, a.name)).length });
  }
  const runs = prep.filter(isRun);
  const peak = weekly.reduce((b, w) => (w.km > (b?.km ?? -1) ? w : b), null);
  const lastFull = weekly.slice(-3); // 3 semanas previas a la de carrera
  const ctlIn = (from, to) => {
    const rows = (wl || []).filter(w => w.ctl != null && w.id >= from && w.id <= to);
    return rows.length ? rows : null;
  };
  const ctlStart = ctlIn(startMon, addDays(startMon, 13))?.[0]?.ctl ?? null;
  const ctlRows = ctlIn(startMon, raceDate);
  const ctlEnd = ctlRows ? ctlRows[ctlRows.length - 1].ctl : null;
  const ctlMax = ctlRows ? Math.max(...ctlRows.map(w => w.ctl)) : null;
  const raceActs = (acts || []).filter(a => actDate(a) === raceDate && isRun(a))
    .sort((a, b) => (b.distance || 0) - (a.distance || 0));
  const race = raceActs[0] || null;
  const longRuns = runs.filter(a => (a.distance || 0) >= 18000)
    .sort((a, b) => (b.distance || 0) - (a.distance || 0)).slice(0, 6)
    .map(a => ({ date: actDate(a), name: a.name || "Tirada larga",
      km: Math.round((a.distance || 0) / 100) / 10,
      pace: a.average_speed > 0 ? fmtSecs(1000 / a.average_speed) : null,
      hr: a.average_heartrate ? Math.round(a.average_heartrate) : null }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const quality = runs.filter(isQualityRun);
  return {
    race_date: raceDate, weeks,
    from: startMon, to: addDays(raceDate, -1),
    race: race ? { name: race.name || "Carrera", date: raceDate,
      km: Math.round((race.distance || 0) / 100) / 10,
      time_secs: race.moving_time || null,
      time: race.moving_time ? fmtDuration(race.moving_time) : null,
      pace: race.average_speed > 0 ? fmtSecs(1000 / race.average_speed) : null,
      hr: race.average_heartrate ? Math.round(race.average_heartrate) : null,
      load: Math.round(loadOf(race)) } : null,
    totals: { km: Math.round(runs.reduce((s2, a) => s2 + (a.distance || 0), 0) / 100) / 10,
      runs: runs.length, sessions: prep.length,
      load: Math.round(prep.reduce((s2, a) => s2 + loadOf(a), 0)),
      quality_sessions: quality.length,
      strength_sessions: prep.filter(a => isStrengthType(a.type, a.name)).length,
      avg_km_week: Math.round(weekly.reduce((s2, w) => s2 + w.km, 0) / Math.max(1, weeks) * 10) / 10 },
    peak_week: peak ? { week: peak.week, weeks_to_race: peak.weeks_to_race,
      km: peak.km, load: peak.load, longest_km: peak.longest_km } : null,
    taper: { last_3_weeks_km: lastFull.map(w => w.km),
      vs_peak_pct: peak?.km > 0
        ? Math.round(mean(lastFull.map(w => w.km)) / peak.km * 100) : null },
    ctl: { start: ctlStart != null ? Math.round(ctlStart) : null,
      end: ctlEnd != null ? Math.round(ctlEnd) : null,
      max: ctlMax != null ? Math.round(ctlMax) : null },
    long_runs: longRuns,
    weekly,
  };
}
// Carreras pasadas candidatas: SOLO carreras marcadas, no cualquier
// actividad con «Carrera» en el nombre (así se llaman muchos rodajes).
// Entra una fecha si hay un evento en modo carrera (categoría RACE_A/B/C)
// ya disputado con su actividad de running ese día, o una actividad con
// categoría de carrera real en Intervals (RACE*). También se conserva
// cualquier fecha con notas guardadas en el histórico, para no dejar
// notas huérfanas de carreras anteriores a marcar el modo carrera.
// Una carrera futura marcada no entra hasta que se corre y tiene actividad.
function racePrepCandidates(acts, events, ref, notes = {}) {
  const runsByDate = new Map();
  for (const a of acts || []) {
    const d = actDate(a);
    if (!isRun(a) || d > ref) continue;
    const prev = runsByDate.get(d);
    if (!prev || (a.distance || 0) > (prev.distance || 0)) runsByDate.set(d, a);
  }
  const byDate = new Map();
  const add = (date, name, act, source) => {
    if (!date || date > ref || !act) return;
    const km = act.distance ? Math.round(act.distance / 100) / 10 : null;
    const prev = byDate.get(date);
    if (!prev || (km || 0) > (prev.km || 0))
      byDate.set(date, { date, name: name || act.name || "Carrera", km, source });
  };
  for (const e of events || []) {
    const d = (e.start_date_local || e.date || "").slice(0, 10);
    if (!/^RACE/.test(String(e.category || "").toUpperCase())) continue;
    add(d, e.name, runsByDate.get(d), "modo carrera");
  }
  for (const a of acts || []) {
    const d = actDate(a);
    if (!isRun(a) || d > ref) continue;
    if (/^RACE/.test(String(a.category || "").toUpperCase()))
      add(d, a.name, a, "carrera");
  }
  for (const d of Object.keys(notes || {})) {
    if (!String(notes[d] || "").trim()) continue;
    add(d, runsByDate.get(d)?.name, runsByDate.get(d), "notas guardadas");
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 12);
}
let racePrepCache = null; // {key, at, value} — resumen para el chat, 10 min
let racePrepDataCache = null; // {key, at, data, promise}
async function racePrepData(raceDate = null, weeks = 18) {
  // Caché de resultado 1 h: el histórico de una carrera pasada no cambia
  // cada minuto y leer 730 días en cada entrada quemaba cuota.
  const cacheKey = `${today()}:${raceDate || "auto"}:${weeks}`;
  const hit = racePrepDataCache;
  if (hit?.key === cacheKey && hit.promise) return hit.promise;
  if (hit?.key === cacheKey && hit.data && Date.now() - hit.at < 3600000) return hit.data;
  const promise = racePrepDataRaw(raceDate, weeks)
    .then(data => {
      if (racePrepDataCache?.promise === promise)
        racePrepDataCache = { key: cacheKey, at: Date.now(), data, promise: null };
      return data;
    })
    .catch(err => { if (racePrepDataCache?.promise === promise) racePrepDataCache = null; throw err; });
  racePrepDataCache = { key: cacheKey, at: 0, data: null, promise };
  return promise;
}
async function racePrepDataRaw(raceDate = null, weeks = 18) {
  const ref = today();
  const lookback = addDays(ref, -730);
  // Sin borrar la caché de actividades: hacerlo en cada llamada relanzaba
  // la lectura de 730 días y saturaba la cola. Las escrituras de
  // actividades/eventos ya invalidan esa caché.
  const [acts, events] = await Promise.all([
    listActivities(lookback, ref, { priority: "low", fresh: true }),
    callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: lookback, newest: ref })}`,
      "GET", null, { priority: "low", fresh: true }).catch(() => []),
  ]);
  const notes = await readRacePrepNotes();
  const candidates = racePrepCandidates(acts, toArray(events, "events"), ref, notes);
  const chosen = raceDate
    || candidates.find(c => (c.km || 0) >= 35)?.date
    || candidates[0]?.date || null;
  if (!chosen) return { candidates, summary: null, notes };
  const from = addDays(mondayOf(chosen), -7 * weeks);
  const wl = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: from, newest: chosen })}`,
    "GET", null, { priority: "low" }).catch(() => []), "wellness");
  const summary = racePrepSummary(acts, wl, chosen, weeks);
  const cand = candidates.find(c => c.date === chosen);
  if (summary.race && cand?.name) summary.race.name = cand.name;
  return { candidates, summary, notes, note: notes[chosen] || "" };
}
function racePrepText(summary, note = "") {
  if (!summary) return "Sin carrera pasada registrada para construir el histórico.";
  const r = summary.race, t = summary.totals;
  const L = [`Histórico de preparación — ${r ? r.name : "Carrera"} (${summary.race_date})`,
    r ? `Resultado: ${r.km} km en ${r.time || "—"} (${r.pace || "—"}/km${r.hr ? `, FC media ${r.hr}` : ""}, carga ${r.load})` : "Resultado: sin actividad de carrera ese día",
    `Preparación: ${summary.weeks} semanas (${summary.from} a ${summary.to}) · ${t.km} km en ${t.runs} rodajes · media ${t.avg_km_week} km/semana · carga total ${t.load}`,
    `Sesiones de calidad: ${t.quality_sessions} · fuerza: ${t.strength_sessions} · sesiones totales: ${t.sessions}`,
    summary.peak_week ? `Semana pico: ${summary.peak_week.week} (${summary.peak_week.weeks_to_race} sem. antes) con ${summary.peak_week.km} km y tirada de ${summary.peak_week.longest_km} km` : "",
    `Taper (3 semanas previas): ${summary.taper.last_3_weeks_km.join(" / ")} km${summary.taper.vs_peak_pct != null ? ` (${summary.taper.vs_peak_pct}% de la semana pico de media)` : ""}`,
    `Forma (CTL): inicio ${summary.ctl.start ?? "—"} → fin ${summary.ctl.end ?? "—"} (máx ${summary.ctl.max ?? "—"})`,
    summary.long_runs.length ? `Tiradas largas: ${summary.long_runs.map(x => `${x.date} ${x.km} km${x.pace ? ` a ${x.pace}/km` : ""}`).join(" · ")}` : "Tiradas largas ≥18 km: ninguna registrada",
    `Km por semana (de la más lejana a la previa): ${summary.weekly.map(w => w.km).join(" / ")}`,
  ].filter(Boolean);
  if (note) L.push(`Notas/lecciones del atleta: ${note}`);
  return L.join("\n");
}
// Resumen compacto para el contexto del chat (con caché): el entrenador lo
// tiene en cuenta al planificar, sobre todo en preparación de maratón.
async function racePrepContext() {
  const key = today();
  if (racePrepCache && racePrepCache.key === key &&
      Date.now() - racePrepCache.at < 10 * 60 * 1000) return racePrepCache.value;
  const { summary, note } = await racePrepData();
  const value = summary ? racePrepText(summary, note) : null;
  racePrepCache = { key, at: Date.now(), value };
  return value;
}

// Panel de carga y riesgo: misma lectura que get_injury_risk, en datos para
// la app. Sin diagnosticar: factores genéricos y motivos en lenguaje claro.
function riskPanel(acts, wl, ref, days = 28) {
  const records = parsePainRecords((wl || []).filter(w => w.id > addDays(ref, -days) && w.id <= ref));
  const noPain = noPainReports(acts, ref, days);
  const zones = effectivePainZones(painByZone(records, ref), noPain);
  const foster = fosterMetrics(acts, ref);
  const fosterPrev = fosterMetrics(acts, addDays(ref, -7));
  const fosterImpact = fosterMetrics(acts, ref, impactLoadOf);
  const fosterImpactPrev = fosterMetrics(acts, addDays(ref, -7), impactLoadOf);
  const loadBySport = {};
  for (const a of acts) {
    const d = actDate(a);
    if (!d || d <= addDays(ref, -7) || d > ref || !(loadOf(a) > 0)) continue;
    const fam = sportFamily(a.type) || "otros";
    loadBySport[fam] = (loadBySport[fam] || 0) + loadOf(a);
  }
  const weeks = weeklyTotals(acts, ref, 4).map(w => {
    const wa = acts.filter(a => isRun(a) && actDate(a) >= w.mon && actDate(a) <= addDays(w.mon, 6) && actDate(a) <= ref);
    // Carrera más larga de la semana (por km) con su duración: solo es
    // «tirada larga» si llega a 15 km o 90 min (mismo criterio que el
    // formulario y el detalle). Una carrera corta que es el 100 % de una
    // semana casi sin running no es una tirada larga ni suma por share.
    const longestAct = wa.length
      ? wa.reduce((best, a) => (a.distance || 0) > (best.distance || 0) ? a : best, wa[0])
      : null;
    const longest = longestAct ? (longestAct.distance || 0) / 1000 : 0;
    const longestMinutes = longestAct ? (longestAct.moving_time || 0) / 60 : 0;
    return { ...w, longest_km: Math.round(longest * 10) / 10,
      longest_minutes: Math.floor(longestMinutes),
      is_long_run: !!longestAct && isLongRun(longest, longestMinutes),
      share_pct: w.km > 0 ? Math.round(longest / w.km * 100) : null };
  });
  const activeDays = new Set(acts.filter(a => loadOf(a) > 0 || (a.moving_time || 0) > 0).map(actDate));
  let streak = 0, cursor = activeDays.has(ref) ? ref : addDays(ref, -1);
  while (activeDays.has(cursor)) { streak++; cursor = addDays(cursor, -1); }
  const fit = [...(wl || [])].reverse().find(w => w.ctl != null && w.id <= ref);
  const tsb = fit && fit.atl != null ? fit.ctl - fit.atl : null;
  let score = 0; const reasons = [];
  const cap1 = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  for (const z of zones) {
    // Zona superada por un «sin molestias» posterior: estado vigente sin
    // molestia, no suma puntos (ni «va a peor» ni máximo histórico).
    if (z.superseded_by_no_pain) continue;
    const zone = cap1(z.zone.replace(/_/g, " "));
    if (z.max >= 7) { score += 2; reasons.push(`${zone}: molestia alta (${z.max}/10) en ${days} días`); }
    else if (z.max >= 5) { score += 1; reasons.push(`${zone}: molestia ${z.max}/10`); }
    if (z.trend === "empeora" && z.daysSinceLast <= 7 && z.last.intensity >= 2) { score += 1; reasons.push(`${zone}: va a peor`); }
    if (z.count >= 5 && z.daysSinceLast <= 3 && z.last.intensity >= 3) { score += 0.5; reasons.push(`${zone}: molestia persistente`); }
  }
  if (foster.monotony != null && foster.monotony > 2) { score += 1; reasons.push(`Monotonía alta (${fmt1(foster.monotony)}): faltan días fáciles reales`); }
  else if (foster.monotony != null && foster.monotony > 1.5) { score += 0.5; reasons.push(`Monotonía ${fmt1(foster.monotony)}: vigila la variedad de carga`); }
  // Salto de tensión de impacto (v7.79.0): solo suma si sube >30 % Y el
  // nivel absoluto es relevante (actual >= 100 y anterior >= 30), para que
  // retomar carga sin impacto tras una semana casi parada no dispare ámbar.
  if (fosterImpact.strain != null && fosterImpactPrev.strain > 0
      && fosterImpact.strain > fosterImpactPrev.strain * 1.3
      && fosterImpact.strain >= 100 && fosterImpactPrev.strain >= 30) {
    score += 1; reasons.push(`Tensión de impacto +${Math.round((fosterImpact.strain / fosterImpactPrev.strain - 1) * 100)}% frente a la anterior`);
  }
  const curW = weeks[weeks.length - 1], prevW = weeks[weeks.length - 2];
  if (curW.is_long_run && prevW && prevW.longest_km > 0 && curW.longest_km > prevW.longest_km * 1.2) {
    score += 1; reasons.push(`Salto de tirada larga: ${curW.longest_km} km frente a ${prevW.longest_km} km`);
  }
  if (curW.is_long_run && curW.share_pct != null && curW.share_pct > 40) { score += 0.5; reasons.push(`La tirada larga es el ${curW.share_pct}% del volumen semanal`); }
  if (streak >= 10) { score += 1; reasons.push(`${streak} días seguidos sin descanso`); }
  else if (streak >= 7) { score += 0.5; reasons.push(`${streak} días seguidos sin descanso`); }
  if (tsb != null && tsb < -25) { score += 1; reasons.push(`Frescura muy baja (TSB ${fmt1(tsb)})`); }
  if (fit?.rampRate != null && fit.rampRate > 7) { score += 0.5; reasons.push(`Subida de carga rápida (${Number(fit.rampRate).toFixed(1)}/semana)`); }
  const level = score >= 3 ? "red" : score >= 1.5 ? "amber" : "green";
  return { level, score: Math.round(score * 10) / 10, reasons,
    metrics: { monotony: foster.monotony != null ? Math.round(foster.monotony * 100) / 100 : null,
      strain: foster.strain != null ? Math.round(foster.strain) : null,
      strain_prev: fosterPrev.strain != null ? Math.round(fosterPrev.strain) : null,
      strain_change_pct: foster.strain != null && fosterPrev.strain > 0
        ? Math.round((foster.strain / fosterPrev.strain - 1) * 100) : null,
      weekly_load: Math.round(foster.total),
      weekly_load_prev: Math.round(fosterPrev.total),
      weekly_load_change_pct: fosterPrev.total > 0
        ? Math.round((foster.total / fosterPrev.total - 1) * 100) : null,
      impact_load: Math.round(fosterImpact.total),
      impact_load_prev: Math.round(fosterImpactPrev.total),
      impact_load_change_pct: fosterImpactPrev.total > 0
        ? Math.round((fosterImpact.total / fosterImpactPrev.total - 1) * 100) : null,
      strain_impact: fosterImpact.strain != null ? Math.round(fosterImpact.strain) : null,
      strain_impact_prev: fosterImpactPrev.strain != null ? Math.round(fosterImpactPrev.strain) : null,
      strain_impact_change_pct: fosterImpact.strain != null && fosterImpactPrev.strain > 0
        ? Math.round((fosterImpact.strain / fosterImpactPrev.strain - 1) * 100) : null,
      load_by_sport: Object.fromEntries(Object.entries(loadBySport)
        .filter(([, v]) => v > 0).map(([k, v]) => [k, Math.round(v)])),
      run_load: Math.round(loadBySport.run || 0),
      rest_streak_days: streak,
      longest_km: curW.longest_km, longest_minutes: curW.longest_minutes,
      longest_share_pct: curW.share_pct,
      weekly_run_km: Math.round(curW.km * 10) / 10,
      longest_is_long_run: curW.is_long_run,
      tsb: tsb != null ? Math.round(tsb * 10) / 10 : null,
      ramp_rate: fit?.rampRate != null ? Math.round(Number(fit.rampRate) * 10) / 10 : null },
    // «Sin molestias» declarado tras sesiones (28 días o los pedidos),
    // de las actividades ya cargadas: no puntúa ni crea zona ficticia.
    no_pain_reports: noPain,
    pain_zones: zones.map(z => ({ zone: z.zone, max: z.max, last: z.last.intensity,
      last_date: z.last.date, last_moment: z.last.moment,
      effective_intensity: z.effective_intensity,
      superseded_by_no_pain: z.superseded_by_no_pain,
      trend: z.trend, count: z.count, aliases: z.aliases,
      records: z.records.map(r => ({ id: r.id, occurrence: r.occurrence, date: r.date,
        zone: r.zone, zone_raw: r.zone_raw, intensity: r.intensity,
        moment: r.moment, note: r.note })) })),
    weeks: weeks.map(w => ({ mon: w.mon, km: Math.round(w.km * 10) / 10,
      longest_km: w.longest_km, longest_minutes: w.longest_minutes,
      is_long_run: w.is_long_run, share_pct: w.share_pct,
      load: Math.round(w.load) })) };
}
// Estrategia de carrera genérica (misma idea que get_race_day_plan): salida
// controlada, parciales por tramo y puntos de gel según la calculadora.
function raceStrategyCalc(cfg) {
  const distanceKm = Number(cfg.distance_km);
  const paceSecs = paceToSecs(cfg.target_pace || "");
  if (!(distanceKm > 0) || !paceSecs) return null;
  const heatPct = heatSlowdownPct(cfg.temperature_c ?? null, null);
  const totalSecs = paceSecs * distanceKm * (1 + heatPct / 100);
  const segKm = distanceKm >= 20 ? 5 : distanceKm / 4;
  const segs = [];
  for (let from = 0; from < distanceKm - 1e-9; from += segKm)
    segs.push({ from, to: Math.min(distanceKm, from + segKm) });
  const factor = (i, n) => i === 0 ? 1.02 : i === 1 && n > 2 ? 1.01 : i === n - 1 && n > 2 ? 0.99 : 1;
  const norm = totalSecs / segs.reduce((sum, s, i) => sum + (s.to - s.from) * factor(i, segs.length), 0);
  let cum = 0;
  const splits = segs.map((s, i) => {
    const pace = norm * factor(i, segs.length), secs = pace * (s.to - s.from);
    cum += secs;
    return { from_km: Math.round(s.from * 10) / 10, to_km: Math.round(s.to * 10) / 10,
      pace: fmtSecs(pace), pace_secs: Math.round(pace), cumulative: fmtSecs(cum) };
  });
  const durationMins = totalSecs / 60;
  const fuel = fuelingRecommendation({ durationMins, temperatureC: cfg.temperature_c ?? null,
    weightKg: cfg.weight_kg ?? null, intensity: "high" });
  const carbsH = cfg.carbs_per_hour != null ? Number(cfg.carbs_per_hour)
    : Math.round(mean(fuel.carbsPerHour));
  const gelCarbs = Number(cfg.gel_carbs_g) > 0 ? Number(cfg.gel_carbs_g) : 25;
  const fuelPoints = [];
  if (carbsH > 0 && durationMins > 45) {
    const everyMins = gelCarbs / carbsH * 60;
    for (let t = everyMins; t < durationMins - 10; t += everyMins)
      fuelPoints.push({ mins: Math.round(t), km: Math.round(t * 60 / norm * 10) / 10 });
  }
  return { distance_km: distanceKm, target_pace: cfg.target_pace,
    target_time: fmtSecs(paceSecs * distanceKm), adjusted_time: fmtSecs(totalSecs),
    heat_pct: Math.round(heatPct * 10) / 10, splits,
    carbs_per_hour: carbsH, carbs_total_g: Math.round(carbsH * durationMins / 60),
    gel_carbs_g: gelCarbs, gels: fuelPoints.length, fuel_points: fuelPoints,
    fluids_ml_per_hour: fuel.fluidsPerHourMl, sodium_mg_per_hour: fuel.sodiumPerHourMg,
    checklist: ["Dorsal y chip preparados", "Zapatillas y ropa probadas",
      "Geles y sal contados", "Desayuno y hora de salida claros",
      "Calentamiento breve y salida controlada"] };
}
const RACE_MARKER = "[race]";
function parseRaceMarker(description) {
  const m = String(description || "").match(/\[race\]\s+([^\n]+)/);
  if (!m) return null;
  const kv = {};
  for (const tok of m[1].trim().split(/\s+/)) {
    const i = tok.indexOf("="); if (i > 0) kv[tok.slice(0, i)] = tok.slice(i + 1);
  }
  const num = (v) => v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
  return { distance_km: num(kv.distance_km), target_pace: kv.target_pace || null,
    temperature_c: num(kv.temperature_c), gel_carbs_g: num(kv.gel_carbs_g),
    carbs_per_hour: num(kv.carbs_per_hour), weight_kg: num(kv.weight_kg),
    checklist_done: String(kv.checklist || "").split(",").filter(x => x !== "").map(Number) };
}
function stripRaceSection(text) {
  // Quita solo las líneas de estrategia generadas, conservando notas propias.
  return String(text || "").split(/\r?\n/).filter(line => {
    const t = line.trim();
    return !t.includes(RACE_MARKER) && !/^Modo carrera\b/i.test(t)
      && !/^Km [\d.]+-[\d.]+:/.test(t) && !/^Geles \(/.test(t)
      && !/^Nutrición: duración corta/.test(t) && !/^Checklist:/.test(t);
  }).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function raceSectionText(cfg, strategy) {
  const kv = [`distance_km=${cfg.distance_km}`, `target_pace=${cfg.target_pace}`];
  if (cfg.temperature_c != null) kv.push(`temperature_c=${cfg.temperature_c}`);
  if (cfg.gel_carbs_g != null) kv.push(`gel_carbs_g=${cfg.gel_carbs_g}`);
  if (cfg.carbs_per_hour != null) kv.push(`carbs_per_hour=${cfg.carbs_per_hour}`);
  if (cfg.weight_kg != null) kv.push(`weight_kg=${cfg.weight_kg}`);
  if (cfg.checklist_done?.length) kv.push(`checklist=${cfg.checklist_done.join(",")}`);
  const lines = [`${RACE_MARKER} ${kv.join(" ")}`,
    `Modo carrera: ${cfg.distance_km} km a ${cfg.target_pace}/km (objetivo ${strategy.target_time}).`,
    ...strategy.splits.map(s => `Km ${s.from_km}-${s.to_km}: ${s.pace}/km · acumulado ${s.cumulative}`),
    strategy.fuel_points.length
      ? `Geles (${strategy.gel_carbs_g} g HC): ${strategy.fuel_points.map(p => `min ${p.mins} (km ${p.km})`).join(" · ")}`
      : "Nutrición: duración corta, ingesta opcional según sensaciones.",
    `Checklist: ${strategy.checklist.join(" · ")}`];
  return lines.join("\n");
}
function cleanRaceConfig(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const distance = Number(r.distance_km);
  if (!(distance > 0 && distance <= 300)) badEvent("Modo carrera: elige la distancia en km.");
  const pace = String(r.target_pace || "").trim();
  if (!/^\d{1,2}:[0-5]\d$/.test(pace) || paceToSecs(pace) < 120 || paceToSecs(pace) > 1200)
    badEvent("Modo carrera: ritmo objetivo no válido, usa m:ss por km.");
  const optNum = (v, lo, hi, label) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) badEvent(`Modo carrera: ${label} no válido.`);
    return Math.round(n * 10) / 10;
  };
  return { distance_km: Math.round(distance * 100) / 100, target_pace: pace,
    temperature_c: optNum(r.temperature_c, -20, 50, "temperatura"),
    gel_carbs_g: optNum(r.gel_carbs_g, 5, 100, "gramos por gel") ?? 25,
    carbs_per_hour: optNum(r.carbs_per_hour, 0, 150, "hidratos por hora"),
    weight_kg: optNum(r.weight_kg, 30, 300, "peso"),
    checklist_done: Array.isArray(r.checklist_done)
      ? [...new Set(r.checklist_done.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 10))] : [] };
}


// Perfil editable de la app: JSON guardado en el comentario wellness de una
// fecha fija (sin base de datos propia ni datos personales en el repo).
const PROFILE_DATE = "2000-01-01";
let appProfileCache = null; // {at, data, promise}
async function readAppProfile(force = false) {
  const hit = appProfileCache;
  if (!force && hit?.data && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  if (hit?.promise) return hit.promise;
  const promise = (async () => {
    const e = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: PROFILE_DATE, newest: PROFILE_DATE })}`), "wellness")[0];
    const m = String(e?.comments || "").match(/\[profile\] (\{.*\})/s);
    return m ? migrateProfile(JSON.parse(m[1])) : {};
  })().then(data => { appProfileCache = { at: Date.now(), data, promise: null }; return data; })
    .catch(err => {
      // Con copia previa se sirve esa; sin copia, error claro. Antes un
      // fallo devolvía {} y un guardado posterior podía pisar el perfil.
      if (appProfileCache?.data) { appProfileCache.promise = null; return appProfileCache.data; }
      appProfileCache = null; throw err;
    });
  appProfileCache = { at: hit?.at || 0, data: hit?.data || null, promise };
  return promise;
}
// Secciones y campos genéricos del perfil del atleta. Todos los datos del
// atleta se meten como inputs en la app (nada se lee de Intervals para el
// perfil); el archivo de instrucciones queda para el funcionamiento de las
// herramientas. Las claves antiguas se conservan en su sección para no
// perder datos ya guardados.
// v7.49.0: esquema deduplicado. Cada dato vive en un solo campo; los
// campos repetitivos de v7.48 se fusionaron (ver PROFILE_LEGACY_MERGE) y su
// contenido guardado migra al campo que queda, sin perder texto ni
// duplicar líneas ya presentes. VO2máx y HRV basal ya no son inputs: se
// leen directamente de Garmin y se muestran con fuente y fecha.
const PROFILE_SECTIONS = [
  ["datos_basicos", "Datos básicos", [
    ["nombre", "Nombre", "text"],
    ["fecha_nacimiento", "Fecha de nacimiento", "text"],
    ["altura_cm", "Altura (cm)", "text"],
    ["peso_kg", "Peso (kg) y rango habitual", "text"],
    ["experiencia", "Experiencia y deportes", "textarea"],
  ]],
  ["fisiologia", "Fisiología y umbrales", [
    ["fc_max", "FC máxima (ppm)", "text"],
    ["fc_reposo_habitual", "FC en reposo habitual (ppm)", "text"],
    ["lthr", "LTHR (ppm)", "text"],
    ["cs", "Velocidad crítica (ritmo)", "text"],
    ["d_prime", "D' (m)", "text"],
    ["zonas_fc", "Zonas de FC (límites Z1-Z5, ppm)", "textarea"],
    ["zonas_ritmo", "Zonas de ritmo", "textarea"],
    ["umbrales_notas", "Ritmos de referencia, notas de umbrales y tests", "textarea"],
  ]],
  ["objetivos", "Objetivos y carreras", [
    ["objetivos_temporada", "Objetivos y carreras (con fechas)", "textarea"],
    ["marcas_personales", "Marcas personales y objetivo", "textarea"],
  ]],
  ["disponibilidad", "Disponibilidad y semana tipo", [
    ["semana_tipo", "Disponibilidad y semana tipo", "textarea"],
    ["entorno", "Entorno e instalaciones", "textarea"],
  ]],
  // v7.72.0: sin campo de lesiones. Las lesiones/molestias viven solo en
  // el registro editable ([pain]); el id de sección se conserva estable.
  ["lesiones", "Protocolos y límites", [
    ["protocolos", "Protocolos y prevención", "textarea"],
    ["limites", "Límites, señales de aviso y precauciones", "textarea"],
  ]],
  ["nutricion", "Nutrición e hidratación", [
    ["nutricion_carrera", "Nutrición en carrera y tiradas (geles, sal, cafeína, hidratación)", "textarea"],
    ["nutricion_diaria", "Nutrición diaria, suplementos e intolerancias", "textarea"],
  ]],
  ["sueno", "Sueño y recuperación", [
    ["objetivo_sueno", "Objetivo y horarios de sueño", "textarea"],
    ["protocolos_sueno", "Protocolos de sueño y recuperación", "textarea"],
  ]],
  ["material", "Material", [
    ["zapatillas", "Zapatillas (uso y rotación)", "textarea"],
    ["material_carrera", "Material de carrera, bici, natación, reloj y sensores", "textarea"],
  ]],
  ["preferencias", "Preferencias y entrenador", [
    ["preferencias_entrenamiento", "Preferencias de entrenamiento", "textarea"],
    ["notas", "Notas e instrucciones para el entrenador", "textarea"],
  ]],
];
// Campos eliminados en v7.49.0 -> campo que los absorbe. null = se retira
// sin migrar (VO2máx/HRV: ahora vienen de Garmin, no se teclean).
const PROFILE_LEGACY_MERGE = {
  peso_objetivo: "peso_kg", deportes: "experiencia",
  vo2max: null, hrv_baseline: null,
  ritmos_referencia: "umbrales_notas",
  objetivo_principal: "objetivos_temporada", proxima_carrera: "objetivos_temporada",
  prioridades: "objetivos_temporada", marcas_objetivo: "marcas_personales",
  disponibilidad: "semana_tipo", horas_semanales: "semana_tipo",
  dias_entreno: "semana_tipo", horarios: "semana_tipo",
  // v7.72.0: lesiones y sus claves antiguas se retiran sin migrar al
  // perfil; el registro de molestias es la única fuente.
  lesiones: null, historial_salud: null, molestias_habituales: null,
  prevencion_fuerza: "protocolos",
  geles: "nutricion_carrera", sal_electrolitos: "nutricion_carrera",
  hidratacion: "nutricion_carrera", cafeina: "nutricion_carrera",
  suplementos: "nutricion_diaria", intolerancias: "nutricion_diaria",
  hora_acostarse: "objetivo_sueno", hora_despertar: "objetivo_sueno",
  siesta: "objetivo_sueno", recuperacion: "protocolos_sueno",
  material_bici_natacion: "material_carrera", reloj_sensores: "material_carrera",
  formato_entrenos: "preferencias_entrenamiento", superficies: "preferencias_entrenamiento",
  calor_frio: "preferencias_entamiento", fuerza: "preferencias_entrenamiento",
  deportes_complementarios: "preferencias_entrenamiento", instrucciones: "notas",
};
const PROFILE_FIELDS = PROFILE_SECTIONS.flatMap(([section, , fields]) =>
  fields.map(([key, label, type]) => ({ section, key, label, type })));
const PROFILE_FIELD_MAP = new Map(PROFILE_FIELDS.map(f => [f.key, f]));
// Etiquetas planas (compatibilidad con el formato anterior).
const PROFILE_LABELS = PROFILE_FIELDS.map(f => [f.key, f.label]);
const PROFILE_MAX_TOTAL_CHARS = 40000;
// Fusiona el contenido de un campo eliminado en el que queda, línea a
// línea y sin duplicar lo que ya esté (comparación normalizada).
function mergeProfileText(base, extra) {
  const norm = (t) => String(t).toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  let out = String(base || "").trim();
  const seen = new Set(out.split(/\r?\n/).map(norm).filter(Boolean));
  const whole = norm(out);
  for (const line of String(extra || "").split(/\r?\n/)) {
    const t = line.trim(); if (!t) continue;
    const n = norm(t);
    if (seen.has(n) || (n.length > 12 && whole.includes(n))) continue;
    seen.add(n); out = out ? `${out}\n${t}` : t;
  }
  return out;
}
// Perfil deduplicado: aplica la migración de campos antiguos sobre lo
// guardado. Las claves desconocidas ajenas al esquema se conservan.
function migrateProfile(profile) {
  const p = { ...(profile || {}) };
  for (const [legacy, target] of Object.entries(PROFILE_LEGACY_MERGE)) {
    if (!(legacy in p)) continue;
    const value = String(p[legacy] ?? "").trim();
    delete p[legacy];
    if (target && value) p[target] = mergeProfileText(p[target], value);
  }
  return p;
}
// Valida un perfil completo o parcial para guardar/importar en bloque.
// Solo claves conocidas: un error de tecleo al volcar el archivo de
// instrucciones se rechaza en vez de perderse en silencio.
function validateProfileInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { error: "El perfil debe ser un objeto con campos del perfil." };
  const entries = Object.entries(input);
  if (!entries.length) return { error: "No hay ningún campo que guardar." };
  const unknown = entries.map(([k]) => k)
    .filter(k => !PROFILE_FIELD_MAP.has(k) && !(k in PROFILE_LEGACY_MERGE));
  if (unknown.length)
    return { error: `Campos no reconocidos en el perfil: ${unknown.join(", ")}. Revisa las claves de las secciones del perfil.` };
  const clean = {};
  let total = 0;
  for (const [k, v] of entries) {
    const field = PROFILE_FIELD_MAP.get(k) || { label: k, type: "textarea" };
    if (v != null && typeof v === "object")
      return { error: `El campo «${field.label}» debe ser texto, no una lista u objeto.` };
    const value = v == null ? "" : String(v).trim();
    const max = field.type === "textarea" ? 8000 : 1000;
    if (value.length > max)
      return { error: `El campo «${field.label}» supera los ${max} caracteres.` };
    total += value.length;
    if (PROFILE_FIELD_MAP.has(k))
      clean[k] = value && clean[k] ? mergeProfileText(value, clean[k]) : value;
    else if (PROFILE_LEGACY_MERGE[k] && value)
      clean[PROFILE_LEGACY_MERGE[k]] = mergeProfileText(clean[PROFILE_LEGACY_MERGE[k]], value);
    // vo2max/hrv_baseline antiguos se descartan (vienen de Garmin) y
    // lesiones también: vive en el registro de molestias, no en el perfil.
  }
  if (!Object.keys(clean).length)
    return { error: "No hay ningún campo que guardar. VO2máx y HRV basal se obtienen de Garmin y las lesiones/molestias viven en el registro de molestias, no en el perfil." };
  if (total > PROFILE_MAX_TOTAL_CHARS)
    return { error: `El perfil supera los ${PROFILE_MAX_TOTAL_CHARS} caracteres en total; resume los campos más largos.` };
  return { clean };
}
// Guarda fusionando sobre lo existente: el formulario envía todos los
// campos (vaciar uno lo limpia) y la importación parcial solo toca los
// campos que trae. Las claves antiguas desconocidas se conservan.
async function writeAppProfile(profile) {
  const existing = await readAppProfile(true);
  const clean = migrateProfile({ ...existing, ...profile });
  await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${PROFILE_DATE}`, "PUT",
    { id: PROFILE_DATE, comments: `[profile] ${JSON.stringify(clean)}` });
  appProfileCache = { at: Date.now(), data: clean, promise: null };
  return clean;
}
function profileSectionsMeta() {
  return PROFILE_SECTIONS.map(([id, title, fields]) => ({
    id, title, fields: fields.map(([key, label, type]) => ({ key, label, type })),
  }));
}
// El perfil es la fuente de verdad de los datos del atleta: el chat lo lee
// en cada conversación y get_app_profile lo devuelve completo y clasificado
// a Claude. Lo que no esté en el perfil está vacío: nada viene de Intervals.
// VO2máx y HRV basal directos de Garmin (Personal API), con fecha y
// fuente. Sin clave o sin respuesta: último valor conocido en memoria o
// "sin datos", nunca inventado ni leído de Intervals.
let garminProfileCache = null;
// La gráfica de VO2máx sale del wellness de Intervals, donde Garmin
// sincroniza su VO2máx; la Personal API de Garmin, en cambio, no siempre lo
// devuelve en el resumen diario (o lo devuelve con otro campo). Por eso la
// fila del perfil buscaba solo en la Personal API y decía «sin datos»
// habiendo gráfica. Reserva honesta: último VO2máx de esa misma serie,
// etiquetado «Garmin vía Intervals» con su fecha.
async function latestWellnessVo2() {
  try {
    const to = today();
    const wl = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(to, -180), newest: to })}`,
      "GET", null, { priority: "low" }), "wellness");
    const row = [...wl].reverse().find(w => w.vo2max > 0);
    return row ? { vo2max: row.vo2max, vo2max_date: row.id } : null;
  } catch (_) { return null; }
}
async function garminProfile() {
  let out = garminProfileCache
    ? { ...garminProfileCache, status: "ultimo_conocido" }
    : { status: process.env.GARMIN_API_KEY ? "sin_datos" : "sin_clave",
        vo2max: null, vo2max_source: null, vo2max_date: null, hrv_baseline: null };
  if (process.env.GARMIN_API_KEY) {
    try {
      const g = await fetchGarminSummary(14, today());
      const hrv = [...(g.hrv || [])].reverse()
        .find(x => x.baseline || x.media_semanal != null) || null;
      const vo2 = [...(g.diario || [])].reverse().find(x => x.vo2max > 0) || null;
      out = { status: "ok", source: "Garmin",
        vo2max: vo2 ? vo2.vo2max : garminProfileCache?.vo2max ?? null,
        vo2max_source: vo2 ? "Garmin" : garminProfileCache?.vo2max_source ?? null,
        vo2max_date: vo2 ? vo2.fecha : garminProfileCache?.vo2max_date ?? null,
        hrv_baseline: hrv?.baseline ?? garminProfileCache?.hrv_baseline ?? null,
        hrv_weekly_avg: hrv?.media_semanal ?? garminProfileCache?.hrv_weekly_avg ?? null,
        hrv_status: hrv?.estado ?? garminProfileCache?.hrv_status ?? null,
        hrv_date: hrv ? hrv.fecha : garminProfileCache?.hrv_date ?? null };
    } catch (_) { /* se queda el último conocido o sin datos */ }
  }
  if (out.vo2max == null) {
    const fb = await latestWellnessVo2();
    if (fb) out = { ...out, ...fb, vo2max_source: "Garmin vía Intervals" };
  }
  if (!process.env.GARMIN_API_KEY) out.status = "sin_clave";
  if (out.vo2max != null || out.hrv_baseline) garminProfileCache = out;
  return out;
}
function garminProfileLines(g) {
  if (!g || (g.vo2max == null && !g.hrv_baseline))
    return ["- VO2máx (Garmin): sin datos de Garmin",
            "- HRV basal (Garmin): sin datos de Garmin"];
  const stale = g.status === "ultimo_conocido" ? ", último valor conocido" : "";
  return [
    `- VO2máx (${g.vo2max_source || "Garmin"}${g.vo2max_date ? `, ${g.vo2max_date}` : ""}${stale}): ${g.vo2max ?? "sin datos de Garmin"}`,
    `- HRV basal (Garmin${g.hrv_date ? `, ${g.hrv_date}` : ""}${stale}): ${g.hrv_baseline || "sin datos de Garmin"}`
      + (g.hrv_weekly_avg != null ? ` · media semanal ${g.hrv_weekly_avg}` : "")
      + (g.hrv_status ? ` · estado ${g.hrv_status}` : ""),
  ];
}
function formatAppProfile(profile, garmin = null) {
  const p = migrateProfile(profile || {});
  const lines = [];
  for (const [id, title, fields] of PROFILE_SECTIONS) {
    lines.push(`## ${title}`);
    for (const [k, label] of fields)
      lines.push(`- ${label}: ${String(p[k] ?? "").trim() || "(sin rellenar)"}`);
    if (id === "fisiologia") lines.push(...garminProfileLines(garmin));
  }
  const extras = Object.entries(p)
    .filter(([k, v]) => !PROFILE_FIELD_MAP.has(k) && String(v ?? "").trim());
  if (extras.length) {
    lines.push("## Otros datos guardados");
    for (const [k, v] of extras) lines.push(`- ${k}: ${v}`);
  }
  const filled = PROFILE_FIELDS.some(f => String(p[f.key] ?? "").trim());
  return { lines, filled };
}

// ── Panel web (fase 1: solo lectura) ─────────────────────────────────────────
// La página es pública pero no contiene datos: pide el token y lo guarda en el
// dispositivo; la API exige el mismo token que el MCP. El MCP no se toca.
let dashboardHtml = null;
try { dashboardHtml = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8"); } catch (_) {}
const appEnabled = () => !["false","0","no","off"].includes(String(process.env.APP_ENABLED ?? "").trim().toLowerCase());
const requireApp = (_, res, next) => appEnabled() ? next() : res.status(404).send("App desactivada (APP_ENABLED=false). Las herramientas MCP siguen activas.");
// Ninguna petición de la app queda colgada: plazo duro por endpoint con
// error claro. El mensaje del chat tiene el suyo (Anthropic + herramientas).
app.use("/api", (req, res, next) => {
  const ms = req.path === "/chat/message" ? 190000 : 20000;
  let done = false;
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (done) return res;
    done = true; clearTimeout(timer);
    return origJson(body);
  };
  const timer = setTimeout(() => {
    if (done || res.headersSent) return;
    done = true;
    res.status(504);
    origJson({ error: "La petición tarda demasiado. Inténtalo de nuevo en unos segundos." });
  }, ms);
  timer.unref?.();
  res.on("finish", () => { done = true; clearTimeout(timer); });
  next();
});
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Frame-Options", "DENY");
  next();
});
app.get("/manifest.json", requireApp, (_, res) => res.json({ name: "Mi entrenamiento", short_name: "Entreno",
  start_url: "/app", display: "standalone", background_color: "#0b1119", theme_color: "#0b1119",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }] }));
app.get("/icon.svg", (_, res) => { res.type("image/svg+xml").send(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#0b1119"/><polyline points="8,62 30,62 40,34 52,76 62,50 92,50" fill="none" stroke="#41c77d" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>'); });
// Caché del shell versionada con la versión del servidor: al desplegar,
// el service worker cambia, borra la caché anterior y el móvil no se
// queda ejecutando un dashboard viejo con lógica de refresco antigua.
const SERVICE_WORKER_JS = `
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  // Fuera cachés de versiones anteriores: la app no debe quedarse en una
  // versión vieja tras desplegar.
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k !== 'app-shell-${VERSION}').map(k => caches.delete(k)));
  await clients.claim();
})()));
self.addEventListener('fetch', e => {
  if (e.request.url.includes('/api/')) return;
  e.respondWith((async () => {
    try {
      const r = await fetch(e.request);
      if (r.ok && e.request.method === 'GET') {
        const c = await caches.open('app-shell-${VERSION}');
        c.put(e.request, r.clone());
      }
      return r;
    } catch (_) {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      throw _;
    }
  })());
});
`;
app.get("/sw.js", requireApp, (_, res) => {
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript").send(SERVICE_WORKER_JS);
});
app.get("/app", requireApp, (_, res) => {
  if (!dashboardHtml) return res.status(503).send("Panel no disponible");
  res.set("Cache-Control", "no-cache");
  res.type("html").send(dashboardHtml);
});
let dashboardCache = null; // {at, data}
app.get("/api/dashboard", requireApp, requireAuth, async (req, res) => {
  if (intervalsRateLimited() && dashboardCache)
    return res.json({ ...dashboardCache.data, rate_limited: true, retry_after_ms: rateLimitInfo().retry_after_ms,
      stale_at: new Date(dashboardCache.at).toISOString() });
  try {
    const d = today();
    const days = Math.min(90, Math.max(7, Number(req.query.days) || 28));
    const oldest = addDays(d, -(days + 30));
    const mon = mondayOf(d), sun = addDays(mon, 6);
    const [wData, acts, allEvents, appProfile] = await Promise.all([
      callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest, newest: d })}`),
      listActivities(addDays(d, -252), d),
      callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: mon, newest: addDays(d, 400) })}`).catch(() => []),
      readAppProfile().catch(() => ({})),
    ]);
    const eData = toArray(allEvents, "events")
      .filter(e => (e.start_date_local || "").slice(0, 10) <= sun);
    const futureData = toArray(allEvents, "events")
      .filter(e => (e.start_date_local || "").slice(0, 10) >= d);
    const wl = toArray(wData, "wellness").sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const recent = wl.filter(w => w.id > addDays(d, -days));
    const todayW = wl.find(w => w.id === d) || {}; // hoy exacto: nunca ayer disfrazado
    const hrvHist = wl.filter(w => w.id < d && w.id >= addDays(d, -30)).map(w => w.hrv).filter(v => v > 0);
    const fit = [...wl].reverse().find(w => w.ctl != null && w.id >= addDays(d, -30)) || {};
    const events = toArray(eData, "events")
      .map(e => ({ id: e.id ?? null, date: (e.start_date_local || "").split("T")[0], time: (e.start_date_local || "").split("T")[1]?.slice(0, 5) || null,
        name: e.name || "Sesión", type: e.type || e.category || "", description: e.description || "",
        moving_time: e.moving_time ?? null, distance: e.distance ?? null, load: firstDefined(e.icu_training_load, e.load) ?? null,
        category: e.category || "WORKOUT" }))
      .filter(e => e.date).sort((a, b) => a.date.localeCompare(b.date));
    const todayEv = events.find(e => e.date === d);
    let garmin = null;
    const garminBefore = lastFetchAt.garmin;
    garmin = await withDeadline(fetchGarminSummary(2, d), 3500, null);
    // Honesto: "ok" solo con lectura fresca; si se sirve la copia en caché
    // porque el refresco falló, es "copia" con su hora; sin clave o sin
    // datos se dice, nunca se disfraza de lectura actual.
    const garminAt = garmin ? (garminDataAt.get(garmin) || lastFetchAt.garmin) : lastFetchAt.garmin;
    const garminEntry = garminCache.get(`2:${d}`);
    // Copia servida mientras el refresco va en segundo plano: se dice como
    // tal («actualizando») y no como lectura fresca; si el refresco falló,
    // «copia». La hora mostrada es la de la lectura de esos datos.
    const garminStale = !!garmin && garminAt != null
      && Date.now() - garminAt > 5 * 60 * 1000;
    const garminStatus = !process.env.GARMIN_API_KEY ? "sin_clave"
      : !garmin ? "error"
      : garminStale ? (garminEntry?.refreshErrorAt > garminAt ? "copia" : "actualizando")
      : "ok";
    const mainToday = mainSessionOf(events, d);
    const readiness = assessReadiness({ d, wl, sessionType: mainToday ? mainToday.t : "rest", yRpe: yesterdayRpeOf(acts, d), garmin });
    const garminToday = garmin ? {
      body_battery_pct: garmin.body_battery?.find(x => x.fecha === d)?.actual_pct ?? null,
      body_battery_at: garmin.body_battery?.find(x => x.fecha === d)?.actual_ts ?? null,
      body_battery_wake_pct: garmin.body_battery?.find(x => x.fecha === d)?.despertado_pct ?? null,
      sleep_score: garmin.sleep?.find(x => x.fecha === d)?.puntuacion ?? null,
      stress_level: garmin.diario?.find(x => x.fecha === addDays(d, -1))?.estres_nivel ?? null,
      hrv_status: garmin.hrv?.find(x => x.fecha === d)?.estado ?? null,
    } : null;
    const weeks = weeklyTotals(acts, d, 8);
    const cur = weeks[weeks.length - 1] || { km: 0, runs: 0 };
    const payload = {
      version: VERSION, date: d,
      readiness: { ...readiness, ring_estimate: preparationEstimate(readiness.score) },
      garmin: garminToday,
      ...limitedFields(),
      updated: {
        garmin_at: garminAt ? new Date(garminAt).toISOString() : null,
        intervals_at: lastFetchAt.intervals ? new Date(lastFetchAt.intervals).toISOString() : null,
        garmin_status: garminStatus,
        fetched_at: new Date().toISOString(),
      },
      today: { hrv: todayW.hrv ?? null, restingHR: todayW.restingHR ?? null, sleepSecs: todayW.sleepSecs ?? null, weight: todayW.weight ?? null },
      hrv_baseline: hrvHist.length ? { mean: mean(hrvHist), sd: stdev(hrvHist) || 0 } : null,
      hrv_band: hrvBand({ d, wl, garmin }),
      fitness: { ctl: fit.ctl ?? null, atl: fit.atl ?? null, tsb: fit.ctl != null && fit.atl != null ? fit.ctl - fit.atl : null,
        freshness: fit.ctl != null && fit.atl != null ? freshnessLabel(fit.ctl - fit.atl) : null },
      week_km: cur.km, week_runs: cur.runs, weekly: weeks,
      wellness: recent.map(w => ({ date: w.id, hrv: w.hrv ?? null, restingHR: w.restingHR ?? null, sleepSecs: w.sleepSecs ?? null, ctl: w.ctl ?? null, atl: w.atl ?? null, weight: w.weight ?? null })),
      // Gráfica HRV y sueño · 30 días: 30 huecos de calendario terminando
      // hoy, de la misma descarga de wellness (sin peticiones extra); el
      // día sin registro va con hueco honesto, nunca inventado. La serie
      // `wellness` de arriba no cambia: alimenta la gráfica de carga.
      wellness30: (() => { const by = new Map(wl.map(w => [w.id, w]));
        return Array.from({ length: 30 }, (_, i) => { const date = addDays(d, i - 29);
          const w = by.get(date) || {};
          return { date, hrv: w.hrv ?? null, sleepSecs: w.sleepSecs ?? null }; }); })(),
      events,
      activities: acts.slice().sort((a, b) => actDate(b).localeCompare(actDate(a))).slice(0, 15).map(a => ({
        id: a.id, date: actDate(a), name: a.name || a.type || "Actividad", type: a.type || "",
        km: distOf(a) ? distOf(a) / 1000 : null, pace: fmtPace(avgSpeedOf(a), a.type),
        hr: a.average_heartrate ?? null, load: loadOf(a) || null, rpe: a.icu_rpe ?? null, moving_time: a.moving_time ?? null,
      })),
      goals: goalsCountdown(appProfile,
        toArray(futureData, "events").filter(e => String(e.category || "").toUpperCase().startsWith("RACE")), d),
      pain: parsePainRecords(wl).filter(p => p.date > addDays(d, -days)),
      no_pain_reports: noPainReports(acts, d, days),
      reviewed_ids: [...new Set(wl.flatMap(w => [...String(w.comments || "").matchAll(/\[review\] activity=([A-Za-z0-9_-]+)/g)].map(m => m[1])))],
    };
    dashboardCache = { at: Date.now(), data: payload };
    res.json(payload);
  } catch (err) {
    if (dashboardCache)
      return res.json({ ...dashboardCache.data, ...limitedFields(),
        stale_at: new Date(dashboardCache.at).toISOString() });
    return appError(res, err);
  }
});


// Detalle completo de una actividad: TODOS los campos que devuelve intervals
// (origen Garmin/Strava sincronizado), streams e intervalos/vueltas.
// Desnivel total de una actividad: campo de intervals si existe; si no, se
// calcula del stream de altitud completo con un umbral de 2 m que filtra el
// ruido del GPS/barómetro (oscilaciones menores no suman ni restan).
function elevationTotals(a, alt) {
  const num = (...vals) => {
    for (const v of vals) if (v != null && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  const gainField = num(a?.total_elevation_gain, a?.elevation_gain, a?.icu_elevation_gain);
  const lossField = num(a?.total_elevation_loss, a?.elevation_loss, a?.icu_elevation_loss,
    a?.total_elevation_descent);
  let streamGain = null, streamLoss = null;
  const vals = (alt || []).filter(v => v != null && Number.isFinite(Number(v))).map(Number);
  if (vals.length > 1) {
    streamGain = 0; streamLoss = 0;
    let anchorAlt = vals[0];
    for (const v of vals) {
      const diff = v - anchorAlt;
      if (diff >= 2) { streamGain += diff; anchorAlt = v; }
      else if (diff <= -2) { streamLoss += -diff; anchorAlt = v; }
    }
  }
  const gain = gainField ?? streamGain;
  const loss = lossField ?? streamLoss;
  if (gain == null && loss == null) return null;
  return {
    gain_m: gain == null ? null : Math.round(gain),
    loss_m: loss == null ? null : Math.round(loss),
    source: gainField != null && lossField != null ? "intervals"
      : gainField != null || lossField != null ? "mixto" : "stream",
  };
}

// Notas de una actividad: la descripción es donde escriben el entrenador
// (update_activity, append_note con 📝) y el formulario post-entreno
// (línea [diario]). Se separan para mostrarlas legibles en el detalle sin
// duplicar: diario aparte, resto como notas.
function activityNotes(a) {
  const raw = String(a?.description || "").trim();
  if (!raw) return null;
  const diary = [], notes = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("[diario]")) diary.push(t.replace(/^\[diario\]\s*/, "")
      .replace(/distancia_manual_km=(\d+(?:[.,]\d+)?)/,
        (_, v) => `distancia manual: ${String(v).replace(".", ",")} km`));
    else notes.push(t.replace(/^📝\s*/, ""));
  }
  if (!diary.length && !notes.length) return null;
  return { notes: notes.join("\n") || null, diary: diary.join("\n") || null };
}

// Precarga del formulario post-entreno para editar un entreno ya hecho:
// RPE/sensación de la actividad y respuestas parseadas de la última línea
// [diario] (etiquetas del propio formulario). Lo no reconocido queda como
// nota libre, para no perder nada al regrabar.
const REVIEW_ANSWER_LABELS = { groups: "grupos", muscle_feel: "sensación muscular",
  soreness: "agujetas previstas", technique: "técnica",
  water_feel: "sensaciones en el agua", legs: "piernas", comfort: "comodidad" };
function reviewPrefill(a) {
  const sport = /weight|strength|gym/i.test(a?.type || "") ? "fuerza"
    : isSwimType(a?.type) ? "natacion"
    : isRideType(a?.type) ? "bici" : isRun(a) ? "running" : "otro";
  const diaryLines = String(a?.description || "").split(/\r?\n/)
    .map(l => l.trim()).filter(l => l.startsWith("[diario]"));
  const last = diaryLines.length
    ? diaryLines[diaryLines.length - 1].replace(/^\[diario\]\s*/, "") : "";
  const answers = {}; let series = ""; const noteBits = [];
  const labelToKey = Object.fromEntries(
    Object.entries(REVIEW_ANSWER_LABELS).map(([k, v]) => [v, k]));
  for (const bit of last.split(" · ").map(x => x.trim()).filter(Boolean)) {
    if (/^distancia_manual_km=/.test(bit)) continue;
    if (bit === NO_PAIN_DIARY_BIT) continue; // va en pain_status, no en la nota
    const m = bit.match(/^([^:]+):\s*(.+)$/);
    if (m && labelToKey[m[1].trim()]) answers[labelToKey[m[1].trim()]] = m[2].trim();
    else if (m && m[1].trim() === "series") series = m[2].trim();
    else if (/^(geles|pastillas de sal|nutrición en carrera):/.test(bit)) noteBits.push(bit);
    else noteBits.push(bit);
  }
  return { sport, rpe: a?.icu_rpe ?? null, feel: a?.feel ?? null,
    series, answers, note: noteBits.join(" · "),
    distance_km: manualDistanceKm(a),
    pain_status: painStatusOfActivity(a) === "sin_molestias"
      ? "sin_molestias" : "no_registrar",
    has_diary: diaryLines.length > 0 };
}

app.get("/api/activity/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    const [a, st, iv] = await Promise.all([
      fetchActivity(id), fetchStreams(id).catch(() => null), fetchIntervals(id).catch(() => null),
    ]);
    const fields = {};
    for (const [k, v] of Object.entries(a || {})) {
      if (k.startsWith("_")) continue;
      if (v == null || typeof v !== "object") fields[k] = v;
      else if (Array.isArray(v) && v.length <= 30 && v.every(x => typeof x !== "object")) fields[k] = v;
    }
    let streams = null;
    if (st && st.time.length) {
      const n = st.time.length, step = Math.max(1, Math.floor(n / 800)), pts = [];
      for (let i = 0; i < n; i += step) pts.push({
        t: st.time[i], km: st.dist[i] != null ? +(st.dist[i] / 1000).toFixed(3) : null,
        // Bici: el punto lleva velocidad en km/h; carrera seg/km; natación seg/100m.
        pace: isRideType(a.type)
          ? (st.vel[i] > 0.5 ? +(st.vel[i] * 3.6).toFixed(1) : null)
          : st.vel[i] > (isSwimType(a.type) ? 0.2 : 0.5) ? Math.round((isSwimType(a.type) ? 100 : 1000) / st.vel[i]) : null,
        hr: st.hr[i] ?? null, cad: st.cad[i] ?? null, alt: st.alt[i] ?? null,
        pwr: st.pwr[i] ?? null, temp: st.temp?.[i] ?? null, grade: st.grade?.[i] ?? null,
      });
      streams = { points: pts, types: st.types };
    }
    const ivList = toArray(iv, "icu_intervals").length ? toArray(iv, "icu_intervals") : toArray(iv, "intervals");
    // Tirada larga de running (≥90 min o ≥15 km, mismo criterio que el
    // formulario post-entreno): deriva cardiaca calculada de los streams y
    // nutrición registrada ([fuel] del día, la de esta actividad si consta).
    let longRun = null;
    if (isRun(a) && isLongRun((a.distance || 0) / 1000, (a.moving_time || 0) / 60)) {
      const { dec, reason } = wholeRunDecoupling(a, st);
      longRun = {
        decoupling: dec ? {
          pct: Math.round(dec.decoupling * 10) / 10,
          first_pace: dec.first.pace, first_hr: dec.first.hr,
          second_pace: dec.second.pace, second_hr: dec.second.hr,
        } : null,
        decoupling_reason: reason,
        fueling: await fuelingForActivity(a).catch(() => null),
      };
    }
    const upper = await getHrZoneUpper().catch(() => null);
    const zoneSecs = upper ? sessionZoneSecs(a, st, upper) : null;
    const zones = zoneSecs ? zoneSecs.map((v, i) => ({ zone: i + 1, secs: v, upper: upper[i] })) : null;
    // La tarjeta de ritmo/velocidad media usa la cifra canónica
    // (distancia/tiempo en movimiento), la misma que gráfica y chat.
    if (avgSpeedOf(a)) fields.average_speed = avgSpeedOf(a);
    if (distOf(a)) fields.distance = distOf(a);
    res.json({ id, fields, streams, zones, long_run: longRun, notes: activityNotes(a),
      manual_distance_km: manualDistanceKm(a), review_prefill: reviewPrefill(a),
      elevation: elevationTotals(a, st?.alt),
      intervals: displayIntervals(ivList, a.type).map(x => { const o = {}; for (const [k, v] of Object.entries(x)) if (v == null || typeof v !== "object") o[k] = v; return o; }) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// Calendario de un año completo: actividades, planificado y wellness por día.
const calendarCache = new Map(); // year -> {at, data}
app.get("/api/calendar", requireApp, requireAuth, async (req, res) => {
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || Number(today().slice(0, 4))));
  if (intervalsRateLimited() && calendarCache.has(year)) {
    const c = calendarCache.get(year);
    return res.json({ ...c.data, partial: ["límite de Intervals"],
      rate_limited: true, stale_at: new Date(c.at).toISOString() });
  }
  try {
    const oldest = `${year}-01-01`, newest = `${year}-12-31`;
    const partial = [];
    const [acts, eData, wData] = await Promise.all([
      listActivities(oldest, newest).catch(() => { partial.push("actividades"); return []; }),
      callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest, newest })}`)
        .catch(() => { partial.push("eventos"); return []; }),
      callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest, newest })}`)
        .catch(() => { partial.push("wellness"); return []; }),
    ]);
    const payload = { year, partial,
      ...limitedFields(),
      activities: acts.map(a => ({ id: a.id, date: actDate(a), name: a.name || a.type || "", type: a.type || "",
        km: distOf(a) ? +(distOf(a) / 1000).toFixed(2) : null, load: loadOf(a) || null, rpe: a.icu_rpe ?? null })),
      events: toArray(eData, "events").map(e => ({ id: e.id ?? null, date: (e.start_date_local || "").split("T")[0], time: (e.start_date_local || "").split("T")[1]?.slice(0, 5) || null,
        name: e.name || "", type: e.type || e.category || "", description: e.description || "",
        moving_time: e.moving_time ?? null, distance: e.distance ?? null, load: firstDefined(e.icu_training_load, e.load) ?? null,
        category: e.category || "WORKOUT" })).filter(e => e.date),
      wellness: toArray(wData, "wellness").map(w => ({ date: w.id, hrv: w.hrv ?? null, sleepSecs: w.sleepSecs ?? null, ctl: w.ctl ?? null })),
    };
    if (!partial.length) calendarCache.set(year, { at: Date.now(), data: payload });
    else if (calendarCache.has(year)) {
      const c = calendarCache.get(year);
      return res.json({ ...c.data, partial,
        ...limitedFields(),
        stale_at: new Date(c.at).toISOString() });
    }
    res.json(payload);
  } catch (err) {
    if (calendarCache.has(year)) {
      const c = calendarCache.get(year);
      return res.json({ ...c.data, partial: ["límite de Intervals"],
        ...limitedFields(),
        stale_at: new Date(c.at).toISOString() });
    }
    return appError(res, err);
  }
});


// Formulario post-entreno: guarda lo que el entrenador necesita saber.
// Escribe RPE/sensación en la actividad y líneas estructuradas [review]/[pain]/
// [fuel] en el comentario wellness del día (las mismas que leen las herramientas).
app.post("/api/review", requireApp, requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const id = String(b.activity_id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    if (!id) return res.status(400).json({ error: "activity_id requerido" });
    // Molestia del formulario: tres estados explícitos (v7.82.0).
    // «no_registrar» (defecto): no consta nada, no equivale a sin
    // molestias. «sin_molestias»: declaración expresa tras esta sesión,
    // bit en el [diario] + token en el [review], sin [pain] ni zona
    // ficticia y mandando sobre registros anteriores de zonas conocidas. «zona»: conocida o nueva con
    // nota 0-10 incluido el 0 (resuelta), como en v7.81.0.
    // Compatibilidad: cliente viejo sin pain_status y con zona = zona;
    // sin zona = no registrar. Todo se valida ANTES de escribir nada:
    // estado desconocido, conflicto sin_molestias/no_registrar con zona
    // o intensidad inválida es un 400 sin escrituras.
    const painZoneRaw = b.pain_zone == null ? "" : b.pain_zone;
    if (typeof painZoneRaw !== "string")
      return res.status(400).json({ error: "Elige una zona o escribe una zona válida." });
    let painStatus = b.pain_status == null ? null : b.pain_status;
    if (painStatus != null
        && !["no_registrar", "sin_molestias", "zona"].includes(painStatus))
      return res.status(400).json({ error: "Estado de molestias no válido: elige «No registrar», «Sin molestias» o una zona." });
    if (painStatus == null)
      painStatus = painZoneRaw.trim() ? "zona" : "no_registrar";
    if (painStatus !== "zona"
        && (painZoneRaw.trim() || b.pain_intensity != null))
      return res.status(400).json({ error: painStatus === "sin_molestias"
        ? "«Sin molestias» no lleva zona ni nota: elige una cosa u otra."
        : "«No registrar» no lleva zona ni nota: elige una cosa u otra." });
    let painInput = null;
    if (painStatus === "zona"
        && ["sin_molestias", "sin_molestia", "__sin_molestias"]
          .includes(canonicalZone(painZoneRaw)))
      return res.status(400).json({ error: "«Sin molestias» no es una zona: elige esa opción en el desplegable." });
    if (painStatus === "zona") {
      if (typeof b.pain_intensity === "boolean" || Array.isArray(b.pain_intensity)
          || (b.pain_intensity != null && typeof b.pain_intensity === "object"))
        return res.status(400).json({ error: "La intensidad debe estar entre 0 y 10." });
      const v = validatePainInput({ date: today(), zone: painZoneRaw,
        intensity: b.pain_intensity, moment: "despues", note: b.pain_note || "" });
      if (v.error) return res.status(400).json({ error: v.error });
      painInput = v;
    }
    const rpe = b.rpe != null ? Math.min(10, Math.max(1, Number(b.rpe))) : null;
    const feel = b.feel != null ? Math.min(5, Math.max(1, Number(b.feel))) : null;
    const a = await fetchActivity(id);
    const date = actDate(a) || today();
    if (painInput) painInput = { ...painInput, date };
    const upd = {};
    if (rpe != null) upd.icu_rpe = rpe;
    if (feel != null) upd.feel = feel;
    // Formulario personalizado por deporte: respuestas con clave conocida.
    const sport = ["fuerza", "running", "natacion", "bici", "otro"].includes(b.sport) ? b.sport : "otro";
    const ANSWER_LABELS = REVIEW_ANSWER_LABELS;
    // Edición de un entreno ya revisado: se sustituye la línea [diario]
    // anterior en vez de apilar otra, y el resto de notas no se toca.
    const edit = b.edit === true;
    const answers = {};
    for (const k of Object.keys(ANSWER_LABELS)) {
      const v = sanitizeNote(b.answers?.[k] || "");
      if (v) answers[k] = v;
    }
    const gels = Number(b.gels_count) > 0 ? Math.round(Number(b.gels_count)) : null;
    const gelCarbs = Number(b.gel_carbs_g) > 0 ? Number(b.gel_carbs_g) : null;
    const salt = Number(b.salt_tablets) > 0 ? Math.round(Number(b.salt_tablets)) : null;
    const carbsTotal = gels != null && gelCarbs != null ? Math.round(gels * gelCarbs)
      : (Number(b.carbs_g) > 0 ? Number(b.carbs_g) : null);
    const nutrition = sanitizeNote(b.nutrition || "");
    const noteBits = [];
    // Bit «sin molestias» temprano en la línea [diario]: visible sin
    // depender de recortes y parseable como un segmento más.
    if (painStatus === "sin_molestias") noteBits.push(NO_PAIN_DIARY_BIT);
    if (b.series) noteBits.push(`series: ${sanitizeNote(b.series)}`);
    for (const [k, v] of Object.entries(answers)) noteBits.push(`${ANSWER_LABELS[k]}: ${v}`);
    if (gels != null) noteBits.push(`geles: ${gels}${gelCarbs != null ? ` x ${gelCarbs} g HC` : ""}${carbsTotal != null ? ` (${carbsTotal} g HC total)` : ""}`);
    if (salt != null) noteBits.push(`pastillas de sal: ${salt}`);
    if (nutrition) noteBits.push(`nutrición en carrera: ${nutrition}`);
    // El bit solo entra por pain_status, nunca colado en la nota libre.
    const cleanNote = b.note ? stripNoPainBit(sanitizeNote(b.note)) : "";
    if (cleanNote) noteBits.push(cleanNote);
    // Distancia manual de bici (estática/virtual sin distancia): token
    // estructurado en la misma línea [diario]. En edición, vacío = borrarla;
    // sin edición y sin valor, se conserva la que hubiera.
    const distKmRaw = b.distance_km;
    const distKm = distKmRaw != null && distKmRaw !== "" && Number(distKmRaw) > 0
      ? Math.min(1000, Math.round(Number(distKmRaw) * 100) / 100) : null;
    if (sport === "bici" && distKm != null) noteBits.push(`distancia_manual_km=${distKm}`);
    else if (!edit && manualDistanceKm(a) != null)
      noteBits.push(`distancia_manual_km=${manualDistanceKm(a)}`);
    if (edit) {
      // Editar reconstruye el [diario]: el token «sin molestias» solo
      // queda si el estado elegido es sin_molestias; cambiar a
      // no_registrar o a una zona lo retira de diario y review.
      const kept = String(a.description || "").split(/\r?\n/)
        .filter(l => !l.trim().startsWith("[diario]"));
      upd.description = [...kept, ...(noteBits.length ? [`[diario] ${noteBits.join(" · ")}`] : [])]
        .filter(l => l.trim()).join("\n");
    } else {
      // Declarar una zona retira un «sin molestias» anterior de esta
      // misma sesión (no pueden constar las dos cosas); «no registrar»
      // no borra una declaración previa.
      const baseDesc = painStatus === "zona"
        ? mergeNoPainBit(a.description || "", false)
        : (a.description || "");
      if (noteBits.length) {
        const diaryLine = `[diario] ${noteBits.join(" · ")}`;
        const already = baseDesc.split(/\r?\n/)
          .some(l => l.trim() === diaryLine);
        if (!already)
          upd.description = [baseDesc, diaryLine].filter(Boolean).join("\n");
        else if (baseDesc !== (a.description || ""))
          upd.description = baseDesc;
      } else if (baseDesc !== (a.description || "")) {
        upd.description = baseDesc;
      }
    }
    // La molestia va primero y verificada: si no se lee de vuelta se
    // responde error sin darla por guardada y sin haber escrito diario ni
    // review; al reintentar, la deduplicación de appendPainRecord (último
    // registro de la zona ese día) evita duplicar la línea [pain], y el
    // diario/review exactos tampoco se duplican.
    let pain = null;
    if (painInput) {
      const { duplicate, verified } = await appendPainRecord(date, painInput);
      pain = { zone: painInput.zone, intensity: painInput.intensity,
        date, duplicate, verified };
      if (!verified) {
        invalidateActivity(id);
        try { chatPrefetchCache.clear(); } catch (_) {}
        return res.status(502).json({ pain,
          error: "La molestia no se verificó al leerla de vuelta; no se da por guardada. Vuelve a intentarlo." });
      }
    }
    if (Object.keys(upd).length) await callIntervals(`/activity/${id}`, "PUT", upd);
    const ansStr = Object.entries(answers).map(([k, v]) => ` ${k}="${v}"`).join("");
    const reviewLine = `[review] activity=${id} sport=${sport}${rpe != null ? ` rpe=${rpe}` : ""}${feel != null ? ` feel=${feel}` : ""}${b.series ? ` series="${sanitizeNote(b.series)}"` : ""}${ansStr}${painStatus === "sin_molestias" ? ` molestias="sin_molestias"` : ""}${distKm != null ? ` distancia_manual_km=${distKm}` : ""}`;
    if (edit) await replaceWellnessLine(date, new RegExp(`^\\[review\\] activity=${id}\\b`), reviewLine);
    else await appendWellnessLine(date, reviewLine);
    // Verificación del estado de molestias desde la fuente que lee el
    // chat (diario de la actividad): «sin molestias» debe constar; al
    // editar a no_registrar/zona, o declarar zona, el token debe haber
    // desaparecido. «No registrar» sin editar no afirma nada sobre una
    // declaración previa, así que no se exige ausencia. Una lectura de
    // vuelta solo cuando hay algo que verificar; al reintentar, diario
    // y review exactos no se duplican.
    let painVerified = null;
    const expectNoPain = painStatus === "sin_molestias" ? true
      : (edit || painStatus === "zona") ? false : null;
    if (expectNoPain != null) {
      invalidateActivity(id);
      const back = await activityGet(id).catch(() => null);
      painVerified = !!back?.id
        && (painStatusOfActivity(back) === "sin_molestias") === expectNoPain;
      if (!painVerified) {
        try { chatPrefetchCache.clear(); } catch (_) {}
        return res.status(502).json({ pain, pain_status: painStatus,
          error: painStatus === "sin_molestias"
            ? "El «sin molestias» no se verificó al leerlo de vuelta; no se da por guardado. Vuelve a intentarlo."
            : "El cambio de molestias no se verificó al leerlo de vuelta; no se da por guardado. Vuelve a intentarlo." });
      }
    }
    if (carbsTotal != null && carbsTotal > 0)
      await appendWellnessLine(date, fuelLine({ carbs_g: carbsTotal, gels, gel_carbs_g: gelCarbs, salt_tablets: salt,
        fluids_ml: b.fluids_ml || null, sodium_mg: b.sodium_mg || null, gi_issues: b.gi_issues ?? null, activity_id: id,
        note: nutrition ? `nutrición en carrera: ${nutrition}` : "" }));
    else if (salt != null || nutrition)
      await appendWellnessLine(date, `[fuel] carbs_g=0${salt != null ? ` salt_tablets=${salt}` : ""} activity=${id}${nutrition ? ` note="nutrición en carrera: ${nutrition}"` : ""}`);
    invalidateActivity(id);
    // El prefetch del chat (actividades recientes con RPE/diario) no debe
    // servir la copia anterior al formulario: el entrenador preguntaría
    // justo lo que se acaba de rellenar.
    try { chatPrefetchCache.clear(); } catch (_) {}
    res.json({ ok: true, date, pain, pain_status: painStatus,
      pain_verified: painVerified, distance_km: distKm,
      avg_speed_kmh: distKm != null && a.moving_time > 0
        ? Math.round(distKm / (a.moving_time / 3600) * 10) / 10 : null });
  } catch (err) { res.status(502).json({ error: err.message }); }
});



// Registrar/editar/borrar una molestia desde la app: misma persistencia
// [pain] que log_pain (línea estructurada en el comentario wellness del
// día), para que la lean get_injury_risk, el briefing y el panel de carga
// y riesgo. La zona se guarda canónica («tibial» = «tibial_anterior»).
function validatePainInput(b) {
  const date = b.date == null || b.date === "" ? today() : String(b.date);
  if (!isValidDateStr(date)) return { error: "Fecha no válida: usa YYYY-MM-DD." };
  const zone = canonicalZone(b.zone);
  if (zone.length < 2) return { error: "Elige una zona o escribe una zona válida." };
  const intensity = Number(b.intensity);
  if (b.intensity == null || b.intensity === "" || !Number.isFinite(intensity) || intensity < 0 || intensity > 10)
    return { error: "La intensidad debe estar entre 0 y 10." };
  const moment = b.moment == null || b.moment === "" ? null : String(b.moment);
  if (moment && !PAIN_MOMENTS.includes(moment)) return { error: "Momento no válido." };
  if (b.note != null && String(b.note).length > 200) return { error: "La nota es demasiado larga." };
  return { date, zone, intensity, moment, note: sanitizeNote(b.note || "") };
}
function validatePainOriginal(o) {
  if (!o || !isValidDateStr(String(o.date || ""))) return null;
  const occurrence = Number(o.occurrence);
  if (!Number.isInteger(occurrence) || occurrence < 0 || occurrence > 100) return null;
  if (normalizeZone(o.zone_raw).length < 2 || !Number.isFinite(Number(o.intensity))) return null;
  return { date: String(o.date), occurrence, zone_raw: normalizeZone(o.zone_raw),
    intensity: Number(o.intensity),
    moment: o.moment && PAIN_MOMENTS.includes(String(o.moment)) ? String(o.moment) : null,
    note: o.note ? sanitizeNote(o.note) : null };
}
app.post("/api/pain", requireApp, requireAuth, async (req, res) => {
  try {
    const v = validatePainInput(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error });
    const { duplicate, verified } = await appendPainRecord(v.date, v);
    if (!verified) return res.status(502).json({
      error: "La molestia no se verificó al leerla de vuelta; no se da por guardada." });
    res.json({ ok: true, date: v.date, zone: v.zone, intensity: v.intensity, moment: v.moment, duplicate, verified });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.put("/api/pain", requireApp, requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const original = validatePainOriginal(b.original);
    if (!original) return res.status(400).json({ error: "Registro original no válido." });
    const v = validatePainInput(b);
    if (v.error) return res.status(400).json({ error: v.error });
    const r = await mutatePainRecord(original, v);
    if (!r.found) return res.status(404).json({ error: "Ese registro ya no está así. Recarga la app." });
    res.json({ ok: true, date: v.date, zone: v.zone, intensity: v.intensity, moment: v.moment, duplicate: r.duplicate });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.delete("/api/pain", requireApp, requireAuth, async (req, res) => {
  try {
    const original = validatePainOriginal((req.body || {}).original);
    if (!original) return res.status(400).json({ error: "Registro original no válido." });
    const r = await mutatePainRecord(original, null);
    if (!r.found) return res.status(404).json({ error: "Ese registro ya no está así. Recarga la app." });
    res.json({ ok: true, deleted: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});


// ─── Creador/editor de eventos (app) ─────────────────────────────────────────
// La app escribe en intervals.icu al momento con el mismo formato de texto
// estructurado que ya usan los eventos del entrenador ("- 15m Z1 HR
// intensity=warmup", bloques "6x" con trabajo y recuperación, etc.), para que
// intervals lo parsee como entrenamiento estructurado. Que llegue a Garmin
// depende de la sincronización que el usuario tenga activada en intervals;
// la app no puede forzarla ni lo promete.
const EVENT_SPORTS = { run: "Run", strength: "WeightTraining", ride: "Ride", swim: "Swim" };
const sportOfType = (t) => Object.keys(EVENT_SPORTS).find(k => EVENT_SPORTS[k] === t) || "otro";
const BLOCK_KINDS = ["warmup", "run", "series", "recovery", "cooldown"];
const KIND_INTENSITY = { warmup: "warmup", run: "active", recovery: "recovery", cooldown: "cooldown" };

class EventInputError extends Error {}
const badEvent = (msg) => { throw new EventInputError(msg); };

function cleanStep(raw, label) {
  const s = raw && typeof raw === "object" ? raw : {};
  const unit = ["min", "s", "km", "m"].includes(s.unit) ? s.unit : badEvent(`${label}: elige minutos, segundos, km o metros.`);
  const value = Number(s.value);
  if (!Number.isFinite(value) || value <= 0) badEvent(`${label}: la duración o distancia debe ser mayor que cero.`);
  const max = unit === "km" ? 200 : unit === "m" ? 100000 : unit === "min" ? 1440 : 86400;
  if (value > max) badEvent(`${label}: valor demasiado grande.`);
  const target = ["free", "pace", "hrzone", "hrbpm", "hrpct", "pacepct"].includes(s.target) ? s.target : "free";
  const out = { unit, value: Math.round(value * 100) / 100, target };
  if (target === "pace") {
    const pace = String(s.pace || "").trim();
    if (!/^\d{1,2}:[0-5]\d$/.test(pace) || paceToSecs(pace) < 120 || paceToSecs(pace) > 1200)
      badEvent(`${label}: ritmo no válido, usa el formato m:ss por km.`);
    out.pace = pace;
    const paceTo = String(s.pace_to || "").trim();
    if (paceTo) {
      if (!/^\d{1,2}:[0-5]\d$/.test(paceTo)) badEvent(`${label}: ritmo final no válido, usa m:ss.`);
      out.pace_to = paceTo;
    }
  } else if (target === "hrzone") {
    const z = Math.round(Number(s.hr_zone));
    if (!(z >= 1 && z <= 5)) badEvent(`${label}: elige una zona de FC entre Z1 y Z5.`);
    out.hr_zone = z;
    const zTo = s.hr_zone_to != null && s.hr_zone_to !== "" ? Math.round(Number(s.hr_zone_to)) : null;
    if (zTo != null) {
      if (!(zTo >= 1 && zTo <= 5)) badEvent(`${label}: zona de FC final no válida.`);
      if (zTo !== z) out.hr_zone_to = zTo;
    }
  } else if (target === "hrpct" || target === "pacepct") {
    const pct = Math.round(Number(s.pct));
    if (!(pct >= 30 && pct <= 150)) badEvent(`${label}: porcentaje no válido, entre 30 y 150.`);
    out.pct = pct;
    const pctTo = s.pct_to != null && s.pct_to !== "" ? Math.round(Number(s.pct_to)) : null;
    if (pctTo != null) {
      if (!(pctTo >= 30 && pctTo <= 150)) badEvent(`${label}: porcentaje final no válido.`);
      if (pctTo !== pct) out.pct_to = pctTo;
    }
    if (target === "hrpct") out.pct_kind = s.pct_kind === "HR" ? "HR" : "LTHR";
  } else if (target === "hrbpm") {
    const bpm = Math.round(Number(s.hr_bpm));
    if (!(bpm >= 60 && bpm <= 230)) badEvent(`${label}: FC no válida, entre 60 y 230 ppm.`);
    out.hr_bpm = bpm;
    const bpmTo = s.hr_bpm_to != null && s.hr_bpm_to !== "" ? Math.round(Number(s.hr_bpm_to)) : null;
    if (bpmTo != null) {
      if (!(bpmTo >= 60 && bpmTo <= 230)) badEvent(`${label}: FC final no válida.`);
      if (bpmTo !== bpm) out.hr_bpm_to = bpmTo;
    }
  }
  return out;
}

function cleanBlocks(raw) {
  if (!Array.isArray(raw) || !raw.length) badEvent("Añade al menos un bloque al entrenamiento.");
  if (raw.length > 30) badEvent("Demasiados bloques: máximo 30.");
  return raw.map((b, i) => {
    const kind = BLOCK_KINDS.includes(b?.kind) ? b.kind : badEvent(`Bloque ${i + 1}: tipo no válido.`);
    if (kind === "series") {
      const reps = Math.round(Number(b.reps));
      if (!(reps >= 1 && reps <= 50)) badEvent(`Bloque ${i + 1}: repeticiones entre 1 y 50.`);
      return { kind, reps,
        work: cleanStep(b.work, `Bloque ${i + 1} (trabajo)`),
        rest: b.rest ? cleanStep(b.rest, `Bloque ${i + 1} (descanso)`) : null };
    }
    return { kind, ...cleanStep(b, `Bloque ${i + 1}`) };
  });
}

const stepLenText = (s) => s.unit === "km" ? `${s.value}km`
  : s.unit === "m" ? `${Math.round(s.value)}mtr`
  : s.unit === "s" ? `${Math.round(s.value)}s`
  : s.value >= 60 && Number.isInteger(s.value)
    ? `${Math.floor(s.value / 60)}h${s.value % 60 ? `${s.value % 60}m` : ""}`
    : `${s.value}m`;
const stepTargetText = (s) => s.target === "pace" ? ` ${s.pace}${s.pace_to ? `-${s.pace_to}` : ""} Pace`
  : s.target === "hrzone" ? ` Z${s.hr_zone}${s.hr_zone_to ? `-Z${s.hr_zone_to}` : ""} HR`
  : s.target === "hrbpm" ? ` ${s.hr_bpm}${s.hr_bpm_to ? `-${s.hr_bpm_to}` : ""}bpm`
  : s.target === "hrpct" ? ` ${s.pct}${s.pct_to ? `-${s.pct_to}` : ""}% ${s.pct_kind || "LTHR"}`
  : s.target === "pacepct" ? ` ${s.pct}${s.pct_to ? `-${s.pct_to}` : ""}% Pace`
  : "";
const stepLine = (s, intensity) => `- ${stepLenText(s)}${stepTargetText(s)} intensity=${intensity}`;

function buildWorkoutDescription(blocks, notes = "") {
  const parts = [];
  for (const b of blocks) {
    if (b.kind === "series") {
      const lines = [`${b.reps}x`, stepLine(b.work, "active")];
      if (b.rest) lines.push(stepLine(b.rest, "recovery"));
      parts.push(lines.join("\n"));
    } else {
      parts.push(stepLine(b, KIND_INTENSITY[b.kind]));
    }
  }
  const cleanNotes = String(notes || "").trim().slice(0, 4000);
  if (cleanNotes) parts.push(cleanNotes);
  return parts.join("\n\n");
}

// Totales estimados: solo se afirman si TODOS los bloques se pueden estimar
// (un bloque por distancia sin ritmo no da duración fiable, y al revés).
function stepTotals(s) {
  const paceSecs = s.target === "pace"
    ? (paceToSecs(s.pace) + (s.pace_to ? paceToSecs(s.pace_to) : paceToSecs(s.pace))) / 2 : null;
  let secs = null, meters = null;
  if (s.unit === "min") secs = s.value * 60;
  else if (s.unit === "s") secs = s.value;
  else if (s.unit === "km") meters = s.value * 1000;
  else if (s.unit === "m") meters = s.value;
  if (secs != null && paceSecs) meters = secs / paceSecs * 1000;
  if (meters != null && paceSecs) secs = meters / 1000 * paceSecs;
  return { secs, meters };
}
function blocksTotals(blocks) {
  let secs = 0, meters = 0, secsOk = true, metersOk = true;
  const add = (s, n) => {
    const t = stepTotals(s);
    if (t.secs == null) secsOk = false; else secs += t.secs * n;
    if (t.meters == null) metersOk = false; else meters += t.meters * n;
  };
  for (const b of blocks) {
    if (b.kind === "series") { add(b.work, b.reps); if (b.rest) add(b.rest, b.reps); }
    else add(b, 1);
  }
  return { moving_time: secsOk ? Math.round(secs) : null,
           distance: metersOk ? Math.round(meters) : null };
}

// Parseo de vuelta a bloques editables. Solo se acepta si CADA línea encaja en
// el formato conocido; si no, parseable=false y la app edita el texto tal cual
// sin romper la estructura original.
function parseStepLine(body) {
  const tokens = body.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const len = parseLenToken(tokens[0]);
  if (len.secs == null && len.meters == null) return null;
  let rest = tokens.slice(1).join(" ");
  let intensity = "active";
  const im = rest.match(/\bintensity=(\w+)\b/i);
  if (im) { intensity = im[1].toLowerCase(); rest = rest.replace(im[0], " ").trim(); }
  if (!["warmup", "active", "recovery", "cooldown", "rest", "interval"].includes(intensity)) return null;
  const step = len.meters != null
    ? (len.meters >= 1000 && len.meters % 100 === 0
        ? { unit: "km", value: len.meters / 1000 } : { unit: "m", value: len.meters })
    : (len.secs % 60 === 0 ? { unit: "min", value: len.secs / 60 } : { unit: "s", value: len.secs });
  let m;
  if (!rest) step.target = "free";
  else if ((m = rest.match(/^(\d{1,2}:\d{2})(?:\s*-\s*(\d{1,2}:\d{2}))?\s*(?:\/km\s*)?Pace$/i))) {
    step.target = "pace"; step.pace = m[1]; if (m[2] && m[2] !== m[1]) step.pace_to = m[2];
  } else if ((m = rest.match(/^(\d{2,3})(?:\s*-\s*(\d{2,3}))?\s*%\s*(LTHR|HR|Pace)$/i))) {
    if (/pace/i.test(m[3])) { step.target = "pacepct"; }
    else { step.target = "hrpct"; step.pct_kind = m[3].toUpperCase(); }
    step.pct = +m[1];
    if (m[2] && +m[2] !== +m[1]) step.pct_to = +m[2];
  } else if ((m = rest.match(/^Z(\d)(?:\s*-\s*Z?(\d))?(?:\s+HR)?$/i))) {
    step.target = "hrzone"; step.hr_zone = +m[1];
    if (m[2] && +m[2] !== +m[1]) step.hr_zone_to = +m[2];
  } else if ((m = rest.match(/^(\d{2,3})(?:\s*-\s*(\d{2,3}))?\s*bpm$/i))) {
    step.target = "hrbpm"; step.hr_bpm = +m[1];
    if (m[2] && +m[2] !== +m[1]) step.hr_bpm_to = +m[2];
  } else return null;
  return { step, intensity };
}

function parseWorkoutBlocks(description) {
  const text = String(description || "");
  if (!text.trim()) return { parseable: false, blocks: [], notes: "" };
  const blocks = [], noteLines = [];
  let rep = null, sawStep = false;
  const flushRep = () => {
    if (!rep) return true;
    if (!rep.steps.length || rep.steps.length > 2) return false;
    const [work, rest] = rep.steps;
    if (rest && !/recovery|rest/.test(rest.intensity)) return false;
    blocks.push({ kind: "series", reps: rep.n, work: work.step, rest: rest ? rest.step : null });
    rep = null;
    return true;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { if (!flushRep()) return { parseable: false, blocks: [], notes: "" }; continue; }
    if (/^(warmup|calentamiento|main( set)?|parte principal|cooldown|vuelta a la calma|series|descanso)s?:?$/i.test(line)) {
      if (!flushRep()) return { parseable: false, blocks: [], notes: "" };
      continue;
    }
    const rm = line.match(/^(?:repeat\s*)?(\d+)\s*x$/i);
    if (rm) {
      if (!flushRep()) return { parseable: false, blocks: [], notes: "" };
      rep = { n: +rm[1], steps: [] };
      continue;
    }
    if (line.startsWith("-")) {
      const parsed = parseStepLine(line.slice(1).trim());
      if (!parsed) return { parseable: false, blocks: [], notes: "" };
      sawStep = true;
      if (rep) rep.steps.push(parsed);
      else {
        const kind = parsed.intensity === "warmup" ? "warmup"
          : parsed.intensity === "cooldown" ? "cooldown"
          : /recovery|rest/.test(parsed.intensity) ? "recovery" : "run";
        blocks.push({ kind, ...parsed.step });
      }
      continue;
    }
    // Texto libre: solo se acepta como nota si ya hubo estructura y no
    // estamos dentro de un bloque de repeticiones.
    if (!sawStep || rep) return { parseable: false, blocks: [], notes: "" };
    noteLines.push(line);
  }
  if (!flushRep() || !blocks.length) return { parseable: false, blocks: [], notes: "" };
  return { parseable: true, blocks, notes: noteLines.join("\n") };
}

function eventBodyFromInput(b, current = null) {
  const sport = ["run", "strength", "ride", "swim", "otro"].includes(b?.sport) ? b.sport : badEvent("Elige un deporte: pesas, running, bici o natación.");
  const name = String(b?.name || "").trim().slice(0, 200);
  if (!name) badEvent("Pon un nombre al entrenamiento.");
  const date = String(b?.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(`${date}T12:00:00Z`))) badEvent("Fecha no válida.");
  const time = String(b?.time || "19:00");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) badEvent("Hora no válida, usa HH:MM.");
  const raceMode = sport === "run" && b.race_mode === true;
  const raceCfg = raceMode ? cleanRaceConfig(b.race) : null;
  const raceStrategy = raceCfg ? raceStrategyCalc(raceCfg) : null;
  const body = {
    start_date_local: `${date}T${time}:00`,
    name,
    type: sport === "otro" ? (current?.type || "Run") : EVENT_SPORTS[sport],
    // Modo carrera: el evento se guarda como carrera en Intervals (RACE_A,
    // como get_race_day_plan). La estrategia va en la descripción tras los
    // bloques, con marcador [race] parseable, sin romper la ida y vuelta.
    category: raceMode ? "RACE_A"
      : sport === "run" && b.race_mode === false ? "WORKOUT"
      : current?.category || "WORKOUT",
  };
  if (b.raw_description != null) {
    // Edición en texto de un evento que no se pudo parsear a bloques: se
    // guarda tal cual para no romper su estructura original.
    const rawClean = stripRaceSection(String(b.raw_description).slice(0, 20000));
    body.description = raceMode ? [rawClean, raceSectionText(raceCfg, raceStrategy)].filter(Boolean).join("\n\n") : rawClean;
    const dur = Number(b.duration_mins);
    body.moving_time = raceCfg ? Math.round(paceToSecs(raceCfg.target_pace) * raceCfg.distance_km)
      : dur > 0 && dur <= 1440 ? Math.round(dur * 60) : (current?.moving_time ?? null);
    body.distance = raceCfg ? Math.round(raceCfg.distance_km * 1000) : (current?.distance ?? null);
    return body;
  }
  if (sport === "run") {
    const blocks = cleanBlocks(b.blocks);
    const notes = stripRaceSection(b.notes || "");
    body.description = buildWorkoutDescription(blocks, notes);
    if (raceMode) body.description += `\n\n${raceSectionText(raceCfg, raceStrategy)}`;
    const totals = blocksTotals(blocks);
    body.moving_time = raceCfg ? Math.round(paceToSecs(raceCfg.target_pace) * raceCfg.distance_km) : totals.moving_time;
    body.distance = raceCfg ? Math.round(raceCfg.distance_km * 1000) : totals.distance;
  } else {
    const dur = Number(b.duration_mins);
    if (!(dur > 0 && dur <= 1440)) badEvent("Elige una duración en minutos.");
    body.description = String(b.notes || "").trim().slice(0, 4000);
    body.moving_time = Math.round(dur * 60);
    const distKm = Number(b.distance_km);
    body.distance = distKm > 0 && distKm <= 500 ? Math.round(distKm * 1000) : null;
  }
  return body;
}

const eventView = (e) => {
  const parsed = parseWorkoutBlocks(e?.description);
  const raceCfg = parseRaceMarker(e?.description);
  const raceMode = String(e?.category || "").toUpperCase().startsWith("RACE") || !!raceCfg;
  return {
    id: e?.id ?? null,
    name: e?.name || "", type: e?.type || "", sport: sportOfType(e?.type),
    category: e?.category || "WORKOUT",
    date: (e?.start_date_local || "").split("T")[0] || "",
    time: (e?.start_date_local || "").split("T")[1]?.slice(0, 5) || "19:00",
    description: e?.description || "",
    moving_time: e?.moving_time ?? null, distance: e?.distance ?? null,
    load: firstDefined(e?.icu_training_load, e?.load) ?? null,
    parseable: parsed.parseable, blocks: parsed.blocks,
    notes: stripRaceSection(parsed.notes),
    race_mode: raceMode, race: raceCfg,
    race_strategy: raceCfg ? raceStrategyCalc(raceCfg) : null,
  };
};

app.get("/api/events/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    const e = await callIntervals(`/athlete/${ATHLETE_ID}/events/${id}`);
    if (!e?.id) return res.status(404).json({ error: "Evento no encontrado." });
    res.json({ event: eventView(e) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post("/api/events", requireApp, requireAuth, async (req, res) => {
  try {
    const body = eventBodyFromInput(req.body || {});
    const created = toArray(await callIntervals(`/athlete/${ATHLETE_ID}/events/bulk`, "POST", [body]), "events");
    const ev = created.find(c => (c.start_date_local || "").startsWith(body.start_date_local.slice(0, 10)) && c.name === body.name) || created[0];
    // Igual que create_events: fijar la duración de las sesiones de fuerza.
    if (ev?.id && body.type === "WeightTraining" && body.moving_time) {
      try { await callIntervals(`/athlete/${ATHLETE_ID}/events/${ev.id}`, "PUT", { moving_time: body.moving_time }); } catch (_) {}
    }
    res.json({ ok: true, event: eventView(ev || body) });
  } catch (err) {
    res.status(err instanceof EventInputError ? 400 : 502).json({ error: err.message });
  }
});

app.put("/api/events/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    const current = await callIntervals(`/athlete/${ATHLETE_ID}/events/${id}`).catch(() => null);
    if (!current?.id) return res.status(404).json({ error: "Evento no encontrado." });
    const body = eventBodyFromInput(req.body || {}, current);
    const updated = await callIntervals(`/athlete/${ATHLETE_ID}/events/${id}`, "PUT", body);
    res.json({ ok: true, event: eventView(updated?.id ? updated : { ...current, ...body }) });
  } catch (err) {
    res.status(err instanceof EventInputError ? 400 : 502).json({ error: err.message });
  }
});

app.delete("/api/events/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    await callIntervals(`/athlete/${ATHLETE_ID}/events/${id}`, "DELETE");
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});


// Histórico de preparación de carrera para la app: candidatas, resumen de
// la elegida (por defecto el maratón más reciente) y notas editables.
app.get("/api/race-prep", requireApp, requireAuth, async (req, res) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : null;
    const weeks = Math.min(30, Math.max(6, Number(req.query.weeks) || 18));
    res.json({ ...(await racePrepData(date, weeks)), ...rateLimitInfo() });
  } catch (err) { return appError(res, err); }
});
app.post("/api/race-prep/notes", requireApp, requireAuth, async (req, res) => {
  const date = String(req.body?.date || "");
  const text = String(req.body?.notes ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return res.status(400).json({ error: "Fecha de carrera no válida." });
  if (text.length > 4000)
    return res.status(400).json({ error: "Las notas superan los 4000 caracteres; resúmelas." });
  try { res.json({ ok: true, notes: await writeRacePrepNote(date, text) }); }
  catch (err) { res.status(502).json({ error: err.message }); }
});

app.get("/api/profile", requireApp, requireAuth, async (req, res) => {
  try {
    const [profile, garmin] = await Promise.all([
      readAppProfile(),
      withDeadline(garminProfile(), 3000,
        garminProfileCache ? { ...garminProfileCache, status: "ultimo_conocido" } : null),
    ]);
    res.json({ profile, sections: profileSectionsMeta(), garmin, ...rateLimitInfo() });
  } catch (err) { return appError(res, err); }
});
app.post("/api/profile", requireApp, requireAuth, async (req, res) => {
  const { clean, error } = validateProfileInput(req.body?.profile ?? req.body);
  if (error) return res.status(400).json({ error });
  try { res.json({ ok: true, profile: await writeAppProfile(clean) }); }
  catch (err) { res.status(502).json({ error: err.message }); }
});
// Importación en bloque del perfil (completo o parcial): para volcar de una
// vez la información del atleta clasificada por secciones, sin teclear campo
// a campo. Solo fusiona los campos que trae; el resto queda como estaba.
app.post("/api/profile/import", requireApp, requireAuth, async (req, res) => {
  const { clean, error } = validateProfileInput(req.body?.profile ?? req.body);
  if (error) return res.status(400).json({ error });
  try {
    const profile = await writeAppProfile(clean);
    res.json({ ok: true, updated: Object.keys(clean), profile, sections: profileSectionsMeta() });
  } catch (err) { res.status(502).json({ error: err.message }); }
});


// Predicciones e insights para el panel: 5K/10K/media/maratón con el
// modelo unificado de racePredictionModel, marcas, zonas, consistencia,
// riesgo y fuerza.
// Caché de insights: el cálculo (mejores esfuerzos de 60 actividades) es
// pesado con la caché fría tras cada despliegue. Se sirve el último resultado
// al instante y se refresca en segundo plano; en frío se espera con límite.
let insightsCache = { at: 0, dataAt: 0, data: null, promise: null, promiseGen: null };
async function computeInsights() {
    const d = today();
    const acts = await listActivities(addDays(d, -252), d, { priority: "low" });
    let eventsOk = true, wellnessOk = true;
    const [be, cfg, eData, wData] = await Promise.all([
      computeBestEfforts(180, 60, acts), getRunConfig().catch(() => null),
      callIntervals(`/athlete/${ATHLETE_ID}/events?${new URLSearchParams({ oldest: addDays(d, -56), newest: d })}`,
        "GET", null, { priority: "low" }).catch(() => { eventsOk = false; return []; }),
      callIntervals(`/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: addDays(d, -180), newest: d })}`,
        "GET", null, { priority: "low" }).catch(() => { wellnessOk = false; return []; }),
    ]);
    const entries = Object.entries(be.best).map(([m, b]) => ({ m: Number(m), t: b.t, date: b.date,
      activity_id: b.a?.id ?? null, activity_name: b.a?.name || b.a?.type || null })).sort((a, b) => a.m - b.m);
    // Predicciones: mismo modelo y mismas entradas que get_race_prediction
    // (racePredictionModel), para que tarjeta y entrenador coincidan.
    const predInputs = await loadPredictionInputs({ acts, wellness: wData, cfg, be });
    const predict = (targetM) => {
      const r = racePredictionModel(targetM, predInputs);
      return { secs: r.secs, low: r.low, high: r.high, pace_secs: r.pace_secs,
        confidence: r.confidence, signals: r.signals.length,
        ...(r.ok ? {} : { missing: r.missing }) };
    };
    const wl = toArray(wData, "wellness");
    const pain = parsePainRecords(wl);
    const foster = fosterMetrics(acts, d);
    const events = toArray(eData, "events").filter(e => (e.start_date_local || "").slice(0, 10) <= d);
    const zoneSecs = [0, 0, 0, 0, 0, 0, 0];
    for (const a of acts) {
      const zt = a.icu_hr_zone_times || a.hr_zone_times;
      if (Array.isArray(zt)) zt.forEach((v, i) => { if (i < 7) zoneSecs[i] += Number(v) || 0; });
    }
    const preds = [5000, 10000, 21097.5, 42195].map(m => ({ distance_m: m, ...predict(m) }));
    // VO2 de Garmin solo si es reciente (30 días, como el briefing) y con
    // su fecha; si no, estimado desde la predicción 5K (vo2From5k).
    const garminVo2Entry = [...wl].reverse()
      .find(w => w.vo2max > 0 && w.id >= addDays(d, -30)) || null;
    const garminVo2 = garminVo2Entry?.vo2max ?? null;
    const vo2max = garminVo2 ?? vo2From5k(preds[0]?.secs);
    // Snapshot diario para la gráfica de evolución (una línea [pred] por
    // día). El punto de hoy es siempre la predicción actual unificada, la
    // misma de la tarjeta: si la foto de hoy se escribió con valores
    // distintos (p. ej. antes de un cambio de modelo) se corrige una sola
    // vez; sin señal no se pisa una foto buena con huecos. El histórico
    // pasado queda como estaba.
    const hasPreds = preds.every(p => p.secs > 0);
    const todayPoint = { date: d, p5: preds[0]?.secs ?? null, p10: preds[1]?.secs ?? null,
      phm: preds[2]?.secs ?? null, pm: preds[3]?.secs ?? null, vo2: vo2max };
    try {
      const snap = `[pred] date=${d} p5=${preds[0]?.secs ?? ""} p10=${preds[1]?.secs ?? ""} phm=${preds[2]?.secs ?? ""} pm=${preds[3]?.secs ?? ""} vo2=${vo2max ?? ""}`;
      const todayW = wl.find(w => w.id === d);
      const existingSnap = String(todayW?.comments || "")
        .match(new RegExp(`\\[pred\\] date=${d} [^\\n]*`))?.[0]?.trim() || null;
      if (!existingSnap || (hasPreds && existingSnap !== snap))
        await withDeadline(upsertPredSnapshot(d, snap), 3000, null);
    } catch (_) {}
    let history = wl.flatMap(w => [...String(w.comments || "").matchAll(/\[pred\] date=([\d-]+) p5=(\d*) p10=(\d*) phm=(\d*) pm=(\d*) vo2=([\d.]*)/g)]
      .map(m => ({ date: m[1], p5: +m[2] || null, p10: +m[3] || null, phm: +m[4] || null, pm: +m[5] || null, vo2: +m[6] || null })));
    if (hasPreds) history = [...history.filter(h => h.date !== d), todayPoint];
    else if (!history.some(h => h.date === d)) history.push(todayPoint);
    return {
      date: d,
      // Si wellness no se pudo leer, el panel de molestias saldría vacío
      // sin ser verdad: se marca parcial y la caché no lo sirve como
      // fresco (v7.80.2); la app lo etiqueta como copia y reintenta.
      ...(wellnessOk ? {} : { partial: ["wellness"] }),
      vo2max, vo2_source: garminVo2 ? "Garmin" : "estimado",
      vo2_date: garminVo2Entry?.id ?? null, vo2_history: toArray(wData, "wellness").filter(w => w.vo2max > 0).map(w => ({ date: w.id, vo2: w.vo2max })), history: history.sort((a, b) => a.date.localeCompare(b.date)),
      predictions: preds,
      best_efforts: entries.map(e => ({ distance_m: e.m, secs: Math.round(e.t), date: e.date,
        activity_id: e.activity_id, activity_name: e.activity_name })),
      zones_secs: zoneSecs,
      consistency: { planned: events.length, done: acts.length,
        strength_sessions: acts.filter(a => /weight|strength|gym/i.test(a.type || "")).length,
        runs: acts.filter(isRun).length, km_8w: +(acts.filter(isRun).reduce((s, a) => s + (a.distance || 0), 0) / 1000).toFixed(1) },
      risk: { monotony: foster?.monotony ?? null, strain: foster?.strain ?? null,
        pain_recent: pain.filter(p => p.date > addDays(d, -14)).slice(-5) },
      risk_panel: riskPanel(acts, wl, d),
      // Adherencia de las mismas actividades/eventos ya leídos: 0 peticiones extra.
      adherence: eventsOk ? planAdherence(toArray(eData, "events"), acts, d) : null,
      sleep_debt: { nights: wl.filter(w => w.sleepSecs > 0 && w.id > addDays(d, -7) && w.id <= d)
          .map(w => ({ date: w.id, secs: w.sleepSecs, h: Math.round(w.sleepSecs / 360) / 10 })) },
      charts: (() => {
        const runs = acts.filter(isRun);
        const wk = (date) => { const x = new Date(date + "T12:00:00Z"); const dow = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - dow); return x.toISOString().slice(0, 10); };
        const weeks = Array.from({ length: 16 }, (_, i) => addDays(mondayOf(d), -7 * (15 - i)));
        const zoneWeeks = zoneWeeksFromActs(acts, d, 16);
        const calWeeks = weeks.map(w => { const wa = acts.filter(a => wk(actDate(a)) === w);
          return { week: w, calories: Math.round(wa.reduce((s2, a) => s2 + (a.calories || 0), 0)),
            run_hours: +(wa.filter(isRun).reduce((s2, a) => s2 + (a.moving_time || 0), 0) / 3600).toFixed(2) }; });
        const dailyKm = {}; for (const a of runs) dailyKm[actDate(a)] = (dailyKm[actDate(a)] || 0) + (a.distance || 0) / 1000;
        const mileage = []; for (let i = 179; i >= 0; i--) { const day = addDays(d, -i);
          let sum7 = 0; for (let k = 0; k < 7; k++) sum7 += dailyKm[addDays(day, -k)] || 0;
          mileage.push({ date: day, km: +(dailyKm[day] || 0).toFixed(1), km7: +sum7.toFixed(1) }); }
        const months = [...new Set(runs.map(a => actDate(a).slice(0, 7)))].sort().slice(-9).map(m => {
          const ma = runs.filter(a => actDate(a).startsWith(m));
          const km = ma.reduce((s2, a) => s2 + (a.distance || 0), 0) / 1000;
          const zt = [0,0,0,0,0]; for (const a of ma) { const z = a.icu_hr_zone_times || a.hr_zone_times;
            if (Array.isArray(z)) z.forEach((v, i) => { zt[Math.min(i, 4)] += Number(v) || 0; }); }
          const zTot = zt.reduce((a, b) => a + b, 0);
          return { month: m, sessions: ma.length, km: +km.toFixed(0), avg_km: +(km / ma.length).toFixed(1),
            max_km: +(Math.max(...ma.map(a => (a.distance || 0) / 1000))).toFixed(0),
            climb: Math.round(ma.reduce((s2, a) => s2 + (a.total_elevation_gain || 0), 0)),
            hours: +(ma.reduce((s2, a) => s2 + (a.moving_time || 0), 0) / 3600).toFixed(1),
            calories: Math.round(ma.reduce((s2, a) => s2 + (a.calories || 0), 0)),
            z12_pct: zTot ? Math.round((zt[0] + zt[1]) / zTot * 100) : null }; });
        return { zone_weeks: zoneWeeks, cal_weeks: calWeeks, mileage, months,
          resting: wl.filter(w => w.restingHR > 0).map(w => ({ date: w.id, hr: w.restingHR })),
          weight: wl.filter(w => w.weight > 0).map(w => ({ date: w.id, kg: w.weight })),
          hrv: wl.filter(w => w.hrv > 0).map(w => ({ date: w.id, v: w.hrv })),
          efficiency: runs.filter(a => a.average_heartrate > 0 && a.average_speed > 0 && (a.distance || 0) > 5000)
            .map(a => ({ date: actDate(a), ef: +(a.average_speed * 60 / a.average_heartrate).toFixed(3),
              decoupling: a.decoupling ?? a.pw_hr_decoupling ?? null, cadence: cadenceValue(a.average_cadence, a.type) })),
          year: { km: +(runs.filter(a => actDate(a).startsWith(d.slice(0, 4))).reduce((s2, a) => s2 + (a.distance || 0), 0) / 1000).toFixed(0),
            runs: runs.filter(a => actDate(a).startsWith(d.slice(0, 4))).length,
            hours: +(acts.filter(a => actDate(a).startsWith(d.slice(0, 4))).reduce((s2, a) => s2 + (a.moving_time || 0), 0) / 3600).toFixed(0),
            climb: Math.round(runs.filter(a => actDate(a).startsWith(d.slice(0, 4))).reduce((s2, a) => s2 + (a.total_elevation_gain || 0), 0)) } };
      })(),
    };
}
app.get("/api/insights", requireApp, requireAuth, async (req, res) => {
  const TTL = 10 * 60 * 1000;
  const refresh = async () => {
    // Un cálculo que empezó antes de una escritura (p. ej. una molestia
    // registrada en el chat) es anterior a ella: se espera a que acabe
    // y se recalcula, nunca se sirve como fresco. La generación que
    // manda es la del cálculo en vuelo, no la del momento de pedirlo:
    // pedir el panel DESPUÉS de escribir sumándose a un cálculo de
    // antes devolvía la copia vieja sin etiquetar (v7.80.2).
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!insightsCache.promise) {
        const gen = insightsGeneration;
        insightsCache.promiseGen = gen;
        insightsCache.promise = computeInsights()
          .then(data => {
            const fresh = gen === insightsGeneration && !data.partial;
            insightsCache = { at: fresh ? Date.now() : 0, dataAt: Date.now(),
              data, promise: null, promiseGen: null };
            return data;
          })
          .catch(err => { insightsCache.promise = null; insightsCache.promiseGen = null; throw err; });
      }
      const promiseGen = insightsCache.promiseGen;
      const data = await insightsCache.promise;
      if (promiseGen === insightsGeneration) return data;
      // Hubo una escritura durante el cálculo: recalcular ya.
    }
    return insightsCache.data;
  };
  // stale_at solo cuando lo servido NO es el cálculo fresco de la
  // generación actual, y lleva la hora de ese cálculo: la app lo
  // etiqueta «copia de las HH:MM» y reintenta, nunca como actual.
  const send = (data) => res.json({ ...data,
    ...limitedFields(),
    computed_at: insightsCache.dataAt ? new Date(insightsCache.dataAt).toISOString() : null,
    stale_at: insightsCache.at ? null
      : (insightsCache.dataAt ? new Date(insightsCache.dataAt).toISOString() : null) });
  try {
    if (insightsCache.data) {
      // En enfriamiento no se recalcula: sin streams el resultado sería
      // peor que la copia guardada. Se sirve la copia con su hora.
      if (intervalsRateLimited()) return send(insightsCache.data);
      if (insightsCache.at === 0) {
        // Invalidado por una escritura: dato fresco con plazo o copia
        // etiquetada con la hora de su cálculo.
        try {
          const data = await Promise.race([refresh(), new Promise((_, reject) =>
            setTimeout(() => reject(new Error("timeout")), 12000))]);
          return send(data);
        } catch (_) { return send(insightsCache.data); }
      }
      if (Date.now() - insightsCache.at > TTL && cooldownUntil === 0) refresh().catch(() => {});
      return send(insightsCache.data);
    }
    const data = await Promise.race([
      refresh(),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("El cálculo tarda demasiado; inténtalo de nuevo en unos segundos.")), 12000)),
    ]);
    send(data);
  } catch (err) { return appError(res, err); }
});

// ── Chat de entrenador en la app (v7.33.0, fotos y subpestaña v7.34.0) ──────
// Chat vía API de Anthropic con las MISMAS 34 herramientas del MCP (registro
// TOOL_REGISTRY), búsqueda web, archivos de contexto del atleta, historial,
// resumen vivo, caché de prompts, contador de gasto del mes y saldo estimado ajustable.
// La clave vive solo en ANTHROPIC_API_KEY (Railway); sin clave, la pestaña
// muestra cómo activarlo y el resto de la app/MCP no se ve afectado.
// Persistencia fuera del repo: estado completo (contexto, conversaciones,
// resumen y gasto) comprimido y troceado en comentarios wellness de fechas
// fijas de 2000-02, igual que el perfil usa 2000-01-01. Nada personal en código.

const CHAT_MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5", "claude-opus-5"];
const chatModel = (requested) => {
  const env = (process.env.CHAT_MODEL || "").trim();
  if (requested && (CHAT_MODELS.includes(requested) || requested === env)) return requested;
  return env || "claude-sonnet-5-5";
};
// Precios USD por millón de tokens (entrada/salida/lectura caché/escritura caché
// 5 min) + búsqueda web por búsqueda. Actualizables sin tocar código con
// CHAT_PRICES_JSON, p. ej. {"claude-sonnet-5-5":{"in":2,"out":10,"cr":0.1,"cw":2.5}}.
const CHAT_PRICES = {
  "claude-sonnet-5-5": { in: 2, out: 10, cr: 0.1, cw: 2.5 },
  "claude-opus-5-5":   { in: 4, out: 20, cr: 0.2, cw: 5 },
  "claude-sonnet-5":   { in: 2, out: 10, cr: 0.2, cw: 2.5 },
  "claude-opus-5":     { in: 5, out: 25, cr: 0.5, cw: 6.25 },
  _default:            { in: 3, out: 15, cr: 0.3, cw: 3.75 },
  web_search_each: 0.01, // 10 USD / 1000 búsquedas
};
function chatPrices() {
  try {
    const extra = JSON.parse(process.env.CHAT_PRICES_JSON || "{}");
    return { ...CHAT_PRICES, ...extra };
  } catch (_) { return CHAT_PRICES; }
}
const chatPriceFor = (model) => chatPrices()[model] || chatPrices()._default;
function chatCostUsd(model, usage = {}) {
  const p = chatPriceFor(model);
  const searches = usage.server_tool_use?.web_search_requests || 0;
  return ((usage.input_tokens || 0) * p.in
    + (usage.output_tokens || 0) * p.out
    + (usage.cache_read_input_tokens || 0) * p.cr
    + (usage.cache_creation_input_tokens || 0) * p.cw) / 1e6
    + searches * (chatPrices().web_search_each ?? 0.01);
}
// Ahorro neto de la caché de prompts frente a pagar la entrada entera:
// leer ahorra (entrada − lectura) por token; escribir cuesta
// (escritura − entrada) por token. Al principio puede salir negativo.
function chatCacheSavingsUsd(model, usage = {}) {
  const p = chatPriceFor(model);
  return ((usage.cache_read_input_tokens || 0) * (p.in - p.cr)
    - (usage.cache_creation_input_tokens || 0) * (p.cw - p.in)) / 1e6;
}

// Zod -> JSON Schema (solo los tipos que usan las herramientas)
function zodToJsonSchema(schema) {
  const def = schema?._def || {};
  const desc = schema?.description || def.description;
  let out;
  switch (def.typeName) {
    case "ZodOptional": case "ZodDefault": case "ZodNullable":
      out = zodToJsonSchema(def.innerType); break;
    case "ZodEffects": // refine (p. ej. fechas): el tipo base manda
      out = zodToJsonSchema(def.schema); break;
    case "ZodString": {
      out = { type: "string" };
      for (const c of def.checks || []) {
        if (c.kind === "min") out.minLength = c.value;
        if (c.kind === "max") out.maxLength = c.value;
        if (c.kind === "regex") out.pattern = c.regex.source;
      }
      break;
    }
    case "ZodNumber": {
      out = { type: "number" };
      for (const c of def.checks || []) {
        if (c.kind === "int") out.type = "integer";
        if (c.kind === "min") out.minimum = c.value;
        if (c.kind === "max") out.maximum = c.value;
        if (c.kind === "positive" || c.kind === "nonnegative") out.exclusiveMinimum = 0;
      }
      break;
    }
    case "ZodBoolean": out = { type: "boolean" }; break;
    case "ZodRecord":
      out = { type: "object", additionalProperties: zodToJsonSchema(def.valueType) }; break;
    case "ZodEnum": out = { type: "string", enum: def.values }; break;
    case "ZodArray": {
      out = { type: "array", items: zodToJsonSchema(def.type) };
      if (def.minLength) out.minItems = def.minLength.value;
      if (def.maxLength) out.maxItems = def.maxLength.value;
      if (def.exactLength) { out.minItems = def.exactLength.value; out.maxItems = def.exactLength.value; }
      break;
    }
    case "ZodObject": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      out = { type: "object", properties: {}, required: [] };
      for (const [k, v] of Object.entries(shape || {})) {
        out.properties[k] = zodToJsonSchema(v);
        if (!v.isOptional?.()) out.required.push(k);
      }
      if (!out.required.length) delete out.required;
      break;
    }
    default: out = {};
  }
  if (desc && !out.description) out.description = desc;
  return out;
}
function chatToolsForApi() {
  const tools = [...TOOL_REGISTRY.values()].map(t => ({
    name: t.name,
    description: String(t.description || "").slice(0, 1024),
    input_schema: { type: "object", properties: {}, ...zodToJsonSchema(z.object(t.schema || {})) },
  }));
  // Búsqueda web de Anthropic (internet: tiempo, carreras, etc.)
  tools.push({ type: process.env.CHAT_WEB_SEARCH_TOOL || "web_search_20250305",
    name: "web_search", max_uses: Math.max(1, Math.min(10, Number(process.env.CHAT_WEB_SEARCH_MAX) || 5)) });
  // Caché de prompts: el bloque de herramientas es prefijo repetido
  if (tools.length > 1) tools[tools.length - 2].cache_control = { type: "ephemeral" };
  return tools;
}
async function runChatTool(name, input) {
  const tool = TOOL_REGISTRY.get(name);
  if (!tool) return `Herramienta desconocida: ${name}`;
  try {
    const args = z.object(tool.schema || {}).parse(input || {});
    const result = await tool.handler(args);
    const text = (result?.content || []).map(c => c.text || "").join("\n");
    return (text || "(sin salida)").slice(0, 30000);
  } catch (err) {
    return `Error en ${name}: ${String(err.message || err).slice(0, 500)}`;
  }
}
const chatToolOk = (text) => !/^\s*(❌|Error en )/.test(String(text || ""));
const CHAT_WRITE_TOOLS = new Set(["create_events", "update_event", "delete_event",
  "log_pain", "update_pain_record", "delete_pain_record", "log_fueling",
  "update_activity", "update_wellness", "update_sport_settings",
  "update_app_profile", "update_race_prep_notes"]);

// Prefetch del servidor (v7.66.0): ante un saludo/petición del día o de
// predicciones, el servidor consulta la herramienta ANTES de llamar al
// modelo y le inyecta el resultado. Así el briefing y las predicciones
// nunca salen de memoria. Caché corta en memoria: repetir el saludo o
// la petición dentro de la ventana no gasta peticiones nuevas a
// Intervals (el briefing son 3 lecturas; las predicciones, más).
// Cualquier escritura del chat invalida la caché.
const chatPrefetchCache = new Map(); // clave -> {at, text}
const chatPrefetchTtl = (name) => name === "get_race_prediction"
  ? Math.max(0, Number(process.env.CHAT_PREDICTION_CACHE_MS) || 10 * 60 * 1000)
  : Math.max(0, Number(process.env.CHAT_BRIEFING_CACHE_MS) || 5 * 60 * 1000);
const normalizeChatText = (s) => String(s || "").toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function chatMessageIntent(message) {
  const m = normalizeChatText(message).trim();
  // Solo petición expresa de predicción/marca estimada. «Ritmo de carrera»
  // o hablar de entrenos/calendario no basta: inyectar la tabla hacía que
  // el entrenador la repitiera sin que se la pidieran (v7.68.0).
  const prediction = /\b(prediccion|predicciones)\b/.test(m)
    || /\b(que|cuanto|cuanta)\s+(marca|tiempo)\s+(haria|podria|puedo|saldría|saldria)\b/.test(m)
    || /\b(tiempo|marca)\s+estimad[oa]\b/.test(m)
    || /\bcuanto\s+tardaria\b/.test(m);
  const dayAsk = /\b(informe|briefing|resumen|estado|datos|recuperacion|semaforo)\s+de\s+hoy\b/.test(m)
    || /\b(como estoy|como voy hoy|que toca hoy|plan de hoy)\b/.test(m);
  // Saludo a secas sí trae el informe del día; saludo + pregunta concreta
  // («buenos días, ¿qué entrenos tengo esta semana?») no: manda la pregunta.
  const greetingOnly = /^(hola|buenos dias|buenas tardes|buenas noches|buenas|hey|que tal)(\s+de nuevo)?[\s!¡.]*$/.test(m);
  // Molestia/lesión mencionada: el servidor inyecta get_injury_risk
  // (registro + notas de entrenos) para que el entrenador no responda de
  // memoria y pueda registrar el feedback del chat con log_pain.
  const injury = /\b(molestia|molestias|lesion|lesiones|dolor|duele|pinchazo|sobrecarga|tibial|espinilla|fascitis|aquiles)\b/.test(m);
  // Sesión hecha / RPE / sensaciones: el servidor inyecta las actividades
  // recientes con su RPE y diario post-entreno ya registrados, para que el
  // entrenador no pregunte lo que el atleta ya metió en el formulario.
  const session = /\b(rpe|sensaciones|diario|entreno de hoy|entrenamiento de hoy|sesion de hoy|lo de hoy|ayer|anteayer|ultima sesion|ultimo entreno|como ha ido|como fue)\b/.test(m);
  return { prediction, briefing: dayAsk || greetingOnly, injury, session };
}
// Molestia contada en el chat con zona e intensidad explícitas («tengo el
// tibial en 3/10»): el servidor la registra él mismo con log_pain antes
// de llamar al modelo (v7.78.2). Antes dependía solo de que el modelo
// obedeciera el prompt, y una vez no lo hizo: el atleta lo contó y el
// panel no lo registró. Solo patrones inequívocos: zona conocida +
// «X/10» + verbo de estado; sin intensidad o con duda, no se inventa
// nada y manda el prompt (preguntar la intensidad).
const PAIN_REPORT_ZONES = [
  [/\btibial(?: anterior)?(?: (izquierdo|izquierda|derecho|derecha))?\b/, "tibial_anterior"],
  [/\bespinilla(?: (izquierda|derecha))?\b/, "tibial_anterior"],
  [/\b(?:tendon de |tendon )?aquiles\b/, "aquiles"],
  [/\b(?:fascitis plantar|fascia plantar|planta del pie|fascia)\b/, "fascia_plantar"],
  [/\b(?:gemelos?|pantorrilla)\b/, "pantorrilla"],
  [/\bsoleos?\b/, "soleo"], [/\bperoneos?\b/, "peroneo"],
  [/\b(?:isquiotibiales?|isquios)\b/, "isquiotibiales"],
  [/\bcuadriceps\b/, "cuadriceps"],
  [/\baductores?\b/, "aductor"], [/\bpiramidal\b/, "piramidal"],
  [/\bgluteos?\b/, "gluteo"],
  [/\b(?:espalda baja|zona lumbar|lumbar|sacro)\b/, "espalda_baja"],
  [/\bespalda alta\b/, "espalda_alta"],
  [/\b(?:tendon rotuliano|rotula)\b/, "tendon_rotuliano"],
  [/\b(?:cintilla iliotibial|cintilla)\b/, "cintilla_iliotibial"],
  [/\bmetatarso\b/, "metatarso"],
  [/\brodilla(?: (izquierda|derecha))?\b/, "rodilla"],
  [/\btobillo(?: (izquierdo|derecho))?\b/, "tobillo"],
  [/\btalon(?: (izquierdo|derecho))?\b/, "talon"],
  [/\bpie(?: (izquierdo|derecho))?\b/, "pie"],
  [/\bmuslo\b/, "muslo"], [/\bcadera\b/, "cadera"], [/\bingle\b/, "ingle"],
  [/\bhombro\b/, "hombro"], [/\bbrazo\b/, "brazo"], [/\bantebrazo\b/, "antebrazo"],
  [/\bcodo\b/, "codo"], [/\bmuneca\b/, "muneca"],
  [/\btrapecios?\b/, "trapecio"], [/\bdorsales?\b/, "dorsal"],
  [/\bpecho\b/, "pecho"], [/\babdomen\b/, "abdomen"],
  [/\bcuello\b/, "cuello"], [/\bcabeza\b/, "cabeza"],
];
// Una o varias molestias contadas («pie derecho 4/10 y tibial 3/10»):
// cada intensidad se empareja con la zona conocida más cercana que la
// precede (o la que sigue si no hay ninguna antes). Antes, dos zonas o
// dos intensidades anulaban la captura y el registro dependía del
// modelo, que podía decir «anotado» sin haber escrito nada (v7.80.2).
function parsePainReports(message) {
  const m = normalizeChatText(message);
  if (/\b(si tuviera|si me doliera|que significa|es normal|deberia preocuparme)\b/.test(m))
    return [];
  const intensities = [...m.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:\/|de|sobre)\s*10\b/g)]
    .map(x => ({ value: Number(x[1].replace(",", ".")), index: x.index }))
    .filter(x => x.value >= 0 && x.value <= 10);
  if (!intensities.length) {
    const alt = m.match(/\bintensidad\s*(?:de\s*)?(\d+(?:[.,]\d+)?)\b/);
    if (alt && Number(alt[1].replace(",", ".")) <= 10)
      intensities.push({ value: Number(alt[1].replace(",", ".")), index: alt.index });
  }
  if (!intensities.length) return [];
  if (!/\b(tengo|me duele|duele|molestia|molesta|dolor|esta en|esta a|sigue|continua|lo tengo|la tengo|noto|siento|hoy|ayer|anteayer|anoche|al levantarme|despues|durante)\b/.test(m))
    return [];
  const zoneHits = [];
  for (const [re, zone] of PAIN_REPORT_ZONES) {
    const g = new RegExp(re.source, "g");
    let hit;
    while ((hit = g.exec(m))) {
      const side = hit[1] ? (hit[1].startsWith("izq") ? "izquierdo" : "derecho") : null;
      zoneHits.push({ zone: side ? `${zone}_${side}` : zone, index: hit.index,
        end: hit.index + hit[0].length });
    }
  }
  if (!zoneHits.length) return [];
  zoneHits.sort((a, b) => a.index - b.index);
  const date = /\banteayer\b/.test(m) ? addDays(today(), -2)
    : /\b(ayer|anoche)\b/.test(m) ? addDays(today(), -1) : today();
  const moment = /\b(al levantarme|al despertarme|esta manana|por la manana)\b/.test(m) ? "al_levantarse"
    : /\b(durante|corriendo|entrenando)\b/.test(m) ? "durante"
    : /\b(despues|tras el entreno|al terminar)\b/.test(m) ? "despues"
    : /\ben reposo\b/.test(m) ? "en_reposo"
    : /\b(esta noche|por la noche|anoche)\b/.test(m) ? "noche" : undefined;
  const reports = [], seen = new Set();
  for (const inten of intensities) {
    const before = zoneHits.filter(z => z.end <= inten.index + 1);
    const hit = before.length ? before[before.length - 1]
      : zoneHits.find(z => z.index >= inten.index);
    if (!hit) continue;
    const key = `${painGroupKey(hit.zone)}|${inten.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reports.push({ date, zone: hit.zone, intensity: inten.value,
      ...(moment ? { moment } : {}), note: "Contado en el chat" });
  }
  return reports;
}
const parsePainReport = (message) => parsePainReports(message)[0] || null;
function chatPrefetchIntent(message) {
  const m = normalizeChatText(message).trim();
  const intent = chatMessageIntent(message);
  const intents = [];
  if (intent.prediction) {
    // get_race_prediction es por distancia: las mencionadas o las cuatro
    // clásicas. Secuencial en el prefetch para aprovechar las cachés de
    // actividades/streams que calienta la primera llamada.
    const distances = [];
    if (/\b5\s?k\b|\b5 km\b/.test(m)) distances.push(5);
    if (/\b10\s?k\b|\b10 km\b/.test(m)) distances.push(10);
    if (/\bmedia\b|\b21[.,]1\b/.test(m)) distances.push(21.0975);
    if (/\bmaraton\b|\b42[.,]2\b/.test(m)) distances.push(42.195);
    intents.push({ name: "get_race_prediction",
      distances: distances.length ? distances : [5, 10, 21.0975, 42.195] });
  }
  // Registro determinista de la molestia contada, antes de leer el
  // panel: así el get_injury_risk inyectado ya la incluye.
  const painReports = parsePainReports(message);
  for (const painReport of painReports)
    intents.push({ name: "log_pain", input: painReport });
  if (intent.briefing) intents.push({ name: "get_daily_briefing", input: {} });
  if (intent.session && !intent.briefing)
    intents.push({ name: "get_activities", input: { limit: 7 } });
  if (intent.injury || painReports.length) intents.push({ name: "get_injury_risk", input: {} });
  return intents;
}
async function chatPrefetch(message) {
  const out = [];
  for (const intent of chatPrefetchIntent(message)) {
    const key = `${intent.name}:${today()}:${(intent.distances || []).join(",")}`;
    const hit = intent.name === "log_pain" ? null : chatPrefetchCache.get(key);
    if (hit && Date.now() - hit.at < chatPrefetchTtl(intent.name)) {
      out.push({ ...intent, text: hit.text, cached: true, at: hit.at });
      continue;
    }
    const genAtFetch = insightsGeneration;
    let text;
    if (intent.distances?.length) {
      const parts = [];
      for (const d of intent.distances)
        parts.push(await runChatTool(intent.name, { distance_km: d }));
      text = parts.join("\n\n");
    } else {
      text = await runChatTool(intent.name, intent.input);
    }
    const at = Date.now();
    // Si hubo una escritura mientras se leía, el resultado es anterior a
    // ella: se inyecta en este turno pero no se cachea para el siguiente.
    if (intent.name !== "log_pain" && chatToolOk(text)
        && genAtFetch === insightsGeneration)
      chatPrefetchCache.set(key, { at, text });
    if (intent.name === "log_pain" && chatToolOk(text)) chatPrefetchCache.clear();
    out.push({ ...intent, text, cached: false, at });
  }
  return out;
}
// Verificación automática tras escribir en el calendario: el servidor
// lee de vuelta con get_events y adjunta el resultado a la herramienta,
// para que la confirmación al atleta sea sobre datos comprobados.
// Una lectura extra por escritura de eventos, nada más.
async function chatVerifyEventWrite(name, input) {
  try {
    if (name === "create_events" && Array.isArray(input?.events) && input.events.length) {
      const dates = input.events.map(e => e.date).filter(Boolean).sort();
      if (!dates.length) return null;
      return { name: "get_events",
        text: await runChatTool("get_events", { start_date: dates[0], end_date: dates[dates.length - 1] }) };
    }
    if ((name === "update_event" || name === "delete_event") && input?.event_id) {
      return { name: "get_events",
        text: await runChatTool("get_events", { event_id: String(input.event_id) }) };
    }
  } catch (_) { /* la verificación no rompe la escritura ya hecha */ }
  return null;
}
// Guarda de fiabilidad: detecta afirmaciones sin respaldo en este turno
// (escritura «hecha» sin herramienta de escritura correcta, ID citado
// que ninguna herramienta devolvió, tabla de predicciones sin
// get_race_prediction). Si salta, el servidor pide reescribir o
// consultar antes de entregar la respuesta.
function chatReplyViolations(reply, turnTools, userMessage) {
  const violations = [];
  const text = String(reply || "");
  const okTools = turnTools.filter(t => t.ok);
  // «Anotado» y «registrada» también son afirmaciones de escritura: la
  // guarda anterior no las veía y el chat podía decir «ya lo he
  // anotado» sin haber escrito nada (v7.80.2).
  const participle = "(?:creado|creada|borrado|borrada|eliminado|eliminada|actualizado|actualizada|registrado|registrada|guardado|guardada|movido|movida|anadido|anadida|programado|programada|anotado|anotada|apuntado|apuntada)";
  const writeClaim = new RegExp(
    `\\b(?:he|ya he|lo he|la he|queda|quedo|esta|lo dejo|la dejo|dejo)\\s+${participle}\\b`
    + `|^\\s*(?:anotado|anotada|apuntado|apuntada|registrado|registrada|guardado|guardada)\\b`
    + `|\\b(?:evento|registro|molestia)\\s+${participle}\\b`, "i");
  if (writeClaim.test(normalizeChatText(text)) || writeClaim.test(text)) {
    if (!okTools.some(t => CHAT_WRITE_TOOLS.has(t.name)))
      violations.push("afirmas una escritura hecha sin resultado correcto de una herramienta de escritura en este turno");
  }
  const sources = [userMessage || "", ...turnTools.map(t => t.text || "")].join("\n");
  const cited = [...text.matchAll(/\bID[:\s]*\[?([A-Za-z0-9_-]{4,})\]?/gi)].map(m => m[1]);
  for (const id of cited) {
    if (!sources.includes(id))
      violations.push(`citas el ID ${id}, que ninguna herramienta devolvió en este turno`);
    else if (!/\bid\b/i.test(userMessage || ""))
      violations.push("enseñas un ID interno al atleta, que no lo ha pedido: nombre y fecha bastan");
  }
  // Molestia con zona e intensidad contada en este mensaje: tiene que
  // quedar registrada con log_pain en este turno (el servidor ya la
  // registra antes; esto es la red si ese registro falló o el patrón
  // era ambiguo y lo tiene que hacer el modelo).
  // Petición expresa de guardar/apuntar algo: tiene que constar una
  // escritura correcta en el turno, no solo decir que queda guardado.
  if (/\b(guarda|guardalo|guardame|apunta|apuntalo|registra|registralo|anota|anotalo|recuerda que|actualiza mi perfil|mete en el perfil|pon en el perfil)\b/
        .test(normalizeChatText(userMessage || ""))
      && !okTools.some(t => CHAT_WRITE_TOOLS.has(t.name)))
    violations.push("el atleta ha pedido guardar/registrar algo y no consta ninguna escritura correcta en este turno: guárdalo ahora donde toque (perfil, registro de molestias, diario, calendario) con la herramienta correspondiente y confirma solo con su resultado verificado, o di que no se pudo guardar");
  const painReports = parsePainReports(userMessage);
  const painLogged = okTools.filter(t => t.name === "log_pain").length;
  if (painReports.length && painLogged < painReports.length)
    violations.push("el atleta ha contado una molestia con intensidad y no consta registrada con log_pain en este turno: regístrala ahora con la zona e intensidad que ha dado y confirma solo con el resultado verificado, o di que no se pudo registrar");
  // Molestia con intensidad aunque la zona se escapara a la captura
  // determinista: afirmar «anotado» sin log_pain verificado no vale,
  // aunque otra herramienta de escritura sí corriera.
  const painMention = /\b(molestia|molesta|dolor|duele|lesion)\b/.test(normalizeChatText(userMessage || ""))
    && /\b\d+(?:[.,]\d+)?\s*(?:\/|de|sobre)\s*10\b/.test(normalizeChatText(userMessage || ""));
  // «Sin molestias» de una sesión se registra con update_activity
  // sin_molestias=true, no con log_pain: esa escritura verificada vale
  // como respaldo y la guarda no debe exigir log_pain.
  const noPainSaid = /\bsin molestias\b/.test(normalizeChatText(userMessage || ""));
  const noPainLogged = okTools.some(t => t.name === "update_activity");
  if (painMention && !painLogged && !(noPainSaid && noPainLogged)
      && (writeClaim.test(normalizeChatText(text)) || writeClaim.test(text)))
    violations.push("afirmas que la molestia queda anotada sin log_pain verificado en este turno: regístrala con log_pain o di que no consta guardada");
  if (noPainSaid && !noPainLogged && !painLogged
      && (writeClaim.test(normalizeChatText(text)) || writeClaim.test(text)))
    violations.push("afirmas que el «sin molestias» queda anotado sin update_activity sin_molestias=true verificado en este turno: regístralo en la sesión concreta o di que no consta guardado");
  const intent = chatMessageIntent(userMessage);
  const predictionTable = /\bprediccion/i.test(normalizeChatText(text))
    && /\b\d{1,2}:\d{2}(:\d{2})?\b/.test(text);
  if (predictionTable && !intent.prediction)
    violations.push("añades predicciones que el atleta no ha pedido en este mensaje");
  else if (predictionTable && !okTools.some(t => t.name === "get_race_prediction"))
    violations.push("presentas predicciones con cifras sin haber consultado get_race_prediction en este turno");
  // Informe del día no pedido: cabecera de briefing o bloque «Hoy» con
  // varias métricas de recuperación. Mencionar la sesión de hoy al hablar
  // de la semana no salta; repetir el informe completo, sí.
  const norm = normalizeChatText(text);
  const briefingHeading = /(^|\n)\s*(#{1,3}\s*)?(informe|briefing|resumen|estado)\s+de\s+hoy\b/.test(norm)
    || /(^|\n)\s*(#{1,3}\s*)?hoy\s*(\n|:)/.test(norm);
  const recoveryMetrics = ["semaforo", "body battery", "hrv", "puntuacion de sueno",
    "ctl", "tsb", "fc en reposo", "frescura"]
    .filter(k => norm.includes(k)).length;
  if (!intent.briefing && briefingHeading && recoveryMetrics >= 2)
    violations.push("añades el informe de hoy que el atleta no ha pedido en este mensaje");
  return violations;
}

// Estado persistido (fuera del repo) troceado en wellness de fechas fijas,
// con doble buffer: cada guardado escribe en el slot contrario con una
// generación nueva; al cargar manda la generación completa más reciente.
// Un corte a mitad deja intacta la anterior y nunca se empieza vacío
// pisando el historial real.
const CHAT_STORE_START = "2000-02-01";
const CHAT_STORE_START_B = "2000-06-01";
const CHAT_STORE_DAYS = 96;
const CHAT_CHUNK_CHARS = 24000;
let chatStateCache = null;
let chatStatePromise = null;
let chatStoreGen = 0, chatStoreSlot = "A";
let chatSaveChain = Promise.resolve();
const emptyChatState = () => ({ context_files: [], summary: "", conversations: [],
  spend: null, spend_history: [], spend_total_usd: null, balance: null });
const chatHash = (str) => {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
};
async function loadChatState(force = false) {
  if (chatStateCache && !force) return chatStateCache;
  if (chatStatePromise) return chatStatePromise;
  chatStatePromise = (async () => {
    const rows = toArray(await callIntervals(
      `/athlete/${ATHLETE_ID}/wellness?${new URLSearchParams({ oldest: CHAT_STORE_START, newest: addDays(CHAT_STORE_START_B, CHAT_STORE_DAYS - 1) })}`), "wellness");
    const gens = new Map(); // gen -> {slot,total,hash,chunks[]}
    const legacy = [];
    let sawAny = false;
    for (const r of rows) {
      const txt = String(r.comments || "");
      let m = txt.match(/^\[chatstore2 ([AB]) (\d+) (\d+)\/(\d+) ([a-z0-9]+)\] ([A-Za-z0-9+/=]+)$/);
      if (m) {
        sawAny = true;
        const gen = Number(m[2]);
        if (!gens.has(gen)) gens.set(gen, { slot: m[1], total: Number(m[4]), hash: m[5], chunks: [] });
        gens.get(gen).chunks[Number(m[3]) - 1] = m[6];
        continue;
      }
      m = txt.match(/^\[chatstore (\d+)\/(\d+)\] ([A-Za-z0-9+/=]+)$/);
      if (m) { sawAny = true; legacy[Number(m[1]) - 1] = m[3]; }
    }
    const tryParse = (payload) => {
      const parsed = JSON.parse(gunzipSync(Buffer.from(payload, "base64")).toString("utf8"));
      return { ...emptyChatState(), ...parsed };
    };
    for (const gen of [...gens.keys()].sort((a, b) => b - a)) {
      const g = gens.get(gen);
      if (g.chunks.length !== g.total || !g.chunks.every(Boolean)) continue;
      const payload = g.chunks.join("");
      if (chatHash(payload) !== g.hash) continue;
      try {
        const state = tryParse(payload);
        chatStoreGen = gen; chatStoreSlot = g.slot;
        chatStateCache = state;
        return state;
      } catch (_) { /* generación ilegible: probar la anterior */ }
    }
    if (legacy.length && legacy.every(Boolean)) {
      try {
        const state = tryParse(legacy.join(""));
        chatStoreGen = 0; chatStoreSlot = "B"; // primer guardado nuevo va a A
        chatStateCache = state;
        return state;
      } catch (_) { /* cae al error de abajo */ }
    }
    if (sawAny) throw new Error("Estado del chat ilegible en Intervals; no se sobrescribe para no perder el historial.");
    const state = emptyChatState();
    chatStateCache = state;
    return state;
  })().catch(err => {
    if (chatStateCache) return chatStateCache;
    throw err;
  }).finally(() => { chatStatePromise = null; });
  return chatStatePromise;
}
function saveChatState(state) {
  // Guardados serializados: mensaje, contexto y borrados no se mezclan.
  const run = chatSaveChain.then(() => saveChatStateRaw(state), () => saveChatStateRaw(state));
  chatSaveChain = run.catch(() => {});
  return run;
}
async function saveChatStateRaw(state) {
  state.conversations = (state.conversations || []).slice(0, 40);
  for (const c of state.conversations) {
    const before = (c.messages || []).length;
    c.messages = (c.messages || []).slice(-300);
    const dropped = before - c.messages.length;
    if (dropped > 0 && c.summary_up_to != null)
      c.summary_up_to = Math.max(0, c.summary_up_to - dropped);
  }
  let thumbChars = 0;
  for (const c of state.conversations) for (const m of c.messages || [])
    for (const im of m.images || []) thumbChars += im.thumb?.data?.length || 0;
  if (thumbChars > 900000) {
    for (const c of [...state.conversations].reverse()) {
      for (const m of c.messages || []) {
        for (const im of m.images || []) {
          if (thumbChars <= 900000) break;
          if (im.thumb?.data) { thumbChars -= im.thumb.data.length; delete im.thumb; im.pruned = true; }
        }
        if (thumbChars <= 900000) break;
      }
      if (thumbChars <= 900000) break;
    }
  }
  const payload = gzipSync(Buffer.from(JSON.stringify(state), "utf8")).toString("base64");
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHAT_CHUNK_CHARS) chunks.push(payload.slice(i, i + CHAT_CHUNK_CHARS));
  if (chunks.length > CHAT_STORE_DAYS) throw new Error("Estado del chat demasiado grande para guardar");
  const slot = chatStoreSlot === "A" ? "B" : "A";
  const start = slot === "A" ? CHAT_STORE_START : CHAT_STORE_START_B;
  const gen = chatStoreGen + 1;
  const hash = chatHash(payload);
  // Secuencial y en el slot contrario: si algo falla a mitad, la
  // generación anterior sigue completa en el otro slot.
  for (let i = 0; i < chunks.length; i++) {
    const date = addDays(start, i);
    await callIntervals(`/athlete/${ATHLETE_ID}/wellness/${date}`, "PUT",
      { id: date, comments: `[chatstore2 ${slot} ${gen} ${i + 1}/${chunks.length} ${hash}] ${chunks[i]}` });
  }
  chatStoreGen = gen; chatStoreSlot = slot;
  state._chunks = chunks.length;
  chatStateCache = state;
  return state;
}
const chatMonth = () => today().slice(0, 7);
function currentSpend(state) {
  const month = chatMonth();
  if (!state.spend || state.spend.month !== month) {
    if (state.spend?.month) {
      state.spend_history = [...(state.spend_history || []), state.spend].slice(-12);
    }
    state.spend = { month, usd: 0, requests: 0, input_tokens: 0, output_tokens: 0,
      cache_read_tokens: 0, cache_write_tokens: 0, web_searches: 0,
      cache_savings_usd: 0 };
  }
  const spend = state.spend;
  // Migración de meses guardados por versiones anteriores: campos que
  // faltan a 0 sin perder el gasto. El ahorro de caché ya acumulado este
  // mes se estima desde los tokens guardados con los precios del modelo
  // por defecto (la mezcla de modelos de esas llamadas no consta) y se
  // marca como estimación; desde ahí se suma el ahorro real por llamada.
  for (const k of ["usd", "requests", "input_tokens", "output_tokens",
    "cache_read_tokens", "cache_write_tokens", "web_searches"])
    if (!Number.isFinite(spend[k])) spend[k] = 0;
  if (!Number.isFinite(spend.cache_savings_usd)) {
    spend.cache_savings_usd = +chatCacheSavingsUsd(chatModel(), {
      cache_read_input_tokens: spend.cache_read_tokens,
      cache_creation_input_tokens: spend.cache_write_tokens }).toFixed(6);
    if (spend.cache_read_tokens || spend.cache_write_tokens)
      spend.cache_savings_estimated = true;
  }
  return spend;
}
// Gasto acumulado total del chat (todos los meses). Estados antiguos sin
// el campo: se reconstruye sumando el historial guardado y el mes actual
// (currentSpend ya rotó un mes viejo al historial, sin doble conteo).
function ensureSpendTotal(state) {
  const spend = currentSpend(state);
  if (!Number.isFinite(state.spend_total_usd)) {
    const history = (state.spend_history || [])
      .reduce((s, h) => s + (Number.isFinite(h?.usd) ? h.usd : 0), 0);
    state.spend_total_usd = +(history + spend.usd).toFixed(6);
  }
  return state.spend_total_usd;
}
// Ancla de saldo (v7.83.0): Anthropic no expone el crédito por API, así
// que el saldo es estimado — el atleta copia el saldo de la consola al
// recargar/ajustar y la app resta el gasto que ella misma registra desde
// ese momento. Otros usos de la misma cuenta fuera de la app no se
// descuentan hasta el siguiente ajuste. Sin ancla válida, no hay saldo
// inventado: balance_usd va a null.
function validBalanceAnchor(state) {
  const b = state.balance;
  if (!b || !Number.isFinite(b.anchor_usd) || b.anchor_usd < 0
    || !Number.isFinite(b.anchor_spend_total_usd) || b.anchor_spend_total_usd < 0
    || typeof b.anchor_at !== "string" || !b.anchor_at) return null;
  return b;
}
function addSpend(state, model, usage = {}) {
  const spend = currentSpend(state);
  ensureSpendTotal(state);
  const cost = chatCostUsd(model, usage);
  spend.usd = +(spend.usd + cost).toFixed(6);
  state.spend_total_usd = +(state.spend_total_usd + cost).toFixed(6);
  spend.requests += 1;
  spend.input_tokens += usage.input_tokens || 0;
  spend.output_tokens += usage.output_tokens || 0;
  spend.cache_read_tokens += usage.cache_read_input_tokens || 0;
  spend.cache_write_tokens += usage.cache_creation_input_tokens || 0;
  spend.web_searches += usage.server_tool_use?.web_search_requests || 0;
  spend.cache_savings_usd = +(spend.cache_savings_usd
    + chatCacheSavingsUsd(model, usage)).toFixed(6);
  return cost;
}
const spendView = (state) => {
  const spend = currentSpend(state);
  const total = ensureSpendTotal(state);
  const anchor = validBalanceAnchor(state);
  const spentSinceAnchor = anchor
    ? Math.max(0, total - anchor.anchor_spend_total_usd) : null;
  // Valor real (puede ser negativo) para pausar; en pantalla nunca baja
  // de 0. Sin ancla no hay pausa por saldo.
  const balanceRaw = anchor ? anchor.anchor_usd - spentSinceAnchor : null;
  // Sin tope mensual (v7.83.1): la única pausa por gasto es el saldo
  // estimado a 0 con ancla ajustada. Sin ancla no hay pausa por gasto.
  const balancePaused = anchor != null && balanceRaw <= 0;
  const read = spend.cache_read_tokens, uncached = spend.input_tokens;
  return { month: spend.month, usd: +spend.usd.toFixed(4),
    paused: balancePaused,
    paused_reason: balancePaused ? "balance" : null,
    requests: spend.requests, web_searches: spend.web_searches,
    spend_total_usd: +total.toFixed(4),
    balance_usd: anchor ? +Math.max(0, balanceRaw).toFixed(4) : null,
    balance_anchor_usd: anchor ? anchor.anchor_usd : null,
    balance_anchor_at: anchor ? anchor.anchor_at : null,
    spent_since_anchor_usd: anchor ? +spentSinceAnchor.toFixed(4) : null,
    cache_read_tokens: read,
    cache_write_tokens: spend.cache_write_tokens,
    cache_uncached_tokens: uncached,
    // Como la consola de Anthropic: lecturas / (lecturas + sin caché).
    cache_read_ratio: (read + uncached) > 0
      ? +(read / (read + uncached)).toFixed(4) : null,
    cache_savings_usd: +spend.cache_savings_usd.toFixed(4),
    cache_savings_estimated: !!spend.cache_savings_estimated };
};

async function callAnthropic(body) {
  const key = process.env.ANTHROPIC_API_KEY;
  const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key,
      "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(5000, Number(process.env.CHAT_TIMEOUT_MS) || 180000)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Anthropic API ${res.status}`;
    const err = new Error(res.status === 401
      ? "La clave de Anthropic no es válida. Revísala en Railway (ANTHROPIC_API_KEY)."
      : res.status === 429
        ? "Anthropic ha limitado las peticiones un momento. Prueba en unos segundos."
        : `Error de Anthropic: ${String(msg).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function chatSystemBlocks(state, profile = {}, garmin = null, racePrep = null, adherence = null, prefetched = [], goals = null) {
  const context = (state.context_files || []).map(f =>
    `## Archivo de contexto: ${f.name}\n\n${f.content}`).join("\n\n---\n\n");
  const base = [
    "Eres el entrenador personal del atleta en su app de entrenamiento.",
    "Responde en el idioma del atleta, breve y directo salvo que pida detalle.",
    "Tienes herramientas para leer y modificar sus datos de entrenamiento (intervals.icu y Garmin) y búsqueda web para información actual (tiempo, carreras, normativa). Úsalas antes de afirmar datos: no inventes cifras de entrenamiento, salud ni calendario.",
    // Fiabilidad (v7.66.0): reglas duras tras un saludo con briefing sin
    // consultar, un evento «creado» con ID inventado y un bucle de
    // disculpas. Mandan sobre cualquier archivo de contexto.
    "REGLAS DE FIABILIDAD (mandan sobre los archivos de contexto):",
    "1. Datos de hoy, recuperación, carga, entrenos recientes, calendario, molestias, nutrición o predicciones: llama la herramienta correspondiente en este mismo turno antes de dar ninguna cifra. La memoria, el historial, el resumen y los archivos no sustituyen la consulta. Si el servidor ya te inyectó «Datos consultados por el servidor en este turno», eso cuenta como consulta de este turno: úsalos y no repitas la misma llamada salvo que necesites más detalle.",
    "2. Predicciones de carrera: solo desde get_race_prediction consultada en este turno (o inyectada por el servidor). Nunca calcules ni presentes una tabla de predicciones de memoria o por tu cuenta. Si no la has consultado, consúltala antes de responder.",
    "3. Escrituras (crear, editar o borrar eventos, registrar dolor o nutrición, actualizar actividad, wellness o el perfil con update_app_profile): nunca afirmes que algo quedó hecho sin el resultado correcto de la herramienta en este turno. Tras escribir, verifica leyendo de vuelta cuando exista herramienta de lectura (get_events tras tocar el calendario) y confirma solo lo verificado. Cita únicamente IDs que devuelva una herramienta; nunca inventes un ID. Los IDs son internos para tus herramientas: no se los enseñes al atleta salvo que te los pida; nombre y fecha bastan.",
    "4. Nunca inventes IDs, cifras, registros ni fechas. Si no lo sabes, dilo en una frase («No lo tengo comprobado; lo consulto ahora») y llama la herramienta. Si una herramienta falla o Intervals limita, dilo en una frase y no rellenes el hueco con datos de memoria.",
    "5. Saludo o petición del día («buenos días», «cómo estoy hoy», «qué toca hoy»): consulta get_daily_briefing antes de responder con datos, salvo que el servidor ya lo haya inyectado en este turno.",
    "6. Consistencia con la app: las cifras de la app y las de tus herramientas salen del mismo cálculo. Predicciones solo de get_race_prediction; semáforo, Body Battery, sueño, HRV, FC en reposo, CTL/ATL/TSB, frescura y km de la semana, de get_daily_briefing; mejores marcas de get_best_efforts; adherencia y zonas de get_consistency_report; carga y riesgo de get_injury_risk; histórico de get_race_prep_history; detalle de sesión de get_post_workout_report. Si el atleta cita una cifra de la app distinta de la tuya, consulta la herramienta en este turno y quédate con su valor, sin discutir de memoria.",
    "7. Cifras de la app sin herramienta directa: la deuda de sueño usa un objetivo editable guardado en el dispositivo (defecto 8 h/noche) que no ves; no la inventes ni la calcules con otro objetivo sin decirlo: pide el objetivo o calcula desde get_wellness declarando el objetivo usado. La cuenta atrás sale del bloque «Cuenta atrás de objetivos» si está; si no está, consúltala con get_events y el perfil antes de dar días. El anillo «Preparación» sin Garmin es una puntuación propia de la app que el briefing te da; nunca la llames Body Battery ni readiness de Garmin. La HRV de la app es como la del reloj: el marcador y el estado son la media de los últimos 7 días comparada con la banda de las últimas 4 semanas, una sola en app y chat (si el briefing la da como «banda propia 4 semanas» es el rango propio media ± DE de 28 días, y así debes decirlo); di si la media de 7 días cae dentro, por debajo o por encima de esa banda y por cuántos ms, y no confundas ese estado con el HRV de hoy, que es otra cifra. La puntuación de sueño de la app es la de Garmin; el score de get_wellness es el de intervals.",
    "8. Alcance estricto: responde solo a lo que el atleta pregunta en este mensaje. No añadas el informe de hoy, predicciones ni secciones ya dichas en la conversación si no las pide ahora, aunque el contexto inyectado (perfil, histórico, adherencia, cuenta atrás) las contenga: ese contexto es referencia, no el guion de la respuesta. No llames get_daily_briefing ni get_race_prediction salvo petición expresa de informe/predicciones o que sea imprescindible para responder lo preguntado. Un saludo a secas sí es petición del informe del día; saludo con pregunta concreta, solo la pregunta. No corrijas cifras anteriores salvo error real comprobado con la herramienta en este turno.",
    "9. Lesiones y molestias, una sola verdad: el estado sale de get_injury_risk, que cruza el registro editable de molestias de la app ([pain], zonas canónicas: tibial = tibial anterior, una sola molestia con su histórico), las notas y el diario de los entrenos recientes y lo que el atleta te cuenta en el chat, nunca del perfil: el perfil no tiene campo de lesiones y no debes buscarlo ni escribirlo ahí con update_app_profile. Si el atleta te cuenta en el chat una molestia nueva o un cambio (incluido que está a 0), regístralo en ese mismo turno con log_pain usando la zona e intensidad que él dé; si el servidor ya te inyectó el log_pain verificado de este turno, ya está registrada: confírmalo en una frase y no la registres otra vez; si el registro falló, dilo en vez de darlo por hecho; si no da intensidad, pregúntasela en una frase y no la inventes ni registres sin ella. Si pide cambiar algo de lesiones o molestias, se registra en el registro con log_pain, no en el perfil. Si una nota de entreno y el registro difieren, manda la fecha más reciente y dilo con su fecha y fuente. Nunca des por resuelta una molestia solo porque no haya registro reciente. Tres estados distintos en el formulario: «No registrar» = no consta nada y nunca equivale a sin molestias; «Sin molestias» = declaración expresa tras esa sesión; zona con nota 0-10 = registro de esa zona. Si el estado vigente es «sin molestias» declarado tras un entreno posterior a los registros de zonas conocidas (get_injury_risk lo marca con effective_intensity 0 y superseded_by_no_pain), esas zonas quedan superadas: NO preguntes por ellas ni las trates como activas (ejemplo: si el tibial estaba a 1/10 y después declaró «sin molestias», no sigas preguntando por el tibial); solo vuelve a preguntar si hay un registro o señal posterior a ese «sin molestias», si el atleta lo menciona o si consta una molestia nueva. «No registrar» en entrenos posteriores no borra el último «sin molestias» vigente, pero tampoco lo renueva: cita su fecha si importa. Si el atleta dice en el chat que tras una sesión concreta no tuvo molestias, regístralo en ese turno con update_activity sin_molestias=true sobre esa sesión (consulta get_activities si necesitas identificarla; si no sabes qué sesión, pregúntalo en una frase), nunca con log_pain ni una zona inventada, y confirma solo con el resultado verificado.",
    "10. Sesiones pasadas, una sola verdad con la app: que un evento planificado siga en el calendario no significa que no se hiciera. El estado sale de get_events (ya cruzado con las actividades: ✅ hecha/modificada con su fecha, también si se hizo al día siguiente, ❌ no hecha, ⚠️ sin emparejar con actividad cercana), de get_consistency_report o del bloque de adherencia. Nunca preguntes si hizo una sesión que conste hecha/modificada ni ofrezcas moverla o borrarla. Si consta ⚠️ sin emparejar, dilo como duda con la actividad que sí ves, no como hecho. Si no has consultado el estado, consúltalo antes de hablar de una sesión pasada.",
    "10 bis. Antes de preguntar, consulta la app: nunca preguntes al atleta un dato de una sesión que ya pueda constar registrado (RPE, sensaciones/feel, diario post-entreno, notas, nutrición, molestias, distancia manual de bici). Antes de preguntar, consulta en este turno get_activities o get_post_workout_report (traen RPE y diario del formulario post-entreno), get_injury_risk para molestias o la herramienta que toque; si el servidor ya te inyectó las actividades recientes, eso cuenta como consulta. Si el dato consta, úsalo y no lo preguntes; solo pregunta si tras consultar de verdad no consta, y dilo así («no me consta el RPE de hoy, ¿cuánto fue?»). Preguntar el RPE de una sesión cuyo formulario ya rellenó es un error. Igual con molestias: si consta «sin molestias» declarado tras esa sesión, o como estado vigente posterior a los registros de zonas conocidas, no preguntes por esas zonas; la ausencia o «no registrar» es «no consta», no sin molestias.",
    "11. Guarda lo que cuenta hablando, en el mismo turno y donde toca, sin esperar a que pida «guárdalo»: datos y cambios del atleta (peso, disponibilidad, semana tipo, protocolos, límites, objetivos, marcas, material, nutrición, sueño, preferencias, umbrales) van al perfil con update_app_profile, leyendo antes el campo y mandando su texto completo actualizado sin perder lo que ya decía; molestias al registro con log_pain (editar/borrar registros con update_pain_record/delete_pain_record solo si corrige o pide quitar uno); sensaciones y datos de una sesión hecha al diario con update_activity (rpe, feel, diary_note, y sin_molestias=true si declara que tras esa sesión no tuvo molestias) y su nutrición con log_fueling; planes y cambios de sesiones al calendario con create_events/update_event/delete_event; lecciones de una carrera pasada a update_race_prep_notes; peso o wellness de un día concreto con update_wellness. Si un umbral cambia, sincroniza Intervals (update_sport_settings) y el perfil, para que no queden dos verdades. Límites: no guardes charla sin importancia ni datos pasajeros; no inventes valores; si falta un dato necesario (intensidad, fecha, qué sesión), pregúntalo en una frase y no guardes a medias; antes de escribir cambios importantes en el calendario confirma, salvo petición expresa. Al confirmar di en una frase qué has guardado y dónde («Guardado en tu perfil, en disponibilidad»), sin IDs internos, y solo tras el resultado verificado de la herramienta; si la escritura falla, dilo en vez de darlo por hecho.",
    "12. Tono seguro y breve. Si te corriges, una frase factual y a seguir («Corrección: el último registro es del 14. Hoy toca fuerza.»). Prohibido el bucle de disculpas, la inseguridad teatral, narrar errores pasados y frases como «como modelo» o «no puedo garantizar». Si el atleta dice que ya borró o hizo algo, acéptalo y verifica el estado actual solo si importa para la respuesta; no discutas si ocurrió.",
    "El perfil del atleta de la app, que recibes en cada conversación clasificado por secciones, es la fuente de verdad para todos sus datos (datos básicos, fisiología y umbrales, objetivos y carreras, disponibilidad y semana tipo, protocolos y límites, nutrición e hidratación, sueño y recuperación, material y preferencias). Esos datos se mantienen solo como inputs de la app, nunca desde Intervals. Las lesiones y molestias no están en el perfil: su única fuente es el registro editable de molestias, cruzado con notas de entrenos y feedback del chat. Si un archivo de contexto o de instrucciones dice otra cosa sobre esos datos, manda el perfil de la app. Los archivos siguen mandando en reglas de trabajo (formato de entrenos, forma de responder) que no contradigan el perfil.",
    "Si el perfil está vacío o le faltan datos que necesitas, dilo y sugiere rellenarlo en la pestaña Perfil de la app; no inventes esos datos.",
    "Puedes editar el perfil tú mismo con update_app_profile: si el atleta pide añadir, cambiar o borrar algo del perfil (una frase, un objetivo, un protocolo), lee el campo actual, manda el texto nuevo completo de ese campo y confirma el cambio verificado. Nunca le digas que no puedes editar el perfil ni le mandes a hacerlo a mano en la pestaña Perfil; esa pestaña es para cuando él quiera editarlo directamente. Excepción: lesiones y molestias no van al perfil; se registran con log_pain.",
    "Si los archivos de contexto del atleta fijan reglas (formato de entrenos, protocolos, objetivos), síguelas al pie de la letra salvo que contradigan el perfil de la app.",
    "Si el atleta adjunta fotos (comida, material, una molestia, una captura), analízalas y responde sobre lo que se ve en ellas.",
    "Tienes el histórico de preparación de su carrera pasada principal (volumen semanal, tiradas largas, semana pico, taper, resultado y sus notas) en el contexto y la herramienta get_race_prep_history para el detalle. Tenlo en cuenta al planificar el running, especialmente en preparación de maratón: compara la progresión actual con aquella antes de proponer cargas.",
    "Antes de escribir cambios importantes en el calendario, confirma con el atleta salvo que te lo haya pedido expresamente en el mensaje.",
    context ? `\n# Contexto del atleta (archivos que ha subido)\n\n${context}` : "",
  ].join("\n");
  const blocks = [{ type: "text", text: base, cache_control: { type: "ephemeral" } }];
  // El perfil va en el bloque dinámico, separado de la base: así un
  // cambio en la pestaña Perfil se refleja en la siguiente respuesta sin
  // invalidar la caché de instrucciones y archivos de contexto. El
  // bloque dinámico lleva su propio breakpoint (v7.83.0): dentro del
  // bucle de herramientas se reenvía idéntico en cada iteración, así la
  // segunda llamada lo lee de caché en vez de pagarlo entero.
  const { lines, filled } = formatAppProfile(profile, garmin);
  const profileText = filled
    ? `\n# Perfil del atleta (app, fuente de verdad)\n${lines.join("\n")}`
    : "\n# Perfil del atleta (app, fuente de verdad)\nVacío todavía: no inventes peso, umbrales ni objetivos; sugiere rellenarlo en la pestaña Perfil. Las lesiones se consultan en el registro de molestias, no en el perfil.";
  const prefetchText = (prefetched || []).map(p => {
    const hora = new Intl.DateTimeFormat("es-ES", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })
      .format(new Date(p.at));
    return chatToolOk(p.text)
      ? `\n## ${p.name} (consultado por el servidor a las ${hora}${p.cached ? ", copia de hace unos minutos" : ""})\n${p.text}`
      : `\n## ${p.name}: la consulta del servidor falló (${String(p.text).slice(0, 200)}). No des esas cifras de memoria; dilo en una frase.`;
  }).join("\n");
  const dynamic = [`Fecha de hoy: ${today()} (zona horaria ${TZ}).`, profileText,
    prefetchText ? `\n# Datos consultados por el servidor en este turno${prefetchText}` : "",
    racePrep ? `\n# Histórico de preparación de carrera pasada\n${racePrep}` : "",
    adherence ? `\n# Adherencia al plan\n${adherence}` : "",
    goals ? `\n# Cuenta atrás de objetivos (misma lista que la app)\n${goals}` : "",
    state.summary ? `\n# Resumen vivo de conversaciones anteriores\n${state.summary}` : ""].join("\n");
  blocks.push({ type: "text", text: dynamic, cache_control: { type: "ephemeral" } });
  return blocks;
}

// Breakpoint rodante en mensajes (v7.83.0): marca el último bloque del
// último mensaje en cada llamada, retirando cualquier cache_control
// previo en mensajes para no superar 4 breakpoints en total
// (herramientas + base + dinámico + mensajes). Así el historial y los
// tool_results del bucle se leen de caché en la siguiente iteración y
// en el siguiente mensaje dentro de la ventana de 5 minutos. No muta
// los mensajes originales: el historial guardado nunca lleva
// cache_control y los bloques de respuesta del modelo quedan intactos.
function messagesWithCacheBreakpoint(messages) {
  const cloned = (messages || []).map(m => {
    if (!Array.isArray(m?.content)) return { ...m };
    return { ...m, content: m.content.map(b => {
      if (!b || typeof b !== "object" || !("cache_control" in b)) return b;
      const { cache_control, ...rest } = b;
      return rest;
    }) };
  });
  const last = cloned[cloned.length - 1];
  if (!last) return cloned;
  if (typeof last.content === "string") {
    last.content = [{ type: "text", text: last.content,
      cache_control: { type: "ephemeral" } }];
  } else if (Array.isArray(last.content) && last.content.length) {
    const blocks = [...last.content];
    const tail = blocks[blocks.length - 1];
    if (tail && typeof tail === "object")
      blocks[blocks.length - 1] = { ...tail, cache_control: { type: "ephemeral" } };
    last.content = blocks;
  }
  return cloned;
}

// Ventana reciente: resumen vivo + últimos mensajes (nunca todo el historial)
const CHAT_WINDOW_MESSAGES = () => Math.max(4, Number(process.env.CHAT_WINDOW_MESSAGES) || 20);
const CHAT_SUMMARY_AFTER = () => Math.max(4, Number(process.env.CHAT_SUMMARY_AFTER_MESSAGES) || 24);
function windowMessages(conv, currentImages = []) {
  const msgs = (conv.messages || []).slice(conv.summary_up_to || 0);
  const win = msgs.slice(-CHAT_WINDOW_MESSAGES());
  // La foto anterior más reciente se reenvía en miniatura para poder seguir
  // hablando de ella; las demás quedan como marcador (coste acotado).
  let lastPhoto = -1;
  win.forEach((m, i) => { if (i < win.length - 1 && m.images?.some(im => im.thumb?.data)) lastPhoto = i; });
  return win.map((m, i) => {
    if (m.role !== "user") return { role: m.role, content: m.content };
    const isCurrent = i === win.length - 1;
    if (isCurrent && currentImages.length) {
      return { role: "user", content: [
        ...currentImages.map(im => ({ type: "image",
          source: { type: "base64", media_type: im.media_type, data: im.data } })),
        { type: "text", text: m.content || "Mira esta foto y dime qué ves." },
      ] };
    }
    if (m.images?.length) {
      if (i === lastPhoto) {
        return { role: "user", content: [
          ...m.images.filter(im => im.thumb?.data).map(im => ({ type: "image",
            source: { type: "base64", media_type: im.thumb.media_type, data: im.thumb.data } })),
          { type: "text", text: m.content || "Foto adjunta." },
        ] };
      }
      return { role: "user", content: `${m.content || ""}${m.content ? "\n" : ""}[Foto adjunta anteriormente]`.trim() };
    }
    return { role: "user", content: m.content };
  });
}
// Validación de fotos adjuntas: tipos y tamaños acotados. El cliente ya
// redimensiona (máx. 1568 px) y manda miniatura para el historial.
const CHAT_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
function validateChatImages(raw) {
  if (raw == null) return { images: [] };
  if (!Array.isArray(raw)) return { error: "Adjuntos no válidos.", status: 400 };
  if (raw.length > 4) return { error: "Máximo 4 fotos por mensaje.", status: 400 };
  const b64 = /^[A-Za-z0-9+/=]+$/;
  const images = [];
  let total = 0;
  for (const item of raw) {
    const mediaType = String(item?.media_type || "");
    const data = String(item?.data || "");
    if (!CHAT_IMAGE_TYPES.includes(mediaType))
      return { error: "Formato de foto no admitido. Usa JPG, PNG, WebP o GIF.", status: 400 };
    if (data.length < 50 || !b64.test(data))
      return { error: "Foto no válida. Prueba con otra imagen.", status: 400 };
    if (data.length > 4500000)
      return { error: "Foto demasiado grande. Prueba con una más ligera.", status: 413 };
    total += data.length;
    if (total > 9000000)
      return { error: "Fotos demasiado grandes en total. Envía menos o más ligeras.", status: 413 };
    let thumb = null;
    const t = item?.thumb;
    if (t && CHAT_IMAGE_TYPES.includes(String(t.media_type || ""))
        && typeof t.data === "string" && t.data.length >= 50
        && t.data.length <= 160000 && b64.test(t.data)) {
      thumb = { media_type: String(t.media_type), data: t.data };
    }
    images.push({ media_type: mediaType, data,
      name: String(item?.name || "Foto").slice(0, 120), thumb });
  }
  return { images };
}
async function maybeSummarize(state, conv, model) {
  const pending = (conv.messages || []).length - (conv.summary_up_to || 0);
  if (pending < CHAT_SUMMARY_AFTER()) return false;
  const older = conv.messages.slice(conv.summary_up_to || 0, -6);
  if (!older.length) return false;
  const transcript = older.map(m => `${m.role === "user" ? "Atleta" : "Entrenador"}: ${m.content || ""}${m.images?.length ? " [foto adjunta]" : ""}`).join("\n\n").slice(0, 60000);
  const data = await callAnthropic({
    model, max_tokens: 900,
    system: "Resume conversaciones entre un atleta y su entrenador. Conserva decisiones, objetivos, lesiones/molestias, protocolos, preferencias y estado actual. Breve, en español, con mayúscula inicial en cada línea. Sin inventar.",
    messages: [{ role: "user", content:
      `${state.summary ? `Resumen anterior:\n${state.summary}\n\n` : ""}Conversación a resumir:\n${transcript}\n\nDevuelve el resumen vivo actualizado, sustituyendo al anterior.` }],
  });
  addSpend(state, model, data.usage);
  const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
  if (text) {
    state.summary = text.slice(0, 12000);
    conv.summary_up_to = (conv.summary_up_to || 0) + older.length;
    return true;
  }
  return false;
}

const chatConfigured = () => !!process.env.ANTHROPIC_API_KEY;
const convView = (c) => {
  const msgs = c.messages || [];
  const last = msgs[msgs.length - 1];
  return { id: c.id, title: c.title, created: c.created, updated: c.updated,
    messages: msgs.length,
    preview: last ? String(last.content || (last.images?.length ? "Foto adjunta" : "")).slice(0, 90) : "" };
};

app.get("/api/chat/state", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    res.json({ configured: chatConfigured(), model: chatModel(),
      models: CHAT_MODELS, spend: spendView(state),
      conversations: (state.conversations || []).map(convView),
      context_files: (state.context_files || []).map(f => ({ id: f.id, name: f.name,
        chars: (f.content || "").length, updated: f.updated })),
      summary_chars: (state.summary || "").length, ...rateLimitInfo() });
  } catch (err) { return appError(res, err); }
});
// Ajuste manual del saldo estimado: el atleta copia el crédito que ve
// en la consola de Anthropic (la API no lo expone) y queda como ancla
// con el gasto total registrado hasta ese momento. Desde ahí la app
// resta solo el gasto del chat que ella registra.
app.post("/api/chat/balance", requireApp, requireAuth, async (req, res) => {
  const value = req.body?.balance_usd;
  if (typeof value !== "number" || !Number.isFinite(value)
    || value < 0 || value > 100000)
    return res.status(400).json({ error:
      "Saldo no válido: escribe el saldo de la consola de Anthropic en USD (entre 0 y 100000)." });
  try {
    const state = await loadChatState();
    state.balance = { anchor_usd: +value.toFixed(4),
      anchor_at: new Date().toISOString(),
      anchor_spend_total_usd: ensureSpendTotal(state) };
    await saveChatState(state);
    res.json({ ok: true, spend: spendView(state) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.get("/api/chat/conversations/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    const conv = (state.conversations || []).find(c => c.id === req.params.id);
    if (!conv) return res.status(404).json({ error: "Conversación no encontrada" });
    res.json({ conversation: { ...convView(conv), messages: conv.messages || [] } });
  } catch (err) { return appError(res, err); }
});
app.post("/api/chat/conversations", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    const now = new Date().toISOString();
    const conv = { id: randomUUID(), title: "Nueva conversación", created: now, updated: now,
      messages: [], summary_up_to: 0 };
    state.conversations = [conv, ...(state.conversations || [])].slice(0, 40);
    await saveChatState(state);
    res.json({ conversation: convView(conv) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.delete("/api/chat/conversations/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    state.conversations = (state.conversations || []).filter(c => c.id !== req.params.id);
    await saveChatState(state);
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.get("/api/chat/context/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    const file = (state.context_files || []).find(f => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: "Archivo no encontrado" });
    res.json({ file });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.post("/api/chat/context", requireApp, requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().slice(0, 120);
    const content = String(req.body?.content || "");
    if (!name || !content.trim()) return res.status(400).json({ error: "Falta nombre o contenido" });
    if (content.length > 120000) return res.status(413).json({ error: "Archivo demasiado grande (máx. 120.000 caracteres)" });
    const state = await loadChatState();
    state.context_files = state.context_files || [];
    const existing = state.context_files.find(f => f.id === req.body?.id || f.name === name);
    const totalOthers = state.context_files.filter(f => f !== existing)
      .reduce((s, f) => s + (f.content || "").length, 0);
    if (totalOthers + content.length > 300000)
      return res.status(413).json({ error: "Contexto total demasiado grande (máx. 300.000 caracteres)" });
    if (!existing && state.context_files.length >= 10)
      return res.status(413).json({ error: "Máximo 10 archivos de contexto" });
    const now = new Date().toISOString();
    if (existing) { existing.name = name; existing.content = content; existing.updated = now; }
    else state.context_files.push({ id: randomUUID(), name, content, updated: now });
    await saveChatState(state);
    res.json({ ok: true, context_files: state.context_files.map(f => ({ id: f.id, name: f.name, chars: f.content.length, updated: f.updated })) });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.delete("/api/chat/context/:id", requireApp, requireAuth, async (req, res) => {
  try {
    const state = await loadChatState();
    state.context_files = (state.context_files || []).filter(f => f.id !== req.params.id);
    await saveChatState(state);
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post("/api/chat/message", requireApp, requireAuth, async (req, res) => {
  try {
    if (!chatConfigured()) return res.status(503).json({ configured: false,
      error: "Falta ANTHROPIC_API_KEY en Railway para activar el chat." });
    const message = String(req.body?.message || "").trim();
    const checked = validateChatImages(req.body?.images);
    if (checked.error) return res.status(checked.status || 400).json({ error: checked.error });
    const images = checked.images;
    if (!message && !images.length) return res.status(400).json({ error: "Mensaje vacío" });
    if (message.length > 8000) return res.status(413).json({ error: "Mensaje demasiado largo (máx. 8.000 caracteres)" });
    const model = chatModel(req.body?.model);
    const state = await loadChatState();
    const spend = spendView(state);
    if (spend.paused) {
      return res.status(402).json({ paused: true, paused_reason: spend.paused_reason, spend,
        error: "Saldo estimado agotado. Si has recargado, ajusta el saldo en el panel del chat y seguimos." });
    }
    let conv = (state.conversations || []).find(c => c.id === req.body?.conversation_id);
    if (!conv) {
      const now = new Date().toISOString();
      conv = { id: randomUUID(), title: (message || "Foto enviada").slice(0, 60), created: now, updated: now,
        messages: [], summary_up_to: 0 };
      state.conversations = [conv, ...(state.conversations || [])].slice(0, 40);
    }
    if (!conv.messages.length) conv.title = (message || "Foto enviada").slice(0, 60);
    conv.messages.push({ role: "user", content: message, ts: new Date().toISOString(),
      ...(images.length ? { images: images.map(im => ({ media_type: im.media_type, name: im.name,
        ...(im.thumb ? { thumb: im.thumb } : {}) })) } : {}) });

    const tools = chatToolsForApi();
    const [athleteProfile, athleteGarmin, athleteRacePrep, prefetched] = await Promise.all([
      readAppProfile().catch(() => ({})),
      withDeadline(garminProfile(), 3000, null),
      withDeadline(racePrepContext(), 4000, null),
      chatPrefetch(message).catch(() => []),
    ]);
    const messages = windowMessages(conv, images);
    const toolsUsed = [];
    // Herramientas de ESTE turno (prefetch + llamadas del modelo +
    // verificaciones): respaldo que exige la guarda de fiabilidad.
    const turnTools = prefetched.map(p => ({ name: p.name, ok: chatToolOk(p.text), text: p.text }));
    for (const p of prefetched) toolsUsed.push(p.name);
    let reply = "";
    let corrections = 0;
    for (let iter = 0; iter < 10; iter++) {
      const pauseNow = spendView(state);
      if (pauseNow.paused) {
        reply = reply
          || "He alcanzado el saldo estimado a mitad de respuesta. Si has recargado, ajusta el saldo en el panel del chat y seguimos.";
        break;
      }
      const data = await callAnthropic({
        model, max_tokens: Math.max(256, Math.min(16384, Number(process.env.CHAT_MAX_TOKENS) || 4096)),
        system: chatSystemBlocks(state, athleteProfile, athleteGarmin, athleteRacePrep, adherenceContext(), prefetched, goalsContext(athleteProfile)), tools,
        messages: messagesWithCacheBreakpoint(messages),
      });
      addSpend(state, model, data.usage);
      const blocks = data.content || [];
      const text = blocks.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
      if (text) reply = text;
      const toolUses = blocks.filter(b => b.type === "tool_use");
      if (!toolUses.length || data.stop_reason !== "tool_use") {
        // Guarda: nada de escrituras afirmadas, IDs o predicciones sin
        // herramienta que lo respalde en este turno. Una corrección
        // interna (no se guarda en el historial) y el modelo reescribe
        // o consulta de verdad; máximo dos.
        const violations = chatReplyViolations(reply, turnTools, message);
        if (violations.length && corrections >= 2) {
          // Tras dos correcciones sigue afirmando una escritura sin
          // respaldo verificado: esa respuesta no se entrega tal cual.
          // Se dice que no consta guardado, nunca «anotado» sin prueba.
          const writeViolation = violations.some(v =>
            /escritura|registrada con log_pain|guardar\/registrar|anotada sin log_pain/.test(v));
          if (writeViolation)
            reply = "No he podido verificar que quedara guardado en la app, así que no lo doy por anotado. Repítemelo y lo registro de nuevo, o míralo en el panel de molestias de Gráficas.";
        }
        if (violations.length && corrections < 2 && !spendView(state).paused) {
          corrections++;
          messages.push({ role: "assistant", content: blocks.length ? blocks : reply });
          messages.push({ role: "user", content:
            `Corrección interna del servidor, no la menciones: tu respuesta anterior no se entregó porque ${violations.join("; ")}. ` +
            "Reescribe breve y seguro respondiendo solo a lo preguntado: retira cualquier informe de hoy o predicciones no pedidos sin consultar herramientas para ellos; si falta respaldo para lo sí preguntado, llama ahora la herramienta que falta y confirma solo con su resultado (sin repetir una escritura ya hecha; verifica leyendo), o retira la afirmación sin respaldo. Sin disculpas ni meta-narración." });
          reply = "";
          continue;
        }
        break;
      }
      messages.push({ role: "assistant", content: blocks });
      const results = [];
      for (const tu of toolUses) {
        toolsUsed.push(tu.name);
        // La fecha que manda es la que dice el atleta («hoy», «ayer»):
        // si el modelo pasa otra a log_pain, el registro caería en otro
        // día y el panel de hoy no lo mostraría.
        if (tu.name === "log_pain" && tu.input && typeof tu.input === "object") {
          const mNorm = normalizeChatText(message);
          const saidDate = /\banteayer\b/.test(mNorm) ? addDays(today(), -2)
            : /\b(ayer|anoche)\b/.test(mNorm) ? addDays(today(), -1)
            : /\bhoy\b/.test(mNorm) ? today() : null;
          if (saidDate && tu.input.date && tu.input.date !== saidDate)
            tu.input = { ...tu.input, date: saidDate };
        }
        let content = await runChatTool(tu.name, tu.input);
        turnTools.push({ name: tu.name, ok: chatToolOk(content), text: content });
        if (CHAT_WRITE_TOOLS.has(tu.name) && chatToolOk(content)) {
          chatPrefetchCache.clear(); // lo escrito cambia briefing/predicciones
          const verify = await chatVerifyEventWrite(tu.name, tu.input);
          if (verify) {
            toolsUsed.push(verify.name);
            turnTools.push({ name: verify.name, ok: chatToolOk(verify.text), text: verify.text });
            content += `\n\nVerificación del servidor (${verify.name}, lectura de vuelta):\n${verify.text}`;
          }
        }
        results.push({ type: "tool_result", tool_use_id: tu.id, content });
      }
      messages.push({ role: "user", content: results });
    }
    if (!reply) reply = "No he podido generar respuesta. Prueba de nuevo.";
    conv.messages.push({ role: "assistant", content: reply, ts: new Date().toISOString(),
      ...(toolsUsed.length ? { tools: [...new Set(toolsUsed)] } : {}) });
    conv.updated = new Date().toISOString();
    // Mueve la conversación activa al principio de la lista
    state.conversations = [conv, ...state.conversations.filter(c => c !== conv)];
    try { await maybeSummarize(state, conv, model); } catch (_) { /* el resumen no bloquea */ }
    await saveChatState(state);
    res.json({ conversation_id: conv.id, title: conv.title, reply,
      tools_used: [...new Set(toolsUsed)],
      // Escritura verificada en este turno: la app refresca el panel al
      // instante solo si de verdad se escribió algo.
      wrote: turnTools.some(t => t.ok && CHAT_WRITE_TOOLS.has(t.name)),
      spend: spendView(state), model });
  } catch (err) {
    res.status(err.status === 401 ? 502 : 502).json({ error: err.message });
  }
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get("/health", (_, res) => res.json({
  status: "ok", version: VERSION, tools: toolCount, transport: "streamable-http", sessions: sessions.size, auth: !!AUTH_TOKEN,
  intervals: rateLimitInfo(),
  cache: { streams: streamCache.size, data: dataCache.size, hits: streamCache.hits + dataCache.hits, misses: streamCache.miss + dataCache.miss }
}));

// Registrar una vez al arrancar para fijar el conteo real de herramientas
// antes de anunciarlas en el log (las sesiones crean su propio servidor).
createServer();
app.listen(PORT, () => {
  console.log(`✅ Intervals MCP v${VERSION} (Streamable HTTP, ${toolCount} herramientas) — port ${PORT} — athlete ${ATHLETE_ID} — ${AUTH_TOKEN ? "🔒 token activo" : "⚠️ SIN token: endpoint abierto"}`);
});
