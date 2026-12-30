// Tests de integración: servidor MCP real contra mock local de intervals.
// Datos inventados y genéricos (ver mock-intervals.js). Sin credenciales reales.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { createState, startMock, day } from "./mock-intervals.js";

let mock, child, base, sessionId = null, rpcId = 0, startupLog = "";
const TOKEN = "test-token-not-real";

const freePort = () => new Promise(resolve => {
  const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

async function rpc(method, params = {}) {
  const res = await fetch(`${base}/mcp/${TOKEN}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  sessionId = res.headers.get("mcp-session-id") || sessionId;
  const text = await res.text();
  const dataLine = text.split("\n").find(l => l.startsWith("data:"));
  return { status: res.status, body: dataLine ? JSON.parse(dataLine.slice(5)) : (text ? JSON.parse(text) : null) };
}
const callTool = async (name, args = {}) => {
  const { body } = await rpc("tools/call", { name, arguments: args });
  assert.ok(body, `sin respuesta de ${name}`);
  if (body.error) return { error: body.error, text: JSON.stringify(body.error) };
  return { text: body.result.content.map(c => c.text || "").join("\n"), isError: body.result.isError };
};

before(async () => {
  mock = await startMock(createState());
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-api-key-not-real",
      INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mock.url,
      INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_COOLDOWN_MS: "300", INTERVALS_COOLDOWN_MAX_MS: "1200",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC", GARMIN_API_KEY: "", ANTHROPIC_API_KEY: "",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", d => { startupLog += d; });
  child.stderr.on("data", d => process.stderr.write(`[server] ${d}`));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) break; } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26", capabilities: {},
    clientInfo: { name: "integration-test", version: "1.0.0" },
  });
  assert.ok(init.body.result, "initialize debe responder");
  await fetch(`${base}/mcp/${TOKEN}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": sessionId },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
});
after(async () => { child?.kill(); await mock?.close(); });

test("health y autenticación", async () => {
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.status, "ok");
  assert.equal(h.version, "7.84.0");
  assert.equal(h.auth, true);
  const denied = await fetch(`${base}/sse`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);
  const deniedPath = await fetch(`${base}/sse/token-incorrecto`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(deniedPath.status, 401);
  const viaSse = await fetch(`${base}/sse/${TOKEN}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 999, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "sse-path-test", version: "1.0.0" } } }),
  });
  assert.equal(viaSse.status, 200);
  await viaSse.text();
  const probe = await fetch(`${base}/sse/${TOKEN}`, { headers: { Accept: "text/event-stream" } });
  assert.equal(probe.status, 405);
  await probe.text();
});

test("tools/list expone 38 herramientas y el conteo anunciado coincide", async () => {
  const { body } = await rpc("tools/list");
  const names = body.result.tools.map(t => t.name);
  assert.equal(names.length, 38);
  // El log de arranque y /health anuncian el conteo dinámico: debe coincidir
  // con tools/list para que no vuelva a desincronizarse al añadir herramientas.
  for (let i = 0; i < 20 && !/herramientas/.test(startupLog); i++)
    await new Promise(r => setTimeout(r, 50));
  const announced = startupLog.match(/(\d+) herramientas/);
  assert.ok(announced, `log de arranque sin conteo: ${startupLog}`);
  assert.equal(Number(announced[1]), names.length);
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.tools, names.length);
  for (const n of ["get_macrocycle", "analyze_threshold_test", "get_adaptation_proposal", "log_pain", "get_injury_risk", "get_long_run_analysis", "get_consistency_report",
    "get_race_prediction", "get_strength_review", "get_fueling_plan", "log_fueling",
    "get_taper_check", "get_race_day_plan", "get_garmin_health", "update_app_profile",
    "update_pain_record", "delete_pain_record", "update_race_prep_notes"])
    assert.ok(names.includes(n), `falta ${n}`);
});

test("get_daily_briefing: semáforo rojo con los datos mock de hoy", async () => {
  const { text } = await callTool("get_daily_briefing");
  assert.match(text, /SEMÁFORO: 🔴 ROJO/);
  assert.match(text, /HRV hoy: 45/);
  assert.match(text, /Sueño: 5h 00min/);
  assert.match(text, /Tempo de hoy/);
  assert.match(text, /ÚLTIMA ACTIVIDAD/);
});

test("get_post_workout_report: cumplimiento por repetición de la calidad", async () => {
  const { text } = await callTool("get_post_workout_report", { activity_id: "quality1" });
  assert.match(text, /Series 6x3min/);
  assert.match(text, /Cumplimiento/);
  assert.match(text, /6\/6|100%/);
});

test("get_post_workout_report: bloque a ritmo objetivo con target_pace explícito", async () => {
  const { text } = await callTool("get_post_workout_report", { activity_id: "long3", target_pace: "5:00" });
  assert.match(text, /Bloque a ritmo objetivo/);
  assert.match(text, /FC@5:00/);
});

test("get_weekly_review: volumen, plan vs hecho y recuperación", async () => {
  const { text } = await callTool("get_weekly_review", { include_mp_trend: false });
  assert.match(text, /REVISIÓN SEMANAL/);
  assert.match(text, /VOLUMEN:/);
  assert.match(text, /PLAN vs HECHO/);
  assert.match(text, /RECUPERACIÓN/);
  assert.match(text, /SIGUIENTE SEMANA/);
});

test("get_mp_trend con ritmo explícito y sin él", async () => {
  const ok = await callTool("get_mp_trend", { target_pace: "5:00", days: 60 });
  assert.match(ok.text, /5:00|ritmo objetivo/i);
  assert.doesNotMatch(ok.text, /❌/);
  const missing = await callTool("get_mp_trend", { days: 60 });
  assert.match(missing.text, /target_pace|TARGET_PACE/);
});

test("project_fitness hasta una fecha futura", async () => {
  const until = day(28);
  const { text } = await callTool("project_fitness", { until, key_dates: [until] });
  assert.match(text, /PROYECCIÓN DE CARGA/);
  assert.match(text, /CARGA REAL/);
  assert.ok(text.includes(until));
});

test("get_best_efforts con predicción", async () => {
  const { text } = await callTool("get_best_efforts", { days: 60 });
  assert.match(text, /MEJORES ESFUERZOS/);
  assert.match(text, /5 km/);
});

test("get_macrocycle con objetivos y sin ellos", async () => {
  const { text } = await callTool("get_macrocycle", {
    goals: [
      { name: "Objetivo principal de ejemplo", date: day(49), priority: "A", type: "10k" },
      { name: "Objetivo secundario de ejemplo", date: day(30), priority: "B" },
    ],
  });
  assert.match(text, /MACROCICLO/);
  assert.match(text, /FASE SUGERIDA: específico/);
  assert.match(text, /VOLUMEN Y CARGA RECIENTES/);
  assert.match(text, /"phase":"specific"/);
  const missing = await callTool("get_macrocycle", {});
  assert.match(missing.text, /Falta goals/);
});

test("analyze_threshold_test con dos esfuerzos: CS y D' esperados", async () => {
  const { text } = await callTool("analyze_threshold_test", {
    efforts: [{ activity_id: "test-short", label: "corto" }, { activity_id: "test-long", label: "largo" }],
  });
  assert.match(text, /Critical Speed: 4:00\/km/);
  assert.match(text, /D': 200 m/);
  assert.match(text, /"threshold_pace":"4:00"/);
  assert.match(text, /no se ha escrito nada/);
});

test("analyze_threshold_test no sugiere LTHR desde un esfuerzo largo de más de 30 min", async () => {
  const { text } = await callTool("analyze_threshold_test", {
    efforts: [
      { activity_id: "test-short", duration_secs: 360, distance_m: 1700 },
      { activity_id: "test-long", duration_secs: 5400, distance_m: 21097 },
    ],
  });
  assert.match(text, /LTHR: sin propuesta/);
  assert.doesNotMatch(text, /"lthr":/);
});

test("analyze_threshold_test con un esfuerzo dice qué falta", async () => {
  const { text } = await callTool("analyze_threshold_test", { efforts: [{ activity_id: "test-short" }] });
  assert.match(text, /UN SOLO ESFUERZO/);
  assert.match(text, /Falta: un esfuerzo máximo de 10-15 min/);
});

test("analyze_threshold_test avisa si los esfuerzos son demasiado parecidos", async () => {
  const { text } = await callTool("analyze_threshold_test", {
    efforts: [
      { activity_id: "test-short", duration_secs: 600, distance_m: 2600 },
      { activity_id: "test-long", duration_secs: 660, distance_m: 2800 },
    ],
  });
  assert.match(text, /demasiado parecidos/);
});

test("get_adaptation_proposal con semáforo rojo propone mover/sustituir y no escribe", async () => {
  const before = mock.state.events.map(e => `${e.id}:${e.start_date_local}`).join("|");
  const { text } = await callTool("get_adaptation_proposal");
  assert.match(text, /PROPUESTA DE ADAPTACIÓN/);
  assert.match(text, /\[MOVER\]|\[SUSTITUIR\]/);
  assert.match(text, /update_event/);
  const afterState = mock.state.events.map(e => `${e.id}:${e.start_date_local}`).join("|");
  assert.equal(afterState, before, "la propuesta no debe modificar el calendario");
});

test("create_events / update_event conserva la hora / delete_event", async () => {
  const created = await callTool("create_events", {
    events: [{ date: day(5), name: "Sesión de prueba", type: "Run", time: "07:30", duration_mins: 45, load: 40 }],
  });
  assert.match(created.text, /1 eventos creados/);
  const ev = mock.state.events.find(e => e.name === "Sesión de prueba");
  assert.ok(ev);
  const moved = await callTool("update_event", { event_id: String(ev.id), date: day(6) });
  assert.match(moved.text, /actualizado/);
  assert.equal(ev.start_date_local, `${day(6)}T07:30:00`, "debe conservar la hora original");
  const deleted = await callTool("delete_event", { event_id: String(ev.id) });
  assert.match(deleted.text, /borrado/);
  assert.ok(!mock.state.events.find(e => e.id === ev.id));
});

test("reintentos: GET se reintenta ante 500, la escritura no", async () => {
  mock.state.fail.push({ method: "GET", includes: "/wellness", status: 500, remaining: 1 });
  const beforeGet = mock.requests.filter(r => r.method === "GET" && r.path.includes("/wellness")).length;
  const ok = await callTool("get_wellness", { start_date: day(-3), end_date: day(0) });
  assert.doesNotMatch(ok.text, /❌/);
  const afterGet = mock.requests.filter(r => r.method === "GET" && r.path.includes("/wellness")).length;
  assert.equal(afterGet - beforeGet, 2, "GET fallido + reintento");

  mock.state.fail.push({ method: "POST", includes: "/events/bulk", status: 500, remaining: 1 });
  const beforePost = mock.requests.filter(r => r.method === "POST").length;
  const failed = await callTool("create_events", { events: [{ date: day(9), name: "No debe duplicarse" }] });
  assert.match(failed.text, /❌ create_events/);
  const afterPost = mock.requests.filter(r => r.method === "POST").length;
  assert.equal(afterPost - beforePost, 1, "la escritura no debe reintentarse");
  assert.ok(!mock.state.events.find(e => e.name === "No debe duplicarse"));
});

test("timeout en peticiones a intervals", async () => {
  mock.state.fail.push({ method: "GET", includes: "/wellness", status: 503, remaining: 10, delayMs: 900 });
  const { text } = await callTool("get_fitness", { weeks: 2 });
  mock.state.fail = mock.state.fail.filter(f => !f.delayMs);
  assert.match(text, /timeout/);
});

test("validación de entradas: fecha imposible y límite absurdo", async () => {
  const badDate = await callTool("get_daily_briefing", { date: "2026-02-30" });
  assert.ok(badDate.error || badDate.isError || /Fecha no válida|Invalid/.test(badDate.text));
  const badLimit = await callTool("get_activities", { limit: 0 });
  assert.ok(badLimit.error || badLimit.isError || /Invalid|too_small|greater/.test(badLimit.text));
});

test("get_injury_risk sin registros de dolor: panel de carga igualmente", async () => {
  const { text } = await callTool("get_injury_risk", { days: 7, date: day(-20) });
  assert.match(text, /RIESGO DE LESIÓN/);
  assert.match(text, /Sin zonas con molestias registradas/);
  assert.match(text, /monotonía/);
  assert.match(text, /Días consecutivos sin descanso/);
});

test("log_pain: append sin borrar la nota previa y sin duplicar", async () => {
  const r1 = await callTool("log_pain", { date: day(-2), zone: "Rodilla", intensity: 2, moment: "al_levantarse" });
  assert.match(r1.text, /Molestia registrada/);
  const r2 = await callTool("log_pain", { date: day(-1), zone: "rodilla", intensity: 4, moment: "despues", note: "tras la sesión" });
  assert.match(r2.text, /rodilla 4\/10/);
  const w = mock.state.wellness.find(x => x.id === day(-1));
  assert.match(w.comments, /Nota previa de ejemplo/, "no debe borrar el comentario existente");
  assert.match(w.comments, /\[pain\] zone=rodilla intensity=4 moment=despues note="tras la sesión"/);
  const dup = await callTool("log_pain", { date: day(-1), zone: "rodilla", intensity: 4, moment: "despues", note: "tras la sesión" });
  assert.match(dup.text, /ya existía|no se duplica/);
  assert.equal(w.comments.split("[pain]").length - 1, 1, "sin duplicados exactos");
  const r3 = await callTool("log_pain", { date: day(0), zone: "rodilla", intensity: 6, moment: "al_levantarse" });
  assert.match(r3.text, /rodilla 6\/10/);
});

test("log_pain valida intensidad y momento", async () => {
  const bad = await callTool("log_pain", { zone: "rodilla", intensity: 11 });
  assert.ok(bad.error || bad.isError || /Invalid|too_big/.test(bad.text));
  const badMoment = await callTool("log_pain", { zone: "rodilla", intensity: 3, moment: "inventado" });
  assert.ok(badMoment.error || badMoment.isError || /Invalid|enum/.test(badMoment.text));
});

test("get_injury_risk lee lo registrado: evolución por zona y motivos", async () => {
  const { text } = await callTool("get_injury_risk", { days: 28 });
  assert.match(text, /MOLESTIAS REGISTRADAS/);
  assert.match(text, /rodilla: 3 registro\(s\) · último 6\/10/);
  assert.match(text, /tendencia: empeora/);
  assert.match(text, /Foster/);
  assert.match(text, /tirada larga/);
  assert.match(text, /Subjetivo 7 días vs antes \(informativo, no puntúa\):.*(soreness|fatigue)/);
  assert.match(text, /"zone":"rodilla"/);
});

test("briefing y adaptación tienen en cuenta las molestias registradas", async () => {
  const briefing = await callTool("get_daily_briefing");
  assert.match(briefing.text, /Molestias \(7 días\): rodilla máx 6\/10/);
  assert.match(briefing.text, /Molestia en rodilla con intensidad 6\/10/);
  // Ayer: sesión de calidad con semáforo no rojo y molestia 4/10 registrada ese día
  // (hoy ya hay 6/10, pero la propuesta con fecha de ayer solo ve hasta ayer: 4/10 < 5, sin propuesta por dolor)
  const adaptYesterday = await callTool("get_adaptation_proposal", { date: day(-1) });
  assert.doesNotMatch(adaptYesterday.text, /molestia registrada de [5-9]/);
  // Con una molestia de 7/10 hoy, la propuesta debe mover/sustituir también por dolor
  await callTool("log_pain", { date: day(0), zone: "tobillo", intensity: 7, moment: "durante" });
  const adapt = await callTool("get_adaptation_proposal");
  assert.match(adapt.text, /\[MOVER\]|\[SUSTITUIR\]/);
  const risk = await callTool("get_injury_risk", { days: 28 });
  assert.match(risk.text, /tobillo: 1 registro\(s\) · último 7\/10/);
  assert.match(risk.text, /valoración profesional/);
});

test("get_long_run_analysis: tercios, deriva y comparación", async () => {
  const { text } = await callTool("get_long_run_analysis", { target_pace: "5:00" });
  assert.match(text, /DURABILIDAD/);
  assert.match(text, /tercio \| km/);
  assert.match(text, /Desacoplamiento/);
  assert.match(text, /Cadencia:/);
  assert.match(text, /COMPARACIÓN CON TIRADAS ANTERIORES/);
  assert.match(text, /la durabilidad (mejora|se mantiene|empeora)/);
  const explicit = await callTool("get_long_run_analysis", { activity_id: "long10", compare: false });
  assert.match(explicit.text, /DURABILIDAD/);
  assert.doesNotMatch(explicit.text, /COMPARACIÓN/);
  const none = await callTool("get_long_run_analysis", { min_km: 60, min_minutes: 400 });
  assert.match(none.text, /No hay tiradas/);
});

test("get_consistency_report: adherencia, zonas y volumen semanal", async () => {
  const { text } = await callTool("get_consistency_report", { weeks: 4 });
  assert.match(text, /CONSISTENCIA — 4 semanas/);
  assert.match(text, /ADHERENCIA/);
  assert.match(text, /calidad: \d+\/\d+ hechas/);
  assert.match(text, /descanso: \d+\/\d+ días/);
  assert.match(text, /DISTRIBUCIÓN DE INTENSIDAD/);
  assert.match(text, /Baja \(Z1-Z2\) \d+% · intermedia\/gris \(Z3\) \d+%/);
  assert.match(text, /VOLUMEN Y CARGA POR SEMANA/);
  assert.match(text, /"adherence"/);
  const grey = await callTool("get_consistency_report", { weeks: 4, grey_zone_pct: 1 });
  assert.match(grey.text, /Zona gris por encima del umbral/);
});

test("get_race_prediction: rango, escenarios y señales", async () => {
  const { text } = await callTool("get_race_prediction", { distance_km: 10, target_pace: "5:00", date: day(49) });
  assert.match(text, /PREDICCIÓN 10 km/);
  assert.match(text, /Rango estimado:/);
  assert.match(text, /conservador:/);
  assert.match(text, /objetivo:/);
  assert.match(text, /optimista:/);
  assert.match(text, /confianza (alta|media|baja)/);
  assert.match(text, /SEÑALES USADAS/);
  assert.match(text, /Riegel desde/);
  assert.match(text, /Critical Speed/);
  assert.match(text, /"central_secs":\d+/);
  // Sin ritmo objetivo: señal parcial, lo dice y baja la confianza
  const partial = await callTool("get_race_prediction", { distance_km: 42.2 });
  assert.match(partial.text, /PREDICCIÓN 42\.2 km/);
  assert.match(partial.text, /SEÑALES QUE FALTAN/);
  assert.match(partial.text, /ritmo objetivo/);
  assert.match(partial.text, /durabilidad|volumen reciente/);
});

test("get_strength_review: adherencia, interferencia y taper de fuerza", async () => {
  const { text } = await callTool("get_strength_review", { weeks: 4, goal_date: day(10) });
  assert.match(text, /FUERZA — 4 semanas/);
  assert.match(text, /Planificadas: 3 · hechas: 2 \(67%\)/);
  assert.match(text, /pierna: 2/);
  assert.match(text, /tren superior: 1/);
  assert.match(text, /INTERFERENCIA/);
  assert.match(text, /víspera de «Series 6x3min»/);
  assert.match(text, /objetivo en 10 días: reducir volumen\/carga de fuerza/);
  assert.match(text, /"adherence_pct":67/);
});

test("get_fueling_plan: rangos por duración y calor, y falta de duración", async () => {
  const { text } = await callTool("get_fueling_plan", { duration_mins: 180, temperature_c: 28, weight_kg: 70 });
  assert.match(text, /Carbohidratos: 60-90 g\/h · total 180-270 g/);
  assert.match(text, /Líquidos: 700-1000 ml\/h/);
  assert.match(text, /Sodio: 500-1000 mg\/h/);
  assert.match(text, /SUPUESTOS Y LÍMITES/);
  assert.match(text, /sin registros log_fueling/);
  const byDistance = await callTool("get_fueling_plan", { distance_km: 20, pace: "5:00" });
  assert.match(byDistance.text, /1h 40min/);
  const missing = await callTool("get_fueling_plan", {});
  assert.match(missing.text, /Falta la duración/);
});

test("log_fueling: append sin duplicar y get_fueling_plan lee el histórico", async () => {
  const r1 = await callTool("log_fueling", {
    date: day(-3), activity_id: "long3", carbs_g: 120, fluids_ml: 1500, sodium_mg: 900, gi_issues: 2, note: "bien",
  });
  assert.match(r1.text, /Nutrición registrada/);
  const w = mock.state.wellness.find(x => x.id === day(-3));
  assert.match(w.comments, /\[fuel\] carbs_g=120 fluids_ml=1500 sodium_mg=900 gi=2 activity=long3 note="bien"/);
  const dup = await callTool("log_fueling", {
    date: day(-3), activity_id: "long3", carbs_g: 120, fluids_ml: 1500, sodium_mg: 900, gi_issues: 2, note: "bien",
  });
  assert.match(dup.text, /ya existía|no se duplica/);
  assert.equal(w.comments.split("[fuel]").length - 1, 1);
  const plan = await callTool("get_fueling_plan", { duration_mins: 180, temperature_c: 20 });
  assert.match(plan.text, /histórico: 1 registro\(s\)/);
  assert.match(plan.text, /molestias GI medias 2\.0\/10/);
  const bad = await callTool("log_fueling", { carbs_g: 50, gi_issues: 11 });
  assert.ok(bad.error || bad.isError || /Invalid|too_big/.test(bad.text));
});

test("get_taper_check: descarga, intensidad y TSB proyectado", async () => {
  const { text } = await callTool("get_taper_check", { race_date: day(21), weeks: 3 });
  assert.match(text, /TAPER — carrera el/);
  assert.match(text, /semana pico reciente/);
  assert.match(text, /última semana/);
  assert.match(text, /reducción km/);
  assert.match(text, /Mañana de la carrera \(proyectado con el plan\): CTL .* · TSB/);
  assert.match(text, /"tsb_race_morning":/);
  const missing = await callTool("get_taper_check", {});
  assert.match(missing.text, /Falta la fecha de la carrera/);
  // Sin plan en el periodo: lo dice en vez de inventarlo
  const noPlan = await callTool("get_taper_check", { race_date: day(90), weeks: 2 });
  assert.match(noPlan.text, /no hay sesiones planificadas|Plan insuficiente/);
});

test("get_race_day_plan: parciales, calor, avituallamiento y plan B; solo lectura por defecto", async () => {
  const before = mock.state.events.length;
  const { text } = await callTool("get_race_day_plan", {
    distance_km: 21.1, target_time: "1:45:00", temperature_c: 28, humidity_pct: 70,
    elevation_profile: [{ distance_km: 10.55, grade_pct: 1 }, { distance_km: 10.55, grade_pct: -1 }],
    carbs_per_hour: 60,
  });
  assert.match(text, /PLAN DE CARRERA — 21\.1 km/);
  assert.match(text, /con calor .* ajuste orientativo/);
  assert.match(text, /tramo km \| ritmo \| parcial \| acumulado/);
  assert.match(text, /0\.0-5\.0/);
  assert.match(text, /AVITUALLAMIENTO/);
  assert.match(text, /Tomas de ~25 g cada ~25 min/);
  assert.match(text, /PLAN B/);
  assert.equal(mock.state.events.length, before, "sin create_event no debe escribir");
  const missing = await callTool("get_race_day_plan", { distance_km: 10 });
  assert.match(missing.text, /Falta el objetivo/);
});

test("get_race_day_plan con create_event crea el evento con el plan", async () => {
  const { text } = await callTool("get_race_day_plan", {
    distance_km: 10, target_pace: "5:00", race_date: day(30), create_event: true,
    race_name: "Carrera de ejemplo creada",
  });
  assert.match(text, /Evento de carrera creado/);
  const ev = mock.state.events.find(e => e.name === "Carrera de ejemplo creada");
  assert.ok(ev);
  assert.equal(ev.category, "RACE_A");
  assert.match(ev.description, /PLAN DE CARRERA/);
  const noDate = await callTool("get_race_day_plan", { distance_km: 10, target_pace: "5:00", create_event: true });
  assert.match(noDate.text, /hace falta race_date/);
});

test("get_garmin_health sin clave explica cómo activarlo", async () => {
  const { text } = await callTool("get_garmin_health", { days: 3 });
  assert.ok(text.includes("GARMIN_API_KEY"));
});
test("panel: /app sirve la página y /api/dashboard exige token y devuelve datos", async () => {
  const page = await fetch(`${base}/app`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Panel de entrenamiento/);
  const noAuth = await fetch(`${base}/api/dashboard`);
  assert.equal(noAuth.status, 401);
  const r = await fetch(`${base}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.ok(d.readiness.level);
  assert.ok(Array.isArray(d.wellness) && d.wellness.length > 0);
  // v7.75: HRV y sueño a 30 días de calendario, terminando hoy, sin
  // tocar la serie wellness que alimenta la gráfica de carga.
  assert.equal(d.wellness30.length, 30);
  assert.equal(d.wellness30[29].date, d.date);
  assert.equal(d.wellness30[0].date, day(-29));
  assert.ok(d.wellness30.every((x, i) => i === 0 || x.date > d.wellness30[i - 1].date),
    "wellness30 en orden y sin duplicados");
  assert.ok(d.wellness.length <= 28, "wellness sigue en su ventana de siempre");
  assert.ok(Array.isArray(d.activities) && d.activities.length > 0);
  assert.ok(Array.isArray(d.weekly) && d.weekly.length === 8);
  assert.ok(d.events.every(e => "description" in e && "moving_time" in e));
});

test("detalle y calendario: actividad completa y año", async () => {
  const noAuth = await fetch(`${base}/api/calendar`);
  assert.equal(noAuth.status, 401);
  const cal = await (await fetch(`${base}/api/calendar?year=${new Date().getFullYear()}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(cal.activities.length > 0);
  const id = cal.activities[0].id;
  const d = await (await fetch(`${base}/api/activity/${id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(d.fields.name);
  assert.ok(d.streams.points.length > 10);
  assert.ok(d.streams.points.some(p => p.hr && p.pace));
});

test("formulario post-entreno: guarda review, molestia y nutrición", async () => {
  const cal = await (await fetch(`${base}/api/calendar?year=${new Date().getFullYear()}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const id = cal.activities[0].id;
  const noAuth = await fetch(`${base}/api/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ activity_id: id, rpe: 7 }) });
  assert.equal(noAuth.status, 401);
  const r = await fetch(`${base}/api/review`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ activity_id: id, rpe: 7, feel: 2, series: "Como estaba previsto", pain_zone: "rodilla", pain_intensity: 2, carbs_g: 80, gi_issues: 1 }) });
  assert.equal(r.status, 200);
  const d = await (await fetch(`${base}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(d.reviewed_ids.includes(String(id)));
  assert.ok(d.pain.some(p => p.zone === "rodilla" && p.intensity === 2));
});

test("perfil editable: se guarda, se lee por API y por la herramienta MCP", async () => {
  const noAuth = await fetch(`${base}/api/profile`);
  assert.equal(noAuth.status, 401);
  const r = await fetch(`${base}/api/profile`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ profile: { objetivo_principal: "Mejorar 10K", peso_kg: "70",
      fc_max: "190", lthr: "170", cs: "4:10/km", notas: "Dormir 7h30" } }) });
  assert.equal(r.status, 200);
  const d = await (await fetch(`${base}/api/profile`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(d.profile.objetivos_temporada.includes("Mejorar 10K"), "objetivo_principal migra a objetivos");
  assert.equal(d.profile.objetivo_principal, undefined);
  assert.equal(d.profile.peso_kg, "70");
  // get_app_profile devuelve el perfil completo con etiquetas, marca lo vacío
  // y declara que manda sobre instrucciones/memoria si hay contradicción.
  const tool = await callTool("get_app_profile");
  assert.match(tool.text, /fuente de verdad/);
  assert.match(tool.text, /Objetivos y carreras \(con fechas\): Mejorar 10K/);
  assert.match(tool.text, /Peso \(kg\) y rango habitual: 70/);
  assert.match(tool.text, /FC máxima \(ppm\): 190/);
  assert.match(tool.text, /LTHR \(ppm\): 170/);
  assert.match(tool.text, /Velocidad crítica \(ritmo\): 4:10\/km/);
  assert.doesNotMatch(tool.text, /Lesiones, historial y molestias a vigilar/,
    "sin campo de lesiones en el perfil: vive en el registro de molestias");
  assert.match(tool.text, /Protocolos y prevención: \(sin rellenar\)/);
});

test("insights: predicciones 5K/10K/media/maratón y marcas", async () => {
  const noAuth = await fetch(`${base}/api/insights`);
  assert.equal(noAuth.status, 401);
  const d = await (await fetch(`${base}/api/insights`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(d.predictions.length, 4);
  assert.ok(d.predictions.every(p => p.secs > 0 && p.low < p.secs && p.high > p.secs));
  assert.ok(d.predictions[3].secs > d.predictions[2].secs);
  assert.ok(d.best_efforts.length > 0);
  // Cada marca lleva la actividad donde se consiguió, para abrir su detalle.
  for (const b of d.best_efforts) {
    assert.ok(b.activity_id, `marca de ${b.distance_m} m sin actividad de origen`);
    assert.ok(b.activity_name, `marca de ${b.distance_m} m sin nombre de actividad`);
    assert.ok(b.date);
  }
});

test("zonas de FC por actividad; el perfil ya no viene de intervals", async () => {
  const cal = await (await fetch(`${base}/api/calendar?year=${new Date().getFullYear()}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const d = await (await fetch(`${base}/api/activity/${cal.activities[0].id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(Array.isArray(d.zones) && d.zones.some(z => z.secs > 0));
  const dash = await (await fetch(`${base}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  // v7.48: los datos del atleta son inputs de la app; el dashboard ya no
  // devuelve umbrales/zonas leídos de Intervals para el perfil.
  assert.equal(dash.profile, undefined);
});

test("PWA instalable", async () => {
  const m = await (await fetch(`${base}/manifest.json`)).json();
  assert.equal(m.display, "standalone");
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(sw.includes("addEventListener"));
});
test("Garmin: Body Battery al despertar distinto del actual y sueño 7h59m -> 8h00", async () => {
  const todayStr = day(0);
  const wakeTs = Date.now() - 6 * 3600e3; // relativo: a primera hora, una hora fija UTC aun seria futuro
  const garminMock = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.includes("personal-api-key/token")) return res.end(JSON.stringify({ access_token: "tok-test" }));
    if (req.url.includes("dailySleepSummariesByDate")) return res.end(JSON.stringify([
      { dailySleepDTO: { calendarDate: todayStr, sleepTimeSeconds: 7 * 3600 + 59 * 60 + 40,
        sleepEndTimestampGMT: wakeTs, sleepScores: { overall: { value: 80 } } } }]));
    if (req.url.includes("bodyBattery/reports/daily")) return res.end(JSON.stringify([
      { date: todayStr, charged: 60, drained: 20, bodyBatteryValuesArray: [
        [wakeTs - 3600e3, 38], [wakeTs + 5 * 60e3, 42], [wakeTs + 5 * 3600e3, 90]] }]));
    return res.end(JSON.stringify([]));
  });
  await new Promise(r => garminMock.listen(0, "127.0.0.1", r));
  const port = await freePort();
  const child2 = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), INTERVALS_API_KEY: "test-api-key-not-real",
      INTERVALS_ATHLETE_ID: "athlete-test", INTERVALS_BASE_URL: mock.url, INTERVALS_TIMEOUT_MS: "400",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC", TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      GARMIN_API_KEY: "garmin-test-key", GARMIN_API_BASE: `http://127.0.0.1:${garminMock.address().port}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    const base2 = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${base2}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    const d = await (await fetch(`${base2}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(d.garmin.body_battery_wake_pct, 42, "al despertar = primera muestra tras fin del sueño");
    assert.equal(d.garmin.body_battery_pct, 90, "actual = última muestra");
    assert.equal(d.updated.garmin_status, "ok", "Garmin respondió en esta carga");
    assert.ok(Math.abs(Date.now() - Date.parse(d.updated.garmin_at)) < 60000,
      "garmin_at es la hora de la última lectura correcta de Garmin");
    assert.ok(Math.abs(Date.now() - Date.parse(d.updated.intervals_at)) < 60000,
      "intervals_at es la hora de la última lectura correcta de Intervals");
    assert.ok(d.readiness.reasons.some(r => r.includes("Body Battery al despertar 42%")),
      "el semáforo usa el valor al despertar, no el actual");
    // get_garmin_health: sueño 7h59m40s debe formatearse 8h00, nunca 7h60
    let sid = null, rid = 0;
    const rpc2 = async (method, params = {}) => {
      const res = await fetch(`${base2}/mcp/${TOKEN}`, { method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) });
      sid = res.headers.get("mcp-session-id") || sid;
      const text = await res.text();
      const line = text.split("\n").find(l => l.startsWith("data:"));
      return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
    };
    await rpc2("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "garmin-test", version: "1.0.0" } });
    await fetch(`${base2}/mcp/${TOKEN}`, { method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    const g = await rpc2("tools/call", { name: "get_garmin_health", arguments: { days: 1 } });
    const gtext = g.result.content.map(c => c.text || "").join("\n");
    assert.ok(gtext.includes('"sueno":"8h00"'), `sueño mal formateado: ${gtext.slice(0, 300)}`);
    assert.ok(gtext.includes('"despertado_pct":42') && gtext.includes('"actual_pct":90'));
  } finally { child2.kill(); garminMock.close(); }
});

test("v7.80.1: Body Battery 0 placeholder tras dormir no se muestra; sin muestra válida, sin dato", async () => {
  const todayStr = day(0);
  const wakeTs = Date.now() - 30 * 60e3;
  let serie = [[wakeTs - 7 * 3600e3, 0], [wakeTs - 3600e3, 70],
    [wakeTs + 5 * 60e3, 82], [wakeTs + 24 * 60e3, 0], [Date.now() + 3600e3, 55]];
  const garminMock = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.includes("personal-api-key/token")) return res.end(JSON.stringify({ access_token: "tok" }));
    if (req.url.includes("dailySleepSummariesByDate")) return res.end(JSON.stringify([
      { dailySleepDTO: { calendarDate: todayStr, sleepTimeSeconds: 8 * 3600 + 46 * 60,
        sleepEndTimestampGMT: wakeTs, sleepScores: { overall: { value: 88 } } } }]));
    if (req.url.includes("bodyBattery/reports/daily")) return res.end(JSON.stringify([
      { date: todayStr, charged: 60, drained: 5, bodyBatteryValuesArray: serie }]));
    return res.end(JSON.stringify([]));
  });
  await new Promise(r => garminMock.listen(0, "127.0.0.1", r));
  const spawnChild = async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ["server.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(port), INTERVALS_API_KEY: "test-api-key-not-real",
        INTERVALS_ATHLETE_ID: "athlete-test", INTERVALS_BASE_URL: mock.url, INTERVALS_TIMEOUT_MS: "400",
        MCP_AUTH_TOKEN: TOKEN, GARMIN_API_KEY: "garmin-test-key",
        GARMIN_API_BASE: `http://127.0.0.1:${garminMock.address().port}` },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const baseX = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    return { child, baseX };
  };
  const briefingText = async (baseX) => {
    let sid = null, rid = 0;
    const rpc = async (method, params = {}) => {
      const res = await fetch(`${baseX}/mcp/${TOKEN}`, { method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) });
      sid = res.headers.get("mcp-session-id") || sid;
      const text = await res.text();
      const line = text.split("\n").find(l => l.startsWith("data:"));
      return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
    };
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "bb-test", version: "1.0.0" } });
    await fetch(`${baseX}/mcp/${TOKEN}`, { method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    const g = await rpc("tools/call", { name: "get_daily_briefing", arguments: {} });
    return g.result.content.map(c => c.text || "").join("\n");
  };
  try {
    // Sueño 8h46 ya sincronizado, última muestra un 0 placeholder y una
    // futura: «ahora» es la última válida (82), al despertar también 82.
    let { child, baseX } = await spawnChild();
    try {
      const d = await (await fetch(`${baseX}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      assert.equal(d.garmin.body_battery_pct, 82, "el 0 placeholder no pisa la última muestra válida");
      assert.equal(d.garmin.body_battery_wake_pct, 82, "al despertar, primera muestra válida tras el sueño");
      assert.ok(d.garmin.body_battery_at, "hora de la muestra expuesta");
      const bt = await briefingText(baseX);
      assert.ok(bt.includes("Body Battery ahora: 82%"), `chat y app, misma cifra: ${bt.slice(0, 400)}`);
      assert.ok(!bt.includes("Body Battery ahora: 0%"), "el chat nunca dice 0%");
    } finally { child.kill(); }
    // Sin ninguna muestra válida: null en la app (chip «— sin dato aún») y
    // «sin dato aún» en el chat, nunca 0%.
    serie = [[wakeTs - 7 * 3600e3, 0], [wakeTs + 24 * 60e3, 0]];
    ({ child, baseX } = await spawnChild());
    try {
      const d = await (await fetch(`${baseX}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
      assert.equal(d.garmin.body_battery_pct, null, "sin muestra válida no hay 0%: hay null");
      assert.equal(d.garmin.body_battery_wake_pct, null);
      const bt = await briefingText(baseX);
      assert.ok(bt.includes("Body Battery ahora: sin dato aún"), `sin dato honesto en el chat: ${bt.slice(0, 400)}`);
      const page = await (await fetch(`${baseX}/app`)).text();
      assert.ok(page.includes("sin dato aún") && page.includes("body_battery_pct>0"),
        "el cliente muestra «— sin dato aún» y descarta un 0 cacheado");
    } finally { child.kill(); }
  } finally { garminMock.close(); }
});

test("v7.32/v7.50: predicciones en Hoy, sin molestias, natación en min/100m y formulario por deporte", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(page.indexOf('id="view-hoy"') < page.indexOf('id="preds"')
    && page.indexOf('id="preds"') < page.indexOf('id="view-graficas"'), "predicciones dentro de Hoy (v7.50)");
  assert.ok(page.includes('data-home-id="predicciones"'), "predicciones configurables con el ⚙ de Hoy");
  assert.ok(!page.includes("Molestias registradas"), "sección de molestias retirada de la vista");
  assert.ok(page.includes("Mona Sans"), "tipografía Mona Sans");
  const d = await (await fetch(`${base}/api/dashboard`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const swim = d.activities.find(a => a.type === "Swim");
  assert.ok(swim, "actividad de natación en el dashboard");
  assert.equal(swim.pace, "1:52 min/100m", "ritmo de natación por 100 m, nunca por km");
  const det = await (await fetch(`${base}/api/activity/${swim.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const paces = det.streams.points.map(p => p.pace).filter(v => v != null);
  assert.ok(paces.length && paces.every(v => v > 90 && v < 140), `stream de ritmo en seg/100m: ${paces[0]}`);
  // Tirada larga: geles x gramos + sal + nutrición -> [fuel] con total calculado
  const long = d.activities.find(a => a.type === "Run" && a.moving_time >= 5400);
  assert.ok(long, "tirada larga en el mock");
  const r = await fetch(`${base}/api/review`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ activity_id: long.id, sport: "running", rpe: 7, feel: 3,
      series: "Como estaba previsto", gels_count: 4, gel_carbs_g: 40, salt_tablets: 3,
      nutrition: "Bien", fluids_ml: 900, gi_issues: 1 }) });
  assert.equal(r.status, 200);
  // Fuerza: respuestas propias sin nutrición
  const gym = d.activities.find(a => a.type === "WeightTraining");
  const r2 = await fetch(`${base}/api/review`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ activity_id: gym.id, sport: "fuerza", rpe: 6, feel: 3,
      answers: { groups: "Pierna", muscle_feel: "Buena", soreness: "Ligeras" } }) });
  assert.equal(r2.status, 200);
  // La nutrición guardada la lee get_fueling_plan (historial) y el diario queda en la actividad
  const plan = await callTool("get_fueling_plan", { duration_mins: 120, intensity: "moderate" });
  assert.match(plan.text, /160|geles|tolerad/i);
  const detLong = await (await fetch(`${base}/api/activity/${long.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.match(String(detLong.fields.description || ""), /geles: 4 x 40 g HC \(160 g HC total\)/);
  assert.match(String(detLong.fields.description || ""), /pastillas de sal: 3/);
  assert.match(String(detLong.fields.description || ""), /nutrición en carrera: Bien/);
  const detGym = await (await fetch(`${base}/api/activity/${gym.id}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.match(String(detGym.fields.description || ""), /grupos: Pierna/);
});

test("v7.41: tirada larga con deriva calculada y nutrición registrada; sin datos, sin inventar", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  // long3 (hace 3 días): 3600s fácil + 1800s a ritmo objetivo + 600s fácil.
  // Eficiencia 1ª mitad 2,941/132; 2ª mitad ~3,176/147 → deriva ≈ 3,0 %.
  // Su nutrición quedó registrada en el test v7.32 (4 geles × 40 g, 3 de sal).
  const det = await (await fetch(`${base}/api/activity/long3`, auth)).json();
  assert.ok(det.long_run, "detalle de tirada larga con bloque long_run");
  assert.ok(Math.abs(det.long_run.decoupling.pct - 3.0) < 0.6,
    `deriva sintética ≈3%: ${det.long_run.decoupling.pct}`);
  assert.equal(det.long_run.decoupling.first_hr, 132);
  assert.ok(det.long_run.decoupling.second_hr > det.long_run.decoupling.first_hr);
  const f = det.long_run.fueling;
  assert.equal(f.gels, 4); assert.equal(f.gel_carbs_g, 40);
  assert.equal(f.carbs_g, 160); assert.equal(f.salt_tablets, 3);
  assert.equal(f.fluids_ml, 900); assert.equal(f.gi_issues, 1);
  // Tirada larga sin registro de nutrición: fueling null, deriva presente.
  const det10 = await (await fetch(`${base}/api/activity/long10`, auth)).json();
  assert.ok(det10.long_run.decoupling.pct != null);
  assert.equal(det10.long_run.fueling, null);
  // Sin FC no se inventa deriva: actividad larga sintética sin pulsómetro.
  mock.state.activities.push({
    id: "long-nohr", name: "Tirada sin FC", type: "Run", trainer: false,
    start_date_local: `${day(-30)}T18:00:00`, distance: 18000,
    moving_time: 6000, elapsed_time: 6000, average_speed: 3,
    _segments: [{ secs: 6000, speed: 3, hr: 0, type: "WORK" }],
  });
  const detNo = await (await fetch(`${base}/api/activity/long-nohr`, auth)).json();
  assert.equal(detNo.long_run.decoupling, null);
  assert.match(detNo.long_run.decoupling_reason, /frecuencia cardiaca/i);
  assert.equal(detNo.long_run.fueling, null);
  // Una sesión corta no lleva bloque de tirada larga.
  const detEasy = await (await fetch(`${base}/api/activity/easy5`, auth)).json();
  assert.equal(detEasy.long_run, null);
  // Engranaje en la cabecera y ayuda de deriva en la página.
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(page.indexOf('id="cfgBtn"') < page.indexOf('id="view-graficas"'),
    "el ⚙ va en la cabecera, no en una fila sobre las gráficas");
  assert.ok(page.includes("'deriva':[") && page.includes("longRunHtml"));
});

test("v7.43: desnivel total en altitud, de intervals o del stream sin ruido", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  // Sin campos de desnivel: se calcula del stream. Sube 500→620 (+120),
  // baja 620→502 (−118) y luego oscila ±0,7 m (ruido, no debe sumar).
  mock.state.activities.push({
    id: "hill-stream", name: "Rodaje con cuestas", type: "Run", trainer: false,
    start_date_local: `${day(-29)}T18:00:00`, distance: 9000,
    moving_time: 1800, elapsed_time: 1800, average_speed: 5,
    _segments: [
      { secs: 600, speed: 5, hr: 150, type: "WORK", altFrom: 500, altTo: 620 },
      { secs: 600, speed: 5, hr: 140, type: "WORK", altFrom: 620, altTo: 502 },
      { secs: 600, speed: 5, hr: 135, type: "WORK", altFrom: 502, altTo: 502, altNoise: 0.7 },
    ],
  });
  const det = await (await fetch(`${base}/api/activity/hill-stream`, auth)).json();
  assert.equal(det.elevation.source, "stream");
  assert.ok(Math.abs(det.elevation.gain_m - 120) <= 2, `desnivel + ≈120: ${det.elevation.gain_m}`);
  assert.ok(Math.abs(det.elevation.loss_m - 118) <= 2, `desnivel − ≈118: ${det.elevation.loss_m}`);
  // Con campos de intervals, mandan ellos aunque el stream sea plano.
  mock.state.activities.push({
    id: "hill-field", name: "Rodaje con desnivel de intervals", type: "Run", trainer: false,
    start_date_local: `${day(-28)}T18:00:00`, distance: 9000,
    moving_time: 1800, elapsed_time: 1800, average_speed: 5,
    total_elevation_gain: 200, total_elevation_loss: 190,
    _segments: [{ secs: 1800, speed: 5, hr: 140, type: "WORK" }],
  });
  const detF = await (await fetch(`${base}/api/activity/hill-field`, auth)).json();
  assert.deepEqual(detF.elevation, { gain_m: 200, loss_m: 190, source: "intervals" });
  // La página resume desnivel +/− y ya no máxima/mínima en altitud.
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(page.includes("['Desnivel +','custom'") && page.includes("['Desnivel −','custom'"));
  assert.ok(!page.includes("[['Máxima','max'],['Mínima','min']]"));
});

// ── Chat de entrenador v7.33.0 (mock de Anthropic, sin claves reales) ────────
test("chat sin clave: estado elegante y mensaje rechazado sin romper la app", async () => {
  const st = await (await fetch(`${base}/api/chat/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(st.configured, false);
  assert.equal(st.spend.paused, false);
  assert.ok(!("cap_usd" in st.spend), "sin tope mensual en spendView");
  const r = await fetch(`${base}/api/chat/message`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ message: "Hola" }) });
  assert.equal(r.status, 503);
  const denied = await fetch(`${base}/api/chat/state`);
  assert.equal(denied.status, 401);
});

test("chat completo: contexto, herramienta MCP, gasto y resumen, sin tope mensual", async () => {
  // Mock de la API de Anthropic: registra peticiones y responde según el caso
  const anthropicRequests = [];
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    anthropicRequests.push(json);
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
    const systemText = JSON.stringify(json.system || "");
    if (systemText.includes("Resume conversaciones")) {
      return send({ content: [{ type: "text", text: "Resumen vivo de ejemplo: objetivo genérico y semana suave." }],
        stop_reason: "end_turn", usage });
    }
    const last = json.messages[json.messages.length - 1];
    const hasToolResult = Array.isArray(last?.content) && last.content.some(b => b.type === "tool_result");
    if (!hasToolResult && JSON.stringify(last).includes("informe")) {
      return send({ content: [{ type: "tool_use", id: "tu_1", name: "get_daily_briefing", input: {} }],
        stop_reason: "tool_use", usage });
    }
    return send({ content: [{ type: "text", text: hasToolResult
      ? "Informe leído con la herramienta. Hoy toca suave."
      : "Respuesta de ejemplo del entrenador." }],
      stop_reason: "end_turn", usage });
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const mock2 = await startMock(createState());
  const port = await freePort();
  const base2 = `http://127.0.0.1:${port}`;
  const child2 = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-api-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mock2.url, INTERVALS_TIMEOUT_MS: "400",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC", GARMIN_API_KEY: "",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}`,
      CHAT_MONTHLY_CAP_USD: "0.05", CHAT_SUMMARY_AFTER_MESSAGES: "6",
      CHAT_WINDOW_MESSAGES: "4" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child2.stderr.on("data", d => process.stderr.write(`[chat-server] ${d}`));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${base2}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // Perfil de la app guardado: el chat debe leerlo automáticamente y
    // tratarlo como fuente de verdad frente a los archivos de contexto.
    const prof = await fetch(`${base2}/api/profile`, { method: "POST", headers: auth,
      body: JSON.stringify({ profile: { objetivo_principal: "Objetivo de ejemplo",
        peso_kg: "70", fc_max: "190", lthr: "170", cs: "4:10/km",
        lesiones: "Molestia genérica de ejemplo" } }) });
    assert.equal(prof.status, 200);
    // Subida de archivo de contexto (genérico, con un peso contradictorio a
    // propósito) y lectura para editar
    const up = await fetch(`${base2}/api/chat/context`, { method: "POST", headers: auth,
      body: JSON.stringify({ name: "instrucciones-ejemplo.md",
        content: "# Entrenador de ejemplo\nRegla genérica: rodajes por frecuencia cardiaca.\nPeso antiguo en instrucciones: 80 kg." }) });
    assert.equal(up.status, 200);
    const st1 = await (await fetch(`${base2}/api/chat/state`, { headers: auth })).json();
    assert.equal(st1.configured, true);
    assert.equal(st1.context_files.length, 1);
    const fileId = st1.context_files[0].id;
    const got = await (await fetch(`${base2}/api/chat/context/${fileId}`, { headers: auth })).json();
    assert.match(got.file.content, /Regla genérica/);

    // Mensaje que dispara una herramienta MCP real contra el mock de intervals
    const r1 = await fetch(`${base2}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Dame el informe de hoy" }) });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.match(d1.reply, /Informe leído/);
    assert.deepEqual(d1.tools_used, ["get_daily_briefing"]);
    // Gasto: 2 llamadas x (1000 in + 200 out + 5000 caché leída) en Sonnet 5.5
    // = 2 x (0.002 + 0.002 + 0.0005) = 0.009 USD
    assert.ok(Math.abs(d1.spend.usd - 0.009) < 0.0005, `gasto inesperado: ${d1.spend.usd}`);
    assert.equal(d1.spend.paused, false);
    // La petición llevaba las 38 herramientas + web_search, contexto y caché
    const first = anthropicRequests[0];
    assert.equal(first.tools.length, 39);
    assert.ok(first.tools.some(t => t.name === "web_search" && t.type.startsWith("web_search_")));
    assert.ok(first.tools.some(t => t.name === "create_events" && t.input_schema.properties.events));
    assert.match(JSON.stringify(first.system), /Regla genérica/);
    assert.ok(JSON.stringify(first.system).includes("update_app_profile"), "el prompt manda editar el perfil con la herramienta");
    assert.ok(JSON.stringify(first.system).includes("cache_control"));
    // El sistema lleva el perfil de la app y la regla de fuente de verdad:
    // el peso del perfil (70) manda sobre el de las instrucciones (80).
    const systemText = JSON.stringify(first.system);
    assert.match(systemText, /Perfil del atleta \(app, fuente de verdad\)/);
    assert.match(systemText, /Peso \(kg\) y rango habitual: 70/);
    assert.match(systemText, /FC máxima \(ppm\): 190/);
    assert.doesNotMatch(systemText, /Molestia genérica de ejemplo/,
      "el campo lesiones antiguo no entra en el contexto del entrenador");
    assert.match(systemText, /nunca del perfil: el perfil no tiene campo de lesiones/);
    assert.match(systemText, /manda el perfil de la app/);
    // El resultado de la herramienta llegó de vuelta al modelo
    assert.match(JSON.stringify(anthropicRequests[1].messages), /SEMÁFORO/);

    // Historial legible y ventana reciente acotada + resumen al crecer
    let convId = d1.conversation_id;
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${base2}/api/chat/message`, { method: "POST", headers: auth,
        body: JSON.stringify({ conversation_id: convId, message: `Mensaje de ejemplo ${i}` }) });
      assert.equal(r.status, 200);
      convId = (await r.json()).conversation_id;
    }
    const conv = await (await fetch(`${base2}/api/chat/conversations/${convId}`, { headers: auth })).json();
    assert.equal(conv.conversation.messages.length, 8);
    const st2 = await (await fetch(`${base2}/api/chat/state`, { headers: auth })).json();
    assert.ok(st2.summary_chars > 0, "debe generarse el resumen vivo");
    // Ninguna petición envió más mensajes que la ventana configurada (+tool_result)
    for (const q of anthropicRequests)
      if (!JSON.stringify(q.system).includes("Resume conversaciones"))
        assert.ok(q.messages.length <= 5, `ventana excedida: ${q.messages.length}`);

    // Sin tope mensual (v7.83.1): aunque el gasto del mes supere el
    // antiguo CHAT_MONTHLY_CAP_USD=0,05 y no haya saldo ajustado, el
    // chat sigue respondiendo y no se pausa por gasto.
    let lastSpend = null;
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${base2}/api/chat/message`, { method: "POST", headers: auth,
        body: JSON.stringify({ conversation_id: convId, message: "Otro mensaje de ejemplo" }) });
      assert.equal(r.status, 200, "sin tope mensual no hay pausa por gasto");
      lastSpend = (await r.json()).spend;
    }
    assert.ok(lastSpend.usd > 0.05,
      `gasto del mes por encima del antiguo tope: ${lastSpend.usd}`);
    assert.equal(lastSpend.paused, false);
    assert.equal(lastSpend.paused_reason, null);
    assert.equal(lastSpend.balance_usd, null);
    assert.ok(!("cap_usd" in lastSpend), "sin campos de tope en spendView");

    // Borrado de contexto y conversación
    const delCtx = await fetch(`${base2}/api/chat/context/${fileId}`, { method: "DELETE", headers: auth });
    assert.equal(delCtx.status, 200);
    const delConv = await fetch(`${base2}/api/chat/conversations/${convId}`, { method: "DELETE", headers: auth });
    assert.equal(delConv.status, 200);
    const st3 = await (await fetch(`${base2}/api/chat/state`, { headers: auth })).json();
    assert.equal(st3.context_files.length, 0);
    assert.equal(st3.conversations.length, 0);
  } finally {
    child2.kill(); await mock2.close();
    await new Promise(r => anthropic.close(r));
  }
});

// ── Chat con fotos v7.34.0 (mock de Anthropic, sin claves reales) ────────────
test("chat con foto: bloque image, miniatura en historial y límites de adjunto", async () => {
  const anthropicRequests = [];
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    anthropicRequests.push(JSON.parse(body || "{}"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ content: [{ type: "text", text: "Foto recibida. Se ve bien." }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1500, output_tokens: 100, cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } } }));
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const mock3 = await startMock(createState());
  const port = await freePort();
  const base3 = `http://127.0.0.1:${port}`;
  const child3 = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-api-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mock3.url, INTERVALS_TIMEOUT_MS: "400",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC", GARMIN_API_KEY: "",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}`,
      CHAT_MONTHLY_CAP_USD: "5" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child3.stderr.on("data", d => process.stderr.write(`[chat-foto] ${d}`));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // PNG 1x1 genérico de ejemplo
  const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const foto = { name: "foto-ejemplo.png", media_type: "image/png", data: png1x1,
    thumb: { media_type: "image/png", data: png1x1 } };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${base3}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // Foto con texto: llega como bloque image + texto, y el gasto se mueve
    const r1 = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Mira esta foto de ejemplo", images: [foto] }) });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.match(d1.reply, /Foto recibida/);
    assert.ok(d1.spend.usd > 0, "la foto debe contar en el gasto");
    const sent = anthropicRequests[0].messages.at(-1);
    assert.equal(sent.role, "user");
    assert.ok(Array.isArray(sent.content));
    const imgBlock = sent.content.find(b => b.type === "image");
    assert.ok(imgBlock, "debe viajar un bloque image");
    assert.equal(imgBlock.source.type, "base64");
    assert.equal(imgBlock.source.media_type, "image/png");
    assert.equal(imgBlock.source.data, png1x1);
    assert.ok(sent.content.some(b => b.type === "text" && /Mira esta foto/.test(b.text)));

    // Solo foto, sin texto: también vale y el título lo refleja
    const r2 = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ images: [foto] }) });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.title, "Foto enviada");

    // Historial: se guarda la miniatura, no hace falta el original
    const conv = await (await fetch(`${base3}/api/chat/conversations/${d1.conversation_id}`,
      { headers: auth })).json();
    const userMsg = conv.conversation.messages.find(m => m.role === "user");
    assert.equal(userMsg.images.length, 1);
    assert.equal(userMsg.images[0].thumb.data, png1x1);
    assert.equal(userMsg.images[0].data, undefined, "el original no se guarda");
    // Lista de conversaciones con vista previa para la subpestaña de historial
    const st = await (await fetch(`${base3}/api/chat/state`, { headers: auth })).json();
    assert.ok(st.conversations.length >= 2);
    assert.ok(st.conversations.every(c => typeof c.preview === "string" && c.updated));

    // Seguimiento: la foto anterior se reenvía en miniatura una vez
    const before = anthropicRequests.length;
    const r3 = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ conversation_id: d1.conversation_id, message: "¿Y eso qué es?" }) });
    assert.equal(r3.status, 200);
    const follow = anthropicRequests[before].messages;
    assert.ok(follow.some(m => Array.isArray(m.content)
      && m.content.some(b => b.type === "image")), "la miniatura anterior debe reenviarse");

    // Límites: tipo no admitido, más de 4 fotos y foto enorme
    const badType = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Hola", images: [{ media_type: "image/tiff", data: png1x1 }] }) });
    assert.equal(badType.status, 400);
    const tooMany = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Hola", images: [foto, foto, foto, foto, foto] }) });
    assert.equal(tooMany.status, 400);
    const huge = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Hola",
        images: [{ media_type: "image/jpeg", data: "A".repeat(4600000) }] }) });
    assert.equal(huge.status, 413);
    const empty = await fetch(`${base3}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "  " }) });
    assert.equal(empty.status, 400);
  } finally {
    child3.kill(); await mock3.close();
    await new Promise(r => anthropic.close(r));
  }
});

test("app: crear/editar/borrar eventos con bloques de running en formato intervals", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Sin token no se puede escribir
  const denied = await fetch(`${base}/api/events`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);

  // Running detallado: calentamiento por FC, series por ritmo con descanso, enfriamiento
  const r = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({
      sport: "run", name: "Series de ejemplo", date: day(4), time: "18:30",
      blocks: [
        { kind: "warmup", unit: "min", value: 15, target: "hrzone", hr_zone: 1 },
        { kind: "series", reps: 6,
          work: { unit: "min", value: 3, target: "pace", pace: "4:00" },
          rest: { unit: "min", value: 2, target: "free" } },
        { kind: "cooldown", unit: "km", value: 2, target: "hrbpm", hr_bpm: 130 },
      ],
      notes: "Nota de ejemplo",
    }) });
  assert.equal(r.status, 200);
  const created = (await r.json()).event;
  assert.ok(created.id);
  const inMock = mock.state.events.find(e => String(e.id) === String(created.id));
  assert.equal(inMock.type, "Run");
  assert.equal(inMock.start_date_local, `${day(4)}T18:30:00`);
  assert.match(inMock.description, /- 15m Z1 HR intensity=warmup/);
  assert.match(inMock.description, /6x\n- 3m 4:00 Pace intensity=active\n- 2m intensity=recovery/);
  assert.match(inMock.description, /- 2km 130bpm intensity=cooldown/);
  assert.match(inMock.description, /Nota de ejemplo/);
  // Duración total estimable: 15 + 6*(3+2) + 2 km sin ritmo no da tiempo -> null
  assert.equal(inMock.moving_time, null);

  // Parseo de vuelta a bloques editables
  const got = await (await fetch(`${base}/api/events/${created.id}`, { headers: auth })).json();
  assert.equal(got.event.parseable, true);
  assert.equal(got.event.blocks.length, 3);
  assert.equal(got.event.blocks[0].kind, "warmup");
  assert.equal(got.event.blocks[1].kind, "series");
  assert.equal(got.event.blocks[1].reps, 6);
  assert.equal(got.event.blocks[1].work.pace, "4:00");
  assert.equal(got.event.blocks[1].rest.value, 2);
  assert.equal(got.event.blocks[2].unit, "km");
  assert.equal(got.event.notes, "Nota de ejemplo");

  // Editar: cambiar repeticiones y hora, se actualiza en intervals (mock)
  const blocks = got.event.blocks;
  blocks[1].reps = 8;
  const upd = await fetch(`${base}/api/events/${created.id}`, { method: "PUT", headers: auth,
    body: JSON.stringify({ sport: "run", name: "Series de ejemplo", date: day(4),
      time: "19:00", blocks, notes: got.event.notes }) });
  assert.equal(upd.status, 200);
  assert.match(inMock.description, /8x/);
  assert.equal(inMock.start_date_local, `${day(4)}T19:00:00`);

  // Evento del entrenador ya existente en el mock: parseable y editable
  const coach = await (await fetch(`${base}/api/events/ev-quality`, { headers: auth })).json();
  assert.equal(coach.event.parseable, true);
  assert.equal(coach.event.blocks[1].work.pace, "3:55");
  assert.equal(coach.event.blocks[1].work.pace_to, "4:01");

  // Básico: pesas con duración y notas
  const gym = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({ sport: "strength", name: "Fuerza de ejemplo", date: day(5),
      time: "19:00", duration_mins: 55, notes: "Tren superior" }) });
  assert.equal(gym.status, 200);
  const gymEv = (await gym.json()).event;
  const gymMock = mock.state.events.find(e => String(e.id) === String(gymEv.id));
  assert.equal(gymMock.type, "WeightTraining");
  assert.equal(gymMock.moving_time, 55 * 60);
  assert.equal(gymMock.description, "Tren superior");

  // Validaciones amables
  const badSport = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({ sport: "esqui", name: "X", date: day(5) }) });
  assert.equal(badSport.status, 400);
  const badPace = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({ sport: "run", name: "X", date: day(5),
      blocks: [{ kind: "run", unit: "min", value: 30, target: "pace", pace: "rapido" }] }) });
  assert.equal(badPace.status, 400);
  assert.match((await badPace.json()).error, /ritmo/i);
  const noBlocks = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({ sport: "run", name: "X", date: day(5), blocks: [] }) });
  assert.equal(noBlocks.status, 400);

  // Formato no parseable: se edita en texto sin romper la estructura
  mock.state.events.push({ id: "ev-raro", name: "Evento raro", type: "Run", category: "WORKOUT",
    start_date_local: `${day(6)}T19:00:00`, moving_time: 3600, distance: null, load: 50,
    description: "Texto libre del entrenador\n- paso sin formato conocido 70% Pace" });
  const raro = await (await fetch(`${base}/api/events/ev-raro`, { headers: auth })).json();
  assert.equal(raro.event.parseable, false);
  const rawUpd = await fetch(`${base}/api/events/ev-raro`, { method: "PUT", headers: auth,
    body: JSON.stringify({ sport: "run", name: "Evento raro", date: day(6), time: "18:00",
      duration_mins: 50, raw_description: raro.event.description }) });
  assert.equal(rawUpd.status, 200);
  const raroMock = mock.state.events.find(e => e.id === "ev-raro");
  assert.equal(raroMock.description, raro.event.description);
  assert.equal(raroMock.moving_time, 50 * 60);

  // Borrar
  const del = await fetch(`${base}/api/events/${created.id}`, { method: "DELETE", headers: auth });
  assert.equal(del.status, 200);
  assert.ok(!mock.state.events.find(e => String(e.id) === String(created.id)));
});

test("app: ida y vuelta formato intervals — series 5→4 y cambio de ritmo", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Evento como los que genera el entrenador: calentamiento por zonas,
  // series con rango de ritmo y recuperación a ritmo, enfriamiento por zonas.
  const desc = [
    "- 2km Z1-Z2 HR intensity=warmup",
    "",
    "5x",
    "- 3m 4:10-4:20 Pace intensity=active",
    "- 2m 5:40-6:00 Pace intensity=recovery",
    "",
    "- 2km Z1-Z2 HR intensity=cooldown",
  ].join("\n");
  mock.state.events.push({ id: "ev-series5", name: "Series de ejemplo", type: "Run",
    category: "WORKOUT", start_date_local: `${day(7)}T19:00:00`,
    moving_time: 3600, distance: 10000, load: 70, description: desc });

  const got = await (await fetch(`${base}/api/events/ev-series5`, { headers: auth })).json();
  assert.equal(got.event.parseable, true, "debe abrirse en el editor por bloques");
  assert.equal(got.event.blocks.length, 3);
  assert.equal(got.event.blocks[0].hr_zone, 1);
  assert.equal(got.event.blocks[0].hr_zone_to, 2);
  assert.equal(got.event.blocks[1].reps, 5);
  assert.equal(got.event.blocks[1].work.pace, "4:10");
  assert.equal(got.event.blocks[1].work.pace_to, "4:20");
  assert.equal(got.event.blocks[1].rest.pace, "5:40");

  // Cambiar 5 → 4 repeticiones y el ritmo de las series; guardar.
  const blocks = got.event.blocks;
  blocks[1].reps = 4;
  blocks[1].work.pace = "4:00";
  blocks[1].work.pace_to = "4:10";
  const upd = await fetch(`${base}/api/events/ev-series5`, { method: "PUT", headers: auth,
    body: JSON.stringify({ sport: "run", name: got.event.name, date: got.event.date,
      time: got.event.time, blocks, notes: got.event.notes }) });
  assert.equal(upd.status, 200);

  // La descripción regenerada es el mismo formato, solo con esos cambios.
  const inMock = mock.state.events.find(e => e.id === "ev-series5");
  assert.equal(inMock.description, [
    "- 2km Z1-Z2 HR intensity=warmup",
    "",
    "4x",
    "- 3m 4:00-4:10 Pace intensity=active",
    "- 2m 5:40-6:00 Pace intensity=recovery",
    "",
    "- 2km Z1-Z2 HR intensity=cooldown",
  ].join("\n"));

  // Y vuelve a parsearse igual (ida y vuelta estable).
  const again = await (await fetch(`${base}/api/events/ev-series5`, { headers: auth })).json();
  assert.equal(again.event.parseable, true);
  assert.equal(again.event.blocks[1].reps, 4);
  assert.equal(again.event.blocks[1].work.pace, "4:00");
});

test("v7.44/v7.45/v7.50: riesgo interpretado, deuda de sueño, objetivos compactos y modo carrera", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Insights: panel de riesgo interpretado y noches para deuda.
  const ins = await (await fetch(`${base}/api/insights`, { headers: auth })).json();
  assert.ok(["green", "amber", "red"].includes(ins.risk_panel.level));
  assert.ok(Array.isArray(ins.risk_panel.reasons));
  assert.ok(ins.risk_panel.metrics.weekly_load >= 0);
  assert.ok("strain_change_pct" in ins.risk_panel.metrics);
  assert.ok("weekly_load_change_pct" in ins.risk_panel.metrics);
  assert.equal(ins.sleep_debt.nights.length, 7);
  assert.equal(ins.aerobic_history, undefined, "eficiencia histórica retirada en v7.45");

  // Cuenta atrás: objetivo del perfil con fecha + carrera del calendario mock.
  const prof = await fetch(`${base}/api/profile`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: { objetivo_principal: `Objetivo de ejemplo ${day(35)}`,
      peso_kg: "70" } }) });
  assert.equal(prof.status, 200);
  const dash = await (await fetch(`${base}/api/dashboard`, { headers: auth })).json();
  assert.ok(dash.goals.some(g => g.source === "perfil" && g.days === 35 && !("phase" in g) && !("next_milestone" in g)), "cuenta atrás solo nombre y cuánto falta");
  assert.ok(dash.goals.some(g => g.source === "calendario" && g.days === 21));
  assert.equal(dash.compare_activities, undefined, "comparador retirado en v7.45");
  assert.equal(dash.updated.garmin_status, "sin_clave", "sin clave de Garmin se dice, no se inventa");
  assert.equal(dash.updated.garmin_at, null);
  assert.ok(Math.abs(Date.now() - Date.parse(dash.updated.intervals_at)) < 60000,
    "intervals_at reciente tras cargar el dashboard");

  // Calculadora retirada en v7.50: el entrenador calcula con get_fueling_plan.
  const calc = await fetch(`${base}/api/fueling-calc`, { method: "POST", headers: auth,
    body: JSON.stringify({ distance_km: 21.1, pace: "5:00" }) });
  assert.equal(calc.status, 404, "endpoint de calculadora retirado");

  // Modo carrera: se guarda como RACE_A con estrategia tras los bloques.
  const blocks = [
    { kind: "warmup", unit: "min", value: 10, target: "hrzone", hr_zone: 1 },
    { kind: "run", unit: "km", value: 10, target: "pace", pace: "5:00" },
    { kind: "cooldown", unit: "min", value: 5, target: "hrzone", hr_zone: 1 },
  ];
  const createdRes = await fetch(`${base}/api/events`, { method: "POST", headers: auth,
    body: JSON.stringify({ sport: "run", name: "Carrera modo ejemplo", date: day(14),
      time: "09:00", blocks, notes: "Nota propia de ejemplo", race_mode: true,
      race: { distance_km: 10, target_pace: "5:00", temperature_c: 20, gel_carbs_g: 25 } }) });
  assert.equal(createdRes.status, 200);
  const created = (await createdRes.json()).event;
  assert.equal(created.category, "RACE_A");
  assert.equal(created.race_mode, true);
  assert.ok(created.race_strategy.splits.length >= 4);
  assert.equal(created.notes, "Nota propia de ejemplo");
  const inMock = mock.state.events.find(e => e.id === created.id);
  assert.match(inMock.description, /\[race\] distance_km=10 target_pace=5:00/);
  assert.match(inMock.description, /Modo carrera: 10 km a 5:00\/km/);
  assert.match(inMock.description, /Checklist:/);

  // Reeditar: bloques y nota se conservan, la estrategia no se duplica.
  const got = await (await fetch(`${base}/api/events/${created.id}`, { headers: auth })).json();
  assert.equal(got.event.parseable, true);
  assert.equal(got.event.blocks.length, 3);
  const upd = await fetch(`${base}/api/events/${created.id}`, { method: "PUT", headers: auth,
    body: JSON.stringify({ sport: "run", name: got.event.name, date: got.event.date,
      time: got.event.time, blocks: got.event.blocks, notes: got.event.notes,
      race_mode: true, race: { ...got.event.race, checklist_done: [0, 2] } }) });
  assert.equal(upd.status, 200);
  const afterUpd = mock.state.events.find(e => e.id === created.id);
  assert.equal((afterUpd.description.match(/\[race\]/g) || []).length, 1);
  assert.match(afterUpd.description, /Nota propia de ejemplo/);
  assert.match(afterUpd.description, /checklist=0,2/);

  // Desactivar: vuelve a entrenamiento normal y la estrategia desaparece.
  const off = await fetch(`${base}/api/events/${created.id}`, { method: "PUT", headers: auth,
    body: JSON.stringify({ sport: "run", name: got.event.name, date: got.event.date,
      time: got.event.time, blocks: got.event.blocks, notes: got.event.notes,
      race_mode: false }) });
  assert.equal(off.status, 200);
  const offEvent = (await off.json()).event;
  assert.equal(offEvent.category, "WORKOUT");
  assert.equal(offEvent.race_mode, false);
  assert.doesNotMatch(mock.state.events.find(e => e.id === created.id).description, /\[race\]/);

  // La página lleva todas las utilidades.
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ['data-chart-id="riesgo"', 'data-chart-id="deuda-sueno"',
    'id="goalsCard"', "evRaceMode", "Modo carrera",
    "function freshnessState", "function riskMetric", "Frescura <b>",
    "Carga variada, con días fáciles", "new-event-btn", 'id="updatedAt"',
    "function renderUpdated", "Garmin actualizado", "Garmin no respondió",
    "Intervals actualizado", "'CTL · ATL · TSB'"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
  for (const gone of ['data-chart-id="eficiencia"', 'id="compareBox"', 'id="fcCalc"',
    "Calculadora de nutrición de carrera", "function runFuelingCalc",
    "<h2>Eficiencia aeróbica histórica</h2>", "<h2>Comparador de entrenos</h2>",
    "riskMetric('Frescura'", "'CTL · ATL · Estado de frescura'",
    "'<span class=\"chip\">TSB <b>'"])
    assert.ok(!page.includes(gone), `debe desaparecer ${gone} en v7.45`);
});

test("v7.47: registrar molestia desde la app en la persistencia [pain]", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const body = { date: day(0), zone: "Zona de ejemplo", intensity: 3,
    moment: "al_levantarse", note: "Registro desde la app" };

  const noAuth = await fetch(`${base}/api/pain`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(noAuth.status, 401);

  for (const bad of [{ ...body, zone: "x" }, { ...body, intensity: 11 },
    { ...body, intensity: "" }, { ...body, moment: "inventado" },
    { ...body, date: "2026-02-31" }]) {
    const r = await fetch(`${base}/api/pain`, { method: "POST", headers: auth,
      body: JSON.stringify(bad) });
    assert.equal(r.status, 400, `debe rechazar ${JSON.stringify(bad)}`);
    assert.ok((await r.json()).error);
  }

  const savedRes = await fetch(`${base}/api/pain`, { method: "POST", headers: auth,
    body: JSON.stringify(body) });
  assert.equal(savedRes.status, 200);
  const saved = await savedRes.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.zone, "zona_de_ejemplo");
  assert.equal(saved.duplicate, false);
  const wellness = mock.state.wellness.find(w => w.id === day(0));
  assert.match(wellness.comments,
    /\[pain\] zone=zona_de_ejemplo intensity=3 moment=al_levantarse note="Registro desde la app"/);

  const dupRes = await fetch(`${base}/api/pain`, { method: "POST", headers: auth,
    body: JSON.stringify(body) });
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).duplicate, true);
  assert.equal(wellness.comments.split("zone=zona_de_ejemplo").length - 1, 1,
    "sin duplicados exactos");

  const ins = await (await fetch(`${base}/api/insights`, { headers: auth })).json();
  const zone = ins.risk_panel.pain_zones.find(z => z.zone === "zona_de_ejemplo");
  assert.ok(zone, "la molestia registrada aparece en el panel de riesgo");
  assert.equal(zone.max, 3);

  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["＋ Registrar molestia", 'class="risk-pain-list"',
    "function openPainSheet", "data-pain-intensity", "'/api/pain'",
    "Otra zona (escribir)"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
});

test("v7.48: perfil por secciones, importación en bloque y tarjetas de Hoy", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };

  // El esquema de secciones clasifica campos nuevos y antiguos.
  const before = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  assert.ok(Array.isArray(before.sections) && before.sections.length >= 8);
  const keys = before.sections.flatMap(sec => sec.fields.map(f => f.key));
  assert.ok(!keys.includes("lesiones"), "lesiones ya no es campo del perfil");
  for (const k of ["peso_kg", "fc_max", "objetivos_temporada", "protocolos",
    "notas", "zonas_ritmo", "nutricion_carrera",
    "objetivo_sueno", "zapatillas", "semana_tipo"])
    assert.ok(keys.includes(k), `falta el campo ${k} en las secciones del perfil`);

  // Importación parcial en bloque: fusiona sin borrar lo que ya había.
  const noAuth = await fetch(`${base}/api/profile/import`, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profile: { nutricion_carrera: "Ejemplo genérico" } }) });
  assert.equal(noAuth.status, 401);
  const imp = await fetch(`${base}/api/profile/import`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: { nutricion_carrera: "2 geles de ejemplo de 30 g",
      objetivo_sueno: "7 h 30 min", zonas_ritmo: "Z2 5:30-6:00/km",
      zapatillas: "Ejemplo de rotación" } }) });
  assert.equal(imp.status, 200);
  const impData = await imp.json();
  assert.deepEqual(impData.updated.sort(),
    ["nutricion_carrera", "objetivo_sueno", "zapatillas", "zonas_ritmo"]);
  assert.equal(impData.profile.nutricion_carrera, "2 geles de ejemplo de 30 g");
  assert.ok(impData.profile.objetivos_temporada, "la importación parcial conserva lo anterior");

  // Validación: clave desconocida, valor no textual y vacío se rechazan.
  for (const bad of [{ campo_inventado: "x" }, { nutricion_carrera: ["lista"] }, {}]) {
    const r = await fetch(`${base}/api/profile/import`, { method: "POST", headers: auth,
      body: JSON.stringify({ profile: bad }) });
    assert.equal(r.status, 400, `debe rechazar ${JSON.stringify(bad)}`);
    assert.ok((await r.json()).error);
  }
  const badSave = await fetch(`${base}/api/profile`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: { campo_inventado: "x" } }) });
  assert.equal(badSave.status, 400);

  // get_app_profile devuelve el perfil clasificado por secciones.
  const tool = await callTool("get_app_profile");
  for (const needle of ["## Datos básicos", "## Fisiología y umbrales",
    "## Objetivos y carreras", "## Nutrición e hidratación",
    "## Sueño y recuperación", "Nutrición en carrera y tiradas (geles, sal, cafeína, hidratación): 2 geles de ejemplo de 30 g",
    "Objetivo y horarios de sueño: 7 h 30 min"])
    assert.ok(tool.text.includes(needle), `falta «${needle}» en get_app_profile`);

  // Página: configuración de Hoy, perfil por secciones y nada de Intervals.
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ['id="homeCfgCard"', 'id="homeCfgPanel"',
    'data-home-id="objetivos"', 'data-home-id="metricas"',
    "function applyHomeCfg",
    "home_cfg", "home_order", "home_metric_order",
    "Configurar tarjetas de inicio", "PROFILE_SECTIONS",
    "Fisiología y umbrales", "Nutrición e hidratación",
    "profile-section", "profile-form-section"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
  for (const gone of ["intervalsProfile", "(Intervals)", "Zonas de ritmo (desde CS)"])
    assert.ok(!page.includes(gone), `debe desaparecer ${gone} en v7.48`);
});

test("v7.49: perfil deduplicado con migración, Garmin y fechas en español", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const before = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  const keys = before.sections.flatMap(sec => sec.fields.map(f => f.key));
  assert.ok(keys.length <= 30, `perfil corto: ${keys.length} campos`);
  for (const gone of ["objetivo_principal", "proxima_carrera", "prioridades",
    "disponibilidad", "dias_entreno", "geles", "cafeina", "suplementos",
    "instrucciones", "vo2max", "hrv_baseline"])
    assert.ok(!keys.includes(gone), `campo repetitivo retirado: ${gone}`);
  // Sin clave de Garmin en el mock: se dice, y el VO2máx sale de la serie
  // del wellness (la de la gráfica), etiquetado con su fuente real.
  assert.equal(before.garmin.status, "sin_clave");
  assert.equal(before.garmin.vo2max, 50);
  assert.equal(before.garmin.vo2max_source, "Garmin vía Intervals");

  // Importar claves antiguas migra y fusiona sin duplicar líneas.
  const imp = await fetch(`${base}/api/profile/import`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: {
      objetivo_principal: "Mejorar 10K",
      proxima_carrera: "Carrera de ejemplo, 20 mar 2099",
      objetivos_temporada: "Mejorar 10K\nMaratón de ejemplo, 5 de diciembre de 2099",
      geles: "Gel de ejemplo", cafeina: "Cafeína de ejemplo",
      vo2max: "55", hrv_baseline: "80" } }) });
  assert.equal(imp.status, 200);
  const d = await imp.json();
  assert.equal(d.profile.objetivo_principal, undefined);
  assert.equal(d.profile.vo2max, undefined, "VO2máx no se teclea: viene de Garmin");
  assert.equal((d.profile.objetivos_temporada.match(/Mejorar 10K/g) || []).length, 1,
    "la migración no duplica líneas ya presentes");
  assert.ok(d.profile.objetivos_temporada.includes("20 mar 2099"));
  assert.ok(d.profile.nutricion_carrera.includes("Gel de ejemplo")
    && d.profile.nutricion_carrera.includes("Cafeína de ejemplo"));

  // Cuenta atrás: fechas en español del perfil detectadas.
  const dash = await (await fetch(`${base}/api/dashboard`, { headers: auth })).json();
  assert.ok(dash.goals.some(g => g.date === "2099-03-20" && g.source === "perfil"),
    `fecha "20 mar 2099" detectada: ${JSON.stringify(dash.goals)}`);
  assert.ok(dash.goals.some(g => g.date === "2099-12-05" && g.source === "perfil"),
    "fecha larga en español detectada");

  const tool = await callTool("get_app_profile");
  assert.ok(tool.text.includes("VO2máx (Garmin vía Intervals"), "VO2máx con fuente honesta en el perfil del entrenador");
  assert.ok(tool.text.includes("HRV basal (Garmin): sin datos de Garmin"));

  // Página: engranaje visible en Hoy (sin la regla antigua que lo ocultaba),
  // campos que crecen con el contenido y filas Garmin en el perfil.
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(!page.includes('body:not([data-view="graficas"]) #cfgBtn'),
    "la regla antigua que ocultaba el ⚙ en Hoy debe desaparecer");
  assert.ok(page.includes('body:not([data-view="graficas"]):not([data-view="hoy"]):not([data-view="perfil"]) #cfgBtn'));
  for (const needle of ["profile-auto", "function autoSizeProfileField",
    "function autoSizeProfileForm", "garminProfileRows", "Sin datos de Garmin"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
});

test("v7.50: engranaje al abrir, cuenta atrás corta e histórico de preparación", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const page = await (await fetch(`${base}/app`)).text();
  // Causa raíz del engranaje intermitente: el estado inicial ya es Hoy y el
  // botón nace visible, sin esperar a tocar una pestaña (showView).
  assert.ok(page.includes('<body data-view="hoy">'), "body nace en la vista Hoy");
  assert.ok(!/<button id="cfgBtn"[^>]*hidden/.test(page), "el ⚙ nace visible en Hoy");
  assert.ok(page.includes('data-chart-id="historico"') && page.includes("function loadRacePrep"),
    "tarjeta de histórico en Gráficas");
  assert.ok(!page.includes("goal-phase") || !page.includes("g.phase"),
    "la cuenta atrás no muestra fase ni hitos");

  // Nombre corto: la parrafada del perfil se queda en nombre de carrera.
  await fetch(`${base}/api/profile`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: {
      objetivos_temporada: `Carrera larga de ejemplo con su pareja, ${day(40)} (extra, no principal; bloque específico antes)` } }) });
  const dash = await (await fetch(`${base}/api/dashboard`, { headers: auth })).json();
  const goal = dash.goals.find(g => g.days === 40);
  assert.ok(goal, `objetivo a 40 días: ${JSON.stringify(dash.goals)}`);
  assert.equal(goal.name, "Carrera larga de ejemplo con su pareja");
  assert.ok(!("phase" in goal) && !("next_milestone" in goal));

  // Histórico: maratón de ejemplo hace 30 días con preparación previa.
  const mk = (id, off, name, km, secs, load, rpe = 5) => ({
    id, name, type: "Run", start_date_local: `${day(off)}T09:00:00`,
    distance: km * 1000, moving_time: secs, elapsed_time: secs,
    average_speed: km * 1000 / secs, average_heartrate: 150, max_heartrate: 175,
    icu_training_load: load, icu_rpe: rpe, description: "" });
  mock.state.activities.push(
    mk("prep-long-1", -80, "Tirada larga de ejemplo", 28, 8400, 160, 7),
    mk("prep-quality-1", -75, "Series de ejemplo", 12, 3300, 90, 8),
    mk("prep-long-2", -52, "Tirada larga de ejemplo", 32, 9600, 185, 7),
    Object.assign(mk("prep-race", -30, "Maratón de ejemplo", 42.2, 10800, 240, 10),
      { category: "RACE_A" }));
  const prep = await (await fetch(`${base}/api/race-prep`, { headers: auth })).json();
  assert.equal(prep.summary.race_date, day(-30), "por defecto el maratón más reciente");
  assert.equal(prep.summary.race.km, 42.2);
  assert.equal(prep.summary.weekly.length, 18);
  assert.ok(prep.summary.totals.km >= 72, `km de preparación: ${prep.summary.totals.km}`);
  assert.ok(prep.summary.long_runs.some(x => x.km === 32), "tiradas largas del histórico");
  assert.ok(prep.summary.peak_week.km > 0 && prep.summary.taper.last_3_weeks_km.length === 3);
  assert.ok(prep.candidates.some(c => c.date === day(-30)));

  // Notas editables: se guardan fuera del repo y las lee la herramienta.
  const save = await fetch(`${base}/api/race-prep/notes`, { method: "POST", headers: auth,
    body: JSON.stringify({ date: day(-30), notes: "Lección de ejemplo: repetir la progresión." }) });
  assert.equal(save.status, 200);
  const prep2 = await (await fetch(`${base}/api/race-prep`, { headers: auth })).json();
  assert.match(prep2.note, /Lección de ejemplo/);
  const badNote = await fetch(`${base}/api/race-prep/notes`, { method: "POST", headers: auth,
    body: JSON.stringify({ date: "no-es-fecha", notes: "x" }) });
  assert.equal(badNote.status, 400);

  const tool = await callTool("get_race_prep_history", {});
  assert.match(tool.text, /Histórico de preparación/);
  assert.match(tool.text, /Maratón de ejemplo/);
  assert.match(tool.text, /Semana pico/);
  assert.match(tool.text, /Lección de ejemplo/);
  assert.match(tool.text, /Tenlo en cuenta al planificar/);
});

test("v7.51: notas autoajustables, formulario fijo arriba y marcas en Perfil", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  // Notas del histórico: crecen con el contenido como los campos del perfil.
  assert.ok(/\.prep-notes\{[^}]*resize:none;overflow:hidden/.test(page),
    "las notas no llevan scroll interno");
  assert.ok(page.includes("notesEl.oninput=fitNotes")
    && page.includes("autoSizeProfileField(notesEl,64)")
    && page.includes("autoSizeProfileField($('prepNotes'),64)"),
    "las notas se ajustan al cargar, al teclear y al abrir Gráficas");
  // Formulario post-entreno: arriba del todo en Hoy, fuera de la
  // configuración (ni ocultable ni reordenable); la config antigua se poda.
  const hoy = page.indexOf('id="view-hoy"');
  assert.ok(hoy < page.indexOf('id="review"')
    && page.indexOf('id="review"') < page.indexOf('id="hero"'),
    "el formulario va antes que el hero, arriba del todo en Hoy");
  assert.ok(!page.includes('data-home-id="formulario"')
    && !page.includes("['formulario','Formulario post-entreno']"),
    "el formulario no entra en la configuración de Hoy");
  assert.ok(page.includes("delete cfg.formulario"),
    "una configuración guardada que lo ocultaba se ignora");
  assert.ok(page.includes("$('review').hidden=true"),
    "sin entrenamiento pendiente (o al completarlo) el formulario se oculta");
  // Mejores marcas arriba en Perfil, ya no en Gráficas, con su enlace a la
  // actividad de origen.
  const perfil = page.indexOf('id="view-perfil"');
  assert.ok(perfil < page.indexOf('id="best"')
    && page.indexOf('id="best"') < page.indexOf("Perfil del atleta"),
    "mejores marcas al principio de Perfil");
  assert.ok(!page.includes('data-chart-id="marcas"'),
    "mejores marcas ya no duplican en Gráficas");
  assert.ok(page.includes("data-best-act") && page.includes("detail(el.dataset.bestAct)"),
    "cada marca sigue abriendo su actividad de origen");
});

test("v7.52: histórico solo carreras, semanas numeradas, hero íntegro y VO2máx con fuente", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const page = await (await fetch(`${base}/app`)).text();
  // Semanas 1..18 en el eje, sin fechas solapadas.
  assert.ok(page.includes("labels:s.weekly.map((w,i)=>String(i+1))"),
    "eje del histórico numerado por semana");
  assert.ok(page.includes("tipLabel:i=>'Semana '+(i+1)"),
    "el tooltip dice qué semana es");
  // Hero sin animación heredada ni ruptura en dos filas.
  assert.ok(/#hero\{[^}]*animation:none!important;transform:none!important;[^}]*flex-wrap:nowrap/.test(page),
    "el hero no hereda la animación de entrada ni se rompe");
  assert.ok(page.includes("#hero .meta{flex-basis:auto"),
    "en móvil el texto del hero no cae a ancho completo bajo el anillo");

  // Solo carreras: una tirada larga reciente NO entra en el desplegable;
  // una carrera futura en modo carrera tampoco, hasta disputarla.
  const mk = (id, off, name, km, secs) => ({
    id, name, type: "Run", start_date_local: `${day(off)}T09:00:00`,
    distance: km * 1000, moving_time: secs, elapsed_time: secs,
    average_speed: km * 1000 / secs, average_heartrate: 150, max_heartrate: 175,
    icu_training_load: 200, icu_rpe: 8, description: "" });
  mock.state.activities.push(mk("prep-long-only", -5, "Tirada larga de ejemplo", 35, 10500));
  mock.state.events.push(
    { id: "ev-race-future", name: "Carrera futura de ejemplo", type: "Run",
      category: "RACE_A", start_date_local: `${day(30)}T09:00:00`,
      distance: 42195, moving_time: 10800, description: "" },
    { id: "ev-race-past", name: "Media de ejemplo", type: "Run",
      category: "RACE_B", start_date_local: `${day(-60)}T09:00:00`,
      distance: 21097, moving_time: 5400, description: "" });
  mock.state.activities.push(mk("prep-half-race", -60, "Rodaje de ejemplo", 21.1, 5400));
  await fetch(`${base}/api/race-prep/notes`, { method: "POST", headers: auth,
    body: JSON.stringify({ date: day(-60), notes: "" }) }); // invalida caché v7.63
  const prep = await (await fetch(`${base}/api/race-prep`, { headers: auth })).json();
  assert.ok(!prep.candidates.some(c => c.date === day(-5)),
    "la tirada larga no es candidata al histórico");
  assert.ok(!prep.candidates.some(c => c.date === day(30)),
    "la carrera futura en modo carrera aún no entra");
  assert.ok(prep.candidates.some(c => c.date === day(-60) && c.name === "Media de ejemplo"),
    "la carrera pasada en modo carrera sí entra, con su nombre");
  assert.equal(prep.summary.race_date, day(-30),
    "por defecto sigue el maratón más reciente");

  // VO2máx: sin Personal API, sale de la serie de la gráfica, etiquetado.
  const prof = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  assert.equal(prof.garmin.vo2max, 50, "VO2máx de la serie del wellness");
  assert.equal(prof.garmin.vo2max_source, "Garmin vía Intervals");
  assert.ok(prof.garmin.vo2max_date, "con su fecha");
  assert.ok(page.includes("g.vo2max_source||'Garmin'"),
    "la fila del perfil muestra la fuente real");
});

test("v7.53: histórico sin detección por nombre, solo modo carrera y notas", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const mk = (id, off, name, km, secs) => ({
    id, name, type: "Run", start_date_local: `${day(off)}T09:00:00`,
    distance: km * 1000, moving_time: secs, elapsed_time: secs,
    average_speed: km * 1000 / secs, average_heartrate: 150, max_heartrate: 175,
    icu_training_load: 150, icu_rpe: 6, description: "" });
  // Rodajes con «Carrera» en el nombre: ya no cuelan como carreras.
  mock.state.activities.push(
    mk("prep-named-1", -8, "Ciudad Carrera", 35, 10500),
    mk("prep-named-2", -9, "Carrera de mañana", 30, 9000),
    mk("prep-named-3", -10, "Carrera de tarde", 10, 3000),
    mk("prep-named-4", -11, "Media maratón de ejemplo sin marcar", 21.1, 5400));
  await fetch(`${base}/api/race-prep/notes`, { method: "POST", headers: auth,
    body: JSON.stringify({ date: day(-60), notes: "" }) }); // invalida caché v7.63
  let prep = await (await fetch(`${base}/api/race-prep`, { headers: auth })).json();
  for (const off of [-8, -9, -10, -11])
    assert.ok(!prep.candidates.some(c => c.date === day(off)),
      `actividad con «Carrera» en el nombre excluida (${day(off)})`);
  assert.ok(prep.candidates.some(c => c.date === day(-60) && c.source === "modo carrera"),
    "la carrera pasada en modo carrera sigue entrando");
  assert.equal(prep.summary.race_date, day(-30),
    "por defecto sigue el maratón más reciente");

  // Una fecha con notas guardadas se conserva como candidata aunque no
  // esté marcada en modo carrera, para no dejar notas huérfanas.
  const save = await fetch(`${base}/api/race-prep/notes`, { method: "POST", headers: auth,
    body: JSON.stringify({ date: day(-10), notes: "Lección guardada de ejemplo." }) });
  assert.equal(save.status, 200);
  prep = await (await fetch(`${base}/api/race-prep`, { headers: auth })).json();
  assert.ok(prep.candidates.some(c => c.date === day(-10) && c.source === "notas guardadas"),
    "la carrera con notas guardadas se conserva en el desplegable");
  assert.equal(prep.summary.race_date, day(-30),
    "el maratón sigue por defecto tras conservar las notas");
});

test("v7.54: panel del chat compacto, historial principal, memoria plegada y modelo con versión", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(page.includes("Sonnet 5.5") && page.includes("Opus 5.5"),
    "el selector indica la versión del modelo");
  assert.ok(page.includes('id="chatModelLabel"') && page.includes("syncModelLabel"),
    "la barra del chat muestra el modelo en uso");
  assert.ok(!page.includes("segMemoria") && !page.includes("segHistorial"),
    "sin pestañas memoria/historial: el historial se ve al abrir");
  const hist = page.indexOf('class="panel-hist"');
  const mem = page.indexOf('class="panel-mem"');
  assert.ok(hist > 0 && mem > hist, "historial principal y memoria discreta abajo");
  assert.ok(page.includes('<details class="panel-mem"'),
    "la memoria va plegada por defecto");
  assert.ok(page.includes(".chat-panel{font-size:12.5px}"),
    "fuente del desplegable más pequeña");
});

test("v7.67: push retirado por completo y PWA instalable intacta", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  for (const path of ["/api/push/state", "/api/push/subscribe", "/api/push/unsubscribe"]) {
    const r = await fetch(`${base}${path}`, { method: "POST", ...auth,
      headers: { ...auth.headers, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r.status, 404, `${path} ya no existe`);
    await r.text();
  }
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(!sw.includes("addEventListener('push'") && !sw.includes("notificationclick")
    && !sw.includes("showNotification"), "service worker sin push");
  assert.ok(sw.includes("app-shell-7.84.0"), "service worker cachea el shell versionado");
  const manifest = await (await fetch(`${base}/manifest.json`)).json();
  assert.equal(manifest.display, "standalone", "PWA instalable se queda");
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(!page.includes('id="pushCard"') && !page.includes('id="pushBtn"')
    && !page.includes("PushManager") && !page.includes("/api/push/"),
    "sin tarjeta ni cliente push en Perfil");
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(!("web-push" in pkg.dependencies), "web-push fuera de dependencias");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.ok(!srv.includes("web-push") && !srv.includes("PUSH_CHECK")
    && !srv.includes("checkPendingReviewPush") && !srv.includes("checkSpendPush"),
    "sin temporizador ni código push en servidor");
});

test("v7.56: configuración de paneles en Perfil", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ['id="profileCfgCard"', 'id="profileCfgPanel"',
      "function applyProfileCfg", "profile_cfg", "profile_order",
      "profile_section_order", 'data-profile-id="marcas"',
'data-profile-id="perfil"',
      "data-profile-section=", "PROFILE_SECTION_IDS",
      "Configurar paneles de perfil"])
    assert.ok(page.includes(needle), `falta en la página: ${needle}`);
  // El perfil siempre se ve (lápiz accesible) aunque se oculten secciones.
  assert.ok(page.includes("delete cfg.perfil")
    && page.includes("id!=='perfil'&&cfg[id]===false"),
    "el panel del perfil no se puede ocultar");
  assert.ok(page.includes("$('cfgBtn').hidden=v!=='graficas'&&v!=='hoy'&&v!=='perfil'"),
    "el ⚙ se ve en Hoy, Gráficas y Perfil");
  assert.ok(page.includes('id="editProfile"'), "el lápiz de edición sigue presente");
});

test("v7.57: fuera la gráfica Sueño 7 días repetida", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(!page.includes('data-chart-id="sueno"') && !page.includes('id="sleepCh"'),
    "la tarjeta Sueño · 7 días ya no está en Gráficas");
  assert.ok(!page.includes("'sueno':['Sueño"), "fuera su ayuda ?");
  assert.ok(page.includes('data-chart-id="hrv-sueno"')
    && page.includes('data-chart-id="deuda-sueno"'),
    "HRV y sueño y deuda de sueño se quedan");
  assert.ok(page.includes("delete cfg['sueno']"),
    "la configuración guardada se poda sin romper el orden");
  const dash = await (await fetch(`${base}/api/insights`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(dash.charts && !("sleep" in dash.charts),
    "el servidor ya no manda el dato huérfano de esa gráfica");
});

test("v7.58: insights con caché y cliente con timeout/error", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["AbortController", "insights_cache", "function renderInsights",
      "No se pudo cargar.", "Reintentar", "La petición tarda demasiado.",
      "function ensureTab", "tabLoaded", "No se pudo cargar el calendario.",
      "No se pudo cargar el chat."])
    assert.ok(page.includes(needle), `falta en la página: ${needle}`);
  const a = await (await fetch(`${base}/api/insights`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const t0 = Date.now();
  const b = await (await fetch(`${base}/api/insights`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.ok(Date.now() - t0 < 2000, "la segunda llamada sale de la caché del servidor");
  assert.deepEqual(b.predictions, a.predictions, "mismas predicciones desde caché");
});

test("v7.59: 429 abre enfriamiento global y se sirve la copia sin ráfagas", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["Intervals está limitando · reintentando", "profile_cache",
      "chat_state_cache", "cal_cache_", "loadCalInner(calLocalCopy()",
      "No se pudo cargar el histórico.", "insightsLoading"])
    assert.ok(page.includes(needle), `falta en la página: ${needle}`);
  // Copia previa de dashboard/calendario/insights en el servidor.
  const dash1 = await (await fetch(`${base}/api/dashboard`, auth)).json();
  assert.ok(dash1.date, "dashboard carga antes del 429");
  const year = new Date().getFullYear();
  await fetch(`${base}/api/calendar?year=${year}`, auth);
  await fetch(`${base}/api/insights`, auth);
  // Un 429 en una lectura sin copia abre la ventana global.
  mock.state.fail.push({ method: "GET", includes: "/wellness",
    status: 429, remaining: 1, retryAfter: 1 });
  const cal2099 = await fetch(`${base}/api/calendar?year=2099`, auth);
  assert.ok(cal2099.ok, "calendario parcial responde, no cuelga");
  const before = mock.requests.length;
  // Durante el enfriamiento: copias con aviso y cero peticiones nuevas.
  const dash2 = await (await fetch(`${base}/api/dashboard`, auth)).json();
  assert.equal(dash2.rate_limited, true, "dashboard avisa del límite");
  assert.ok(dash2.stale_at, "dashboard dice de cuándo son los datos");
  assert.equal(dash2.date, dash1.date, "dashboard sirve la copia guardada");
  const cal = await (await fetch(`${base}/api/calendar?year=${year}`, auth)).json();
  assert.equal(cal.rate_limited, true, "calendario sirve la copia con aviso");
  const ins = await (await fetch(`${base}/api/insights`, auth)).json();
  assert.equal(ins.rate_limited, true, "insights sirve la copia con aviso");
  assert.ok(Array.isArray(ins.predictions), "predicciones desde copia, sin Calculando");
  const prof = await (await fetch(`${base}/api/profile`, auth)).json();
  assert.ok(prof.profile, "perfil desde persistencia en memoria");
  const chat = await (await fetch(`${base}/api/chat/state`, auth)).json();
  assert.ok(chat && !chat.error, "chat/historial desde persistencia en memoria");
  assert.equal(mock.requests.length, before,
    "ninguna petición nueva a Intervals durante el enfriamiento");
  // Al expirar, una sonda recupera y la app vuelve a pedir con normalidad.
  await new Promise(r => setTimeout(r, 1400));
  const dash3 = await (await fetch(`${base}/api/dashboard`, auth)).json();
  assert.ok(dash3.date && !dash3.rate_limited, "tras la sonda se recupera");
});

test("v7.59: streams colgados no bloquean perfil/chat y la cola se libera", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  mock.state.fail.push({ method: "GET", includes: "/streams",
    status: 0, remaining: 60, delayMs: 1500 });
  const t0 = Date.now();
  const [prof, chat, cal] = await Promise.all([
    fetch(`${base}/api/profile`, auth).then(r => r.json()),
    fetch(`${base}/api/chat/state`, auth).then(r => r.json()),
    fetch(`${base}/api/calendar?year=2098`, auth).then(r => r.json()),
  ]);
  assert.ok(Date.now() - t0 < 5000,
    "perfil/chat/calendario responden en tiempo acotado con streams colgados");
  assert.ok(prof.profile && chat && Array.isArray(cal.activities),
    "respuestas completas o parciales claras, sin cuelgues");
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.version, "7.84.0");
  mock.state.fail.length = 0;
});

test("v7.60: 429 en frío sin copias espera y recupera perfil/chat/predicciones", async () => {
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["scheduleRetry", "noteRateLimit", "waitHtml",
      "Intervals está limitando · reintentando", "chat_conv_cache",
      "Sin datos todavía."])
    assert.ok(page.includes(needle), `falta en la página: ${needle}`);
  // Servidor nuevo en frío, sin ninguna copia, con Intervals limitando.
  const mock2 = await startMock(createState());
  // Un solo 429: con el ritmo de salida serializado, la segunda lectura
  // paralela ya no sale durante el enfriamiento y no consume otro 429.
  mock2.state.fail.push({ method: "GET", includes: "/athlete/",
    status: 429, remaining: 1, retryAfter: 1 });
  const port2 = await freePort();
  const child2 = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port2),
      INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mock2.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_COOLDOWN_MS: "300", INTERVALS_COOLDOWN_MAX_MS: "1200",
      INTERVALS_ESSENTIAL_PROBE_MS: "200",
      MCP_AUTH_TOKEN: TOKEN, TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base2 = `http://127.0.0.1:${port2}`;
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${base2}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // En frío y limitado: error 429 con cuándo reintentar, no error seco.
    const prof1 = await fetch(`${base2}/api/profile`, auth);
    const prof1Body = await prof1.json();
    assert.equal(prof1.status, 429, "perfil en frío limitado responde 429");
    assert.equal(prof1Body.rate_limited, true, "avisa del límite");
    assert.ok(prof1Body.retry_after_ms > 0, "dice cuándo reintentar");
    const reqsDuring = mock2.requests.length;
    const chat1 = await fetch(`${base2}/api/chat/state`, auth);
    assert.equal(chat1.status, 429, "chat en frío limitado responde 429");
    assert.equal(mock2.requests.length, reqsDuring,
      "sin ráfagas: el chat no golpea Intervals durante el enfriamiento");
    // Al expirar (lo que hace el reintento automático del cliente), todo
    // se recupera sin intervención: perfil, chat y predicciones.
    await new Promise(r => setTimeout(r, prof1Body.retry_after_ms + 500));
    const prof2 = await (await fetch(`${base2}/api/profile`, auth)).json();
    assert.ok(prof2.profile && !prof2.rate_limited, "perfil recuperado solo");
    const chat2 = await (await fetch(`${base2}/api/chat/state`, auth)).json();
    assert.ok(chat2 && !chat2.error, "chat/historial recuperado solo");
    const ins = await (await fetch(`${base2}/api/insights`, auth)).json();
    assert.ok(Array.isArray(ins.predictions), "predicciones recuperadas solas");
  } finally { child2.kill(); await mock2.close(); }
});

test("v7.61: el fondo no pide a Intervals ni reabre el enfriamiento", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const spawnChild = async (mockX, extraEnv = {}) => {
    const portX = await freePort();
    const childX = spawn(process.execPath, ["server.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(portX),
        INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
        INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "400",
        INTERVALS_COOLDOWN_MS: "30000", INTERVALS_COOLDOWN_MAX_MS: "30000",
        INTERVALS_ESSENTIAL_PROBE_MS: "200",
        MCP_AUTH_TOKEN: TOKEN, APP_ENABLED: "true", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    childX.stdout.on("data", d => { log += d; });
    childX.stderr.on("data", d => { log += d; });
    const baseX = `http://127.0.0.1:${portX}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    return { childX, baseX, log: () => log };
  };

  // Sin trabajo de fondo: al arrancar no se pide nada, aunque Intervals
  // esté limitando todo.
  const mockA = await startMock(createState());
  mockA.state.fail.push({ method: "GET", includes: "/athlete/",
    status: 429, remaining: 99, retryAfter: 30 });
  const a = await spawnChild(mockA);
  try {
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(mockA.requests.length, 0,
      "cero peticiones de fondo al arrancar");
    // Una petición del atleta sí pide, recibe 429 y abre la ventana.
    const prof = await fetch(`${a.baseX}/api/profile`, auth);
    assert.equal(prof.status, 429, "perfil limitado responde 429");
    const retry1 = (await prof.json()).retry_after_ms;
    assert.ok(retry1 > 0, "ventana abierta con cuándo reintentar");
    const reqs = mockA.requests.length;
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(mockA.requests.length, reqs,
      "durante el enfriamiento el fondo no sondea ni reabre");
    const health = await (await fetch(`${a.baseX}/health`)).json();
    assert.equal(health.intervals.rate_limited, true, "health avisa del límite");
    assert.ok(health.intervals.retry_after_ms < retry1,
      "la ventana no se extiende: la cuenta atrás baja");
  } finally { a.childX.kill(); await mockA.close(); }

  // Tres lecturas simultáneas con 429: una sola ventana, un solo aviso.
  const mockC = await startMock(createState());
  mockC.state.fail.push({ method: "GET", includes: "/athlete/",
    status: 429, remaining: 3, retryAfter: 30 });
  const c = await spawnChild(mockC);
  try {
    await Promise.all([
      fetch(`${c.baseX}/api/profile`, auth).then(r => r.json()),
      fetch(`${c.baseX}/api/chat/state`, auth).then(r => r.json()),
      fetch(`${c.baseX}/api/calendar?year=2097`, auth).then(r => r.json()),
    ]);
    await new Promise(r => setTimeout(r, 300));
    const windows = (c.log().match(/enfriamiento global/g) || []).length;
    assert.equal(windows, 1, "tres 429 a la vez cuentan como una ventana");
  } finally { c.childX.kill(); await mockC.close(); }
});

test("v7.62: sin ráfaga al expirar, arranque suave, contador y cuota oficial", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const spawnChild = async (mockX, extraEnv = {}) => {
    const portX = await freePort();
    const childX = spawn(process.execPath, ["server.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(portX),
        INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
        INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "2000",
        INTERVALS_COOLDOWN_MS: "400", INTERVALS_COOLDOWN_MAX_MS: "2000",
        INTERVALS_ESSENTIAL_PROBE_MS: "200", PUSH_CHECK_INTERVAL_MS: "off",
        INTERVALS_MIN_GAP_MS: "120", INTERVALS_SOFT_START_MS: "600",
        MCP_AUTH_TOKEN: TOKEN, APP_ENABLED: "true", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const baseX = `http://127.0.0.1:${portX}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    return { childX, baseX };
  };

  // 429 con Retry-After exacto (1 s, aunque la base sea 400 ms), cola
  // descartada durante el enfriamiento y recuperación espaciada.
  const mockA = await startMock(createState());
  mockA.state.quota = { remaining15: 2000, remainingDaily: 4000 };
  mockA.state.fail.push({ method: "GET", includes: "/athlete/",
    status: 429, remaining: 1, retryAfter: 1 });
  const a = await spawnChild(mockA);
  try {
    const prof = await fetch(`${a.baseX}/api/profile`, auth);
    assert.equal(prof.status, 429, "429 abre el enfriamiento");
    const retryMs = (await prof.json()).retry_after_ms;
    assert.ok(retryMs > 500 && retryMs <= 1000,
      `Retry-After exacto respetado: ${retryMs} ms`);
    const reqs = mockA.requests.length;
    // Muchas lecturas pendientes durante el enfriamiento: caducan, no
    // salen de golpe ni golpean Intervals.
    await Promise.all(["long24", "long17", "long10", "long3", "easy26", "easy22"]
      .map(id => fetch(`${a.baseX}/api/activity/${id}`, auth).then(r => r.json())));
    assert.equal(mockA.requests.length, reqs,
      "durante el enfriamiento no sale ninguna petición encolada");
    await new Promise(r => setTimeout(r, retryMs + 300));
    // Solo sale la sonda única del atleta; el resto espera a que se levante.
    const probeRes = await fetch(`${a.baseX}/api/profile`, auth);
    assert.equal(probeRes.status, 200, "la sonda única recupera");
    await probeRes.json();
    const before = mockA.requests.length;
    await Promise.all(["long24", "long17", "long10", "long3", "easy26", "easy22"]
      .map(id => fetch(`${a.baseX}/api/activity/${id}`, auth).then(r => r.json())));
    const starts = mockA.requests.slice(before).map(r => r.at);
    assert.ok(starts.length >= 6, "las lecturas nuevas sí salen tras expirar");
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    assert.ok(Math.min(...gaps) >= 70,
      `arranques espaciados, sin ráfaga: huecos ${gaps.join(",")}`);
    assert.ok(gaps[0] >= 250,
      `arranque suave tras el 429: primer hueco ${gaps[0]} ms`);
    const health = await (await fetch(`${a.baseX}/health`)).json();
    assert.equal(health.version, "7.84.0");
    assert.equal(health.intervals.daily.count, mockA.requests.length,
      "contador diario visible en /health y exacto");
    assert.equal(health.intervals.daily.budget, 4500, "presupuesto prudente");
    assert.equal(health.intervals.quota.limit_15m, 2500, "límite oficial 15 min");
    assert.equal(health.intervals.quota.limit_daily, 5000, "límite oficial diario");
    assert.equal(health.intervals.quota.remaining_daily,
      4000 - (mockA.requests.length - 1), "restante diario de cabeceras en /health");
    assert.ok(health.intervals.quota.daily_reset_at, "hora de reinicio diario");
  } finally { a.childX.kill(); await mockA.close(); }

  // Restante de 15 min bajo el margen: lo no esencial no pide; una sonda
  // por ventana refresca cabeceras.
  const mockB = await startMock(createState());
  mockB.state.quota = { remaining15: 100, remainingDaily: 4000 };
  const b = await spawnChild(mockB, { INTERVALS_QUOTA_PROBE_MS: "1000",
    INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0" });
  try {
    const prof = await (await fetch(`${b.baseX}/api/profile`, auth)).json();
    assert.ok(prof.profile, "lo esencial sigue cargando");
    const reqs = mockB.requests.length;
    const cal = await fetch(`${b.baseX}/api/calendar?year=2096`, auth);
    const calBody = await cal.json();
    assert.equal(calBody.rate_limited, true,
      "cuota de 15 min baja frena lo no esencial y avisa");
    assert.ok(calBody.partial.length, "calendario parcial sin pedir");
    assert.equal(mockB.requests.length, reqs,
      "sin pedir a Intervals con la cuota baja");
    const health = await (await fetch(`${b.baseX}/health`)).json();
    assert.equal(health.intervals.quota.low_15m, true, "health avisa cuota baja");
    await new Promise(r => setTimeout(r, 1200));
    await fetch(`${b.baseX}/api/calendar?year=2096`, auth).then(r => r.json());
    assert.ok(mockB.requests.length > reqs,
      "una sonda refresca cabeceras al pasar la ventana");
  } finally { b.childX.kill(); await mockB.close(); }

  // Restante diario bajo el margen: aviso con reinicio y sin pedir.
  const mockC = await startMock(createState());
  mockC.state.quota = { remaining15: 2000, remainingDaily: 100 };
  const c = await spawnChild(mockC, { INTERVALS_MIN_GAP_MS: "0",
    INTERVALS_SOFT_START_MS: "0" });
  try {
    await fetch(`${c.baseX}/api/profile`, auth).then(r => r.json());
    const reqs = mockC.requests.length;
    const cal = await fetch(`${c.baseX}/api/calendar?year=2095`, auth);
    const body = await cal.json();
    assert.equal(body.rate_limited, true, "cuota diaria baja frena lo no esencial");
    assert.equal(body.daily_budget, true, "avisa de cuota diaria");
    assert.ok(body.retry_after_ms > 60000, "reintento al reinicio diario");
    assert.equal(mockC.requests.length, reqs, "sin pedir con cuota diaria baja");
    const health = await (await fetch(`${c.baseX}/health`)).json();
    assert.equal(health.intervals.quota.low_daily, true, "health avisa cuota diaria");
  } finally { c.childX.kill(); await mockC.close(); }
});

test("v7.63 auditoría: cuenta atrás única, calendario local, sin tope 65 s", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  assert.match(html, /rateNoticeUntil/, "una sola cuenta atrás");
  assert.match(html, /data-rate-wait/, "tarjetas con la misma cuenta");
  assert.doesNotMatch(html, /65000|65 ?\* ?1000/, "sin tope de 65 s al reintentar");
  assert.match(html, /const dsOf=d=>d\.getFullYear\(\)/, "fecha local, no UTC");
  assert.doesNotMatch(html, /dsOf.*toISOString/, "dsOf no usa toISOString");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(srv, /chatstore2/, "chat con doble buffer");
  assert.doesNotMatch(srv, /PUSH_CHECK|web-push/, "sin temporizador push");
  assert.match(srv, /app-shell-\$\{VERSION\}/, "service worker cachea el shell versionado");
});

test("v7.63: create_events idempotente al reintentar e isError en fallos", async () => {
  const ev = { date: day(12), name: "Auditoría duplicado", type: "Run", duration_mins: 30 };
  const first = await callTool("create_events", { events: [ev] });
  assert.match(first.text, /1 eventos creados/);
  const again = await callTool("create_events", { events: [ev] });
  assert.match(again.text, /duplicado|ya exist/i);
  assert.equal(mock.state.events.filter(e => e.name === "Auditoría duplicado").length, 1);
  const bad = await callTool("get_mp_trend", { target_pace: "4:99" });
  assert.ok(bad.isError || bad.error || /❌|válid/i.test(bad.text), `ritmo imposible rechazado: ${bad.text}`);
});

test("v7.63: umbral con duraciones iguales no da NaN", async () => {
  const { text } = await callTool("analyze_threshold_test", {
    efforts: [
      { activity_id: "test-short", duration_secs: 600, distance_m: 2600 },
      { activity_id: "test-long", duration_secs: 600, distance_m: 2650 },
    ],
  });
  assert.doesNotMatch(text, /NaN|Infinity/);
});

test("v7.63: histórico con caché de resultado, segunda vez sin pedir", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  await fetch(`${base}/api/race-prep`, auth).then(r => r.json());
  const reqs = mock.requests.length;
  const second = await fetch(`${base}/api/race-prep`, auth);
  assert.equal(second.status, 200);
  await second.json();
  assert.equal(mock.requests.length, reqs, "segunda lectura del histórico sin peticiones");
});

test("v7.64: adherencia al plan por semana sin peticiones extra", async () => {
  const state = createState();
  state.activities = []; state.events = [];
  const monday = (ds) => { const d = new Date(`${ds}T12:00:00Z`);
    const dow = d.getUTCDay(); d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
    return d.toISOString().split("T")[0]; };
  const add = (ds, n) => { const d = new Date(`${ds}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n); return d.toISOString().split("T")[0]; };
  const mon = monday(day(0));
  const act = (id, date, mins, load) => state.activities.push({
    id, name: "Fuerza de ejemplo", type: "WeightTraining",
    start_date_local: `${date}T18:00:00`, distance: 0,
    moving_time: mins * 60, elapsed_time: mins * 60, average_speed: 0,
    average_heartrate: 110, icu_training_load: load, _segments: [] });
  const ev = (id, date, name = "Fuerza de ejemplo", load = 40) => state.events.push({
    id, name, type: "WeightTraining", category: "WORKOUT",
    start_date_local: `${date}T19:00:00`, description: "",
    moving_time: 2700, distance: null, load, icu_training_load: load });
  // Semana perfecta (hace dos semanas): dos cumplidas.
  ev("adh-p1", add(mon, -13)); act("adh-a1", add(mon, -13), 45, 40);
  ev("adh-p2", add(mon, -11)); act("adh-a2", add(mon, -11), 45, 40);
  // Semana mixta: una modificada (20 min frente a 45) y una saltada.
  ev("adh-m1", add(mon, -6)); act("adh-a3", add(mon, -6), 20, 18);
  ev("adh-m2", add(mon, -4));
  // Descanso planificado ayer y sesión de hoy aún pendiente: no penalizan.
  ev("adh-rest", day(-1), "Descanso", 0);
  ev("adh-today", day(0));
  const mockX = await startMock(state);
  const port = await freePort();
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN, TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    const baseX = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
    const ins = await (await fetch(`${baseX}/api/insights`, auth)).json();
    const ad = ins.adherence;
    assert.ok(ad && ad.weeks.length === 8, "ocho semanas de adherencia");
    const perfect = ad.weeks.find(w => w.week === add(mon, -14));
    assert.equal(perfect.adherence_pct, 100, "semana perfecta al 100 %");
    assert.equal(perfect.done, 2);
    const mixed = ad.weeks.find(w => w.week === add(mon, -7));
    assert.equal(mixed.modified, 1, "una modificada por desvío >25 %");
    assert.equal(mixed.missed, 1, "una saltada");
    assert.equal(mixed.adherence_pct, 50);
    const current = ad.weeks[ad.weeks.length - 1];
    assert.equal(current.missed, 0, "hoy pendiente y descanso no penalizan");
    assert.ok(current.upcoming >= 1, "la de hoy consta pendiente");
    assert.equal(ad.summary.planned, 4, "descanso y pendiente fuera del denominador");
    assert.equal(ad.summary.done, 2);
    assert.equal(ad.summary.adherence_pct, 75);
    assert.ok(ad.summary.planned_load > 0 && ad.summary.actual_load > 0,
      "carga planificada frente a real");
    const reqs = mockX.requests.length;
    await fetch(`${baseX}/api/insights`, auth).then(r => r.json());
    assert.equal(mockX.requests.length, reqs,
      "adherencia sin peticiones extra: sale de la caché de insights");
  } finally { childX.kill(); await mockX.close(); }
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  for (const needle of ['data-chart-id="adherencia"', "'adherencia':[",
    "function renderAdherence", "data-adh-week"])
    assert.ok(html.includes(needle), `falta en la app: ${needle}`);
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(srv, /adherenceContext\(\)/, "resumen de adherencia para el chat sin lecturas extra");
});

test("v7.65: sin mapa, natación cumplida por familia y anillo honesto sin Garmin", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  // Mapa retirado a petición del atleta: ni render, ni ayuda, ni GPS en API.
  const d = await (await fetch(`${base}/api/activity/quality1`, auth)).json();
  assert.equal(d.streams.gps_points, undefined, "sin puntos GPS en el detalle");
  assert.ok(d.streams.points.every(p => !("lat" in p) && !("lng" in p)),
    "sin coordenadas en los puntos");
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  for (const gone of ["drawMap", "dmap", "Mapa del recorrido", "OpenStreetMap"])
    assert.ok(!html.includes(gone), `mapa retirado del cliente: ${gone}`);
  assert.ok(!srv.includes("latlng"), "el servidor ya no pide ni procesa GPS");
  // Anillo sin Garmin: puntuación propia etiquetada como preparación
  // estimada, nunca readiness ni Body Battery de Garmin.
  assert.ok(html.includes("'Preparación'"), "etiqueta en español");
  assert.ok(html.includes("Estimada sin Garmin · cálculo propio"),
    "fuente honesta del anillo sin Garmin");
  assert.ok(html.includes("'preparacion':["), "ayuda de la preparación estimada");
  assert.ok(html.includes("Body Battery copia"), "copia de Garmin etiquetada");
  assert.ok(!html.includes("'Readiness'"), "fuera la etiqueta readiness");

  // Natación planificada «Natación suave» cubierta por «Natación en
  // piscina» (Swim) el mismo día, sin que una sesión de fuerza la cubra
  // ni se cuente dos veces. Reproduce el caso real del 15/12.
  // Fecha del fixture dentro de la semana en curso: el dashboard carga
  // los eventos planificados desde el lunes, así que un lunes «ayer»
  // (domingo de la semana pasada) no vendría en el payload y el test
  // fallaría por el calendario, no por el emparejado. Los lunes el
  // fixture es de hoy y la segunda natación queda pendiente, no saltada.
  const isMonday = new Date(`${day(0)}T12:00:00Z`).getUTCDay() === 1;
  const fixtureDate = isMonday ? day(0) : day(-1);
  const state = createState();
  state.activities = []; state.events = [];
  const act = (id, name, type, mins, dist) => state.activities.push({
    id, name, type, start_date_local: `${fixtureDate}T15:30:00`,
    distance: dist, moving_time: mins * 60, elapsed_time: mins * 60,
    average_speed: dist ? dist / (mins * 60) : 0, average_heartrate: 125,
    icu_training_load: 23, _segments: [] });
  const ev = (id, name, type, mins) => state.events.push({
    id, name, type, category: "WORKOUT",
    start_date_local: `${fixtureDate}T19:00:00`, description: "- 35m Z1 HR",
    moving_time: mins * 60, distance: null, load: 23, icu_training_load: 23 });
  ev("swim-plan", "Natación suave", "Swim", 35);
  ev("swim-plan-2", "Natación técnica", "OpenWaterSwim", 30);
  ev("strength-plan", "Fuerza de pierna", "WeightTraining", 45);
  act("swim-done", "Natación en piscina", "Swim", 34, 1300);
  act("strength-done", "Fuerza de pierna", "WeightTraining", 45, 0);
  const mockX = await startMock(state);
  const port = await freePort();
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-api-key-not-real",
      INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    const baseX = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    const ins = await (await fetch(`${baseX}/api/insights`, auth)).json();
    const sessions = ins.adherence.weeks.flatMap(w => w.sessions);
    const swim = sessions.find(s => s.name === "Natación suave");
    assert.equal(swim.status, "cumplida",
      "la natación hecha cubre la planificada aunque el nombre difiera");
    const swim2 = sessions.find(s => s.name === "Natación técnica");
    assert.equal(swim2.status, isMonday ? "pendiente" : "saltada",
      "una sola natación no cubre dos sesiones planificadas");
    const strength = sessions.find(s => s.name === "Fuerza de pierna");
    assert.equal(strength.status, "cumplida", "la fuerza la cubre la fuerza");
    // Dashboard: la actividad de natación llega con su tipo para que
    // Entrenos la empareje por familia en el cliente.
    const dash = await (await fetch(`${baseX}/api/dashboard`, auth)).json();
    assert.ok(dash.activities.some(a => a.type === "Swim" && a.date === fixtureDate));
    assert.ok(dash.events.some(e => e.type === "Swim" && e.date === fixtureDate));
    assert.equal(dash.garmin, null, "sin clave Garmin no hay datos Garmin");
    assert.equal(dash.updated.garmin_status, "sin_clave");
    assert.ok(typeof dash.readiness.score === "number",
      "la preparación estimada sale del score del semáforo");
  } finally { childX.kill(); await mockX.close(); }
  // Emparejado del cliente por familia, sin contar dos veces.
  for (const needle of ["const sportFamily", "function assignDone",
    "sameSport(x,e)", "distFmt(done.km,done.type||e.type)"])
    assert.ok(html.includes(needle), `emparejado cliente: ${needle}`);
});

// ── Fiabilidad del chat v7.66.0: briefing/predicciones consultados por el
// servidor, guarda anti-invenciones y verificación tras escribir ───────────
test("v7.66: saludo con briefing inyectado, guarda de ID inventado y escritura verificada", async () => {
  const anthropicRequests = [];
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    anthropicRequests.push(json);
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
    const msgs = JSON.stringify(json.messages || "");
    const last = json.messages[json.messages.length - 1];
    const hasToolResult = Array.isArray(last?.content) && last.content.some(b => b.type === "tool_result");
    if (msgs.includes("Corrección interna del servidor"))
      return send({ content: [{ type: "text", text: msgs.includes("semana extra no pedido")
        ? "Esta semana: fuerza y natación hechas; hoy fuerza y mañana bici suave."
        : "No lo tengo comprobado; lo consulto ahora." }],
        stop_reason: "end_turn", usage });
    if (!hasToolResult && msgs.includes("semana extra no pedido"))
      return send({ content: [{ type: "text", text:
        "Esta semana: fuerza y natación hechas.\n\nHoy\nSemáforo verde, HRV 70, Body Battery 80 %.\n\nPredicciones (forma actual)\n| 5K | 20:00 |" }],
        stop_reason: "end_turn", usage });
    if (!hasToolResult && msgs.includes("prueba inventada"))
      return send({ content: [{ type: "text", text: "He creado el evento de prueba [ID:999999999]." }],
        stop_reason: "end_turn", usage });
    if (!hasToolResult && msgs.includes("evento real de ejemplo"))
      return send({ content: [{ type: "tool_use", id: "tu_w", name: "create_events",
        input: { events: [{ date: day(1), name: "Evento de ejemplo", type: "Ride",
          description: "- 10m Z1 HR", duration_mins: 10 }] } }],
        stop_reason: "tool_use", usage });
    return send({ content: [{ type: "text", text: hasToolResult
      ? "He creado el evento y queda verificado en el calendario."
      : "Datos leídos. Hoy toca suave." }], stop_reason: "end_turn", usage });
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const mockR = await startMock(createState());
  const port = await freePort();
  const baseR = `http://127.0.0.1:${port}`;
  const childR = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-api-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockR.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC", GARMIN_API_KEY: "",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}`,
      CHAT_MONTHLY_CAP_USD: "5" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  childR.stderr.on("data", d => process.stderr.write(`[chat-fiable] ${d}`));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const say = async (message) => {
    const r = await fetch(`${baseR}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message }) });
    assert.equal(r.status, 200);
    return r.json();
  };
  const gets = () => mockR.requests.filter(q => q.method === "GET").length;
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseR}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // Saludo: el servidor consulta el briefing y lo inyecta; el prompt
    // lleva las reglas duras de fiabilidad.
    const d1 = await say("Buenos días");
    assert.ok(d1.tools_used.includes("get_daily_briefing"), "el saludo consulta el briefing");
    const sys1 = JSON.stringify(anthropicRequests[0].system);
    assert.match(sys1, /REGLAS DE FIABILIDAD/);
    assert.match(sys1, /en este mismo turno antes de dar ninguna cifra/);
    assert.match(sys1, /solo desde get_race_prediction consultada en este turno/);
    assert.match(sys1, /nunca afirmes que algo quedó hecho sin el resultado correcto/);
    assert.match(sys1, /Prohibido el bucle de disculpas/);
    assert.match(sys1, /Datos consultados por el servidor en este turno/);
    assert.match(sys1, /SEMÁFORO/, "el briefing real viaja en el contexto");
    // Segundo saludo con copia fresca: cero lecturas nuevas a Intervals
    // (solo el guardado del historial, que es PUT).
    const getsBefore = gets();
    const d2 = await say("Hola de nuevo, ¿cómo estoy hoy?");
    assert.ok(d2.tools_used.includes("get_daily_briefing"));
    assert.equal(gets(), getsBefore, "briefing en caché: sin peticiones duplicadas");
    assert.match(JSON.stringify(anthropicRequests.at(-1).system), /copia de hace unos minutos/);
    // Predicciones: inyectadas desde la herramienta, también con caché.
    const d3 = await say("¿Cuáles son mis predicciones de carrera hoy?");
    assert.ok(d3.tools_used.includes("get_race_prediction"), "predicciones consultadas");
    assert.match(JSON.stringify(anthropicRequests.at(-1).system),
      /get_race_prediction \(consultado por el servidor/);
    const getsPred = gets();
    await say("Repíteme las predicciones");
    assert.equal(gets(), getsPred, "predicciones en caché: sin peticiones duplicadas");
    // v7.68: pregunta de entrenos de la semana no inyecta briefing ni
    // predicciones, y el prompt ordena responder solo a lo preguntado.
    const dWeek = await say("¿Qué entrenamientos he tenido y tengo esta semana?");
    assert.ok(!dWeek.tools_used.includes("get_daily_briefing"),
      "la semana no inyecta briefing");
    assert.ok(!dWeek.tools_used.includes("get_race_prediction"),
      "la semana no inyecta predicciones");
    const sysWeek = JSON.stringify(anthropicRequests.at(-1).system);
    assert.doesNotMatch(sysWeek, /# Datos consultados por el servidor en este turno/);
    assert.match(sysWeek, /responde solo a lo que el atleta pregunta en este mensaje/);
    assert.match(sysWeek, /No corrijas cifras anteriores salvo error real/);
    // Guarda de alcance: informe y predicciones no pedidos no se entregan.
    const beforeScope = anthropicRequests.length;
    const dScope = await say("¿Qué entrenamientos tengo esta semana? semana extra no pedido");
    assert.equal(anthropicRequests.length, beforeScope + 2,
      "una corrección interna por el extra no pedido");
    assert.doesNotMatch(dScope.reply, /Predicciones|Semáforo|Body Battery/);
    assert.match(dScope.reply, /Esta semana/);
    // Guarda: escritura afirmada con ID inventado no se entrega; el
    // servidor pide corrección y la respuesta final no lleva el invento.
    const beforeGuard = anthropicRequests.length;
    const d4 = await say("Crea una prueba inventada en el calendario");
    assert.ok(!d4.reply.includes("999999999"), "el ID inventado no llega al atleta");
    assert.match(d4.reply, /No lo tengo comprobado/);
    assert.equal(anthropicRequests.length, beforeGuard + 2, "una corrección interna");
    // Escritura real: se verifica leyendo de vuelta con get_events y la
    // confirmación pasa la guarda.
    const d5 = await say("Crea un evento real de ejemplo mañana");
    assert.ok(d5.tools_used.includes("create_events"));
    assert.ok(d5.tools_used.includes("get_events"), "verificación de vuelta tras escribir");
    assert.match(JSON.stringify(anthropicRequests.at(-1).messages),
      /Verificación del servidor \(get_events/);
    assert.match(d5.reply, /verificado/);
  } finally {
    childR.kill(); await mockR.close();
    await new Promise(r => anthropic.close(r));
  }
});

// ── v7.67: consistencia app–chat, héroe sin repetición y caché-primero ──
test("v7.67: app y herramientas dan las mismas cifras principales", async (t) => {
  const mockX = await startMock(createState());
  const port = await freePort();
  const baseX = `http://127.0.0.1:${port}`;
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
INTERVALS_API_KEY: "test" + "-key",
      INTERVALS_ATHLETE_ID: "athlete-test", INTERVALS_BASE_URL: mockX.url,
      INTERVALS_TIMEOUT_MS: "2000", INTERVALS_MIN_GAP_MS: "0",
      INTERVALS_SOFT_START_MS: "0", MCP_AUTH_TOKEN: TOKEN,
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "", GARMIN_API_KEY: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  childX.stderr.on("data", d => process.stderr.write(`[v767] ${d}`));
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  let sid = null, rid = 0;
  const rpcX = async (method, params = {}) => {
    const res = await fetch(`${baseX}/mcp/${TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sid ? { "mcp-session-id": sid } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
    });
    sid = res.headers.get("mcp-session-id") || sid;
    const text = await res.text();
    const line = text.split("\n").find(l => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
  };
  const toolX = async (name, args = {}) => {
    const body = await rpcX("tools/call", { name, arguments: args });
    return body.result.content.map(c => c.text || "").join("\n");
  };
  const jsonOf = (text) => JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    await rpcX("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "v767-test", version: "1.0.0" } });
    // Nutrición registrada para comparar detalle e informe.
    await toolX("log_fueling", { date: day(-3), activity_id: "long3",
      carbs_g: 120, gels: 3, gel_carbs_g: 40, salt_tablets: 2,
      fluids_ml: 750, gi_issues: 1 });

    // Insights primero (tarjeta), midiendo peticiones en frío.
    const req0 = mockX.requests.length;
    const insights = await (await fetch(`${baseX}/api/insights`, auth)).json();
    const coldInsights = mockX.requests.length - req0;
    assert.ok(coldInsights > 0 && coldInsights <= 30,
      `insights en frío: ${coldInsights} peticiones`);
    const dash = await (await fetch(`${baseX}/api/dashboard`, auth)).json();

    // Predicciones: central, rango, ritmo y confianza idénticos.
    const reqPred = mockX.requests.length;
    for (const [km, m] of [[5, 5000], [10, 10000], [21.0975, 21097.5], [42.195, 42195]]) {
      const card = insights.predictions.find(p => p.distance_m === m);
      const tool = jsonOf(await toolX("get_race_prediction", { distance_km: km }));
      assert.equal(tool.central_secs, card.secs, `central ${km} km`);
      assert.deepEqual(tool.range_secs, [card.low, card.high], `rango ${km} km`);
      assert.equal(tool.confidence, card.confidence, `confianza ${km} km`);
      assert.equal(tool.scenarios[1].pace_secs_km, card.pace_secs, `ritmo ${km} km`);
    }
    // v7.68: repetir la predicción el mismo día da exactamente las
    // mismas cifras (snapshot diario de entradas), sin peticiones nuevas.
    const reqRepeat = mockX.requests.length;
    const predA = jsonOf(await toolX("get_race_prediction", { distance_km: 42.195 }));
    const predB = jsonOf(await toolX("get_race_prediction", { distance_km: 42.195 }));
    assert.equal(predB.central_secs, predA.central_secs, "central repetido idéntico");
    assert.deepEqual(predB.range_secs, predA.range_secs, "rango repetido idéntico");
    assert.deepEqual(predB.scenarios, predA.scenarios, "escenarios repetidos idénticos");
    assert.equal(mockX.requests.length, reqRepeat,
      "predicción repetida desde el snapshot diario: cero peticiones");
    const predReqs = mockX.requests.length - reqPred;
    t.diagnostic(`insights en frío: ${coldInsights} peticiones; 4 predicciones después: ${predReqs} extra`);
    assert.ok(predReqs <= 6,
      `4 predicciones tras insights: ${predReqs} peticiones extra (cachés compartidas)`);

    // Semáforo, recuperación, carga y km de la semana: briefing = dashboard.
    const briefing = await toolX("get_daily_briefing");
    const levelEs = { green: "VERDE", amber: "ÁMBAR", red: "ROJO" }[dash.readiness.level];
    assert.match(briefing, new RegExp(`SEMÁFORO: .*${levelEs} \\(${dash.readiness.score.toFixed(1)} pts\\)`));
    for (const reason of dash.readiness.reasons)
      assert.ok(briefing.includes(reason), `motivo del semáforo en briefing: ${reason}`);
    assert.ok(briefing.includes(`HRV hoy: ${dash.today.hrv}`), "HRV hoy");
    assert.ok(briefing.includes(`HRV media 7 días: ${dash.hrv_band.mean7}`), "media 7 días = tarjeta");
    assert.ok(dash.hrv_band && dash.hrv_band.low < dash.hrv_band.high,
      "banda HRV en el dashboard");
    assert.ok(briefing.includes(
      `Banda HRV 4 semanas: ${dash.hrv_band.low}–${dash.hrv_band.high} ms`),
      "misma banda HRV en briefing y dashboard");
    assert.ok(briefing.includes(`FC reposo: ${dash.today.restingHR} bpm`), "FC reposo");
    const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
    assert.ok(briefing.includes(`CTL ${f1(dash.fitness.ctl)} · ATL ${f1(dash.fitness.atl)} · TSB ${f1(dash.fitness.tsb)}`),
      "CTL/ATL/TSB con un decimal");
    assert.ok(briefing.includes(`frescura: ${dash.fitness.freshness}`), "frescura");
    assert.ok(briefing.includes(`${dash.week_km.toFixed(1)} km en ${dash.week_runs} sesiones`),
      "km de la semana");
    assert.ok(briefing.includes(
      `Preparación estimada (app, sin Garmin): ${dash.readiness.ring_estimate}`),
      "anillo preparación estimada");

    // Mejores marcas: misma ventana y mismos tiempos que la tarjeta.
    const best = await toolX("get_best_efforts");
    assert.match(best, /últimos 180 días/);
    assert.doesNotMatch(best, /PREDICCIÓN MARATÓN \(Riegel/);
    const fmt = (s) => s >= 3600
      ? `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
      : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    for (const b of insights.best_efforts)
      assert.ok(best.includes(fmt(b.secs)), `marca ${b.distance_m} m en herramienta`);

    // Adherencia y zonas: consistencia = tarjetas de Gráficas.
    const consistency = jsonOf(await toolX("get_consistency_report"));
    assert.deepEqual(consistency.adherence, insights.adherence.summary);
    const zWeeks = insights.charts.zone_weeks.slice(-8);
    const zSecs = [0, 0, 0, 0, 0];
    zWeeks.forEach(w => w.zones_h.forEach((h, i) => { zSecs[i] += h * 3600; }));
    const zTot = zSecs.reduce((a, b) => a + b, 0);
    const zPct = Object.fromEntries(["Z1", "Z2", "Z3", "Z4", "Z5+"]
      .map((n, i) => [n, Math.round(zSecs[i] / zTot * 100)]));
    assert.deepEqual(consistency.intensity_pct, zPct, "zonas 8 semanas");

    // Carga y riesgo: mismo nivel, puntuación y motivos que la tarjeta.
    const risk = jsonOf(await toolX("get_injury_risk"));
    assert.equal(risk.risk, insights.risk_panel.level);
    assert.equal(risk.score, insights.risk_panel.score);
    assert.deepEqual(risk.reasons, insights.risk_panel.reasons);
    assert.deepEqual(risk.metrics, insights.risk_panel.metrics);

    // VO2máx: Garmin reciente con fecha en ambos, o estimado idéntico.
    assert.ok(insights.vo2max != null);
    if (insights.vo2_source === "Garmin") {
      assert.ok(briefing.includes(`VO2max (Garmin): ${insights.vo2max}`), "VO2 Garmin");
      assert.ok(insights.vo2_date, "VO2 con fecha");
    } else {
      const pred5 = jsonOf(await toolX("get_race_prediction", { distance_km: 5 }));
      assert.equal(pred5.vo2max_estimated, insights.vo2max, "VO2 estimado");
    }

    // Detalle de sesión: deriva, zonas y nutrición = informe post-entreno.
    const detail = await (await fetch(`${baseX}/api/activity/long3`, auth)).json();
    const report = await toolX("get_post_workout_report", { activity_id: "long3" });
    assert.ok(detail.long_run?.decoupling, "detalle con deriva");
    assert.ok(report.includes(
      `Desacoplamiento global (GAP): ${detail.long_run.decoupling.pct.toFixed(1)}%`),
      "misma deriva en informe");
    assert.equal(detail.long_run.fueling.carbs_g, 120);
    assert.match(report, /Nutrición registrada: 3 geles × 40 g HC · 120 g HC total/);
    const zoneTot = detail.zones.reduce((a, z) => a + z.secs, 0);
    const zoneTxt = detail.zones
      .map(z => [`Z${z.zone}`, Math.round(z.secs / zoneTot * 100)])
      .filter(([, p]) => p > 0).map(([n, p]) => `${n} ${p}%`).join(" · ");
    assert.ok(report.includes(`Zonas: ${zoneTxt}`), "mismas zonas de sesión");

    // Histórico de preparación: herramienta = tarjeta.
    const prep = await (await fetch(`${baseX}/api/race-prep`, auth)).json();
    if (prep.summary) {
      const prepTool = jsonOf(await toolX("get_race_prep_history"));
      assert.deepEqual(prepTool.totals, prep.summary.totals);
      assert.equal(prepTool.race_date, prep.summary.race_date);
    }

    // Cuenta atrás: la app la da con días ya calculados.
    for (const g of dash.goals)
      assert.ok(Number.isInteger(g.days) && g.days >= 0, "días de cuenta atrás");
  } finally {
    childX.kill(); await mockX.close();
  }
});

test("v7.67: sin datos suficientes, tarjeta y herramienta dicen lo mismo", async () => {
  const state = createState();
  state.activities = [];
  state.sportSettings = [{ id: 1, types: ["Run"], lthr: 170, max_hr: 190, hr_zones: [130, 145, 158, 172, 190] }];
  const mockX = await startMock(state);
  const port = await freePort();
  const baseX = `http://127.0.0.1:${port}`;
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
INTERVALS_API_KEY: "test" + "-key",
      INTERVALS_ATHLETE_ID: "athlete-test", INTERVALS_BASE_URL: mockX.url,
      INTERVALS_TIMEOUT_MS: "2000", INTERVALS_MIN_GAP_MS: "0",
      INTERVALS_SOFT_START_MS: "0", MCP_AUTH_TOKEN: TOKEN,
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "", GARMIN_API_KEY: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  let sid = null, rid = 0;
  const rpcX = async (method, params = {}) => {
    const res = await fetch(`${baseX}/mcp/${TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sid ? { "mcp-session-id": sid } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
    });
    sid = res.headers.get("mcp-session-id") || sid;
    const text = await res.text();
    const line = text.split("\n").find(l => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
  };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    await rpcX("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "v767-empty", version: "1.0.0" } });
    const insights = await (await fetch(`${baseX}/api/insights`, auth)).json();
    for (const p of insights.predictions) {
      assert.equal(p.secs, null);
      assert.equal(p.low, null);
      assert.equal(p.high, null);
    }
    const body = await rpcX("tools/call",
      { name: "get_race_prediction", arguments: { distance_km: 10 } });
    const text = body.result.content.map(c => c.text || "").join("\n");
    assert.match(text, /Sin datos suficientes/);
    const page = await (await fetch(`${baseX}/app`)).text();
    assert.ok(page.includes("Sin datos suficientes"), "tarjeta con el mismo texto");
  } finally {
    childX.kill(); await mockX.close();
  }
});

test("v7.69: el entrenador edita el perfil y las notas se ven en el detalle", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Editar una frase dentro de un campo sin tocar el resto.
  const before = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  const upd = await callTool("update_app_profile", { fields: {
    protocolos: "Trabajo de ejemplo en curso.\nProtocolo de ejemplo vigente." } });
  assert.match(upd.text, /Perfil actualizado y verificado/);
  assert.match(upd.text, /Protocolos y prevención/);
  const after = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  assert.equal(after.profile.protocolos,
    "Trabajo de ejemplo en curso.\nProtocolo de ejemplo vigente.");
  assert.equal(after.profile.objetivos_temporada, before.profile.objetivos_temporada,
    "editar un campo conserva los demás");
  const tool = await callTool("get_app_profile");
  assert.ok(tool.text.includes("Protocolo de ejemplo vigente."),
    "get_app_profile lee el campo editado");
  // Clave desconocida rechazada sin guardar nada.
  const bad = await callTool("update_app_profile", { fields: { campo_inventado: "x" } });
  assert.match(bad.text, /Campos no reconocidos/);
  const still = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  assert.equal(still.profile.protocolos, after.profile.protocolos);

  // Notas: la descripción (donde escribe update_activity) y el diario
  // post-entreno salen separados en el detalle; sin notas, null.
  const acts = await (await fetch(`${base}/api/calendar?year=${new Date().getFullYear()}`, { headers: auth })).json();
  const target = acts.activities[0];
  await callTool("update_activity", { activity_id: target.id,
    append_note: "Nota de ejemplo del entrenador." });
  const det = await (await fetch(`${base}/api/activity/${target.id}`, { headers: auth })).json();
  assert.ok(det.notes?.notes?.includes("Nota de ejemplo del entrenador."),
    `nota visible en el detalle: ${JSON.stringify(det.notes)}`);
  const noNotes = acts.activities.find(a => a.id !== target.id);
  const det2 = await (await fetch(`${base}/api/activity/${noNotes.id}`, { headers: auth })).json();
  assert.ok(det2.notes === null || det2.notes.notes || det2.notes.diary,
    "sin notas no rompe el detalle");
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["function notesHtml", "Diario post-entreno", "detail-notes"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
});

test("v7.70: la foto [pred] de hoy se corrige y la gráfica iguala la tarjeta", async () => {
  const state = createState();
  const todayW = state.wellness.find(w => w.id === day(0));
  const ydayW = state.wellness.find(w => w.id === day(-1));
  // Foto de hoy escrita con valores viejos y una nota que debe conservarse;
  // la de ayer es histórico y no se toca.
  todayW.comments = `Nota de ejemplo\n[pred] date=${day(0)} p5=1111 p10=2222 phm=3333 pm=4444 vo2=40`;
  ydayW.comments = `Nota previa de ejemplo\n[pred] date=${day(-1)} p5=1100 p10=2200 phm=3300 pm=4400 vo2=41`;
  const mockP = await startMock(state);
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const predPuts = () => mockP.requests
    .filter(r => r.method === "PUT" && r.path.includes("/wellness/")).length;
  const runOnce = async () => {
    const port = await freePort();
    const childP = spawn(process.execPath, ["server.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(port),
        INTERVALS_API_KEY: "test-key-not-real",
        INTERVALS_ATHLETE_ID: "athlete-test", INTERVALS_BASE_URL: mockP.url,
        INTERVALS_TIMEOUT_MS: "2000", INTERVALS_MIN_GAP_MS: "0",
        INTERVALS_SOFT_START_MS: "0", MCP_AUTH_TOKEN: TOKEN,
        TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "", GARMIN_API_KEY: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    childP.stderr.on("data", d => process.stderr.write(`[v770] ${d}`));
    try {
      for (let i = 0; i < 50; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) break; } catch (_) {}
        await new Promise(r => setTimeout(r, 100));
      }
      return await (await fetch(`http://127.0.0.1:${port}/api/insights`, auth)).json();
    } finally { childP.kill(); }
  };
  try {
    const ins = await runOnce();
    const card = ins.predictions.map(p => p.secs);
    assert.ok(card.every(s => s > 0), "predicciones de la tarjeta con señal");
    const point = ins.history.find(h => h.date === day(0));
    assert.deepEqual([point.p5, point.p10, point.phm, point.pm], card,
      "punto de hoy de la gráfica = tarjeta");
    const past = ins.history.find(h => h.date === day(-1));
    assert.deepEqual([past.p5, past.p10, past.phm, past.pm], [1100, 2200, 3300, 4400],
      "histórico pasado sin tocar");
    assert.equal(predPuts(), 1, "una sola reescritura de la foto de hoy");
    const lines = todayW.comments.split("\n");
    assert.ok(lines.includes("Nota de ejemplo"), "resto de comentarios conservado");
    const predLines = lines.filter(l => l.startsWith("[pred]"));
    assert.equal(predLines.length, 1, "una sola línea [pred] de hoy");
    assert.ok(predLines[0].includes(`p5=${card[0]}`) && predLines[0].includes(`pm=${card[3]}`),
      `foto corregida con la predicción actual: ${predLines[0]}`);
    assert.ok(ydayW.comments.includes("p5=1100"), "foto de ayer intacta");

    // Segunda carga (servidor nuevo, cachés frías): ya coincide, no reescribe.
    const ins2 = await runOnce();
    const point2 = ins2.history.find(h => h.date === day(0));
    assert.deepEqual([point2.p5, point2.p10, point2.phm, point2.pm],
      ins2.predictions.map(p => p.secs), "segunda carga: gráfica = tarjeta");
    assert.equal(predPuts(), 1, "segunda carga sin reescribir la foto");
  } finally { await mockP.close(); }
});

test("v7.71: alias de molestia fusionados, edición/borrado y notas del entrenador", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Dos formas de nombrar lo mismo en días distintos + una nota previa que
  // debe conservarse al editar/borrar.
  const wOld = mock.state.wellness.find(w => w.id === day(-3));
  wOld.comments = [wOld.comments, "[pain] zone=tibial intensity=4 moment=despues note=\"Primera forma\""]
    .filter(Boolean).join("\n");
  const wNew = mock.state.wellness.find(w => w.id === day(-1));
  wNew.comments = [wNew.comments,
    "[pain] zone=tibial_anterior_izquierdo intensity=2 moment=al_levantarse note=\"Segunda forma\""]
    .filter(Boolean).join("\n");

  const ins = await (await fetch(`${base}/api/insights`, { headers: auth })).json();
  const tibial = ins.risk_panel.pain_zones.filter(z => z.zone.includes("tibial"));
  assert.equal(tibial.length, 1, "una sola molestia tibial, no dos filas");
  assert.equal(tibial[0].zone, "tibial_anterior");
  assert.equal(tibial[0].count, 2, "histórico completo conservado");
  assert.deepEqual(tibial[0].records.map(r => r.intensity), [4, 2]);
  assert.ok(tibial[0].aliases.includes("tibial_anterior_izquierdo"));

  // Editar el registro antiguo: cambia intensidad/nota y se mueve de fecha.
  const original = tibial[0].records[0];
  const editRes = await fetch(`${base}/api/pain`, { method: "PUT", headers: auth,
    body: JSON.stringify({ original, date: day(-2), zone: "Tibial anterior",
      intensity: 1, moment: "en_reposo", note: "Editado desde la app" }) });
  assert.equal(editRes.status, 200, await editRes.clone().text());
  assert.ok(!wOld.comments.includes("zone=tibial intensity=4"), "línea antigua retirada");
  const wMoved = mock.state.wellness.find(w => w.id === day(-2));
  assert.match(wMoved.comments,
    /\[pain\] zone=tibial_anterior intensity=1 moment=en_reposo note="Editado desde la app"/);
  const ins2 = await (await fetch(`${base}/api/insights`, { headers: auth })).json();
  const tibial2 = ins2.risk_panel.pain_zones.filter(z => z.zone.includes("tibial"));
  assert.equal(tibial2.length, 1);
  assert.deepEqual(tibial2[0].records.map(r => [r.date, r.intensity]),
    [[day(-2), 1], [day(-1), 2]], "lectura tras editar");

  // Borrar el otro registro; el resto de comentarios del día se conserva.
  const toDelete = tibial2[0].records.find(r => r.date === day(-1));
  const delRes = await fetch(`${base}/api/pain`, { method: "DELETE", headers: auth,
    body: JSON.stringify({ original: toDelete }) });
  assert.equal(delRes.status, 200, await delRes.clone().text());
  assert.ok(!wNew.comments.includes("tibial_anterior_izquierdo"), "registro borrado");
  assert.ok(wNew.comments.includes("Nota previa de ejemplo"), "resto conservado");
  const staleRes = await fetch(`${base}/api/pain`, { method: "DELETE", headers: auth,
    body: JSON.stringify({ original: toDelete }) });
  assert.equal(staleRes.status, 404, "borrar dos veces no toca nada más");

  // Nota de entreno con molestia: visible para el entrenador en
  // get_injury_risk junto al registro, sin peticiones nuevas de detalle.
  const upd = await callTool("update_activity",
    { activity_id: "swim1", append_note: "Tibial sin molestia al salir" });
  assert.match(upd.text, /✅|actualizada/i);
  const risk = await callTool("get_injury_risk", { days: 28 });
  assert.match(risk.text, /NOTAS DE ENTRENOS RECIENTES SOBRE MOLESTIAS/);
  assert.match(risk.text, /Tibial sin molestia al salir/);
  assert.match(risk.text, /tibial_anterior: 1 registro/);
  assert.match(risk.text, /Editado desde la app/);

  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["data-pain-edit", "Editar molestia", "Guardar cambios",
    "painDelete", "¿Borrar el registro de", "painRequest(painEditing?'PUT':'POST'",
    // v7.73: solo el último registro visible, histórico desplegable
    "const older=recList.slice(1)", "data-pain-history", "data-pain-toggle",
    "Ver histórico (", "?'Ocultar'", ".pain-history[hidden]{display:none}"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
});

test("v7.72: lesiones fuera del perfil, solo registro de molestias", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Perfil antiguo guardado con el campo lesiones y claves viejas: se
  // ignora sin romper y no se vuelve a guardar al escribir otro campo.
  let w = mock.state.wellness.find(x => x.id === "2000-01-01");
  if (!w) { w = { id: "2000-01-01" }; mock.state.wellness.push(w); }
  w.comments = "[profile] " + JSON.stringify({ peso_kg: "70",
    lesiones: "Historial genérico de ejemplo",
    historial_salud: "Otro historial genérico",
    protocolos: "Protocolo genérico" });
  const upd = await callTool("update_app_profile",
    { fields: { protocolos: "Protocolo genérico actualizado" } });
  assert.match(upd.text, /Perfil actualizado y verificado/);
  assert.ok(!w.comments.includes("Historial genérico"),
    "el contenido antiguo de lesiones no se vuelve a guardar");
  assert.ok(!w.comments.includes("lesiones"), "sin clave lesiones guardada");
  const prof = await (await fetch(`${base}/api/profile`, { headers: auth })).json();
  assert.equal(prof.profile.lesiones, undefined);
  assert.equal(prof.profile.peso_kg, "70", "el resto del perfil se conserva");
  assert.ok(!prof.sections.flatMap(sec => sec.fields.map(f => f.key)).includes("lesiones"),
    "las secciones ya no traen el campo lesiones");

  // Importar lesiones o sus claves antiguas se descarta sin romper; el
  // resto de la importación sí entra.
  const imp = await fetch(`${base}/api/profile/import`, { method: "POST", headers: auth,
    body: JSON.stringify({ profile: { lesiones: "Historial genérico importado",
      molestias_habituales: "Molestia genérica importada",
      limites: "Límite genérico de ejemplo" } }) });
  assert.equal(imp.status, 200);
  const impData = await imp.json();
  assert.deepEqual(impData.updated, ["limites"]);
  assert.equal(impData.profile.lesiones, undefined);

  // El entrenador no puede escribir lesiones en el perfil: al registro.
  const bad = await callTool("update_app_profile",
    { fields: { lesiones: "Historial genérico nuevo" } });
  assert.match(bad.text, /registro de molestias/);
  const tool = await callTool("get_app_profile");
  assert.doesNotMatch(tool.text, /Lesiones, historial|Historial genérico/);
  assert.match(tool.text, /Protocolos y prevención: Protocolo genérico actualizado/);

  const page = await (await fetch(`${base}/app`)).text();
  assert.ok(page.includes("Protocolos y límites"), "sección renombrada en Perfil");
  assert.ok(!page.includes("Lesiones, historial y molestias a vigilar"),
    "sin campo de lesiones en la pestaña Perfil");
});

test("v7.74: sesión movida al día siguiente cuenta modificada sin robar actividades", async () => {
  const state = createState();
  state.activities = []; state.events = [];
  const monday = (ds) => { const d = new Date(`${ds}T12:00:00Z`);
    const dow = d.getUTCDay(); d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
    return d.toISOString().split("T")[0]; };
  const add = (ds, n) => { const d = new Date(`${ds}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n); return d.toISOString().split("T")[0]; };
  const mon = monday(day(0));
  const act = (id, date) => state.activities.push({
    id, name: "Fuerza de ejemplo", type: "WeightTraining",
    start_date_local: `${date}T18:00:00`, distance: 0,
    moving_time: 2700, elapsed_time: 2700, average_speed: 0,
    average_heartrate: 110, icu_training_load: 40, _segments: [] });
  const ev = (id, date) => state.events.push({
    id, name: "Fuerza de ejemplo", type: "WeightTraining", category: "WORKOUT",
    start_date_local: `${date}T19:00:00`, description: "",
    moving_time: 2700, distance: null, load: 40, icu_training_load: 40 });
  // Movida: planificada el martes pasado, hecha el miércoles sin evento.
  ev("mov-p1", add(mon, -6)); act("mov-a1", add(mon, -5));
  // Sin robo: la actividad del día siguiente cubre su propia sesión y la
  // del día anterior queda saltada.
  ev("mov-p2", add(mon, -13)); ev("mov-p3", add(mon, -12)); act("mov-a2", add(mon, -12));
  // Dos días de desplazamiento no vale: saltada.
  ev("mov-p4", add(mon, -20)); act("mov-a3", add(mon, -18));
  const mockX = await startMock(state);
  const port = await freePort();
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    const baseX = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
    const ins = await (await fetch(`${baseX}/api/insights`, auth)).json();
    const ad = ins.adherence;
    const sessions = ad.weeks.flatMap(w => w.sessions);
    const byDate = (ds) => sessions.find(s => s.date === ds);
    const moved = byDate(add(mon, -6));
    assert.equal(moved.status, "modificada", "movida al día siguiente = modificada");
    assert.equal(moved.moved, true);
    assert.equal(moved.done_date, add(mon, -5));
    assert.equal(moved.note, "Movida al día siguiente");
    assert.equal(byDate(add(mon, -13)).status, "saltada",
      "la actividad de mañana no se roba de su propia sesión");
    assert.equal(byDate(add(mon, -12)).status, "cumplida");
    assert.equal(byDate(add(mon, -20)).status, "saltada",
      "dos días de desplazamiento no empareja");
    assert.equal(ad.summary.planned, 4);
    assert.equal(ad.summary.done, 1);
    assert.equal(ad.summary.modified, 1);
    assert.equal(ad.summary.missed, 2);
    assert.equal(ad.summary.moved, 1);
    assert.equal(ad.summary.adherence_pct, 50,
      "la movida suma como modificada en el porcentaje");

    // La herramienta del entrenador dice lo mismo, con la nota visible.
    let sid = null, rid = 0;
    const rpcX = async (method, params = {}) => {
      const res = await fetch(`${baseX}/mcp/${TOKEN}`, {
        method: "POST",
        headers: { "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
      });
      sid = res.headers.get("mcp-session-id") || sid;
      const text = await res.text();
      const line = text.split("\n").find(l => l.startsWith("data:"));
      return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
    };
    await rpcX("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "integration-test", version: "1.0.0" } });
    await fetch(`${baseX}/mcp/${TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const body = await rpcX("tools/call",
      { name: "get_consistency_report", arguments: { weeks: 8 } });
    const text = body.result.content.map(c => c.text || "").join("\n");
    assert.match(text, /Movidas al día siguiente: 1/);
    assert.match(text, new RegExp(`hecha el ${add(mon, -5)}`));
    assert.match(text, /"moved":1/);
    assert.match(text, /"note":"Movida al día siguiente"/);
  } finally { childX.kill(); await mockX.close(); }
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  assert.ok(html.includes("x.note") && html.includes("adh-name"),
    "la tarjeta muestra la nota de la sesión movida");
  assert.ok(html.includes("hecha al día siguiente (movida)"),
    "la ayuda de adherencia explica la sesión movida");
});

test("v7.76: bici en km/h y resto final tras parar fuera de los intervalos", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const seg = (secs, speed, hr, type = "WORK") => ({ secs, speed, hr, type });
  const add = (id, type, segments) => {
    const dist = segments.reduce((n, x) => n + x.secs * x.speed, 0);
    const secs = segments.reduce((n, x) => n + x.secs, 0);
    mock.state.activities.push({
      id, name: `Sesión ${id}`, type, trainer: false,
      start_date_local: `${day(-1)}T12:00:00`, distance: Math.round(dist),
      moving_time: secs, elapsed_time: secs, average_speed: dist / secs,
      average_heartrate: 120, max_heartrate: 160, icu_training_load: 50,
      _segments: segments });
  };
  // Bici: bloque, serie corta real de 25 s, descanso rodando y resto final
  // parado de 70+50 s entre parar y finalizar: fuera el resto, serie dentro.
  add("bike-kmh", "Ride", [seg(2400, 7.5, 118), seg(25, 10, 150),
    seg(20, 5, 130, "RECOVERY"), seg(70, 0, 136), seg(50, 0, 136, "RECOVERY")]);
  const det = await (await fetch(`${base}/api/activity/bike-kmh`, auth)).json();
  assert.equal(det.intervals.length, 3, "resto final parado oculto, serie de 25 s visible");
  assert.deepEqual(det.intervals.map(x => x.moving_time), [2400, 25, 20]);
  const speeds = det.streams.points.map(x => x.pace).filter(v => v != null);
  assert.ok(speeds.includes(27) && speeds.includes(36),
    `stream de bici en km/h: ${speeds.slice(0, 3)}`);
  // La misma lista y la misma unidad en el chat.
  const tool = await callTool("get_activity_data",
    { activity_id: "bike-kmh", view: "intervals" });
  assert.match(tool.text, /INTERVALOS \(3\)/);
  assert.match(tool.text, /27,0 km\/h/);
  assert.match(tool.text, /36,0 km\/h/);
  const acts = await callTool("get_activities", { limit: 50 });
  assert.match(acts.text, /Sesión bike-kmh.*km\/h/, "lista de actividades en km/h");
  // Resto final de 3 min parado: fuera. De más de 3 min: se queda.
  add("tail-180", "Run", [seg(600, 3, 140), seg(180, 0, 120, "RECOVERY")]);
  add("tail-200", "Run", [seg(600, 3, 140), seg(200, 0, 120, "RECOVERY")]);
  // Enfriamiento etiquetado como tal, aunque sea parado: se queda.
  add("tail-cooldown", "Run", [seg(600, 3, 140), seg(120, 0, 115, "COOLDOWN")]);
  // Rodillo sin distancia ni velocidad: cola oculta solo hasta 60 s.
  add("tail-indoor-90", "VirtualRide", [seg(2400, 0, 118), seg(90, 0, 130)]);
  add("tail-indoor-55", "VirtualRide",
    [seg(2400, 0, 118), seg(45, 0, 136), seg(10, 0, 136, "RECOVERY")]);
  // Fragmento ínfimo en medio: fuera.
  add("frag-mid", "Run", [seg(600, 3, 140), seg(3, 0, 150), seg(600, 3, 145)]);
  const count = async (id) =>
    (await (await fetch(`${base}/api/activity/${id}`, auth)).json()).intervals.length;
  assert.equal(await count("tail-180"), 1, "3 min parado al final no es un intervalo");
  assert.equal(await count("tail-200"), 2, "más de 3 min parado se muestra");
  assert.equal(await count("tail-cooldown"), 2, "enfriamiento etiquetado se muestra");
  assert.equal(await count("tail-indoor-90"), 2, "sin distancia, 90 s finales se muestran");
  assert.equal(await count("tail-indoor-55"), 1, "sin distancia, resto de 55 s oculto");
  assert.equal(await count("frag-mid"), 2, "fragmento de 3 s en medio oculto");
  // Natación: bloque continuo partido por la detección en tres WORK entre
  // dos pausas reales se fusiona en uno; las pausas se quedan.
  add("swim-merge", "Swim", [seg(540, 475 / 540, 105), seg(20, 0, 110, "RECOVERY"),
    seg(108, 25 / 108, 112), seg(720, 575 / 720, 132), seg(180, 150 / 180, 118),
    seg(20, 0, 125, "RECOVERY"), seg(300, 250 / 300, 130)]);
  const swimDet = await (await fetch(`${base}/api/activity/swim-merge`, auth)).json();
  assert.deepEqual(swimDet.intervals.map(x => x.type),
    ["WORK", "RECOVERY", "WORK", "RECOVERY", "WORK"],
    "WORK seguidos sin pausa fusionados, pausas reales intactas");
  assert.equal(swimDet.intervals[2].moving_time, 108 + 720 + 180);
  assert.equal(swimDet.intervals[2].distance, 25 + 575 + 150);
  // Cliente: velocidad etiquetada y tabla de intervalos sin scroll lateral.
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  for (const needle of ["'Velocidad'", "kmhFmt", "iv-table", "ivTypeEs", "ivDurFmt"])
    assert.ok(html.includes(needle), `falta en la app: ${needle}`);
});

test("v7.77: ritmo medio único y banda HRV estilo reloj", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  // Natación con average_speed de Intervals que excluye paradas: la cifra
  // canónica es distancia/tiempo en movimiento en todas las superficies.
  mock.state.activities.push({
    id: "swim-pace", name: "Natación ritmo único", type: "Swim", trainer: false,
    start_date_local: `${day(-1)}T12:00:00`, distance: 1475,
    moving_time: 1860, elapsed_time: 1891, average_speed: 1475 / 1740,
    average_heartrate: 122, max_heartrate: 152, icu_training_load: 16,
    _segments: [
      { secs: 570, speed: 475 / 570, hr: 105, type: "WORK" },
      { secs: 16, speed: 0, hr: 111, type: "RECOVERY" },
      { secs: 990, speed: 750 / 990, hr: 127, type: "WORK" },
      { secs: 15, speed: 0, hr: 137, type: "RECOVERY" },
      { secs: 269, speed: 250 / 269, hr: 137, type: "WORK" },
    ] });
  const det = await (await fetch(`${base}/api/activity/swim-pace`, auth)).json();
  assert.ok(Math.abs(det.fields.average_speed - 1475 / 1860) < 1e-9,
    "tarjeta: velocidad canónica distancia/tiempo en movimiento");
  for (const iv of det.intervals.filter(x => x.distance > 0))
    assert.ok(Math.abs(iv.average_speed - iv.distance / iv.moving_time) < 1e-9,
      "cada fila: ritmo = su distancia / su tiempo");
  // Rango distinto al del test anterior: la lista se cachea 120 s por rango
  // y swim-pace se acaba de inyectar en el mock.
  const acts = await callTool("get_activities",
    { oldest: day(-2), newest: day(0), limit: 50 });
  assert.match(acts.text, /Natación ritmo único.*2:06 min\/100m/,
    "chat: mismo ritmo medio canónico (1860 s / 1475 m = 2:06/100m)");
  // HRV como el reloj: sin lectura del reloj en este entorno, franja
  // propia de 4 semanas y marcador = media de 7 días (hoy es 45, pero
  // el punto no es hoy), misma en dashboard y briefing.
  const dash = await (await fetch(`${base}/api/dashboard`, auth)).json();
  assert.equal(dash.hrv_band.source, "propio28");
  assert.equal(dash.hrv_band.state, "debajo");
  assert.ok(dash.hrv_band.diff > 0 && dash.hrv_band.today === dash.today.hrv);
  assert.ok(dash.hrv_band.mean7 > dash.hrv_band.today && dash.hrv_band.n7 === 7,
    "marcador: media de 7 días, no el HRV de hoy");
  assert.equal(dash.hrv_band.diff, dash.hrv_band.low - dash.hrv_band.mean7,
    "estado: media de 7 días contra la franja de 4 semanas");
  const briefing = await callTool("get_daily_briefing", {});
  assert.ok(briefing.text.includes(
    `Banda HRV 4 semanas: ${dash.hrv_band.low}–${dash.hrv_band.high} ms (banda propia 4 semanas`),
    "briefing: misma franja y misma fuente que la app");
  assert.ok(briefing.text.includes(
    `HRV media 7 días: ${dash.hrv_band.mean7} ms`),
    "briefing: misma media de 7 días que la tarjeta");
  assert.ok(briefing.text.includes("por debajo de la banda de 4 semanas"),
    "briefing: estado interpretable con los ms de diferencia");
  // v7.77.2: la banda se llama simplemente «banda» en app y chat, sin
  // «equilibrada» ni «Garmin»; la propia sigue distinguiéndose.
  assert.equal(dash.hrv_band.label, "Banda propia 4 semanas");
  assert.ok(!/equilibrad/i.test(briefing.text), "briefing: sin «equilibrada»");
  // Cliente: banda en gráfica, barra en Hoy y media canónica en el detalle.
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  for (const needle of ["hrvBandHtml", "hrv-band-track", "band:d.hrv_band",
      "paceAvg", "avgValue", "ivDurFmt"])
    assert.ok(html.includes(needle), `falta en la app: ${needle}`);
  assert.ok(!/equilibrad/i.test(html), "app: sin «banda equilibrada»");
  const serverSrc = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.ok(!/equilibrad/i.test(serverSrc), "servidor/chat: sin «equilibrada»");
  assert.ok(serverSrc.includes('? "Banda 4 semanas" : "Banda propia 4 semanas"'),
    "etiqueta de banda: «Banda 4 semanas» o «Banda propia 4 semanas»");
});

test("v7.77: cadencia por deporte, misma cifra en app y chat", async () => {
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  // Intervals da rpm de una pierna/pedal: carrera 86 -> 172 pasos/min,
  // bici 85 -> 85 rpm (sin duplicar).
  const add = (id, type, cadence, secs, speed) => mock.state.activities.push({
    id, name: `Sesión ${id}`, type, trainer: false,
    start_date_local: `${day(-1)}T09:00:00`, distance: Math.round(secs * speed),
    moving_time: secs, elapsed_time: secs, average_speed: speed,
    average_heartrate: 130, max_heartrate: 160, average_cadence: cadence,
    icu_training_load: 50,
    _segments: [{ secs, speed, hr: 130, type: "WORK" }] });
  add("cad-bike", "Ride", 85, 3600, 7.5);
  add("cad-run", "Run", 86, 1800, 1000 / 300);
  // Intervalos del chat: bici en rpm sin duplicar, carrera en pasos/min.
  const bikeIv = await callTool("get_activity_data",
    { activity_id: "cad-bike", view: "intervals" });
  assert.match(bikeIv.text, /85 rpm/, "intervalos bici: 85 rpm");
  assert.doesNotMatch(bikeIv.text, /170|spm/, "intervalos bici: ni duplicado ni spm");
  const runIv = await callTool("get_activity_data",
    { activity_id: "cad-run", view: "intervals" });
  assert.match(runIv.text, /172 pasos\/min/, "intervalos carrera: 172 pasos/min");
  // Splits del chat: cabecera con unidad y valores convertidos.
  const bikeSp = await callTool("get_activity_data",
    { activity_id: "cad-bike", view: "splits" });
  assert.match(bikeSp.text, /cad\(rpm\)/);
  assert.match(bikeSp.text, /\n1 .* 85(\n|$)/, "split bici: 85");
  assert.doesNotMatch(bikeSp.text, /170/, "splits bici: sin duplicar");
  const runSp = await callTool("get_activity_data",
    { activity_id: "cad-run", view: "splits" });
  assert.match(runSp.text, /cad\(pasos\/min\)/);
  assert.match(runSp.text, /\n1 .* 172(\n|$)/, "split carrera: 172");
  // Informe post-entreno: misma cifra y unidad que la app.
  const bikePost = await callTool("get_post_workout_report", { activity_id: "cad-bike" });
  assert.match(bikePost.text, /cad 85 rpm/);
  const runPost = await callTool("get_post_workout_report", { activity_id: "cad-run" });
  assert.match(runPost.text, /cad 172 pasos\/min/);
  // Durabilidad (carrera): tercios y caída en pasos/min.
  const dur = await callTool("get_long_run_analysis",
    { activity_id: "long3", compare: false });
  assert.match(dur.text, /cadencia \(pasos\/min\)/);
  assert.match(dur.text, /Cadencia: 172 pasos\/min → 172 pasos\/min/);
  // Eficiencia (solo carreras): 86 rpm -> 172, nunca 344.
  const ins = await (await fetch(`${base}/api/insights`, auth)).json();
  const effCad = ins.charts.efficiency.map(x => x.cadence).filter(v => v != null);
  assert.ok(effCad.length && effCad.every(v => v === 172),
    `eficiencia en pasos/min: ${effCad.slice(0, 3)}`);
  // App: el detalle recibe la cadencia cruda (85) y el cliente convierte por
  // deporte; la gráfica ya no duplica siempre ni etiqueta pasos/min en bici.
  const det = await (await fetch(`${base}/api/activity/cad-bike`, auth)).json();
  assert.equal(det.fields.average_cadence, 85);
  assert.ok(det.streams.points.some(p => p.cad === 85), "stream crudo en rpm");
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  for (const needle of ["cadFactor(f.type)", "cadUnit(f.type)", "cadValue(f.average_cadence,f.type)",
      "pedaladas por minuto (rpm)"])
    assert.ok(html.includes(needle), `falta en la app: ${needle}`);
  assert.ok(!html.includes("p.cad*2"), "la gráfica ya no duplica siempre");
});

test("v7.77.1: el panel parsea y una tarjeta rota no deja la app en negro", async () => {
  // Regresión del incidente v7.77.0: faltaba un «+» al concatenar la nota
  // de la banda HRV ('...de la banda</b></span>':'')<span>Media 30 días)
  // y el SyntaxError dejaba /app en negro con el servidor sano. Este test
  // parsea el script entero: con el código de v7.77.0 falla aquí.
  const { readFileSync } = await import("node:fs");
  const { Script, createContext, runInContext } = await import("node:vm");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(scripts.length >= 1, "dashboard.html lleva su script");
  for (const code of scripts) new Script(code); // lanza si no parsea
  assert.ok(!html.includes(":'')<span>Media 30 días"),
    "la concatenación de la nota HRV lleva su «+»");
  // Defensa de render: safeCard aísla el fallo en su tarjeta y validBand
  // degrada bandas con forma inesperada a «sin banda» (media de 30 días).
  const from = html.indexOf("// Defensa de render");
  const to = html.indexOf("function renderDashboard");
  assert.ok(from > 0 && to > from, "bloque de defensa presente");
  const ctx = createContext({
    console, esc: v => String(v ?? ""),
  });
  runInContext(html.slice(from, to)
    + "\n;globalThis.__t={safeCard,validBand,hrvBandHtml};", ctx);
  const { safeCard, validBand, hrvBandHtml } = ctx.__t;
  const el = { innerHTML: "antes" };
  safeCard(el, () => { throw new Error("dato roto"); });
  assert.match(el.innerHTML, /Sin datos ahora mismo/,
    "la tarjeta que falla degrada, no mata el panel");
  let painted = false;
  safeCard({ innerHTML: "" }, () => { painted = true; });
  assert.ok(painted, "la siguiente tarjeta se pinta igual");
  for (const bad of [null, {}, { low: "70", high: 90, mean7: 80 },
      { low: 90, high: 70, mean7: 80 }, { low: 70, high: 90 },
      { low: 70, high: 90, mean7: null },
      { low: 70, high: 90, today: 80 }])
    assert.equal(hrvBandHtml(bad), null,
      `banda inválida degrada a sin banda: ${JSON.stringify(bad)}`);
  assert.equal(validBand({ low: 70, high: 90 }).low, 70);
  const okHtml = hrvBandHtml({ low: 70, high: 90, mean7: 65, today: 80, label: "Banda de prueba" });
  assert.match(okHtml, /5 ms por debajo/, "banda válida: estado interpretable");
  assert.match(okHtml, /hrv-band-mark/, "banda válida: marcador pintado");
});

test("v7.77.3: Hoy sin «banda» y tabla de intervalos sin solape", async () => {
  const { readFileSync } = await import("node:fs");
  const { createContext, runInContext } = await import("node:vm");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  // Hoy: estado y valores, sin la palabra «banda». La gráfica conserva
  // «Banda» en la leyenda (band.label) y el chat sigue diciéndola.
  const from = html.indexOf("// Defensa de render");
  const to = html.indexOf("function renderDashboard");
  const ctx = createContext({ console, esc: v => String(v ?? "") });
  runInContext(html.slice(from, to)
    + "\n;globalThis.__t={hrvBandHtml};", ctx);
  const { hrvBandHtml } = ctx.__t;
  const dentro = hrvBandHtml({ low: 78, high: 90, mean7: 80, today: 95, label: "Banda 4 semanas" });
  assert.match(dentro, /<b>Dentro<\/b> · 78–90 ms/, "Hoy: dentro, solo valores");
  assert.ok(!/banda/i.test(dentro), "Hoy: sin la palabra «banda»");
  const debajo = hrvBandHtml({ low: 78, high: 90, mean7: 73, today: 95, label: "Banda 4 semanas" });
  assert.match(debajo, /<b>5 ms por debajo<\/b> · 78–90 ms/,
    "Hoy: fuera, cuántos ms y valores");
  assert.ok(!/banda/i.test(debajo), "Hoy: sin «banda» también fuera");
  assert.ok(html.includes("esc(band.label)"),
    "gráfica: la leyenda conserva «Banda» con su rango");
  // Tabla: tiempo compacto m:ss y distancia compacta, que es lo que
  // hace que las columnas quepan sin encimarse (medido en la auditoría).
  const slice = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
  const ctx2 = createContext({});
  runInContext([
    slice("const cap=", "\n"),
    slice("const ivDurFmt=", "const ivDistFmt="),
    slice("const ivDistFmt=", "// El espacio de ancho cero"),
    slice("const ivTypeEs=", "\n"),
  ].join("\n") + "\n;globalThis.__f={ivDurFmt,ivDistFmt,ivTypeEs};", ctx2);
  const { ivDurFmt, ivDistFmt, ivTypeEs } = ctx2.__f;
  assert.equal(ivDurFmt(16), "16 s");
  assert.equal(ivDurFmt(569), "9:29");
  assert.equal(ivDurFmt(990), "16:30");
  assert.equal(ivDurFmt(3930), "65:30");
  assert.equal(ivDistFmt(475, true), "475 m");
  assert.equal(ivDistFmt(7500, false), "7,50 km");
  assert.equal(ivDistFmt(12300, false), "12,3 km");
  assert.equal(ivTypeEs("WORK"), "Trabajo");
  assert.ok(ivTypeEs("WARMUP").includes("\u200b"),
    "Calentamiento puede partir en dos líneas sin guion");
});

test("v7.78.0: cinco efectos de movimiento sin librerías", async () => {
  const { readFileSync } = await import("node:fs");
  const { createContext, runInContext } = await import("node:vm");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  const slice = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));

  // 2+3: countUp con memoria y nearPct, extraídos tal cual del panel.
  // rAF y reloj simulados: cada frame avanza 300 ms.
  let clock = 0; const frames = [];
  const ctx = createContext({
    console, REDUCED: false,
    performance: { now: () => clock },
    requestAnimationFrame: cb => frames.push(cb),
    hms: s => { const t = Math.round(s);
      return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0"); },
  });
  runInContext(slice("const countedVals", "function cascade")
    + "\n;globalThis.__t={countUp,animateCounts,nearPct,animateWhenVisible};", ctx);
  const { countUp, animateCounts, nearPct, animateWhenVisible } = ctx.__t;
  const runFrames = () => { while (frames.length) { clock += 300; frames.shift()(clock); } };

  const el = { textContent: "80" };
  countUp(el, 80, 0, "", { key: "hrv" });
  assert.equal(el.textContent, "0", "primera vez: cuenta desde 0");
  runFrames();
  assert.equal(el.textContent, "80", "cifra final exacta");
  // Refresco silencioso con el mismo valor: sin animación, valor directo.
  countUp(el, 80, 0, "", { key: "hrv" });
  assert.equal(frames.length, 0, "mismo valor: no se repite la animación");
  assert.equal(el.textContent, "80");
  // Cambio real: cuenta desde el valor anterior, no desde 0.
  countUp(el, 84, 0, "", { key: "hrv" });
  assert.equal(el.textContent, "80", "cambio: parte del valor anterior");
  runFrames();
  assert.equal(el.textContent, "84", "cambio: cifra final exacta");

  // Predicción en hms vía data-count: entra desde un minuto antes y
  // termina en el tiempo exacto; repetir el mismo valor no anima.
  const pred = { textContent: "18:47",
    dataset: { count: "1127", countKey: "pred:5000", countFmt: "hms" } };
  const root = { querySelectorAll: () => [pred] };
  animateCounts(root);
  assert.equal(pred.textContent, "17:47", "tiempo: entra desde un minuto antes");
  runFrames();
  assert.equal(pred.textContent, "18:47", "tiempo final exacto");
  animateCounts(root);
  assert.equal(frames.length, 0, "predicción igual: sin animación");

  // 3: cercanía de 180 días, nunca progreso.
  assert.equal(nearPct(352), 0, "a más de 180 días: barra vacía");
  assert.equal(nearPct(180), 0);
  assert.equal(nearPct(90), 50);
  assert.equal(nearPct(0), 100, "el día de la carrera: llena");
  assert.equal(nearPct(null), 0);
  assert.match(html, /goal-near-lab">Cercanía</, "barra etiquetada como cercanía");
  assert.match(html, /últimos 180 días/, "ayuda: cercanía de 180 días");
  assert.match(html, /no tu progreso de entrenamiento/,
    "ayuda: cercanía, nunca progreso");

  // 5: sin IntersectionObserver el arranque es directo (contenido
  // visible por defecto); con observador espera a entrar en pantalla.
  let started = 0;
  animateWhenVisible({}, () => started++);
  assert.equal(started, 1, "sin observador: directo, nada queda oculto");
  assert.match(html, /let prog=1;const played=/,
    "gráfica dibujada completa por defecto");
  assert.match(html, /animateWhenVisible\(el,\(\)=>\{prog=0/,
    "el dibujo animado espera a entrar en pantalla");

  // 2: marcador HRV que se desliza desde su posición anterior.
  const ctx2 = createContext({ console, REDUCED: false,
    esc: v => String(v ?? "") });
  runInContext(slice("// Defensa de render", "function renderDashboard")
    + "\n;globalThis.__t={hrvBandHtml};", ctx2);
  const band = { low: 78, high: 90, mean7: 80, today: 95, label: "Banda 4 semanas" };
  const first = ctx2.__t.hrvBandHtml(band);
  const to = first.match(/data-mark-to="([\d.]+)"/)[1];
  assert.match(first, /style="left:0\.0%"/, "primera vez: entra desde el borde");
  const again = ctx2.__t.hrvBandHtml(band);
  assert.ok(again.includes('style="left:' + to + '%"'),
    "mismo valor: el marcador ya está en su sitio, sin deslizarse");
  assert.match(html, /\.hrv-band-mark\{transition:left/,
    "marcador con transición de left");

  // 1: la luz de borde se retiró en v7.78.1 (ver test siguiente).
  assert.ok(!html.includes("--beam") && !html.includes("beam-off"),
    "sin luz de borde ni su observador");
  assert.match(html, /\.ringwrap svg\{animation:none\}/,
    "sin pulso del anillo: ninguna animación infinita");

  // 4: pastilla de navegación deslizante.
  assert.match(html, /<span class="nav-pill" aria-hidden="true"><\/span>/,
    "pastilla en la navegación");
  assert.match(html, /\.nav-pill\{position:absolute[^}]*transition:transform/,
    "pastilla absoluta que se mueve con transform");
  assert.match(html, /nav button\.on\{background:transparent;box-shadow:none\}/,
    "el fondo activo lo pone la pastilla, no el botón");
  assert.match(html, /moveNavPill\(true\)/, "al cambiar de pestaña se desliza");
  assert.match(html, /addEventListener\('resize',\(\)=>moveNavPill\(false\)\)/,
    "al cambiar el ancho se recoloca sin animación");
  assert.match(html, /addEventListener\('orientationchange'/,
    "al rotar se recoloca sin animación");

  // 5: entrada de tarjetas de Gráficas al hacer scroll.
  assert.match(html, /#view-graficas \.card\.reveal\{animation:riseIn/,
    "tarjeta que entra al llegar a ella");
  assert.match(html, /querySelectorAll\('#view-graficas \.card\[data-chart-id\]'\)/,
    "observador sobre las tarjetas de Gráficas");

  // Sin dependencias nuevas: los efectos son CSS/JS del propio panel.
  const pkg = JSON.parse(readFileSync(
    new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(),
    ["@modelcontextprotocol/sdk", "express", "zod"],
    "sin librerías nuevas para los efectos");
});

test("v7.78.1: sin luz de borde y HRV media 7 días contra 4 semanas", async () => {
  const { readFileSync } = await import("node:fs");
  const { createContext, runInContext } = await import("node:vm");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  const serverSrc = readFileSync(new URL("../server.js", import.meta.url), "utf8");

  // Luz de borde eliminada por completo, sin sustituta infinita.
  for (const gone of ["--beam", "beamSpin", "beam-off", "#hero::before"])
    assert.ok(!html.includes(gone), `sin luz de borde: ${gone}`);
  assert.match(html, /\.ringwrap svg\{animation:none\}/,
    "el pulso del anillo no vuelve");
  // Los otros cuatro efectos se quedan.
  for (const kept of ["hrv-band-mark{transition:left", "goal-near-lab\">Cercanía",
      "nav-pill", "animateWhenVisible"])
    assert.ok(html.includes(kept), `efecto conservado: ${kept}`);

  // Marcador y estado = media de 7 días, aunque hoy esté fuera.
  const slice = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
  const ctx = createContext({ console, REDUCED: false, esc: v => String(v ?? "") });
  runInContext(slice("// Defensa de render", "function renderDashboard")
    + "\n;globalThis.__t={hrvBandHtml};", ctx);
  const { hrvBandHtml } = ctx.__t;
  const dentro = hrvBandHtml({ low: 78, high: 90, mean7: 84, today: 95 });
  assert.match(dentro, /<b>Dentro<\/b> · 78–90 ms/,
    "media 7 días dentro aunque hoy (95) esté por encima");
  assert.match(dentro, /4 semanas · Hoy 95 ms/,
    "franja de 4 semanas y HRV de hoy etiquetados, sin «banda»");
  assert.ok(!/banda/i.test(dentro), "Hoy: sin la palabra «banda»");
  const debajo = hrvBandHtml({ low: 78, high: 90, mean7: 73, today: 87 });
  assert.match(debajo, /<b>5 ms por debajo<\/b> · 78–90 ms/,
    "media 7 días por debajo aunque hoy (87) esté dentro");
  assert.equal(hrvBandHtml({ low: 78, high: 90, today: 87 }), null,
    "sin media de 7 días no hay marcador disfrazado de hoy");

  // Tarjeta: cifra grande = media de 7 días, título con su periodo.
  assert.ok(html.includes("['HRV · 7 días'"), "tarjeta HRV de 7 días");
  assert.ok(html.includes("data-count-key=\"hrv7\""), "cuenta la media de 7 días");
  assert.ok(html.includes("Media 7 días <b>"), "nota de gráfica: media de 7 días");
  assert.ok(html.includes("banda de 4 semanas"), "gráfica: misma franja de 4 semanas");

  // Servidor: media semanal del reloj manda; franja propia de 28 días.
  assert.ok(serverSrc.includes("media_semanal"), "media semanal del reloj");
  assert.ok(serverSrc.includes("addDays(d, -28)"), "franja propia: 28 días previos");
  assert.ok(serverSrc.includes('"propio28"'), "fuente propia de 4 semanas");
  assert.ok(!serverSrc.includes("propio30"), "sin franja propia de 30 días");
  assert.ok(serverSrc.includes("HRV media 7 días:"), "briefing: media de 7 días");
  assert.ok(serverSrc.includes("Banda HRV 4 semanas:"), "briefing: franja de 4 semanas");
});

test("v7.78.2: sesión hecha visible para el entrenador y molestia del chat registrada", async () => {
  const state = createState();
  state.activities = []; state.events = [];
  const act = (id, offset, name, type, secs) => state.activities.push({
    id, name, type, trainer: type === "VirtualRide",
    start_date_local: `${day(offset)}T18:00:00`, distance: type === "Swim" ? 750 : 0,
    moving_time: secs, elapsed_time: secs, average_speed: 0,
    average_heartrate: 120, max_heartrate: 140, icu_training_load: 40, _segments: [] });
  const ev = (id, offset, name, type, secs) => state.events.push({
    id, name, type, category: "WORKOUT",
    start_date_local: `${day(offset)}T19:00:00`, description: "",
    moving_time: secs, distance: null, load: 40, icu_training_load: 40 });
  // El caso reportado: bici estática planificada ayer y hecha ayer.
  ev("ev-bike", -1, "Bici estática 40 min", "Ride", 2400);
  act("act-bike", -1, "Bici estática", "VirtualRide", 2400);
  // Carrera movida al día siguiente, natación modificada, fuerza hecha.
  ev("ev-run", -3, "Rodaje de ejemplo", "Run", 2700);
  act("act-run", -2, "Rodaje de ejemplo", "Run", 2700);
  ev("ev-swim", -4, "Natación de ejemplo", "Swim", 2400);
  act("act-swim", -4, "Natación en piscina", "Swim", 1200);
  ev("ev-strength", -5, "Fuerza de ejemplo", "WeightTraining", 2700);
  act("act-strength", -5, "Fuerza de ejemplo", "WeightTraining", 2700);
  // Saltada de verdad y duda de emparejamiento (actividad de otro tipo).
  ev("ev-missed", -8, "Series de ejemplo", "Run", 3600);
  ev("ev-doubt", -10, "Fuerza dudosa", "WeightTraining", 2700);
  act("act-doubt", -10, "Sesión genérica", "Workout", 2700);
  ev("ev-future", 2, "Rodaje futuro", "Run", 2700);

  // Mock de Anthropic que NO llama a ninguna herramienta: si el registro
  // de la molestia dependiera del modelo, no se registraría.
  const anthropicRequests = [];
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    anthropicRequests.push(json);
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const usage = { input_tokens: 100, output_tokens: 50,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: 0 } };
    const all = JSON.stringify(json.messages || "");
    const text = all.includes("Corrección interna")
      ? "Mañana toca rodaje futuro."
      : all.includes("mañana")
        ? "La sesión de mañana (ID 987654321) sigue puesta."
        : "Anotado. Hoy descanso y mañana reevaluamos.";
    return send({ content: [{ type: "text", text }], stop_reason: "end_turn", usage });
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const mockX = await startMock(state);
  const port = await freePort();
  const baseX = `http://127.0.0.1:${port}`;
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), TIMEZONE: "UTC",
      INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "400",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN, TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
    let sid = null, rid = 0;
    const rpcX = async (method, params = {}) => {
      const res = await fetch(`${baseX}/mcp/${TOKEN}`, {
        method: "POST",
        headers: { "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
      });
      sid = res.headers.get("mcp-session-id") || sid;
      const text = await res.text();
      const line = text.split("\n").find(l => l.startsWith("data:"));
      return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
    };
    await rpcX("initialize", { protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "integration-test", version: "1.0.0" } });
    await fetch(`${baseX}/mcp/${TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const toolText = async (name, args) => {
      const body = await rpcX("tools/call", { name, arguments: args });
      return body.result.content.map(c => c.text || "").join("\n");
    };

    // get_events cruza con actividades: la bici hecha ya no parece pendiente.
    const evText = await toolText("get_events",
      { start_date: day(-10), end_date: day(2) });
    assert.match(evText, /Bici estática 40 min.*✅ hecha el/,
      "bici estática hecha visible para el entrenador");
    assert.match(evText, new RegExp(`Rodaje de ejemplo.*✅ hecha el ${day(-2)} \\(movida al día siguiente`),
      "carrera movida: hecha al día siguiente");
    assert.match(evText, /Natación de ejemplo.*✅ hecha el .*modificada/,
      "natación modificada");
    assert.match(evText, /Fuerza de ejemplo.*✅ hecha el/, "fuerza hecha");
    assert.match(evText, /Series de ejemplo.*❌ no hecha/, "saltada de verdad");
    assert.match(evText, /Fuerza dudosa.*⚠️ sin emparejar.*Sesión genérica/,
      "duda de emparejamiento dicha como duda");
    assert.match(evText, /Rodaje futuro.*📅 planificada/, "futura planificada");
    assert.match(evText, /no preguntes si se hizo ni ofrezcas moverla o borrarla/);

    // Rango solo futuro: cero lecturas de actividades.
    const actsReqs = () => mockX.requests.filter(r => r.path.endsWith("/activities")).length;
    const beforeFuture = actsReqs();
    await toolText("get_events", { start_date: day(1), end_date: day(7) });
    assert.equal(actsReqs(), beforeFuture,
      "get_events solo futuro no lee actividades");

    // Molestia contada en el chat con intensidad: queda registrada en el
    // panel aunque el modelo no llame a log_pain.
    const chat = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Tengo el tibial en 3/10" }) });
    assert.equal(chat.status, 200);
    const chatData = await chat.json();
    assert.ok(chatData.tools_used.includes("log_pain"),
      "el servidor registra la molestia contada");
    const todayW = state.wellness.find(w => w.id === day(0));
    assert.match(todayW.comments || "", /\[pain\] zone=tibial_anterior intensity=3/,
      "registro [pain] en el wellness de hoy");
    const ins = await (await fetch(`${baseX}/api/insights`,
      { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    const tibial = (ins.risk_panel.pain_zones || [])
      .find(z => z.zone === "tibial_anterior");
    assert.ok(tibial, "el panel muestra la zona tibial");
    assert.equal(tibial.last, 3, "panel: tibial 3/10 de hoy");
    assert.equal(tibial.last_date, day(0));
    // El modelo recibió el registro verificado inyectado.
    assert.match(JSON.stringify(anthropicRequests[0].system),
      /Molestia registrada y verificada/);

    // Sin intensidad no se inventa registro; en hipotético tampoco.
    const painCount = () => (todayW.comments.match(/\[pain\]/g) || []).length;
    const n0 = painCount();
    for (const msg of ["Me duele el tibial", "¿Es normal tener el tibial en 3/10?"]) {
      const r = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
        body: JSON.stringify({ message: msg }) });
      assert.equal(r.status, 200);
    }
    assert.equal(painCount(), n0, "sin intensidad o en hipotético no se registra");

    // ID interno en la respuesta: la guarda lo retiene y se reescribe.
    const idChat = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "¿Qué toca mañana?" }) });
    const idData = await idChat.json();
    assert.doesNotMatch(idData.reply, /987654321|ID \d/,
      "sin IDs internos en la respuesta al atleta");
  } finally {
    childX.kill(); await mockX.close();
    await new Promise(r => anthropic.close(r));
  }
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  assert.ok(html.includes("writeTools") && html.includes("loadInsights();load();"),
    "tras escribir el chat, el panel se refresca sin recargar a mano");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(srv, /Nunca preguntes si hizo una sesión que conste hecha\/modificada/);
  assert.match(srv, /no se los enseñes al atleta salvo que te los pida/);
});

test("v7.78.2 auditoría: el chat añade y edita todos los campos de la app", async () => {
  const { readFileSync } = await import("node:fs");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  // Matriz verificable: cada campo del perfil tiene cobertura de chat
  // (update_app_profile) y cada superficie editable su herramienta. Un
  // campo nuevo en PROFILE_SECTIONS sin cobertura rompe este test.
  const sectionsBlock = srv.slice(srv.indexOf("const PROFILE_SECTIONS"),
    srv.indexOf("const PROFILE_LEGACY_MERGE"));
  const fieldKeys = [...sectionsBlock.matchAll(/\[\"([a-z_]+)\", \"[^\"]+\", \"(?:text|textarea)\"\]/g)]
    .map(m => m[1]);
  assert.equal(fieldKeys.length, 27, "27 campos de perfil en 9 secciones");
  assert.equal(new Set(fieldKeys).size, 27, "sin claves duplicadas");
  const writeTools = [...srv.matchAll(/srv\.tool\("((?:update|create|delete|log)_[a-z_]+)"/g)]
    .map(m => m[1]);
  for (const tool of ["update_app_profile", "log_pain", "update_pain_record",
      "delete_pain_record", "update_activity", "log_fueling", "create_events",
      "update_event", "delete_event", "update_wellness", "update_sport_settings",
      "update_race_prep_notes"])
    assert.ok(writeTools.includes(tool), `superficie sin herramienta de chat: ${tool}`);
  assert.match(srv, /Guarda lo que cuenta hablando, en el mismo turno/);

  // Perfil: añadir los 27 campos de una vez y verlos en la app; editar
  // uno conserva los demás.
  const fields = Object.fromEntries(fieldKeys.map(k => [k, `Valor de ejemplo ${k}`]));
  const upd = await callTool("update_app_profile", { fields });
  assert.match(upd.text, /✅|actualizado/i);
  const prof = await (await fetch(`${base}/api/profile`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  for (const k of fieldKeys)
    assert.equal(prof.profile[k], `Valor de ejemplo ${k}`, `perfil visible: ${k}`);
  await callTool("update_app_profile", { fields: { peso_kg: "71,5" } });
  const prof2 = await (await fetch(`${base}/api/profile`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(prof2.profile.peso_kg, "71,5");
  assert.equal(prof2.profile.nombre, "Valor de ejemplo nombre",
    "editar un campo conserva el resto");

  // Molestias: registrar, editar y borrar desde el chat.
  const lp = await callTool("log_pain", { zone: "rodilla", intensity: 4 });
  assert.match(lp.text, /registrada y verificada/);
  const up = await callTool("update_pain_record",
    { date: day(0), zone: "rodilla", intensity: 2 });
  assert.match(up.text, /actualizado y verificado.*rodilla 2\/10/);
  const del = await callTool("delete_pain_record", { date: day(0), zone: "rodilla" });
  assert.match(del.text, /borrado y verificado/);

  // Diario post-entreno: línea [diario] visible en la actividad.
  const diary = await callTool("update_activity",
    { activity_id: "quality1", rpe: 8, diary_note: "series: completadas · piernas: pesadas" });
  assert.match(diary.text, /actualizada y verificada.*diario/);
  const act = mock.state.activities.find(a => a.id === "quality1");
  assert.match(act.description || "", /\[diario\] series: completadas/);

  // Calendario: editar hora, tipo y distancia como el editor de la app.
  const evUpd = await callTool("update_event",
    { event_id: "ev-tomorrow", time: "07:30", type: "Ride", distance_km: 25 });
  assert.match(evUpd.text, /actualizado y verificado/);
  const evBack = mock.state.events.find(e => e.id === "ev-tomorrow");
  assert.equal(evBack.type, "Ride");
  assert.equal(evBack.distance, 25000);
  assert.match(evBack.start_date_local, /T07:30/);

  // Wellness, umbrales y nutrición: confirmación solo tras verificar.
  const well = await callTool("update_wellness", { date: day(0), weight: 71.5 });
  assert.match(well.text, /actualizado y verificado/);
  const fuel = await callTool("log_fueling", { carbs_g: 80, gels: 2, gel_carbs_g: 40 });
  assert.match(fuel.text, /registrada y verificada/);
  const sport = await callTool("update_sport_settings", { lthr: 171 });
  assert.match(sport.text, /actualizados y verificados/);
  assert.match(sport.text, /Sincroniza también el perfil/);

  // Notas del histórico de carrera.
  const notes = await callTool("update_race_prep_notes",
    { race_date: day(-30), notes: "Lección de ejemplo: salir conservador." });
  assert.match(notes.text, /actualizadas y verificadas/);
  const stored = mock.state.wellness.find(w => w.id === "2000-01-03");
  assert.match(stored?.comments || "", /salir conservador/);
});


test("v7.79.0: carga de impacto, freno por nivel absoluto y molestia a 0", async () => {
  const jsonOf = (text) => JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
  const act = (id, off, type, load) => ({ id, name: `Sesión de ejemplo ${id}`, type,
    start_date_local: `${day(off)}T18:00:00`, distance: 10000, moving_time: 3600,
    elapsed_time: 3600, icu_training_load: load, description: "" });
  // Semana previa casi parada + semana de bici/natación (carga 50, sin
  // running): el % se dispara pero el nivel de impacto es bajo, sin ámbar.
  mock.state.activities.push(
    act("impact-prev-ride", -170, "Ride", 10),
    act("impact-ride", -163, "Ride", 30),
    act("impact-swim", -161, "Swim", 20));
  // Molestia: media reciente mayor que la anterior pero último registro 0/10.
  mock.state.wellness.push(
    { id: day(-180), comments: "[pain] zone=tibial_anterior intensity=1" },
    { id: day(-178), comments: "[pain] zone=tibial_anterior intensity=1" },
    { id: day(-165), comments: "[pain] zone=tibial_anterior intensity=3" },
    { id: day(-163), comments: "[pain] zone=tibial_anterior intensity=3" },
    { id: day(-160), comments: "[pain] zone=tibial_anterior intensity=0" });
  const low = await callTool("get_injury_risk", { days: 28, date: day(-160) });
  const lowJson = jsonOf(low.text);
  assert.equal(lowJson.metrics.weekly_load, 50);
  assert.equal(lowJson.metrics.impact_load, 13, "bici 30×0,3 + natación 20×0,2");
  assert.ok(lowJson.metrics.impact_load < lowJson.metrics.weekly_load / 3);
  assert.equal(lowJson.metrics.run_load, 0);
  assert.deepEqual(lowJson.metrics.load_by_sport, { ride: 30, swim: 20 });
  assert.ok(!lowJson.reasons.some(r => /tensión/i.test(r)),
    `sin motivo de tensión con nivel bajo: ${lowJson.reasons}`);
  assert.equal(lowJson.risk, "green", `sin ámbar por retomar sin impacto: ${lowJson.reasons}`);
  const tibial = lowJson.pain.find(z => z.zone === "tibial_anterior");
  assert.equal(tibial.last, 0);
  assert.notEqual(tibial.trend, "empeora", "con último 0/10 la tendencia no empeora");
  assert.ok(!lowJson.reasons.some(r => /va a peor/.test(r)), "sin punto por va a peor a 0/10");
  assert.match(low.text, /tensión de impacto/);
  assert.match(low.text, /por deporte: bici 30 · natación 20/);

  // Salto real de running con tensión de impacto alta: sí suma.
  mock.state.activities.push(
    act("impact-run-prev-1", -142, "Run", 30),
    act("impact-run-prev-2", -140, "Run", 30),
    act("impact-run-prev-3", -138, "Run", 30),
    act("impact-run-1", -135, "Run", 60),
    act("impact-run-2", -133, "Run", 60),
    act("impact-run-3", -131, "Run", 60));
  const high = jsonOf((await callTool("get_injury_risk", { days: 28, date: day(-130) })).text);
  assert.equal(high.metrics.run_load, 180);
  assert.equal(high.metrics.impact_load, 180, "running pondera 1,0");
  assert.ok(high.metrics.strain_impact >= 100 && high.metrics.strain_impact_prev >= 30,
    `niveles relevantes: ${high.metrics.strain_impact}/${high.metrics.strain_impact_prev}`);
  assert.ok(high.reasons.some(r => /^Tensión de impacto \+\d+%/.test(r)),
    `salto real de impacto suma: ${high.reasons}`);
});


test("v7.80.0: bici sin distancia, editar notas y chat que no pregunta el RPE", async () => {
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  mock.state.activities.push({ id: "bike-static-1", name: "Bici estática de ejemplo",
    type: "VirtualRide", start_date_local: `${day(-1)}T18:00:00`, distance: 0,
    moving_time: 3600, elapsed_time: 3600, icu_training_load: 40,
    description: "Nota previa que no se toca" });
  // Sin distancia introducida no se inventa nada.
  let d = await (await fetch(`${base}/api/activity/bike-static-1`, { headers: auth })).json();
  assert.ok(!d.fields.distance, "sin distancia manual no hay distancia");
  assert.equal(d.manual_distance_km, null);
  // Formulario con 25 km en 60 min.
  let r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify({ activity_id: "bike-static-1", sport: "bici", rpe: 6, feel: 3,
      series: "Como estaba previsto", answers: { legs: "Bien", comfort: "Bien" },
      distance_km: 25, note: "Primera nota" }) });
  assert.equal(r.status, 200);
  const saved = await r.json();
  assert.equal(saved.distance_km, 25);
  assert.equal(saved.avg_speed_kmh, 25, "25 km en 60 min = 25,0 km/h");
  d = await (await fetch(`${base}/api/activity/bike-static-1`, { headers: auth })).json();
  assert.equal(d.fields.distance, 25000, "detalle: 25,0 km");
  assert.equal(Math.round(d.fields.average_speed * 3.6 * 10) / 10, 25,
    "detalle: velocidad media 25,0 km/h");
  assert.equal(d.manual_distance_km, 25);
  assert.equal(d.review_prefill.rpe, 6, "precarga con el RPE guardado");
  assert.equal(d.review_prefill.answers.legs, "Bien");
  assert.match(d.notes.diary, /distancia manual: 25 km/);
  assert.match(d.notes.notes, /Nota previa que no se toca/);
  // El chat lee lo mismo: distancia manual, velocidad, RPE y diario.
  const acts = await callTool("get_activities", { limit: 5 });
  assert.match(acts.text, /25\.00 km \(manual\)/);
  assert.match(acts.text, /RPE 6/);
  assert.match(acts.text, /diario:/);
  // Editar: cambia nota y RPE, misma distancia; sin duplicar líneas.
  r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify({ activity_id: "bike-static-1", sport: "bici", edit: true,
      rpe: 7, feel: 2, series: "Como estaba previsto",
      answers: { legs: "Cargadas", comfort: "Bien" }, distance_km: 25,
      note: "Nota corregida" }) });
  assert.equal(r.status, 200);
  d = await (await fetch(`${base}/api/activity/bike-static-1`, { headers: auth })).json();
  assert.equal(d.review_prefill.rpe, 7, "RPE editado");
  assert.equal(d.review_prefill.answers.legs, "Cargadas");
  assert.match(d.notes.diary, /Nota corregida/);
  assert.doesNotMatch(d.notes.diary, /Primera nota/, "la nota vieja se sustituye");
  assert.match(d.notes.notes, /Nota previa que no se toca/, "notas ajenas intactas");
  const stored = mock.state.activities.find(a => a.id === "bike-static-1");
  assert.equal((stored.description.match(/\[diario\]/g) || []).length, 1,
    "una sola línea [diario] tras editar");
  const w = mock.state.wellness.find(x => x.id === day(-1));
  assert.equal(((w?.comments || "").match(/\[review\] activity=bike-static-1/g) || []).length, 1,
    "una sola línea [review] tras editar");
  // Regla del chat en el prompt servido y botón de edición en el detalle.
  const dash = await (await fetch(`${base}/app`, { headers: auth })).text();
  assert.match(dash, /Editar notas/);
  assert.match(dash, /Distancia \(km\)/);
  const { readFileSync } = await import("node:fs");
  const serverSrc = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(serverSrc, /Antes de preguntar, consulta la app/);
  assert.match(serverSrc, /Preguntar el RPE de una sesión cuyo formulario ya rellenó es un error/);
});

test("v7.80.2: molestia del chat visible en el panel al instante, sin reapertura", async () => {
  const state = createState();
  // Modelo que afirma «anotado» sin llamar a ninguna herramienta, y que
  // ni con la corrección interna cambia: la guarda final debe impedir
  // entregar esa afirmación sin respaldo.
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj)); };
    const usage = { input_tokens: 100, output_tokens: 50,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: 0 } };
    return send({ content: [{ type: "text", text: "Ya lo he anotado." }],
      stop_reason: "end_turn", usage });
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const mockX = await startMock(state);
  const port = await freePort();
  const baseX = `http://127.0.0.1:${port}`;
  const childX = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), TIMEZONE: "UTC",
      INTERVALS_API_KEY: "test-key", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockX.url, INTERVALS_TIMEOUT_MS: "3000",
      INTERVALS_MIN_GAP_MS: "0", INTERVALS_SOFT_START_MS: "0",
      MCP_AUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: "test-anthropic-key",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const getInsights = async () => (await fetch(`${baseX}/api/insights`,
    { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const zoneOf = (ins, zone) => (ins.risk_panel.pain_zones || []).find(z => z.zone === zone);
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseX}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // Panel ya cargado una vez (pestaña Gráficas abierta).
    const ins0 = await getInsights();
    assert.ok(!zoneOf(ins0, "pie"), "sin molestia de pie al principio");

    // Carrera que cazó el fallo: un cálculo de insights empieza ANTES de
    // registrar (su lectura de wellness captura el estado anterior y
    // tarda), el chat registra durante ese cálculo, y el panel pedido
    // justo después debe incluir lo nuevo, no la copia anterior como
    // fresca. Dos molestias en un mensaje, una con «sigue a».
    state.fail.push({ method: "GET", includes: `oldest=${day(-180)}`,
      remaining: 1, delayMs: 2500, snapshot: true });
    // Invalida insights con una escritura de app para forzar recálculo.
    const warm = await fetch(`${baseX}/api/pain`, { method: "POST", headers: auth,
      body: JSON.stringify({ date: day(0), zone: "rodilla", intensity: 1 }) });
    assert.equal(warm.status, 200);
    const slowInsights = getInsights(); // cálculo en vuelo, wellness retenido
    // Espera a que la lectura retenida llegue al mock: así el registro
    // del chat ocurre seguro durante ese cálculo.
    for (let i = 0; i < 100 && !mockX.requests.some(r =>
      r.method === "GET" && r.url.includes(`oldest=${day(-180)}`)); i++)
      await new Promise(r => setTimeout(r, 50));
    const chat = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Hoy el pie derecho está a 4/10 y el tibial sigue a 3/10" }) });
    assert.equal(chat.status, 200);
    const chatData = await chat.json();
    assert.equal(chatData.wrote, true, "escritura verificada en el turno");
    assert.equal(chatData.tools_used.filter(t => t === "log_pain").length >= 1, true);
    const todayW = state.wellness.find(w => w.id === day(0));
    assert.match(todayW.comments || "", /\[pain\] zone=pie_derecho intensity=4/,
      "pie registrado hoy");
    assert.match(todayW.comments || "", /\[pain\] zone=tibial_anterior intensity=3/,
      "tibial registrado hoy");
    // El cálculo que empezó antes y el pedido inmediatamente después:
    // ambos deben acabar mostrando lo nuevo, sin reapertura.
    const insSlow = await slowInsights;
    assert.equal(zoneOf(insSlow, "pie")?.last, 4,
      "el cálculo en vuelo no sirve la copia anterior como fresca");
    assert.equal(zoneOf(insSlow, "tibial_anterior")?.last, 3);
    const ins1 = await getInsights();
    assert.equal(zoneOf(ins1, "pie")?.last, 4, "panel inmediato: pie 4/10");
    assert.equal(zoneOf(ins1, "pie")?.last_date, day(0), "panel: fecha de hoy");
    assert.equal(ins1.stale_at, null, "panel fresco, sin etiqueta de copia");

    // Zona nueva en la captura determinista («sóleo»).
    const chat2 = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Me molesta el sóleo, un 4/10" }) });
    assert.equal(chat2.status, 200);
    const ins2 = await getInsights();
    assert.equal(zoneOf(ins2, "soleo")?.last, 4, "sóleo registrado y visible");

    // Frase que se escapa (sin zona conocida) + modelo que afirma
    // «anotado» sin escribir: la respuesta entregada no lo afirma y no
    // aparece ningún registro inventado.
    const painBefore = (todayW.comments.match(/\[pain\]/g) || []).length;
    const chat3 = await fetch(`${baseX}/api/chat/message`, { method: "POST", headers: auth,
      body: JSON.stringify({ message: "Tengo una molestia rara 5/10" }) });
    assert.equal(chat3.status, 200);
    const chat3Data = await chat3.json();
    assert.doesNotMatch(chat3Data.reply, /ya lo he anotado/i,
      "sin afirmación de registro sin respaldo");
    assert.match(chat3Data.reply, /no lo doy por anotado|no consta/i,
      "dice que no consta guardado");
    assert.equal((todayW.comments.match(/\[pain\]/g) || []).length, painBefore,
      "ningún registro inventado");

    // Escrituras concurrentes por vías distintas no se pisan.
    const [c1, c2] = await Promise.all([
      fetch(`${baseX}/api/pain`, { method: "POST", headers: auth,
        body: JSON.stringify({ date: day(0), zone: "tobillo", intensity: 2 }) }),
      fetch(`${baseX}/api/pain`, { method: "POST", headers: auth,
        body: JSON.stringify({ date: day(0), zone: "cadera", intensity: 1 }) }),
    ]);
    assert.equal(c1.status, 200); assert.equal(c2.status, 200);
    const ins3 = await getInsights();
    assert.equal(zoneOf(ins3, "tobillo")?.last, 2, "tobillo concurrente presente");
    assert.equal(zoneOf(ins3, "cadera")?.last, 1, "cadera concurrente presente");
    assert.equal(zoneOf(ins3, "pie")?.last, 4, "lo anterior sigue presente");
  } finally {
    childX.kill(); await mockX.close();
    await new Promise(r => anthropic.close(r));
  }
  // Cliente: copia etiquetada con hora y reintento, revalidación al
  // abrir la pestaña y service worker versionado con recarga al cambiar.
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../dashboard.html", import.meta.url), "utf8");
  assert.match(html, /if\(d\.stale_at\)\{showCacheNote\(Date\.parse\(d\.stale_at\)\)/,
    "copia de insights etiquetada con su hora");
  assert.match(html, /insightsLastFetch>15000\)loadInsights\(\)/,
    "revalida al volver a la pestaña");
  assert.match(html, /r\.wrote\|\|/, "refresco tras escritura verificada");
  assert.match(html, /controllerchange/, "recarga al cambiar el service worker");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.match(srv, /app-shell-\$\{VERSION\}/, "shell versionado por versión");
  assert.match(srv, /appendPainRecord/, "una sola vía de registro de molestias");
});


test("v7.81.0: carrera corta no es tirada larga y desplegable de molestias", async () => {
  const jsonOf = (text) => JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  // Fechas fijas verificadas (semanas lunes-domingo, 2023, aisladas de
  // los fixtures relativos): 8 ene, 12 feb, 12 mar, 9/16 abr y 7/14 may
  // de 2023 son domingo; 10 may miércoles y 12 may viernes.
  const run = (id, date, km, mins, load = 20) => ({ id,
    name: `Carrera de ejemplo ${id}`, type: "Run",
    start_date_local: `${date}T18:00:00`, distance: Math.round(km * 1000),
    moving_time: mins * 60, elapsed_time: mins * 60,
    icu_training_load: load, description: "" });
  mock.state.activities.push(
    run("v781-corta", "2023-01-08", 5.4, 30),
    run("v781-larga-km", "2023-02-12", 16, 85, 90),
    run("v781-larga-min", "2023-03-12", 12, 95, 80),
    run("v781-salto-prev", "2023-04-09", 5, 30),
    run("v781-salto-corta", "2023-04-16", 8, 45, 25),
    run("v781-salto-prev10", "2023-05-07", 10, 55, 50),
    run("v781-salto-vol1", "2023-05-10", 14, 75, 60),
    run("v781-salto-vol2", "2023-05-12", 14, 75, 60),
    run("v781-salto-larga", "2023-05-14", 16, 85, 70));

  // Captura reproducida: única carrera 5,4 km, 100 % del volumen.
  const corta = await callTool("get_injury_risk", { days: 28, date: "2023-01-08" });
  const cortaJ = jsonOf(corta.text);
  assert.equal(cortaJ.metrics.longest_km, 5.4);
  assert.equal(cortaJ.metrics.longest_minutes, 30);
  assert.equal(cortaJ.metrics.longest_share_pct, 100);
  assert.equal(cortaJ.metrics.weekly_run_km, 5.4);
  assert.equal(cortaJ.metrics.longest_is_long_run, false,
    "5,4 km en 30 min no es tirada larga");
  assert.equal(cortaJ.score, 0, `sin puntos por la carrera corta: ${cortaJ.reasons}`);
  assert.ok(!cortaJ.reasons.some(r => /tirada larga/i.test(r)),
    `sin motivo de tirada larga: ${cortaJ.reasons}`);
  assert.match(corta.text, /carrera más larga 5\.4 km/);
  assert.doesNotMatch(corta.text, /tirada larga 5\.4 km/);
  const cortaWeek = cortaJ.weeks[cortaJ.weeks.length - 1];
  assert.equal(cortaWeek.is_long_run, false);
  assert.equal(cortaWeek.longest_minutes, 30);

  // Tirada real por km: 16 km única carrera, 100 % => motivo y +0,5.
  const largaKm = jsonOf((await callTool("get_injury_risk",
    { days: 28, date: "2023-02-12" })).text);
  assert.equal(largaKm.metrics.longest_is_long_run, true);
  assert.equal(largaKm.score, 0.5, `solo el share: ${largaKm.reasons}`);
  assert.ok(largaKm.reasons.some(r =>
    r === "La tirada larga es el 100% del volumen semanal"));

  // Tirada real por duración: 12 km en 95 min califica igual.
  const largaMin = jsonOf((await callTool("get_injury_risk",
    { days: 28, date: "2023-03-12" })).text);
  assert.equal(largaMin.metrics.longest_km, 12);
  assert.equal(largaMin.metrics.longest_minutes, 95);
  assert.equal(largaMin.metrics.longest_is_long_run, true,
    "12 km en 95 min es tirada larga por duración");
  assert.equal(largaMin.score, 0.5);
  assert.ok(largaMin.reasons.some(r => /tirada larga es el 100%/.test(r)));

  // Salto 5 -> 8 km: la actual no es tirada larga, no suma.
  const saltoCorto = jsonOf((await callTool("get_injury_risk",
    { days: 28, date: "2023-04-16" })).text);
  assert.equal(saltoCorto.metrics.longest_is_long_run, false);
  assert.ok(!saltoCorto.reasons.some(r => /salto de tirada/i.test(r)),
    `sin salto con carrera corta: ${saltoCorto.reasons}`);
  assert.equal(saltoCorto.score, 0);

  // Salto 10 -> 16 km con volumen (44 km, share 36 %): suma el salto,
  // sin punto de share.
  const saltoLargo = jsonOf((await callTool("get_injury_risk",
    { days: 28, date: "2023-05-14" })).text);
  assert.equal(saltoLargo.metrics.longest_is_long_run, true);
  assert.equal(saltoLargo.metrics.weekly_run_km, 44);
  assert.equal(saltoLargo.metrics.longest_share_pct, 36);
  assert.ok(saltoLargo.reasons.some(r =>
    r === "Salto de tirada larga: 16 km frente a 10 km"),
    `salto real suma: ${saltoLargo.reasons}`);
  assert.ok(!saltoLargo.reasons.some(r => /volumen semanal/.test(r)),
    "share 36 % no suma el 0,5");
  assert.equal(saltoLargo.score, 1, `solo el salto: ${saltoLargo.reasons}`);

  // Página: tarjeta, desplegable y sin Running duplicado.
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of ["Carrera más larga", "aún no es tirada larga",
    "longest_is_long_run", "m.longest_km>=15",
    "No registrar", "Sin molestias", "Otra zona nueva…",
    '<select id="painzone"', '<select id="painint"', "0 · resuelta",
    "function knownPainOptions", "knownPainLoaded", "Último registro:",
    "15 km o 90 min"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
  assert.ok(!page.includes('<input id="painzone"'),
    "la zona ya no es texto libre como vía principal");
  assert.ok(!page.includes("' · Running '+(m.run_load"),
    "Carga 7 días sin Running duplicado");
  assert.ok(page.includes("bySport"), "desglose por deporte conservado");

  // Formulario con zona conocida a 0: registra resuelta y no duplica.
  const reviewAct = (id) => ({ id, name: `Sesión de ejemplo ${id}`,
    type: "Run", start_date_local: `${day(0)}T18:00:00`, distance: 8000,
    moving_time: 2400, elapsed_time: 2400, icu_training_load: 40,
    description: "" });
  mock.state.activities.push(reviewAct("v781-review-zero"),
    reviewAct("v781-review-none"), reviewAct("v781-review-bad"));
  const todayW = () => mock.state.wellness.find(w => w.id === day(0));
  const painCount = () => ((todayW()?.comments || "").match(/\[pain\]/g) || []).length;

  const zeroBody = { activity_id: "v781-review-zero", sport: "running",
    rpe: 6, feel: 3, series: "Como estaba previsto", answers: {},
    note: "Nota de ejemplo", pain_zone: "zona_de_ejemplo", pain_intensity: 0 };
  let r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify(zeroBody) });
  assert.equal(r.status, 200);
  let saved = await r.json();
  assert.deepEqual(
    { zone: saved.pain.zone, intensity: saved.pain.intensity,
      duplicate: saved.pain.duplicate, verified: saved.pain.verified },
    { zone: "zona_de_ejemplo", intensity: 0, duplicate: false, verified: true },
    "respuesta pain con 0 verificado");
  assert.match(todayW().comments,
    /\[pain\] zone=zona_de_ejemplo intensity=0 moment=despues/);
  r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify(zeroBody) });
  assert.equal(r.status, 200);
  saved = await r.json();
  assert.equal(saved.pain.duplicate, true, "reintento deduplicado");
  assert.equal(((todayW().comments || "")
    .match(/\[pain\] zone=zona_de_ejemplo intensity=0 moment=despues/g) || []).length, 1,
    "una sola línea [pain] a 0 tras reintentar");
  const zeroAct = mock.state.activities.find(a => a.id === "v781-review-zero");
  assert.equal(((zeroAct.description || "").match(/\[diario\]/g) || []).length, 1,
    "diario sin duplicar al reintentar");
  assert.equal(((todayW().comments || "")
    .match(/\[review\] activity=v781-review-zero/g) || []).length, 1,
    "review sin duplicar al reintentar");

  // Sin zona: no se crea [pain] y la respuesta lleva pain null.
  const beforeNone = painCount();
  r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify({ activity_id: "v781-review-none", sport: "running",
      rpe: 5, feel: 3, answers: {}, pain_zone: "", pain_intensity: null }) });
  assert.equal(r.status, 200);
  saved = await r.json();
  assert.equal(saved.pain, null);
  assert.equal(painCount(), beforeNone, "sin zona no se registra molestia");

  // Zona con intensidad inválida o ausente: 400 sin escribir nada.
  const beforeBad = painCount();
  for (const bad of [{ pain_zone: "rodilla", pain_intensity: 11 },
                     { pain_zone: "rodilla" },
                     { pain_zone: "rodilla", pain_intensity: "" }]) {
    r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
      body: JSON.stringify({ activity_id: "v781-review-bad", sport: "running",
        rpe: 5, feel: 3, answers: {}, note: "No debe guardarse", ...bad }) });
    assert.equal(r.status, 400, `debe rechazar ${JSON.stringify(bad)}`);
    assert.ok((await r.json()).error);
  }
  const badAct = mock.state.activities.find(a => a.id === "v781-review-bad");
  assert.equal(badAct.description || "", "", "sin diario tras el 400");
  assert.ok(!(todayW().comments || "").includes("[review] activity=v781-review-bad"),
    "sin línea [review] tras el 400");
  assert.equal(painCount(), beforeBad, "sin [pain] tras el 400");

  // Compatibilidad: cliente viejo con zona e intensidad >0 sigue igual.
  r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
    body: JSON.stringify({ activity_id: "v781-review-bad", sport: "running",
      rpe: 5, feel: 3, answers: {}, pain_zone: "rodilla", pain_intensity: 2 }) });
  assert.equal(r.status, 200);
  saved = await r.json();
  assert.equal(saved.pain.zone, "rodilla");
  assert.equal(saved.pain.intensity, 2);
  assert.equal(saved.pain.verified, true);
});

test("v7.82.0: «Sin molestias» distinto de «No registrar» y estado vigente", async () => {
  const jsonOf = (text) => JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const post = async (body) => {
    const r = await fetch(`${base}/api/review`, { method: "POST", headers: auth,
      body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const act = (id, date = day(0), description = "") => ({ id,
    name: `Sesión de ejemplo ${id}`, type: "Run",
    start_date_local: `${date}T18:00:00`, distance: 8000,
    moving_time: 2400, elapsed_time: 2400, icu_training_load: 40,
    description });
  const findAct = (id) => mock.state.activities.find(a => a.id === id);
  const todayW = () => mock.state.wellness.find(w => w.id === day(0));
  const painCount = () => ((todayW()?.comments || "").match(/\[pain\]/g) || []).length;

  // Página: tres estados distintos, pista y mensajes diferenciados.
  const page = await (await fetch(`${base}/app`)).text();
  for (const needle of [">No registrar</option>", ">Sin molestias</option>",
    "__sin_molestias", "pain_status",
    "Queda registrado expresamente para este entreno",
    "No es lo mismo que no registrar",
    "Sin molestias registrado para este entreno.",
    "Sin zonas con molestias registradas en 28 días",
    "Último «sin molestias» tras entreno:",
    "sin molestias tras entreno el"])
    assert.ok(page.includes(needle), `falta ${needle} en la app`);
  assert.ok(!page.includes("Sin molestia / no registrar"),
    "la opción única antigua ya no existe");
  assert.ok(page.indexOf(">No registrar</option>")
    < page.indexOf(">Sin molestias</option>"),
    "«No registrar» va antes que «Sin molestias»");

  mock.state.activities.push(act("v782-sin"), act("v782-none"),
    act("v782-bad"), act("v782-edit"), act("v782-chat", day(0),
      "[diario] series:Como estaba previsto · nota de ejemplo"));

  // Sin molestias: token en diario (temprano) y review, sin [pain].
  const beforeSin = painCount();
  let res = await post({ activity_id: "v782-sin", sport: "running", rpe: 5,
    feel: 3, answers: {}, note: "Nota larga de ejemplo",
    pain_status: "sin_molestias", pain_zone: "", pain_intensity: null });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.pain_status, "sin_molestias");
  assert.equal(res.data.pain, null);
  assert.equal(res.data.pain_verified, true);
  assert.match(findAct("v782-sin").description,
    /\[diario\] molestias: sin molestias ·/);
  assert.match(todayW().comments,
    /\[review\] activity=v782-sin[^\n]*molestias="sin_molestias"/);
  assert.equal(painCount(), beforeSin, "sin molestias no crea línea [pain]");
  // Repetir no duplica diario ni review.
  res = await post({ activity_id: "v782-sin", sport: "running", rpe: 5,
    feel: 3, answers: {}, note: "Nota larga de ejemplo",
    pain_status: "sin_molestias", pain_zone: "", pain_intensity: null });
  assert.equal(res.status, 200);
  assert.equal((findAct("v782-sin").description.match(/\[diario\]/g) || []).length, 1);
  assert.equal(((todayW().comments || "")
    .match(/\[review\] activity=v782-sin/g) || []).length, 1);

  // Superficies del chat ven el reporte fechado.
  const actsTxt = (await callTool("get_activities",
    { oldest: day(0), newest: day(0), limit: 50 })).text;
  assert.match(actsTxt, /sin molestias \(formulario\)/);
  const report = (await callTool("get_post_workout_report",
    { activity_id: "v782-sin" })).text;
  assert.match(report, /Molestias: sin molestias declarado tras esta sesión/);
  const reportNone = (await callTool("get_post_workout_report",
    { activity_id: "v782-none" })).text;
  assert.match(reportNone, /no consta declaración «sin molestias»/);
  assert.match(reportNone, /«no registrar» no equivale a sin molestias/);

  // No registrar: ni token ni [pain].
  const beforeNone = painCount();
  res = await post({ activity_id: "v782-none", sport: "running", rpe: 5,
    feel: 3, answers: {}, pain_status: "no_registrar",
    pain_zone: "", pain_intensity: null });
  assert.equal(res.status, 200);
  assert.equal(res.data.pain_status, "no_registrar");
  assert.equal(res.data.pain, null);
  assert.doesNotMatch(findAct("v782-none").description || "",
    /molestias: sin molestias/);
  assert.doesNotMatch(todayW().comments || "",
    /\[review\] activity=v782-none[^\n]*sin_molestias/);
  assert.equal(painCount(), beforeNone);

  // Conflicto, estado inválido y zona ficticia: 400 sin escrituras.
  for (const bad of [
    { pain_status: "sin_molestias", pain_zone: "rodilla", pain_intensity: 2 },
    { pain_status: "no_registrar", pain_zone: "rodilla", pain_intensity: 2 },
    { pain_status: "inventado", pain_zone: "", pain_intensity: null },
    { pain_status: "zona", pain_zone: "sin_molestias", pain_intensity: 0 },
    { pain_status: "zona", pain_zone: "", pain_intensity: null },
  ]) {
    res = await post({ activity_id: "v782-bad", sport: "running", rpe: 5,
      feel: 3, answers: {}, note: "No debe guardarse", ...bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.ok(res.data.error);
  }
  assert.equal(findAct("v782-bad").description || "", "");
  assert.ok(!(todayW().comments || "").includes("[review] activity=v782-bad"));

  // Editar: precarga sin_molestias; pasar a no_registrar retira el token
  // de diario y review; pasar a zona registra la zona y lo retira.
  res = await post({ activity_id: "v782-edit", sport: "running", rpe: 6,
    feel: 3, answers: {}, pain_status: "sin_molestias" });
  assert.equal(res.status, 200);
  let detail = await (await fetch(`${base}/api/activity/v782-edit`,
    { headers: auth })).json();
  assert.equal(detail.review_prefill.pain_status, "sin_molestias");
  assert.doesNotMatch(detail.review_prefill.note || "", /molestias: sin molestias/);
  res = await post({ activity_id: "v782-edit", sport: "running", edit: true,
    rpe: 6, feel: 3, answers: {}, pain_status: "no_registrar" });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.doesNotMatch(findAct("v782-edit").description, /molestias: sin molestias/);
  assert.doesNotMatch(todayW().comments || "",
    /\[review\] activity=v782-edit[^\n]*sin_molestias/);
  res = await post({ activity_id: "v782-edit", sport: "running", edit: true,
    rpe: 6, feel: 3, answers: {}, pain_status: "sin_molestias" });
  assert.equal(res.status, 200);
  const beforeZone = painCount();
  res = await post({ activity_id: "v782-edit", sport: "running", edit: true,
    rpe: 6, feel: 3, answers: {}, pain_status: "zona",
    pain_zone: "aquiles", pain_intensity: 1 });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.pain.zone, "aquiles");
  assert.doesNotMatch(findAct("v782-edit").description, /molestias: sin molestias/);
  assert.doesNotMatch(todayW().comments || "",
    /\[review\] activity=v782-edit[^\n]*sin_molestias/);
  assert.equal(painCount(), beforeZone + 1, "la zona sí crea su [pain]");

  // update_activity sin_molestias fusiona en el diario existente y retira.
  let upd = await callTool("update_activity",
    { activity_id: "v782-chat", sin_molestias: true });
  assert.match(upd.text, /sin molestias declarado/);
  assert.equal((findAct("v782-chat").description.match(/\[diario\]/g) || []).length, 1,
    "sin segunda línea [diario]");
  assert.match(findAct("v782-chat").description,
    /\[diario\] molestias: sin molestias · series:/);
  upd = await callTool("update_activity",
    { activity_id: "v782-chat", sin_molestias: false });
  assert.match(upd.text, /sin molestias retirado/);
  assert.doesNotMatch(findAct("v782-chat").description, /molestias: sin molestias/);
  assert.match(findAct("v782-chat").description, /series:Como estaba previsto/);
  // log_pain no acepta la zona ficticia.
  const fake = await callTool("log_pain",
    { zone: "sin_molestias", intensity: 0, date: day(0) });
  assert.match(fake.text, /update_activity sin_molestias=true/);

  // Estado vigente (fechas fijas aisladas, genéricas): tibial 1/10 y
  // rodilla empeorando 1->3, después «sin molestias» tras entreno.
  mock.state.wellness.push(
    { id: "2023-05-30", comments: "[pain] zone=rodilla intensity=1 moment=despues" },
    { id: "2023-06-01", comments:
      "[pain] zone=tibial_anterior intensity=1 moment=despues\n"
      + "[pain] zone=rodilla intensity=3 moment=despues" });
  mock.state.activities.push(act("v782-vigente", "2023-06-03",
    "[diario] molestias: sin molestias · series:Como estaba previsto"));
  const risk = await callTool("get_injury_risk",
    { days: 28, date: "2023-06-03" });
  const riskJ = jsonOf(risk.text);
  assert.equal(riskJ.no_pain_reports.length, 1);
  assert.equal(riskJ.no_pain_reports[0].date, "2023-06-03");
  const tibial = riskJ.pain.find(z => z.zone === "tibial_anterior");
  assert.ok(tibial, "zona tibial presente con su histórico");
  assert.equal(tibial.last, 1, "último registro real conservado");
  assert.equal(tibial.effective_intensity, 0,
    "efectiva sin molestia tras el «sin molestias» posterior");
  assert.equal(tibial.superseded_by_no_pain.date, "2023-06-03");
  assert.notEqual(tibial.trend, "empeora");
  const rodilla = riskJ.pain.find(z => z.zone === "rodilla");
  assert.equal(rodilla.effective_intensity, 0);
  assert.notEqual(rodilla.trend, "empeora",
    "sin «va a peor» en zona superada");
  assert.ok(!riskJ.reasons.some(r => /va a peor/.test(r)),
    `sin punto de empeoramiento: ${riskJ.reasons}`);
  assert.equal(riskJ.score, 0, `sin puntos por zonas superadas: ${riskJ.reasons}`);
  assert.ok(!riskJ.pain.some(z => z.zone === "sin_molestias"),
    "ninguna zona ficticia");
  assert.match(risk.text,
    /Estado vigente: sin molestias declarado tras el entreno del 2023-06-03/);
  assert.match(risk.text, /quedan superadas por esa declaración/);
  assert.match(risk.text, /No preguntar por esas zonas como activas/);
  assert.match(risk.text, /«No registrar» en entrenos posteriores no borra/);

  // Registro de zona posterior al «sin molestias»: vuelve a mandar.
  mock.state.wellness.push({ id: "2023-06-04",
    comments: "[pain] zone=rodilla intensity=2 moment=despues" });
  const risk2J = jsonOf((await callTool("get_injury_risk",
    { days: 28, date: "2023-06-04" })).text);
  const rodilla2 = risk2J.pain.find(z => z.zone === "rodilla");
  assert.equal(rodilla2.effective_intensity, 2);
  assert.equal(rodilla2.superseded_by_no_pain, null);
  const tibial2 = risk2J.pain.find(z => z.zone === "tibial_anterior");
  assert.equal(tibial2.effective_intensity, 0,
    "el tibial sigue superado: su último registro es anterior");

  // Briefing: zona alta de ayer superada por el «sin molestias» de hoy
  // no dispara alerta de molestia activa.
  const wY = mock.state.wellness.find(w => w.id === day(-1));
  if (wY) wY.comments = [wY.comments,
    "[pain] zone=zona_alta_ejemplo intensity=6 moment=despues"]
    .filter(Boolean).join("\n");
  else mock.state.wellness.push({ id: day(-1),
    comments: "[pain] zone=zona_alta_ejemplo intensity=6 moment=despues" });
  const briefing = (await callTool("get_daily_briefing", {})).text;
  assert.match(briefing, /zona_alta_ejemplo sin molestias desde/);
  assert.doesNotMatch(briefing,
    /Molestia en zona_alta_ejemplo con intensidad 6\/10 esta semana/);

  // Payload del formulario: reportes «sin molestias» ya cargados para
  // que el desplegable refleje el estado efectivo sin peticiones extra.
  const dash = await (await fetch(`${base}/api/dashboard`,
    { headers: auth })).json();
  assert.ok(Array.isArray(dash.no_pain_reports)
    && dash.no_pain_reports.some(r => r.date === day(0)),
    "dashboard expone no_pain_reports");

  // Prompt del chat: distinción y regla de no preguntar por zonas
  // superadas (ejemplo tibial), vía update_activity.
  const promptSrc = await (await fetch(`${base}/app`)).text();
  assert.ok(promptSrc.includes("sin molestias tras entreno"),
    "la app refleja el estado vigente");
  const fs = await import("node:fs");
  const serverSrc = fs.readFileSync(
    new URL("../server.js", import.meta.url), "utf8");
  for (const needle of ["NO preguntes por ellas ni las trates como activas",
    "no sigas preguntando por el tibial",
    "«No registrar» = no consta nada y nunca equivale a sin molestias",
    "update_activity sin_molestias=true",
    "superseded_by_no_pain"])
    assert.ok(serverSrc.includes(needle), `falta en prompt/servidor: ${needle}`);
});

// ── v7.83.0/1: saldo estimado, sin tope mensual, caché completa ─────────
// Fixtures inventados. Estado antiguo sembrado en el formato legacy del
// chatstore: sin spend_total_usd, sin balance y sin cache_savings_usd.
test("v7.83.1: saldo estimado manda, sin tope mensual, migración y caché", async () => {
  const anthropicRequests = [];
  const anthropic = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const json = JSON.parse(body || "{}");
    anthropicRequests.push(json);
    const send = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    // Uso conocido en Sonnet 5.5: coste 0,0095 USD y ahorro de caché
    // neto 0,0085 USD por llamada (lectura 5000, escritura 2000).
    const usage = { input_tokens: 1000, output_tokens: 200,
      cache_read_input_tokens: 5000, cache_creation_input_tokens: 2000,
      server_tool_use: { web_search_requests: 0 } };
    const last = json.messages[json.messages.length - 1];
    const hasToolResult = Array.isArray(last?.content)
      && last.content.some(b => b.type === "tool_result");
    if (!hasToolResult && JSON.stringify(last).includes("informe"))
      return send({ content: [{ type: "tool_use", id: "tu_saldo",
        name: "get_daily_briefing", input: {} }], stop_reason: "tool_use", usage });
    return send({ content: [{ type: "text",
      text: hasToolResult ? "Informe leído. Hoy toca suave."
        : "Respuesta de ejemplo del entrenador." }],
      stop_reason: "end_turn", usage });
  });
  await new Promise(r => anthropic.listen(0, "127.0.0.1", r));
  const stateSeed = createState();
  const oldState = { context_files: [], summary: "", conversations: [],
    spend: { month: day(0).slice(0, 7), usd: 1.25, requests: 3,
      input_tokens: 1000, output_tokens: 200, cache_read_tokens: 3000,
      cache_write_tokens: 1000, web_searches: 0 },
    spend_history: [
      { month: "2000-01", usd: 2.5, requests: 9 },
      { month: "2000-02", usd: 0.75, requests: 2 }] };
  const payload = gzipSync(Buffer.from(JSON.stringify(oldState), "utf8"))
    .toString("base64");
  stateSeed.wellness.push({ id: "2000-02-01",
    comments: `[chatstore 1/1] ${payload}` });
  const mockB = await startMock(stateSeed);
  const port = await freePort();
  const baseB = `http://127.0.0.1:${port}`;
  const childB = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port),
      INTERVALS_API_KEY: "test-key-not-real", INTERVALS_ATHLETE_ID: "athlete-test",
      INTERVALS_BASE_URL: mockB.url, INTERVALS_TIMEOUT_MS: "400",
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
      ANTHROPIC_API_KEY: "test-anthropic-key-not-real",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropic.address().port}`,
      CHAT_MONTHLY_CAP_USD: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  childB.stderr.on("data", d => process.stderr.write(`[saldo-server] ${d}`));
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const post = (path, body, headers = auth) => fetch(`${baseB}${path}`,
    { method: "POST", headers, body: JSON.stringify(body) });
  const getState = async () =>
    (await fetch(`${baseB}/api/chat/state`, { headers: auth })).json();
  const countBreakpoints = (value) => {
    if (Array.isArray(value))
      return value.reduce((s, v) => s + countBreakpoints(v), 0);
    if (value && typeof value === "object")
      return ("cache_control" in value ? 1 : 0)
        + Object.values(value).reduce((s, v) => s + countBreakpoints(v), 0);
    return 0;
  };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(`${baseB}/health`); if (r.ok) break; } catch (_) {}
      await new Promise(r => setTimeout(r, 100));
    }
    // Migración: total = historial (2,5 + 0,75) + mes actual (1,25);
    // sin ancla no hay saldo inventado ni pausa por saldo.
    const st0 = await getState();
    assert.equal(st0.spend.balance_usd, null);
    assert.equal(st0.spend.balance_anchor_usd, null);
    assert.equal(st0.spend.paused, false);
    assert.equal(st0.spend.paused_reason, null);
    assert.ok(Math.abs(st0.spend.spend_total_usd - 4.5) < 1e-9,
      `total migrado inesperado: ${st0.spend.spend_total_usd}`);
    assert.ok(Math.abs(st0.spend.usd - 1.25) < 1e-9, "gasto del mes intacto");
    // Estadísticas de caché migradas: ratio como la consola y ahorro
    // estimado desde los tokens guardados, marcado como estimación.
    assert.equal(st0.spend.cache_read_tokens, 3000);
    assert.equal(st0.spend.cache_write_tokens, 1000);
    assert.equal(st0.spend.cache_uncached_tokens, 1000);
    assert.ok(Math.abs(st0.spend.cache_read_ratio - 0.75) < 1e-9);
    assert.ok(Math.abs(st0.spend.cache_savings_usd - 0.0052) < 1e-9,
      `ahorro migrado inesperado: ${st0.spend.cache_savings_usd}`);
    assert.equal(st0.spend.cache_savings_estimated, true);

    // Validación del ajuste: inválidos 400 sin guardar; sin token 401.
    for (const bad of [-1, "10", null, 100001, true]) {
      const r = await post("/api/chat/balance", { balance_usd: bad });
      assert.equal(r.status, 400, `balance_usd=${bad} debe dar 400`);
      assert.match((await r.json()).error, /Saldo no válido/);
    }
    const denied = await post("/api/chat/balance", { balance_usd: 10 },
      { "Content-Type": "application/json" });
    assert.equal(denied.status, 401);
    assert.equal((await getState()).spend.balance_usd, null,
      "un ajuste inválido no guarda ancla");

    // Sin ancla y con el gasto del mes (1,25) por encima del antiguo
    // tope (CHAT_MONTHLY_CAP_USD=1) el chat responde igual: no hay
    // tope mensual ni pausa por gasto sin saldo ajustado. La petición
    // lleva 4 breakpoints: herramientas, base, dinámico y último mensaje.
    const r1 = await post("/api/chat/message", { message: "Hola de ejemplo" });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.spend.balance_usd, null);
    assert.ok(Math.abs(d1.spend.usd - 1.2595) < 1e-9);
    assert.ok(Math.abs(d1.spend.spend_total_usd - 4.5095) < 1e-9);
    const q1 = anthropicRequests[0];
    assert.equal(countBreakpoints(q1.tools), 1, "breakpoint en herramientas");
    assert.equal(q1.system.length, 2);
    assert.ok(q1.system.every(b => b.cache_control?.type === "ephemeral"),
      "base y dinámico con breakpoint");
    assert.equal(countBreakpoints(q1.messages), 1, "un breakpoint en mensajes");
    assert.equal(q1.messages.at(-1).content.at(-1).cache_control?.type, "ephemeral");
    assert.equal(countBreakpoints(q1), 4, "máximo 4 breakpoints en total");

    // Ajuste válido: ancla con el total actual; el gasto anterior al
    // ajuste no se descuenta del saldo.
    const adj = await post("/api/chat/balance", { balance_usd: 10 });
    assert.equal(adj.status, 200);
    const adjBody = await adj.json();
    assert.equal(adjBody.spend.balance_usd, 10);
    assert.equal(adjBody.spend.balance_anchor_usd, 10);
    assert.equal(adjBody.spend.spent_since_anchor_usd, 0);
    assert.ok(adjBody.spend.balance_anchor_at, "fecha del ajuste guardada");
    assert.equal((await getState()).spend.balance_usd, 10,
      "el ajuste persiste y se lee en /api/chat/state");

    // Bucle de herramientas: el breakpoint de mensajes se mueve al
    // tool_result sin acumular; el saldo descuenta las 2 llamadas.
    const r2 = await post("/api/chat/message",
      { conversation_id: d1.conversation_id, message: "Dame el informe de hoy" });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.ok(Math.abs(d2.spend.spent_since_anchor_usd - 0.019) < 1e-9);
    assert.ok(Math.abs(d2.spend.balance_usd - 9.981) < 1e-9,
      `saldo inesperado: ${d2.spend.balance_usd}`);
    const q2 = anthropicRequests.at(-1);
    assert.equal(countBreakpoints(q2), 4);
    assert.equal(countBreakpoints(q2.messages), 1,
      "el breakpoint rodante no se acumula entre iteraciones");
    assert.equal(q2.messages.at(-1).content.at(-1).type, "tool_result");
    assert.equal(q2.messages.at(-1).content.at(-1).cache_control?.type, "ephemeral");
    assert.ok(q2.system.every(b => b.cache_control?.type === "ephemeral"));
    // El historial guardado nunca lleva cache_control.
    const conv = await (await fetch(
      `${baseB}/api/chat/conversations/${d2.conversation_id}`,
      { headers: auth })).json();
    assert.ok(!JSON.stringify(conv.conversation.messages).includes("cache_control"),
      "historial guardado sin cache_control");

    // Estadísticas tras 3 llamadas con uso conocido.
    const stStats = (await getState()).spend;
    assert.equal(stStats.cache_read_tokens, 18000);
    assert.equal(stStats.cache_write_tokens, 7000);
    assert.equal(stStats.cache_uncached_tokens, 4000);
    assert.ok(Math.abs(stStats.cache_read_ratio - 18000 / 22000) < 0.0001);
    assert.ok(Math.abs(stStats.cache_savings_usd - 0.0307) < 1e-9,
      `ahorro inesperado: ${stStats.cache_savings_usd}`);

    // Saldo que se agota con una llamada: pausa con motivo balance y
    // mensaje de ajustar; el panel de ajuste sigue accesible.
    await post("/api/chat/balance", { balance_usd: 0.005 });
    const r3 = await post("/api/chat/message",
      { conversation_id: d1.conversation_id, message: "Otro mensaje de ejemplo" });
    assert.equal(r3.status, 200);
    const d3 = await r3.json();
    assert.equal(d3.spend.balance_usd, 0, "en pantalla nunca negativo");
    assert.equal(d3.spend.paused, true);
    assert.equal(d3.spend.paused_reason, "balance");
    const r4 = await post("/api/chat/message",
      { conversation_id: d1.conversation_id, message: "Y otro más" });
    assert.equal(r4.status, 402);
    const d4 = await r4.json();
    assert.equal(d4.paused_reason, "balance");
    assert.match(d4.error, /Saldo estimado agotado/);
    assert.match(d4.error, /ajusta el saldo en el panel del chat/);

    // Pausa a mitad de respuesta: la primera llamada del bucle agota
    // el saldo y no se hace la segunda.
    await post("/api/chat/balance", { balance_usd: 0.005 });
    const beforeMid = anthropicRequests.length;
    const r5 = await post("/api/chat/message",
      { conversation_id: d1.conversation_id, message: "Dame el informe de hoy" });
    assert.equal(r5.status, 200);
    const d5 = await r5.json();
    assert.equal(anthropicRequests.length, beforeMid + 1,
      "agotado el saldo a mitad, no hay segunda llamada");
    assert.match(d5.reply, /saldo estimado a mitad de respuesta/);
    assert.match(d5.reply, /ajusta el saldo en el panel del chat/);
    assert.equal(d5.spend.paused_reason, "balance");

    // Recargar y ajustar despausa; el gasto del mes sigue por encima
    // del antiguo tope y aun así responde: manda el saldo.
    await post("/api/chat/balance", { balance_usd: 10 });
    const r6 = await post("/api/chat/message",
      { conversation_id: d1.conversation_id, message: "Hola de nuevo" });
    assert.equal(r6.status, 200);
    assert.ok(Math.abs((await r6.json()).spend.balance_usd - 9.9905) < 1e-9);

    // Textos de la página: saldo estimado, ajuste y caché.
    const page = await (await fetch(`${baseB}/app`)).text();
    for (const needle of ["Saldo estimado: ", "Gasto de este mes: ",
      "Ajustar saldo", "Copia el saldo de la consola de Anthropic al recargar",
      "Caché este mes: ", "lecturas", "ahorro estimado",
      "/api/chat/balance"])
      assert.ok(page.includes(needle), `falta en la página: ${needle}`);
    for (const absent of ["tope mensual", "Tope alcanzado", "cap_usd"])
      assert.ok(!page.includes(absent), `no debe aparecer en la página: ${absent}`);
  } finally {
    childB.kill(); await mockB.close();
    await new Promise(r => anthropic.close(r));
  }
});

// ── v7.84.0: predicciones sensibles a la forma reciente, sin saltos ──
test("v7.84.0: recencia continua, volumen y CTL acotados, rango por edad", async () => {
  const { readFileSync } = await import("node:fs");
  const srv = readFileSync(new URL("../server.js", import.meta.url), "utf8");
  assert.ok(!srv.includes("ageDays <= 42 ? 1"), "sin escalones de recencia");
  // Se extrae el modelo real del servidor y se ejecuta con dependencias
  // equivalentes y fixtures inventados: una verdad tarjeta/herramienta/
  // gráfica ya la cubren v7.67 y v7.70 con este mismo modelo.
  const start = srv.indexOf("// Escala por distancia de los ajustes de forma reciente");
  const end = srv.indexOf("// ─── MCP Server factory");
  assert.ok(start > 0 && end > start, "bloque del modelo localizable");
  const modelSrc = srv.slice(start, end);
  const TODAY = day(0);
  const deps = {
    today: () => TODAY,
    daysAgo: (n) => day(-n),
    daysBetween: (a, b) => Math.round(
      (new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000),
    riegelTime: (t, fromM, toM, exp = 1.06) => t * Math.pow(toM / fromM, exp),
    fmtSecs: (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`,
    fmt1: (v) => Number(v).toFixed(1),
    mean: (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null,
    stdev: (arr) => {
      const m = arr.reduce((a, b) => a + b, 0) / arr.length;
      return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
    },
    weeklyTotals: (acts) => acts[0].weeksKm.map(km => ({ km })),
    toArray: (data) => Array.isArray(data) ? data : [],
  };
  const model = new Function(...Object.keys(deps),
    `${modelSrc}\nreturn racePredictionModel;`)(...Object.values(deps));

  const inputs = ({ beAge = 20, weeksKm = [50, 50, 50, 50], wellness = [] } = {}) => ({
    days: 180,
    be: { acts: [1, 2, 3], best: {
      5000: { t: 1140, date: day(-beAge) },
      10000: { t: 2400, date: day(-beAge) },
      21097: { t: 5400, date: day(-beAge) },
    } },
    cfg: { threshold_pace: 1000 / 255, w_prime: 150 },
    acts: [{ weeksKm }],
    wellness,
    decMean: 5, decCount: 3,
  });
  const MARATHON = 42195, FIVEK = 5000;
  const rel = (a, b) => Math.abs(a - b) / b;

  // Suavidad: cruzar los antiguos escalones de 42/90 días mueve el
  // central muy poco (antes el peso caía de golpe 1→0,7 y 0,7→0,45).
  for (const [young, old] of [[41, 43], [89, 91]]) {
    const a = model(MARATHON, inputs({ beAge: young })).secs;
    const b = model(MARATHON, inputs({ beAge: old })).secs;
    assert.ok(rel(b, a) < 0.005,
      `sin salto a los ${old} días: ${a} -> ${b}`);
    assert.ok(b >= a, "al envejecer la señal, el central no mejora de golpe");
  }

  // Volumen continuo: 44 vs 46 km/semana apenas difiere; el volumen
  // bajo empeora mucho más el maratón que el 5K; el alto mejora un
  // poco el maratón; fuera de las anclas el ajuste está acotado.
  const vol = (km, target = MARATHON) =>
    model(target, inputs({ weeksKm: [km, km, km, km] })).secs;
  assert.ok(rel(vol(46), vol(44)) < 0.003,
    `44 vs 46 km/semana sin interruptor: ${vol(44)} vs ${vol(46)}`);
  const lowMarathon = vol(20) / vol(60) - 1;
  const low5k = vol(20, FIVEK) / vol(60, FIVEK) - 1;
  assert.ok(lowMarathon > 0.03, `volumen bajo penaliza el maratón: +${(lowMarathon * 100).toFixed(1)}%`);
  assert.ok(low5k > 0 && low5k < 0.012 && low5k < lowMarathon / 3,
    `volumen bajo penaliza poco el 5K: +${(low5k * 100).toFixed(2)}%`);
  const highMarathon = vol(80) / vol(60) - 1;
  assert.ok(highMarathon < -0.005 && highMarathon > -0.015,
    `volumen alto mejora ligeramente el maratón: ${(highMarathon * 100).toFixed(1)}%`);
  assert.equal(vol(5), vol(15), "ajuste de volumen acotado por abajo");
  assert.equal(vol(100), vol(80), "ajuste de volumen acotado por arriba");
  const lowAdj = model(MARATHON, inputs({ weeksKm: [20, 20, 20, 20] })).adjustments;
  assert.ok(lowAdj.some(x => /volumen reciente \(20 km\/semana\): \+4,3%/.test(x)),
    `ajuste de volumen explicado: ${lowAdj}`);

  // CTL: caída del 20% en 4 semanas empeora dentro del tope y más en
  // maratón que en 5K; subida mejora; caída extrema acotada a +1,5%;
  // sin CTL de referencia no hay ajuste ni error.
  const ctlWell = (ref, now) => [
    { id: day(-28), ctl: ref }, { id: day(0), ctl: now }];
  const flat = model(MARATHON, inputs({ wellness: ctlWell(50, 50) })).secs;
  const drop = model(MARATHON, inputs({ wellness: ctlWell(50, 40) }));
  const dropRel = drop.secs / flat - 1;
  assert.ok(dropRel > 0.008 && dropRel < 0.012,
    `CTL −20% empeora el maratón ~+1%: +${(dropRel * 100).toFixed(2)}%`);
  assert.ok(drop.adjustments.some(x => /tendencia de CTL en 4 semanas \(−20%\): \+1,0%/.test(x)),
    `ajuste de CTL explicado: ${drop.adjustments}`);
  assert.ok(drop.signals.some(x => /CTL 40\.0 \(−20% en 4 semanas\)/.test(x)),
    `señal de CTL con variación: ${drop.signals}`);
  const flat5k = model(FIVEK, inputs({ wellness: ctlWell(50, 50) })).secs;
  const drop5kRel = model(FIVEK, inputs({ wellness: ctlWell(50, 40) })).secs / flat5k - 1;
  assert.ok(drop5kRel > 0 && drop5kRel < dropRel / 3,
    `CTL −20% apenas mueve el 5K: +${(drop5kRel * 100).toFixed(2)}%`);
  const riseRel = model(MARATHON, inputs({ wellness: ctlWell(40, 50) })).secs / flat - 1;
  assert.ok(riseRel < -0.008 && riseRel > -0.016,
    `CTL subiendo mejora el maratón: ${(riseRel * 100).toFixed(2)}%`);
  const crashRel = model(MARATHON, inputs({ wellness: ctlWell(50, 25) })).secs / flat - 1;
  assert.ok(crashRel > 0.012 && crashRel <= 0.016,
    `caída extrema de CTL acotada al tope: +${(crashRel * 100).toFixed(2)}%`);
  const noRef = model(MARATHON, inputs({ wellness: [{ id: day(0), ctl: 40 }] }));
  const noCtl = model(MARATHON, inputs({ wellness: [] }));
  assert.equal(noRef.secs, noCtl.secs, "sin CTL de referencia no hay ajuste");
  assert.ok(!noRef.adjustments.some(x => /tendencia de CTL/.test(x)));

  // Rango: señales de hace 120 días, rango claramente más ancho que
  // con señales de hace 10 días (ancho relativo al central).
  const width = (age) => {
    const p = model(MARATHON, inputs({ beAge: age }));
    return (p.high - p.low) / p.secs;
  };
  assert.ok(width(120) > width(10) * 1.25,
    `rango más ancho con señales viejas: ${width(10).toFixed(3)} -> ${width(120).toFixed(3)}`);
  assert.ok(width(50) > width(10) && width(50) < width(120),
    "el rango se ensancha poco a poco, sin saltos");
});
