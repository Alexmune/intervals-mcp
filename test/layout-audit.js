// Auditoría automática de solapes (v7.41.0).
//
// Qué hace: comprobaciones estáticas sobre dashboard.html que fallan si
// desaparece alguna de las defensas anti-solape (hueco reservado para el
// botón «?», títulos truncados, detalle superpuesto, etc.) y una
// simulación geométrica de la cabecera de gráfica a 390px de ancho.
// Se ejecuta con `npm test` y también sola con `npm run audit:layout`.
//
// Qué NO hace: no renderiza la página (el repo no tiene navegador
// headless ni dependencias para ello), así que no ve el layout real con
// datos reales. Para eso la propia app expone auditOverlaps(): ábrela en
// el navegador a ~390px, entra en cada pestaña y en el detalle de una
// actividad, y ejecuta auditOverlaps() en la consola. Devuelve la lista
// de solapes reales («?» sobre texto, texto que desborda, página que
// desborda a lo ancho); lista vacía = sin problemas detectados.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "dashboard.html"), "utf8");
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); };
const px = (re) => { const m = html.match(re); return m ? Number(m[1]) : null; };

// 1. Hueco real para el «?» en cabeceras de gráfica y títulos de tarjeta.
const headPad = px(/\.has-help \.chart-head\{padding-right:(\d+)px/);
check(headPad != null && headPad >= 34,
  `.has-help .chart-head debe reservar >=34px a la derecha para el «?» (hay ${headPad})`);
const h2Pad = px(/\.card\.has-help>h2\{padding-right:(\d+)px/);
check(h2Pad != null && h2Pad >= 34,
  `.card.has-help>h2 debe reservar >=34px a la derecha para el «?» (hay ${h2Pad})`);
const helpW = px(/\.help-btn\{[^}]*width:(\d+)px/);
check(helpW != null && helpW <= 28, `El botón «?» debe ser pequeño (<=28px, hay ${helpW})`);

// Simulación a 390px: tarjeta con padding 13px, «?» de helpW pegado a la
// derecha del bloque; las estadísticas terminan headPad px antes del borde.
if (headPad != null && helpW != null) {
  const contentW = 390 - 2 * 10 - 2 * 13; // main 10px + tarjeta 13px por lado
  const statsRight = contentW - headPad;
  const helpLeft = contentW - 1 - helpW; // right:1px en .chart-block
  check(statsRight <= helpLeft,
    `A 390px las estadísticas (${statsRight}) invaden el «?» (${helpLeft})`);
}

// 2. Defensas generales: nada crece sin límite dentro de flex/grid.
check(/\*\{box-sizing:border-box;min-width:0\}/.test(html),
  "Falta la regla global min-width:0");
check(/\.chart-stats\{min-width:0/.test(html),
  ".chart-stats debe llevar min-width:0");
check(/\.act-name,\.plan-name\{[^}]*-webkit-line-clamp:2/.test(html),
  "Los títulos de actividad/plan deben truncarse a 2 líneas");

// 3. Sin duplicados título/fecha y con emparejado hecho/planificado.
check(!html.includes("Última predicción 10K"),
  "La gráfica de predicciones no debe llevar «Última predicción 10K»");
check((html.match(/planCard\(e,\{hideDate:true/g) || []).length >= 2,
  "Calendario semana/día debe usar planCard con hideDate (la fecha ya va en la cabecera del día)");
check(html.includes("function sameSession") && html.includes("done-line"),
  "Falta el emparejado hecho/planificado (sameSession + done-line)");

// 4. Detalle como vista propia superpuesta con vuelta y scroll restaurado.
check(/#detailOverlay\{position:fixed/.test(html),
  "El detalle debe ser una vista superpuesta fija (#detailOverlay)");
check(html.includes('id="detailBack"') && html.includes("function closeDetail"),
  "El detalle debe llevar botón de volver (detailBack/closeDetail)");
check(/detailReturn=\{y:scrollY\}/.test(html) && /scrollTo\(0,detailReturn\.y\)/.test(html),
  "Al cerrar el detalle debe restaurarse la posición de scroll");
check(!/async function detail\(id\)\{[^}]*showView\('entrenos'\)/.test(html),
  "detail() no debe incrustarse en Entrenos (nada de showView('entrenos'))");

// 5. Engranaje en la cabecera (v7.41.0): sin fila propia sobre las gráficas,
//    visible solo en la pestaña Gráficas y con target táctil cómodo.
check(/<header>[\s\S]*?id="cfgBtn"[\s\S]*?<\/header>/.test(html),
  "El ⚙ debe ir dentro de la cabecera, alineado con el título");
check(!html.includes('text-align:right"><button id="cfgBtn"'),
  "El ⚙ no debe ocupar una fila propia sobre la primera gráfica");
check(html.includes("$('cfgBtn').hidden=v!=='graficas'"),
  "El ⚙ solo debe verse en la pestaña Gráficas");
const cfgW = px(/#cfgBtn\{[^}]*width:(\d+)px/);
check(cfgW != null && cfgW >= 42, `El ⚙ debe mantener target táctil >=42px (hay ${cfgW})`);

// 6. Tirada larga (v7.41.0): tarjeta con deriva, ayuda «?» y nutrición.
check(html.includes("function longRunHtml") && html.includes("'deriva':["),
  "Falta la tarjeta de tirada larga con su ayuda de deriva cardiaca");
check(html.includes("Sin registrar"),
  "La nutrición sin registro debe mostrarse como «Sin registrar»");

// 7. Auditor en navegador real disponible en la propia app.
check(html.includes("window.auditOverlaps=function()"),
  "Falta auditOverlaps() en la app para la comprobación en navegador real");

if (problems.length) {
  console.error("Auditoría de solapes: " + problems.length + " problema(s)");
  for (const p of problems) console.error(" - " + p);
  process.exit(1);
}
console.log("Auditoría de solapes: OK (defensas presentes; "
  + "para el layout real ejecuta auditOverlaps() en el navegador a ~390px)");
