// Auditoría automática de solapes (v7.51.0).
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
check(html.includes("$('cfgBtn').hidden=v!=='graficas'&&v!=='hoy'"),
  "El ⚙ solo debe verse en Hoy y Gráficas, donde configura algo");
const cfgW = px(/#cfgBtn\{[^}]*width:(\d+)px/);
check(cfgW != null && cfgW >= 42, `El ⚙ debe mantener target táctil >=42px (hay ${cfgW})`);

// 6. Tirada larga (v7.41.0): tarjeta con deriva, ayuda «?» y nutrición.
check(html.includes("function longRunHtml") && html.includes("'deriva':["),
  "Falta la tarjeta de tirada larga con su ayuda de deriva cardiaca");
check(html.includes("Sin registrar"),
  "La nutrición sin registro debe mostrarse como «Sin registrar»");

// 8. Anillo Body Battery (v7.42.0): la etiqueta debe caber en el diámetro
//    útil interior, sin pisar el arco. «BODY BATTERY AHORA» a 9,5px con
//    letter-spacing .13em se salía del círculo de 106px en móvil.
const ringLabelW = px(/\.ringnum span\{display:block;max-width:(\d+)px/);
check(ringLabelW != null && ringLabelW <= 76,
  `.ringnum span debe acotarse a <=76px para caber en el anillo (hay ${ringLabelW})`);
const ringLabelFs = html.match(/\.ringnum span\{display:block;max-width:\d+px;font-size:([\d.]+)px;letter-spacing:([\d.]+)em/);
check(ringLabelFs != null && Number(ringLabelFs[1]) <= 9 && Number(ringLabelFs[2]) <= 0.08,
  "La etiqueta del anillo debe ser <=9px con letter-spacing <=.08em");
const ringMobileW = px(/\.ringwrap,\.ringwrap svg\{width:(\d+)px;height:\d+px\}\n \.ringnum\{padding:0 16px\}/);
const ringMobileLabelW = px(/\.ringnum span\{max-width:(\d+)px;font-size:8px\}/);
check(ringMobileW != null && ringMobileW >= 106,
  `El anillo móvil no debe encoger de 106px (hay ${ringMobileW})`);
check(ringMobileLabelW != null && ringMobileLabelW <= 68,
  `.ringnum span en móvil debe acotarse a <=68px (hay ${ringMobileLabelW})`);
// Geometría: SVG viewBox 148, r=62, trazo 11 -> diámetro interior útil
// escalado al anillo móvil; la etiqueta va bajo el centro, así que manda
// la cuerda a esa altura (~20px bajo el centro), no el diámetro entero.
if (ringMobileW != null && ringMobileLabelW != null) {
  const scale = ringMobileW / 148;
  const innerR = ((62 * 2 - 11) / 2) * scale;
  const chord = 2 * Math.sqrt(Math.max(0, innerR ** 2 - 20 ** 2));
  check(ringMobileLabelW <= chord,
    `A ${ringMobileW}px la etiqueta del anillo (${ringMobileLabelW}px) supera la cuerda útil (${chord.toFixed(0)}px) y pisa el arco`);
}

// 9. Tarjeta de tirada larga (v7.42.0): deriva alineada con % pegado,
//    interpretación como píldora de color y nutrición en píldoras.
check(html.includes('class="lr-value"') && html.includes("+'<span>%</span>"),
  "La deriva debe mostrar el valor grande con el % pegado (lr-value)");
check(!html.includes("+' <small>%</small></b><span>Deriva cardiaca</span>"),
  "La deriva no debe volver al formato desalineado valor / etiqueta");
check(html.includes("lr-pill ") && html.includes(".lr-pill.good") &&
      html.includes(".lr-pill.mid") && html.includes(".lr-pill.high"),
  "La interpretación de la deriva debe ser píldora de color según rango");
check(html.includes('class="lr-fuels"') && html.includes('class="lr-fuel"'),
  "La nutrición de la tirada larga debe ir en píldoras legibles (lr-fuels/lr-fuel)");
check(html.includes('class="lr-label">Deriva cardiaca</div>'),
  "La etiqueta «Deriva cardiaca» debe ir alineada bajo el valor");

// 10. Altitud (v7.43.0): el resumen es el desnivel total (+/−), no la cota
//     máxima/mínima, y cabe en la cabecera con el hueco del «?».
check(html.includes("['Desnivel +','custom'") && html.includes("['Desnivel −','custom'"),
  "La gráfica de altitud debe resumir el desnivel total +/−");
check(!html.includes("[['Máxima','max'],['Mínima','min']]"),
  "La gráfica de altitud no debe volver a máxima/mínima");
check(html.includes("kind==='custom'?custom:fmt(statVal[kind])"),
  "addChart debe soportar estadísticas personalizadas (desnivel)");


// 12. Utilidades v7.44.0/v7.45.0: tarjetas en orden/visibilidad, cuenta
//     atrás, calculadora y modo carrera; eficiencia histórica y
//     comparador retirados; riesgo interpretado y frescura visual.
for (const id of ["riesgo", "deuda-sueno"])
  check(html.includes(`data-chart-id="${id}"`),
    `La tarjeta ${id} debe entrar en el orden/visibilidad de ⚙ (data-chart-id)`);
for (const key of ["objetivos", "riesgo", "deuda-sueno", "historico", "modo-carrera"])
  check(html.includes(`'${key}':[`) || html.includes(`data-help="${key}"`),
    `Falta la ayuda «?» de ${key}`);
check(!html.includes('data-chart-id="eficiencia"') && !html.includes("<h2>Eficiencia aeróbica histórica</h2>")
  && !html.includes("function renderAerobic"),
  "La gráfica de eficiencia aeróbica histórica debe estar retirada (v7.45)");
check(!html.includes('id="compareBox"') && !html.includes("function renderCompare")
  && !html.includes("<h2>Comparador de entrenos</h2>"),
  "El comparador de entrenos debe estar retirado (v7.45)");
check(html.includes("delete cfg['eficiencia']"),
  "La configuración guardada debe podar la gráfica de eficiencia retirada");
check(html.includes('id="goalsCard"') && html.includes("function renderGoals"),
  "Falta la cuenta atrás de objetivos en Hoy");
check(!html.includes('id="fcCalc"') && !html.includes("function runFuelingCalc")
  && !html.includes("Calculadora de nutrición de carrera"),
  "La calculadora de nutrición debe estar retirada (v7.50); calcula el entrenador");
check(html.includes('id="evRaceMode"') || html.includes("evRaceMode"),
  "Falta el interruptor de modo carrera en el editor");
check(html.includes("function evRaceStrategyHtml") && html.includes("RACE_CHECKLIST"),
  "Falta la estrategia/checklist del modo carrera");
check(html.includes(".goal-name{flex:1;min-width:0;font-weight:750;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"),
  "El nombre de la carrera en la cuenta atrás debe truncarse, no desbordar");
// Riesgo interpretado: cada métrica con estado de color y frase.
check(html.includes("function riskMetric") && html.includes(".risk-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))")
  && html.includes(".risk-state.good") && html.includes(".risk-state.mid") && html.includes(".risk-state.high"),
  "Cada métrica de riesgo debe llevar estado Bien/Atención/Alto con color");
for (const phrase of ["Carga variada, con días fáciles", "Carga de impacto × monotonía",
  "Suma de carga de la semana", "de tu volumen semanal", "Molestia máxima en 28 días",
  "Sin factores que sumen riesgo"])
  check(html.includes(phrase), `Falta la interpretación de riesgo: ${phrase}`);
for (const phrase of ["Sube desde una semana casi parada; nivel absoluto bajo",
  "Semana ligera sin impacto", "Impacto ",
  "carga de impacto pondera"])
  check(html.includes(phrase), `Falta la explicación de impacto v7.79: ${phrase}`);
check(html.includes("d+(d===1?' día':' días')"),
  "«Sin descanso» debe decir 1 día, no 1 días");
// Engranaje solo donde configura: Gráficas, con doble defensa.
check(html.includes('body:not([data-view="graficas"]):not([data-view="hoy"]):not([data-view="perfil"]) #cfgBtn{display:none!important}'),
  "El ⚙ debe estar oculto por CSS fuera de Hoy, Gráficas y Perfil");
check(html.includes("document.body.dataset.view=v"),
  "showView debe marcar la pestaña activa en body[data-view]");
// Botón de nuevo evento compacto con target razonable y aire alrededor:
// la última regla .new-event-btn manda (v7.46: 36px fijos, más pequeño que
// en v7.45) y .cal-head lleva margen inferior para no casi tocar la fila
// de navegación del mes; su h2 sin margen para no inflar la cabecera.
const newEvRules = [...html.matchAll(/\.new-event-btn\{min-height:(\d+)px/g)];
const newEvH = newEvRules.length ? Number(newEvRules[newEvRules.length - 1][1]) : null;
check(newEvH != null && newEvH >= 34 && newEvH <= 38,
  `El botón Nuevo evento debe ser compacto (34-38px, hay ${newEvH})`);
check(html.includes(".new-event-btn{min-height:36px;height:36px;padding:5px 11px"),
  "El botón Nuevo evento debe quedar en 36px con padding compacto (v7.46)");
check(html.includes(".cal-head{margin-bottom:10px}") && html.includes(".cal-head h2{margin:0}"),
  "La cabecera del calendario debe dejar aire antes de la fila del mes");
check((html.match(/new-event-btn/g) || []).length >= 3,
  "El botón Nuevo evento compacto debe usarse en Calendario y Entrenos");
// Frescura visual en Hoy: palabra y color, sin chip TSB numérico.
check(html.includes("function freshnessState") && html.includes("Frescura <b>")
  && html.includes("Muy fresco") && html.includes("Muy cargado"),
  "Hoy debe mostrar la frescura con palabra (Fresco/Cargado…), no el TSB suelto");
check(!html.includes("'<span class=\"chip\">TSB <b>'"),
  "El chip TSB numérico de Hoy debe desaparecer");

// v7.46: frescura fuera de carga y riesgo (quedan las otras cuatro +
// molestias), dato TSB numérico de vuelta en Forma·Fatiga·Frescura y
// palabra visual solo en el hero de Hoy; indicador de actualización en
// la cabecera, discreto y truncado, sin fila propia que empuje el panel.
check(!html.includes("riskMetric('Frescura'"),
  "La frescura debe salir del panel de carga y riesgo (v7.46)");
for (const metric of ["Monotonía", "Tensión", "Carga 7 días", "Sin descanso"])
  check(html.includes(`riskMetric('${metric}'`),
    `Carga y riesgo debe conservar la métrica ${metric}`);
check(html.includes("'CTL · ATL · TSB'") && html.includes("numEs(f.tsb,1)"),
  "Forma · Fatiga · Frescura debe mostrar el dato TSB numérico");
check(!html.includes("'CTL · ATL · Estado de frescura'"),
  "La tarjeta Forma · Fatiga · Frescura ya no sustituye el dato por la palabra");
check(html.includes('id="updatedAt"') && html.includes("function renderUpdated")
  && html.includes(".updated-at{margin-top:3px"),
  "Falta el indicador discreto de última actualización en la cabecera");
check(html.includes("Garmin actualizado") && html.includes("Garmin no respondió")
  && html.includes("Intervals actualizado"),
  "El indicador debe etiquetar la fuente y decir si Garmin no respondió");

// v7.47: molestias a todo el ancho del panel (antes media tarjeta y el
// nombre de zona truncado) y registro desde la app con hoja propia.
check(html.includes(".risk-pain-list{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}")
  && html.includes(".risk-pain .risk-metric{width:100%}"),
  "Cada molestia debe ocupar todo el ancho del panel (risk-pain-list)");
check(html.includes(".risk-pain .risk-metric-name{white-space:normal;overflow:visible;text-overflow:clip"),
  "El nombre de zona de la molestia no debe truncarse");
check(!html.includes("'<div class=\"risk-grid\" style=\"margin-top:0\">'+pain"),
  "Las molestias no deben volver a la rejilla de dos columnas");
check(html.includes('id="painAdd"') && html.includes("＋ Registrar molestia")
  && html.includes(".pain-add-btn{min-height:36px;height:36px"),
  "Falta el botón compacto «＋ Registrar molestia» en la sección Molestias");
check(html.includes('id="painSheet"') && html.includes("function openPainSheet")
  && html.includes("data-pain-intensity")
  && html.includes(".pain-intensity{display:grid;grid-template-columns:repeat(11,minmax(0,1fr))"),
  "Falta la hoja de registro con selector visual de intensidad 0-10");
check(html.includes("'/api/pain'") && html.includes("Otra zona (escribir)"),
  "La hoja debe guardar vía /api/pain y permitir zona libre acotada");

// v7.71: histórico editable por molestia (una fila por registro, botón
// Editar compacto que no empuja el texto fuera de la tarjeta).
check(html.includes(".pain-record{display:flex;align-items:center;gap:8px")
  && html.includes(".pain-record-main{flex:1;min-width:0")
  && html.includes(".pain-edit-btn{min-height:36px"),
  "Cada registro de molestia debe ser una fila flexible con botón Editar");
check(html.includes("data-pain-edit") && html.includes("Editar molestia")
  && html.includes("Guardar cambios") && html.includes("painDelete")
  && html.includes("¿Borrar el registro de"),
  "Falta edición/borrado de registros de molestias con confirmación");

// v7.73: registro de molestias compacto. Por defecto solo el último
// registro por zona; los anteriores van ocultos tras «Ver histórico»
// y se recogen con «Ocultar», sin listar todos los días.
check(html.includes("const older=recList.slice(1)")
  && html.includes("recList[0]")
  && html.includes("data-pain-history")
  && html.includes("data-pain-toggle")
  && html.includes("Ver histórico (")
  && html.includes("?'Ocultar'")
  && html.includes(".pain-history[hidden]{display:none}")
  && html.includes(".pain-history-btn{display:block;min-height:36px"),
  "El registro de molestias debe mostrar solo el último registro y desplegar el histórico con «Ver histórico»/«Ocultar»");
check(!html.includes("+(recs?'<div class=\"pain-records\">'+recs+'</div>':'')"),
  "El histórico de molestias no debe volver a listarse entero por defecto");

// v7.48: configuración de tarjetas en Hoy (mostrar/ocultar y reordenar
// bloques y métricas, hero siempre visible) y perfil por secciones sin
// datos leídos de Intervals.
check(html.includes('id="homeCfgCard"') && html.includes('id="homeCfgPanel"')
  && html.includes("function applyHomeCfg"),
  "Falta la configuración de tarjetas de Hoy (homeCfgCard/applyHomeCfg)");
for (const id of ["objetivos", "predicciones", "metricas"])
  check(html.includes(`data-home-id="${id}"`),
    `El bloque ${id} de Hoy debe entrar en la configuración (data-home-id)`);
check(html.includes('data-home-metric="') && html.includes("home_metric_order")
  && html.includes("home_cfg") && html.includes("home_order"),
  "Cada tarjeta de métrica de Hoy debe poder ocultarse/reordenarse (home_cfg)");
check(!html.includes('data-home-id="hero"'),
  "El hero de Body Battery/semáforo no debe poder ocultarse");
check(html.includes("PROFILE_SECTIONS") && html.includes("profile-section")
  && html.includes("profile-form-section"),
  "El perfil debe presentarse y editarse por secciones");
for (const title of ["Datos básicos", "Fisiología y umbrales", "Objetivos y carreras",
  "Disponibilidad y semana tipo", "Protocolos y límites", "Nutrición e hidratación",
  "Sueño y recuperación", "Material", "Preferencias y entrenador"])
  check(html.includes(title), `Falta la sección del perfil: ${title}`);
check(!html.includes("intervalsProfile") && !html.includes("(Intervals)"),
  "El perfil no debe leer datos del atleta desde Intervals (v7.48)");

// v7.49: el ⚙ debe verse en Hoy (la regla antigua de v7.45 lo ocultaba
// fuera de Gráficas y pisaba a la de v7.48 en la pestaña de inicio),
// campos del perfil que crecen con el contenido y filas Garmin.
check(!html.includes('body:not([data-view="graficas"]) #cfgBtn'),
  "La regla antigua que oculta el ⚙ fuera de Gráficas no debe volver (oculta Hoy)");
check(html.includes('body:not([data-view="graficas"]):not([data-view="hoy"]):not([data-view="perfil"]) #cfgBtn'),
  "El ⚙ debe ocultarse solo fuera de Hoy, Gráficas y Perfil");
check(html.includes("profile-auto") && html.includes("function autoSizeProfileField")
  && html.includes("el.oninput=()=>autoSizeProfileField(el)"),
  "Los campos del perfil deben crecer con su contenido al abrir y al teclear");
check(/\.profile-form textarea\{resize:none;overflow:hidden/.test(html),
  "Los textareas del perfil no deben llevar scroll interno");
check(html.includes("garminProfileRows") && html.includes("Sin datos de Garmin"),
  "VO2máx y HRV basal del perfil vienen de Garmin, con fuente y fecha");

// v7.50: engranaje visible al abrir (causa raíz del intermitente: nadie
// marcaba data-view ni quitaba el hidden hasta tocar una pestaña),
// cuenta atrás solo nombre + cuánto falta, predicciones en Hoy e
// histórico de preparación en Gráficas.
check(html.includes('<body data-view="hoy">'),
  "El body debe nacer en data-view=hoy para que el ⚙ se vea al abrir");
check(!/<button id="cfgBtn"[^>]*hidden/.test(html),
  "El ⚙ no debe nacer hidden: en Hoy se ve desde el primer pintado");
check(html.includes('class="goal-name"') && html.includes('class="goal-left"')
  && !html.includes("goal-phase") && !html.includes("Próximo hito"),
  "La cuenta atrás es solo nombre de carrera y cuánto falta");
check(html.indexOf('id="view-hoy"') < html.indexOf('id="preds"')
  && html.indexOf('id="preds"') < html.indexOf('id="view-graficas"'),
  "Las predicciones viven en Hoy, no en Perfil");
check(html.includes('data-chart-id="historico"') && html.includes("function loadRacePrep")
  && html.includes('id="prepNotes"') && html.includes("'/api/race-prep/notes'"),
  "Falta la tarjeta de histórico con notas editables en Gráficas");

// v7.51: notas del histórico autoajustables, formulario post-entreno fijo
// arriba en Hoy (fuera de la configuración) y mejores marcas en Perfil.
check(/\.prep-notes\{[^}]*resize:none;overflow:hidden/.test(html)
  && html.includes("notesEl.oninput=fitNotes")
  && html.includes("autoSizeProfileField($('prepNotes'),64)"),
  "Las notas del histórico deben crecer con su contenido, sin scroll interno");
check(html.indexOf('id="view-hoy"') < html.indexOf('id="review"')
  && html.indexOf('id="review"') < html.indexOf('id="hero"'),
  "El formulario post-entreno va arriba del todo en Hoy, antes del hero");
check(!html.includes('data-home-id="formulario"')
  && !html.includes("['formulario','Formulario post-entreno']")
  && html.includes("delete cfg.formulario"),
  "El formulario post-entreno no debe poder ocultarse ni reordenarse");
check(html.indexOf('id="view-perfil"') < html.indexOf('id="best"')
  && html.indexOf('id="best"') < html.indexOf("Perfil del atleta")
  && !html.includes('data-chart-id="marcas"'),
  "Las mejores marcas van arriba en Perfil, sin duplicar en Gráficas");
check(html.includes("data-best-act") && html.includes("detail(el.dataset.bestAct)"),
  "Cada mejor marca debe seguir enlazando a su actividad de origen");

// v7.52: hero íntegro, semanas numeradas y VO2máx con fuente.
check(/#hero\{[^}]*animation:none!important;transform:none!important;[^}]*flex-wrap:nowrap/.test(html)
  && html.includes("#hero .meta{flex-basis:auto")
  && html.includes("#hero .ringwrap{flex:0 0 auto}"),
  "El hero de Hoy debe verse siempre íntegro: sin animación heredada, anillo y texto en una fila");
check(html.includes("labels:s.weekly.map((w,i)=>String(i+1))")
  && !html.includes("labels:s.weekly.map(w=>w.week.slice(5))"),
  "La gráfica del histórico numera las semanas 1..18, sin fechas solapadas");
check(html.includes("g.vo2max_source||'Garmin'"),
  "La fila de VO2máx del perfil debe mostrar su fuente real");

// v7.54: panel del chat compacto, historial principal, memoria plegada.
check(html.includes(".chat-panel{font-size:12.5px}")
  && html.includes(".panel-hist{flex:1")
  && html.includes("#convList{flex:1"),
  "El desplegable del chat va compacto y el historial ocupa el espacio principal");
check(html.indexOf('class="panel-hist"') < html.indexOf('<details class="panel-mem"')
  && !html.includes("segMemoria") && !html.includes("segHistorial"),
  "Historial visible al abrir y memoria plegada abajo, sin pestañas");
check(html.includes(">Sonnet 5.5<") && html.includes(">Opus 5.5<")
  && html.includes('id="chatModelLabel"'),
  "El modelo se muestra con su versión en el selector y en la barra del chat");

// v7.83: saldo estimado en el panel del chat. A 360px el panel mide
// min(348px,88vw)=317px; el input de ajuste debe encoger (min-width:0)
// y el botón no partirse, para que la fila quepa sin desbordar.
check(html.includes(".balance-row{display:flex;gap:8px")
  && html.includes(".balance-row input{flex:1 1 auto;min-width:0")
  && html.includes(".balance-row button{flex:0 0 auto")
  && html.includes("white-space:nowrap}"),
  "La fila de ajuste de saldo debe caber en el panel a 360/390px");
check(html.includes("Saldo estimado: ") && html.includes("Ajustar saldo")
  && html.includes("Gasto de este mes: ") && html.includes("Caché este mes: ")
  && !html.includes("tope mensual") && !html.includes("Tope alcanzado"),
  "El panel muestra saldo, gasto del mes y caché, sin tope mensual");

// v7.67: push retirado a petición del atleta; no debe volver.
check(!html.includes('id="pushCard"') && !html.includes('id="pushBtn"')
  && !html.includes("PushManager") && !html.includes("/api/push/"),
  "Sin tarjeta ni cliente push en la app");
check(!html.includes("enableNotifs"),
  "Fuera el antiguo botón de notificaciones locales");

// v7.57: fuera la gráfica Sueño · 7 días, repetida con HRV y sueño.
// v7.64: adherencia al plan configurable, con ayuda y barras pegadas.
check(html.includes('data-chart-id="adherencia"') && html.includes("'adherencia':[")
  && html.includes("function renderAdherence"),
  "Adherencia debe ser tarjeta configurable de Gráficas con ayuda y render");
check(/\.adh-bar\{[^}]*gap:0/.test(html),
  "Las barras de adherencia no deben llevar gap entre segmentos");
check(/\.adh-name i\{[^}]*text-overflow:ellipsis/.test(html)
  && /\.adh-name\{[^}]*min-width:0/.test(html),
  "El detalle de adherencia debe truncar nombres largos sin desbordar");
// v7.74: nota de sesión movida visible bajo el nombre, sin solapar estado.
check(html.includes("x.note") && html.includes("adh-name")
  && html.includes("hecha al día siguiente (movida)"),
  "La sesión movida al día siguiente debe mostrar su nota en la tarjeta");
check(!html.includes('data-chart-id="sueno"') && !html.includes('id="sleepCh"')
  && html.includes('data-chart-id="hrv-sueno"')
  && html.includes('data-chart-id="deuda-sueno"')
  && html.includes("delete cfg['sueno']"),
  "Sueño 7 días retirado y configuración podada; HRV/sueño y deuda se quedan");

// v7.75: HRV/sueño y FC en reposo a 30 días; deuda de sueño intacta.
check(html.includes("<h2>HRV y sueño · 30 días</h2>")
  && html.includes("<h2>FC en reposo · 30 días</h2>")
  && html.includes("<h2>Deuda de sueño · 7 días</h2>")
  && html.includes("Media 30 días") && html.includes("Sueño medio 30 días")
  && html.includes("const daySlots"),
  "HRV/sueño y FC en reposo a 30 días con medias etiquetadas; deuda a 7");

// v7.65: sin mapa de ruta y anillo honesto sin Garmin.
check(!html.includes("drawMap") && !html.includes("dmap")
  && !html.includes("Mapa del recorrido"),
  "El mapa de ruta retirado no debe volver al detalle");
check(html.includes("'Preparación'") && html.includes("Estimada sin Garmin")
  && html.includes("Body Battery copia") && !html.includes("'Readiness'"),
  "El anillo sin Garmin se etiqueta preparación estimada, no readiness");
check(html.includes("function assignDone") && html.includes("const sportFamily"),
  "Entrenos empareja por familia deportiva sin contar dos veces");

// 11. Auditor en navegador real disponible en la propia app.
check(html.includes("window.auditOverlaps=function()"),
  "Falta auditOverlaps() en la app para la comprobación en navegador real");

// v7.56: configuración de paneles en Perfil (mostrar/ocultar y reordenar
// paneles y secciones; el perfil siempre visible con su lápiz accesible).
check(html.includes('id="profileCfgCard"') && html.includes('id="profileCfgPanel"')
  && html.includes("function applyProfileCfg")
  && html.includes("profile_cfg") && html.includes("profile_order")
  && html.includes("profile_section_order"),
  "Falta la configuración de paneles de Perfil (profileCfgCard/applyProfileCfg)");
for (const id of ["marcas", "perfil"])
  check(html.includes(`data-profile-id="${id}"`),
    `El panel ${id} de Perfil debe entrar en la configuración (data-profile-id)`);
check(html.includes("data-profile-section=") && html.includes("PROFILE_SECTION_IDS"),
  "Cada sección del perfil debe poder ocultarse/reordenarse");
check(html.includes("delete cfg.perfil")
  && html.includes("id!=='perfil'&&cfg[id]===false"),
  "El panel del perfil siempre se ve: el lápiz queda accesible");
check(html.indexOf('id="profileCfgCard"') < html.indexOf('id="best"')
  && html.includes('id="editProfile"'),
  "La configuración de Perfil va arriba y el lápiz sigue en su panel");
check(html.includes("Configurar paneles de perfil")
  && html.includes("if(v!=='perfil')$('profileCfgCard').hidden=true"),
  "El ⚙ en Perfil abre su configuración y se cierra al salir");

// v7.67: héroe sin línea repetitiva con Garmin fresco.
check(html.includes("const ringSource=garminCopy?")
  && html.includes("Copia de Garmin")
  && html.includes("Estimada sin Garmin · cálculo propio")
  && !html.includes("'Garmin · ahora'")
  && !html.includes("Garmin · puntuación de sueño"),
  "Héroe: con Garmin fresco no hay línea de fuente repetida");
check(!/ringSource\)\+' · '\+\(\(rd\.reasons/.test(html),
  "Héroe: los motivos del semáforo no se repiten bajo las píldoras");

// v7.67: caché-primero en todas las pestañas con hora de la copia.
for (const needle of ["function paintCaches()", "function cacheSave(",
    "function cacheRead(", "function showCacheNote(", 'id="cacheNote"',
    "cacheSave('dash_cache'", "cacheSave('insights_cache'",
    "cacheSave('profile_cache'", "cacheSave('raceprep_cache'",
    "cacheSave('cal_cache_'", "cacheSave('chat_state_cache'",
    "cacheSave('chat_conv_cache'", "Copia de las", "Copia del"])
  check(html.includes(needle), `Caché-primero: falta ${needle}`);
check(html.includes("let rendered=paintCaches();"),
  "Al abrir se pintan las copias antes de pedir datos");
check(html.includes("if(!rendered)box.innerHTML=isRateErr(e)?waitHtml()"),
  "Histórico: un fallo de refresco no vacía la copia pintada");


// v7.76: la tabla de intervalos cabe en el móvil sin scroll lateral ni la
// columna de FC cortada (anchos fijos por columna, tipos en español).
check(html.includes("table.iv-table{display:table;overflow-x:visible"),
  "La tabla de intervalos no debe hacer scroll lateral en móvil");
check(/\.iv-table\{table-layout:fixed\}/.test(html)
  && (html.match(/\.iv-table th:nth-child\(\d\)/g) || []).length >= 5,
  "La tabla de intervalos necesita anchos fijos por columna");
check(html.includes("'iv-table'") && html.includes("ivTypeEs"),
  "El detalle debe pintar la tabla de intervalos con su clase y tipos en español");

// v7.77: banda HRV (franja en gráfica y barra en Hoy) y ritmo medio único.
for (const needle of ["hrvBandHtml", "hrv-band-track", "hrv-band-mark",
    "band:d.hrv_band", "paceAvg", "avgValue"])
  check(html.includes(needle), `v7.77: falta ${needle}`);
check(html.includes(".iv-table td:nth-child(n+2){white-space:nowrap"),
  "v7.77: distancia/tiempo/ritmo/FC de la tabla sin partirse en dos líneas");

// v7.77.1: el script del panel debe parsear entero. En v7.77.0 faltaba
// un «+» en la nota de la banda HRV y la app salía en negro con el
// servidor sano: las comprobaciones de texto no lo vieron.
import { Script, createContext, runInContext } from "node:vm";
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
check(scripts.length >= 1, "dashboard.html debe llevar su script");
for (const [i, code] of scripts.entries()) {
  try { new Script(code); }
  catch (e) { check(false, `script ${i} de dashboard.html no parsea: ${e.message}`); }
}
for (const needle of ["function safeCard", "function validBand", "safeCard($('ch1')", "safeCard($('cards')"])
  check(html.includes(needle), `v7.77.1: falta la defensa ${needle}`);


// v7.77.3: medición geométrica de la tabla de intervalos. En v7.77.0 el
// tiempo pasó a «16 min 30 s» y, en nowrap dentro de su columna fija, se
// encimaba al ritmo («16 min 30s2:12/100m» en el móvil). Las defensas de
// texto no lo vieron: aquí se miden los anchos de columna contra el
// contenido máximo plausible que producen los formateadores reales.
{
  const widths = [1, 2, 3, 4, 5].map(i => px(new RegExp(
    `\\.iv-table th:nth-child\\(${i}\\),\\.iv-table td:nth-child\\(${i}\\)\\{width:(\\d+)%`)));
  check(widths.every(w => w != null) && widths.reduce((a, b) => a + b, 0) === 100,
    `Tabla de intervalos: anchos por columna deben sumar 100% (${widths})`);
  const tdFont = px(/table\.iv-table\{[^}]*font-size:([\d.]+)px/);
  const thFont = px(/\.iv-table th\{font-size:([\d.]+)px/);
  const thLs = px(/\.iv-table th\{font-size:[\d.]+px;letter-spacing:([\d.]+)em/) || 0;
  const padX = px(/\.iv-table th,\.iv-table td\{padding:9px (\d+)px\}/);
  check(tdFont && thFont && padX != null,
    "Tabla de intervalos: faltan font-size/padding móvil medibles");
  // Formateadores reales extraídos del dashboard, no copias: si un
  // formato vuelve a crecer («16 min 30 s»), la medición lo caza.
  const slice = (from, to) => {
    const a = html.indexOf(from), b = html.indexOf(to, a);
    return a >= 0 && b > a ? html.slice(a, b) : "";
  };
  const fmtSrc = [
    slice("const cap=", "\n"),
    slice("const paceFmt=", "\n"),
    slice("const kmhFmt=", "\n"),
    slice("const ivDurFmt=", "const ivDistFmt="),
    slice("const ivDistFmt=", "// El espacio de ancho cero"),
    slice("const ivTypeEs=", "\n"),
  ].join("\n");
  let fmt = null;
  try {
    const ctx = createContext({});
    runInContext(fmtSrc
      + "\n;globalThis.__f={paceFmt,kmhFmt,ivDurFmt,ivDistFmt,ivTypeEs};", ctx);
    fmt = ctx.__f;
  } catch (e) {
    check(false, `Tabla de intervalos: formateadores no extraíbles (${e.message})`);
  }
  if (fmt && widths.every(w => w != null) && tdFont && thFont && padX != null) {
    // Ancho estimado conservador por carácter, en em de la fuente.
    const charEm = c =>
      /[0-9]/.test(c) ? .58 : c === "I" ? .28 : c === "M" ? .85
      : /[A-ZÁÉÍÓÚÑ]/.test(c) ? .68
      : c === "m" ? .88 : "il".includes(c) ? .26 : "tfr".includes(c) ? .38
      : c === " " ? .30 : ":/,.".includes(c) ? .32
      : /[a-záéíóúñ]/.test(c) ? .55 : .40;
    const textW = (t, font, ls = 0) =>
      [...t].reduce((a, c) => a + charEm(c) * font, 0) + t.length * ls * font;
    // Contenido máximo plausible por columna (natación, carrera y bici).
    const cols = [
      // Tipo: puede partir por el espacio de ancho cero; manda el trozo mayor.
      ["WORK", "RECOVERY", "WARMUP", "COOLDOWN"]
        .flatMap(t => fmt.ivTypeEs(t).split("\u200b")),
      [fmt.ivDistFmt(3000, true), fmt.ivDistFmt(7500, false),
       fmt.ivDistFmt(12300, false), fmt.ivDistFmt(123400, false)],
      [fmt.ivDurFmt(16), fmt.ivDurFmt(569), fmt.ivDurFmt(990),
       fmt.ivDurFmt(3930), fmt.ivDurFmt(5999)],
      [fmt.paceFmt(754, true), fmt.paceFmt(754), fmt.kmhFmt(34.28)],
      ["200"],
    ];
    const headers = ["Tipo", "Distancia", "Tiempo", "Velocidad", "FC media"];
    // Ancho útil de la tabla: viewport menos main (14px/lado) y tarjeta
    // (18px/lado) en móvil. 360px es el móvil estrecho de referencia.
    for (const [viewport, contentW] of [[360, 296], [390, 326]]) {
      cols.forEach((texts, i) => {
        const colW = contentW * widths[i] / 100 - 2 * padX;
        for (const t of texts)
          check(textW(t, tdFont) <= colW,
            `Tabla de intervalos a ${viewport}px: «${t}» (${Math.round(textW(t, tdFont))}px) no cabe en su columna (${Math.round(colW)}px)`);
        const h = headers[i].toUpperCase();
        check(textW(h, thFont, thLs) <= colW,
          `Tabla de intervalos a ${viewport}px: cabecera «${h}» (${Math.round(textW(h, thFont, thLs))}px) no cabe en su columna (${Math.round(colW)}px)`);
      });
    }
  }
}

// v7.78: efectos de movimiento sin solapes nuevos. La luz de borde
// del hero se retiró en v7.78.1: no debe quedar ni su capa absoluta
// ni su observador. La pastilla de navegación es capa absoluta que
// no ocupa layout ni intercepta toques; la barra de cercanía se
// encoge con flex y su etiqueta es corta, así la fila de objetivo
// cabe a 360px.
{
  check(!html.includes("--beam") && !html.includes("#hero::before")
    && !html.includes("beam-off"),
    "v7.78.1: sin luz de borde en el hero");
  check(/\.nav-pill\{position:absolute[^}]*pointer-events:none/.test(html),
    "v7.78: la pastilla de navegación debe ser absoluta y sin toques");
  check(/nav button\{z-index:1\}/.test(html),
    "v7.78: los botones de navegación van sobre la pastilla");
  check(/\.goal-near\{flex:1;min-width:0/.test(html),
    "v7.78: la barra de cercanía debe encogerse (flex:1, min-width:0)");
  check(/\.goal-name\{flex:1;min-width:0[^}]*text-overflow:ellipsis/.test(html),
    "v7.78: el nombre del objetivo sigue truncándose, no empuja los días");
  check(/\.hrv-band-mark\{transition:left/.test(html),
    "v7.78: el marcador HRV se desliza con transición de left");
  // Medición a 360/390px: fila de objetivo = nombre (flex, truncado) +
  // días; fila de cercanía = etiqueta «CERCANÍA» a 9.5px + barra flex.
  // Nada de ancho fijo puede desbordar el contenido de la tarjeta.
  const labFont = px(/\.goal-near-lab\{[^}]*font-size:([\d.]+)px/);
  check(labFont != null && labFont <= 10,
    `v7.78: etiqueta de cercanía pequeña (<=10px, hay ${labFont})`);
  if (labFont != null) {
    const labW = "CERCANÍA".length * labFont * .72; // mayúsculas + tracking
    for (const viewport of [360, 390]) {
      const contentW = viewport - 2 * 10 - 2 * 13; // main + tarjeta móvil
      check(labW + 8 + 60 <= contentW,
        `v7.78: cercanía a ${viewport}px deja barra útil (${Math.round(contentW - labW - 8)}px)`);
    }
  }
  // Navegación a 360px: 6 botones flex con la pastilla absoluta encima
  // del fondo; la pastilla no añade ancho ni empuja botones.
  const navPad = px(/nav \.inner\{padding:5px (\d+)px\}/);
  check(navPad != null, "v7.78: padding de navegación medible");
  if (navPad != null) {
    const innerW = 360 - 16 - 2 * navPad; // nav a calc(100vw - 16px)
    const btnW = (innerW - 5 * 4) / 6; // gap 4px entre 6 botones
    check(btnW >= 48,
      `v7.78: botón de navegación a 360px con objetivo táctil (${btnW.toFixed(1)}px)`);
  }
}

// v7.81: carrera más larga vs tirada larga y desplegable de molestias
// conocidas a todo el ancho, sin Running duplicado en Carga 7 días.
{
  check(html.includes("Carrera más larga") && html.includes("aún no es tirada larga")
    && html.includes("longest_is_long_run") && html.includes("m.longest_km>=15"),
    "v7.81: la tarjeta debe distinguir carrera más larga de tirada larga (con fallback de caché)");
  check(!html.includes("' · Running '+(m.run_load"),
    "v7.81: Carga 7 días no debe duplicar Running junto al impacto");
  check(html.includes(".form-grid>div.review-pain{grid-template-columns:minmax(0,1fr)")
    && html.includes(".review-pain select,.review-pain input{width:100%;max-width:none;min-height:44px")
    && html.includes(".review-pain [hidden]{display:none!important}")
    && html.includes(".review-pain-int{display:grid;grid-template-columns:minmax(0,1fr) 132px"),
    "v7.81: bloque de molestia a todo el ancho con selectores de 44px");
  check(html.includes(">No registrar</option>")
    && html.includes(">Sin molestias</option>")
    && html.includes("__sin_molestias")
    && html.includes("No es lo mismo que no registrar")
    && !html.includes("Sin molestia / no registrar")
    && html.includes("Otra zona nueva…")
    && html.includes('<select id="painzone"')
    && html.includes('<select id="painint"')
    && !html.includes('<input id="painzone"'),
    "v7.82: tres estados (No registrar / Sin molestias / zona), sin la opción única antigua");
  // A 360/390px el bloque ocupa el ancho útil de la tarjeta y la fila de
  // nota (etiqueta flexible + selector 132px + hueco) cabe sin solapar.
  for (const viewport of [360, 390]) {
    const contentW = viewport - 2 * 10 - 2 * 13;
    check(132 + 10 + 120 <= contentW,
      `v7.81: fila de nota de molestia cabe a ${viewport}px (${contentW}px útiles)`);
  }
}

if (problems.length) {
  console.error("Auditoría de solapes: " + problems.length + " problema(s)");
  for (const p of problems) console.error(" - " + p);
  process.exit(1);
}
console.log("Auditoría de solapes: OK (defensas presentes; "
  + "para el layout real ejecuta auditOverlaps() en el navegador a ~390px)");

