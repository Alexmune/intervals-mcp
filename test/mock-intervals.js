// Mock local de la API de intervals.icu con datos INVENTADOS y genéricos.
// Las fechas se generan relativas a hoy para que briefing/semana/adaptación
// funcionen cualquier día que se ejecuten los tests.
import http from "node:http";

export const day = (offset) => {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().split("T")[0];
};
const mondayOf = (ds) => {
  const d = new Date(`${ds}T12:00:00Z`); const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().split("T")[0];
};

// Actividad definida por segmentos {secs, speed m/s, hr, type}
function makeActivity(id, offset, name, segments, extra = {}) {
  const dist = segments.reduce((s, x) => s + x.secs * x.speed, 0);
  const secs = segments.reduce((s, x) => s + x.secs, 0);
  const hrAvg = segments.reduce((s, x) => s + x.hr * x.secs, 0) / secs;
  const zoneUpper = [130, 145, 158, 172, 190];
  const zoneTimes = [0, 0, 0, 0, 0];
  for (const seg of segments) {
    const z = zoneUpper.findIndex(u => seg.hr <= u);
    zoneTimes[z === -1 ? 4 : z] += seg.secs;
  }
  return {
    id, name, type: extra.type || "Run",
    start_date_local: `${day(offset)}T${extra.time || "18:00:00"}`,
    distance: Math.round(dist), moving_time: secs, elapsed_time: secs,
    average_speed: dist / secs, average_heartrate: Math.round(hrAvg),
    max_heartrate: Math.max(...segments.map(x => x.hr)) + 4,
    // Cadencia como la da Intervals: rpm de una pierna (86 = 172 pasos/min).
    average_cadence: extra.cadence ?? 86, total_elevation_gain: extra.elevation_gain ?? 60,
    ...(extra.elevation_loss != null ? { total_elevation_loss: extra.elevation_loss } : {}),
    average_temp: 16,
    icu_training_load: extra.load ?? Math.round(secs / 60 * 1.1),
    icu_rpe: extra.rpe ?? 5, feel: 3, trainer: false,
    icu_hr_zone_times: zoneTimes,
    description: extra.description || "",
    _segments: segments,
  };
}
const easy = (secs, hr = 132) => ({ secs, speed: 1000 / 340, hr, type: "WORK" });       // 5:40/km
const target = (secs) => ({ secs, speed: 1000 / 300, hr: 155, type: "WORK" });          // 5:00/km

export function createState() {
  const activities = [];
  // Tiradas con bloque a ritmo objetivo (5:00/km) repartidas en 4 semanas
  for (const off of [-24, -17, -10, -3]) {
    activities.push(makeActivity(`long${-off}`, off, "Tirada larga con bloque",
      [easy(3600), target(1800), easy(600, 138)], { load: 120, rpe: 7 }));
  }
  // Rodajes fáciles semanales
  for (const off of [-26, -22, -19, -15, -12, -8, -5]) {
    activities.push(makeActivity(`easy${-off}`, off, "Rodaje fácil", [easy(2700)], { load: 45, rpe: 3 }));
  }
  // Calidad de ayer: 6 x 3 min a 3:58/km con recuperaciones
  const qSegs = [{ secs: 600, speed: 2.8, hr: 125, type: "WARMUP" }];
  for (let i = 0; i < 6; i++) {
    qSegs.push({ secs: 180, speed: 1000 / 238, hr: 168, type: "WORK" });
    if (i < 5) qSegs.push({ secs: 120, speed: 2.8, hr: 140, type: "RECOVERY" });
  }
  qSegs.push({ secs: 600, speed: 2.8, hr: 128, type: "COOLDOWN" });
  activities.push(makeActivity("quality1", -1, "Series 6x3min", qSegs, { load: 75, rpe: 8 }));

  // Tests máximos: corto 6 min / 1700 m y largo 12 min / 3200 m
  // CS = (3200-1700)/(720-360) = 4,167 m/s (4:00/km) · D' = 200 m
  activities.push(makeActivity("test-short", -6, "Test corto", [
    { secs: 600, speed: 2.8, hr: 125, type: "WARMUP" },
    { secs: 360, speed: 1700 / 360, hr: 176, type: "WORK" },
    { secs: 600, speed: 2.8, hr: 130, type: "COOLDOWN" },
  ], { load: 60, rpe: 10 }));
  activities.push(makeActivity("test-long", -4, "Test largo", [
    { secs: 600, speed: 2.8, hr: 125, type: "WARMUP" },
    { secs: 720, speed: 3200 / 720, hr: 172, type: "WORK" },
    { secs: 600, speed: 2.8, hr: 130, type: "COOLDOWN" },
  ], { load: 80, rpe: 10 }));

  // Fuerza: pierna y tren superior, una la víspera de la calidad de ayer
  const strength = (id, off, name, load, rpe) => makeActivity(id, off, name,
    [{ secs: 2700, speed: 0, hr: 110, type: "WORK" }], { type: "WeightTraining", load, rpe });
  activities.push(strength("strength-leg-1", -13, "Fuerza de pierna: sentadilla y gemelo", 40, 7));
  activities.push(strength("strength-upper-1", -6, "Fuerza tren superior: press banca y remo", 35, 6));
  activities.push(strength("strength-leg-2", -2, "Fuerza de pierna: peso muerto", 45, 8));
  // Natación: 1000 m en 1120 s (1:52 min/100m)
  activities.push(makeActivity("swim1", -2, "Natación en piscina",
    [{ secs: 1120, speed: 1000 / 1120, hr: 130, type: "WORK" }], { type: "Swim", load: 20, rpe: 4 }));

  const wellness = [];
  for (let off = -44; off <= 0; off++) {
    const w = {
      id: day(off), hrv: 70 + ((off * 7) % 5) - 2, restingHR: 50 + ((off * 3) % 3) - 1,
      sleepSecs: 27000, sleepScore: 82, vo2max: 50, weight: 70,
      fatigue: off > -7 ? 6 : 4, soreness: off > -7 ? 5 : 3, mood: 7, motivation: 8,
      ctl: 40 + (off + 44) * 0.08, atl: 46 + (off + 44) * 0.05, rampRate: 2,
    };
    if (off === -1) w.comments = "Nota previa de ejemplo"; // para probar append de log_pain
    if (off === 0) Object.assign(w, { hrv: 45, restingHR: 62, sleepSecs: 18000, sleepScore: 55 }); // hoy: rojo
    wellness.push(w);
  }

  const mon = mondayOf(day(0));
  const ev = (id, offset, name, extra = {}) => ({
    id, name, type: extra.type || "Run", category: extra.category || "WORKOUT",
    start_date_local: `${day(offset)}T${extra.time || "19:00:00"}`,
    description: extra.description || "", moving_time: extra.moving_time ?? 3600,
    distance: extra.distance ?? null, load: extra.load ?? 60, icu_training_load: extra.load ?? 60,
  });
  const events = [
    ev("ev-missed", -2, "Series de la semana", { load: 75 }),
    ev("ev-quality", -1, "Series 6x3min", { load: 75, description: "- 10m Z1 HR intensity=warmup\n\n6x\n- 3m 3:55-4:01 Pace intensity=active\n- 2m Z1 HR intensity=recovery\n\n- 10m Z1 HR intensity=cooldown" }),
    ev("ev-today", 0, "Tempo de hoy", { load: 80, moving_time: 4200 }),
    ev("ev-tomorrow", 1, "Rodaje fácil", { load: 40 }),
    ev("ev-long", 3, "Tirada larga", { load: 120, moving_time: 7200, distance: 20000 }),
    ev("ev-next1", 8, "Rodaje fácil", { load: 45 }),
    ev("ev-next2", 11, "Tirada larga", { load: 125, moving_time: 7500, distance: 21000 }),
    // Planificados pasados para calibración de project_fitness
    ev("ev-past1", -10, "Tirada larga con bloque", { load: 120, distance: 18000 }),
    ev("ev-past2", -17, "Tirada larga con bloque", { load: 120, distance: 18000 }),
    // Fuerza planificada: dos hechas y una perdida
    ev("ev-strength-1", -13, "Fuerza de pierna", { type: "WeightTraining", load: 40, moving_time: 2700 }),
    ev("ev-strength-missed", -9, "Fuerza tren superior", { type: "WeightTraining", load: 35, moving_time: 2700 }),
    ev("ev-strength-2", -6, "Fuerza tren superior", { type: "WeightTraining", load: 35, moving_time: 2700 }),
    // Taper de ejemplo hacia una carrera dentro de 21 días
    ev("ev-taper-quality", 9, "Series cortas", { load: 55, moving_time: 3000, distance: 9000 }),
    ev("ev-taper-easy", 12, "Rodaje fácil", { load: 35, distance: 8000 }),
    ev("ev-taper-quality2", 15, "Series cortas de activación", { load: 35, moving_time: 2400, distance: 6000 }),
    ev("ev-taper-easy2", 17, "Rodaje fácil", { load: 25, distance: 6000 }),
    ev("ev-race", 21, "Carrera objetivo de ejemplo", { category: "RACE_A", load: 110, moving_time: 5400, distance: 21000 }),
  ];
  void mon;

  return {
    athlete: { id: "athlete-test", name: "Atleta de ejemplo", sex: "M", weight: 70 },
    sportSettings: [{
      id: 1, types: ["Run"], lthr: 170, max_hr: 190,
      threshold_pace: 1000 / 255, w_prime: 150,
      hr_zones: [130, 145, 158, 172, 190],
      hr_zone_names: ["Recovery", "Endurance", "Tempo", "Threshold", "Interval"],
    }],
    gear: [
      { id: "g1", name: "Zapatillas de ejemplo A", type: "Shoes", distance: 650000, retired: false },
      { id: "g2", name: "Zapatillas de ejemplo B", type: "Shoes", distance: 200000, retired: false },
      { id: "g3", name: "Cadena de bici de ejemplo", type: "Bike", distance: 2800000, retired: false },
      { id: "g4", name: "Zapatillas retiradas de ejemplo", type: "Shoes", distance: 900000, retired: true },
      { id: "g5", name: "Material sin kilometraje de ejemplo", type: "Other", retired: false },
    ],
    activities, wellness, events,
    fail: [],        // [{method, includes, status, remaining, delayMs, snapshot}]
    nextEventId: 1000,
  };
}

function streamsFor(a) {
  const time = [], hr = [], vel = [], dist = [], cad = [], alt = [], watts = [];
  let t = 0, d = 0;
  for (const seg of a._segments || []) {
    for (let i = 0; i < seg.secs; i++) {
      time.push(t); hr.push(seg.hr); vel.push(seg.speed); dist.push(d);
      const baseAlt = seg.altFrom != null
        ? seg.altFrom + ((seg.altTo ?? seg.altFrom) - seg.altFrom) * (seg.secs > 1 ? i / (seg.secs - 1) : 0)
        : 600;
      cad.push(seg.cad ?? a.average_cadence ?? 86); alt.push(baseAlt + (seg.altNoise ? (i % 2 ? seg.altNoise : -seg.altNoise) : 0));
      watts.push(250);
      t++; d += seg.speed;
    }
  }
  const mk = (type, data) => ({ type, data });
  const out = [mk("time", time), mk("heartrate", hr), mk("velocity_smooth", vel),
          mk("distance", dist), mk("cadence", cad), mk("altitude", alt), mk("watts", watts)];
  return out;
}
function intervalsFor(a) {
  let idx = 0;
  return {
    icu_intervals: (a._segments || []).map(seg => {
      const iv = {
        type: seg.type, distance: Math.round(seg.secs * seg.speed),
        moving_time: seg.secs, elapsed_time: seg.secs,
        average_speed: seg.speed, average_heartrate: seg.hr, max_heartrate: seg.hr + 4,
        average_cadence: seg.cad ?? a.average_cadence ?? 86, start_index: idx, end_index: idx + seg.secs,
      };
      idx += seg.secs; return iv;
    }),
  };
}
const pub = (a) => { const { _segments, ...rest } = a; return rest; };
const inRange = (ds, q) => (!q.oldest || ds >= q.oldest) && (!q.newest || ds <= q.newest);

export function startMock(state) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const q = Object.fromEntries(url.searchParams);
    requests.push({ method: req.method, path, url: req.url, at: Date.now() });
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : null;

    const quotaHeaders = () => {
      if (!state.quota) return {};
      const q = state.quota;
      const headers = {
        "X-RateLimit-Limit": `${q.limit15 ?? 2500},${q.limitDaily ?? 5000}`,
        "X-RateLimit-Remaining": `${q.remaining15},${q.remainingDaily}`,
      };
      q.remaining15 = Math.max(0, q.remaining15 - 1);
      q.remainingDaily = Math.max(0, q.remainingDaily - 1);
      return headers;
    };
    const f = state.fail.find(x => x.remaining > 0 && x.method === req.method
      && (path + url.search).includes(x.includes));
    // snapshot: la respuesta se captura al llegar la petición y se
    // entrega tras el retardo, como una lectura real que empezó antes
    // de una escritura concurrente (para reproducir carreras).
    const snap = f?.snapshot ? JSON.parse(JSON.stringify({
      wellness: state.wellness, activities: state.activities, events: state.events })) : null;
    if (f) {
      f.remaining--;
      if (f.delayMs) await new Promise(r => setTimeout(r, f.delayMs));
      if (f.status) {
        const headers = { "Content-Type": "text/plain", ...quotaHeaders() };
        if (f.retryAfter != null) headers["Retry-After"] = String(f.retryAfter);
        res.writeHead(f.status, headers); return res.end("mock failure");
      }
    }
    const send = (obj, code = 200) => { res.writeHead(code, { "Content-Type": "application/json", ...quotaHeaders() }); res.end(JSON.stringify(obj)); };

    let m;
    if (req.method === "GET" && /^\/athlete\/[^/]+$/.test(path)) return send(state.athlete);
    if (req.method === "GET" && /\/sport-settings$/.test(path)) return send(state.sportSettings);
    if (req.method === "PUT" && /\/sport-settings\/\d+$/.test(path)) { Object.assign(state.sportSettings[0], json); return send(state.sportSettings[0]); }
    if (req.method === "GET" && /\/gear$/.test(path)) return send(state.gear);
    if (req.method === "GET" && /\/activities$/.test(path))
      return send((snap?.activities || state.activities)
        .filter(a => inRange(a.start_date_local.split("T")[0], q)).map(pub));
    if (req.method === "GET" && (m = path.match(/^\/activity\/([^/]+)$/))) {
      const a = state.activities.find(x => String(x.id) === m[1]);
      return a ? send(pub(a)) : send({ error: "not found" }, 404);
    }
    if (req.method === "PUT" && (m = path.match(/^\/activity\/([^/]+)$/))) {
      const a = state.activities.find(x => String(x.id) === m[1]);
      if (!a) return send({ error: "not found" }, 404);
      Object.assign(a, json); return send(pub(a));
    }
    if (req.method === "GET" && (m = path.match(/^\/activity\/([^/]+)\/streams$/))) {
      const a = state.activities.find(x => String(x.id) === m[1]);
      return a ? send(streamsFor(a)) : send({ error: "not found" }, 404);
    }
    if (req.method === "GET" && (m = path.match(/^\/activity\/([^/]+)\/intervals$/))) {
      const a = state.activities.find(x => String(x.id) === m[1]);
      return a ? send(intervalsFor(a)) : send({ error: "not found" }, 404);
    }
    if (req.method === "GET" && /\/wellness$/.test(path))
      return send((snap?.wellness || state.wellness).filter(w => inRange(w.id, q)));
    if (req.method === "PUT" && (m = path.match(/\/wellness\/([\d-]+)$/))) {
      let w = state.wellness.find(x => x.id === m[1]);
      if (!w) { w = { id: m[1] }; state.wellness.push(w); }
      Object.assign(w, json); return send(w);
    }
    if (req.method === "GET" && /\/events$/.test(path))
      return send((snap?.events || state.events)
        .filter(e => inRange(e.start_date_local.split("T")[0], q)));
    if (req.method === "POST" && /\/events\/bulk$/.test(path)) {
      const created = json.map(e => ({ ...e, id: `ev-${state.nextEventId++}` }));
      state.events.push(...created);
      return send(created.slice().sort((a, b) => a.start_date_local.localeCompare(b.start_date_local)));
    }
    if ((m = path.match(/\/events\/([^/]+)$/))) {
      const e = state.events.find(x => String(x.id) === m[1]);
      if (req.method === "GET") return e ? send(e) : send({ error: "not found" }, 404);
      if (req.method === "PUT") { if (!e) return send({ error: "not found" }, 404); Object.assign(e, json); return send(e); }
      if (req.method === "DELETE") { state.events = state.events.filter(x => String(x.id) !== m[1]); return send({}); }
    }
    return send({ error: `mock: ruta no implementada ${req.method} ${path}` }, 404);
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({
    server, requests, state,
    url: `http://127.0.0.1:${server.address().port}/api/v1`,
    close: () => new Promise(r => server.close(r)),
  })));
}
