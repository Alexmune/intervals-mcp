// Tests de integración: servidor MCP real contra mock local de intervals.
// Datos inventados y genéricos (ver mock-intervals.js). Sin credenciales reales.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { createState, startMock, day } from "./mock-intervals.js";

let mock, child, base, sessionId = null, rpcId = 0;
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
      MCP_AUTH_TOKEN: TOKEN, TIMEZONE: "UTC",
      TARGET_PACE: "", RACE_DATE: "", RACE_NAME: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  assert.equal(h.version, "7.4.0");
  assert.equal(h.auth, true);
  const denied = await fetch(`${base}/sse`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);
});

test("tools/list expone 21 herramientas", async () => {
  const { body } = await rpc("tools/list");
  const names = body.result.tools.map(t => t.name);
  assert.equal(names.length, 21);
  for (const n of ["get_macrocycle", "analyze_threshold_test", "get_adaptation_proposal"])
    assert.ok(names.includes(n), `falta ${n}`);
});

test("get_daily_briefing: semáforo rojo con los datos mock de hoy", async () => {
  const { text } = await callTool("get_daily_briefing");
  assert.match(text, /SEMÁFORO: 🔴 ROJO/);
  assert.match(text, /HRV: 45/);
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
  assert.match(deleted.text, /deleted/);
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
