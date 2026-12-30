# intervals-mcp

Servidor MCP (Model Context Protocol) para conectar Claude con la API de [Intervals.icu](https://intervals.icu). Desplegado en Railway con transporte Streamable HTTP, permite a Claude leer y escribir datos de entrenamiento, wellness, calendario y configuración del atleta en tiempo real.

**Principio de diseño:** el repositorio contiene solo herramientas genéricas. Ningún dato del atleta (ritmo objetivo, carrera objetivo, zona horaria, ID, URL del despliegue) está en el código: todo eso se configura con variables de entorno en el despliegue. El contexto personal del atleta vive fuera del repo, en las instrucciones privadas de su asistente.

---

## Infraestructura

- **Plataforma:** Railway
- **URL:** `https://<host-de-tu-despliegue>/sse`
- **Protocolo:** Streamable HTTP (POST /sse) — requerido por Claude.ai
- **Runtime:** Node.js 18, Express
- **Variables de entorno:** ver tabla siguiente

---

## Configuración en Claude.ai

En Claude.ai → Settings → Connectors → Add MCP Server:

```
URL (con token):  https://<host-de-tu-despliegue>/mcp/<MCP_AUTH_TOKEN>
URL (sin token):  https://<host-de-tu-despliegue>/sse
```

Si `MCP_AUTH_TOKEN` está definido, `/sse` sin token devuelve 401. También se acepta `/sse/<TOKEN>`, `/sse?token=<TOKEN>` o la cabecera `Authorization: Bearer <TOKEN>`.

---

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `INTERVALS_API_KEY` | Sí | API key de intervals.icu (Settings → Developer) |
| `INTERVALS_ATHLETE_ID` | Sí | ID del atleta (p. ej. `i123456`) |
| `TIMEZONE` | Recomendada | Zona horaria IANA del atleta (p. ej. `Europe/Paris`). Si falta se usa UTC y el "hoy" de las herramientas puede ir desfasado respecto al día local: fíjala siempre |
| `MCP_AUTH_TOKEN` | Recomendada | Secreto largo (32+ caracteres, solo letras y números) que protege el endpoint. Sin él, cualquiera con la URL puede leer y escribir en el calendario |
| `TARGET_PACE` | No | Ritmo objetivo en formato `m:ss` por km, para los análisis de bloque a ritmo objetivo (`get_mp_trend`, informe post-entreno y revisión semanal). El parámetro `target_pace` de cada herramienta tiene prioridad sobre esta variable. Si no hay ni variable ni parámetro, no se detectan bloques a ritmo objetivo y `get_mp_trend` pide el ritmo en vez de inventarlo. La banda de detección se deriva del objetivo (−11 s/km por el lado rápido, +9 s/km por el lento) salvo que se pasen `pace_fast`/`pace_slow` |
| `RACE_DATE` | No | Fecha de la carrera objetivo (`YYYY-MM-DD`). Se usa para la cuenta atrás de la revisión semanal y como fecha final por defecto de `project_fitness`. Sin ella no hay cuenta atrás y `project_fitness` exige el parámetro `until` |
| `RACE_NAME` | No | Nombre de la carrera objetivo para la cuenta atrás (p. ej. `Maratón de Ejemplo`). Sin él se dice "Carrera objetivo" |
| `PORT` | No | Puerto (Railway lo asigna automáticamente) |
| `STREAM_CACHE_MAX` | No | Máximo de streams en caché (default 50) |
| `INTERVALS_BASE_URL` | No | URL base alternativa de la API (pruebas) |
| `INTERVALS_TIMEOUT_MS` | No | Timeout de cada petición a intervals en ms (default 10000) |
| `INTERVALS_DEADLINE_MS` | No | Plazo total de cada lectura a intervals, cola incluida (default 15000) |
| `INTERVALS_COOLDOWN_MS` | No | Enfriamiento global tras un 429 de intervals, sin Retry-After (default 60000) |
| `INTERVALS_COOLDOWN_MAX_MS` | No | Tope del enfriamiento global tras 429 (default 900000) |
| `INTERVALS_ESSENTIAL_PROBE_MS` | No | Cada cuánto puede probar una lectura esencial (perfil/chat) durante el enfriamiento (default 25000) |
| `INTERVALS_MAX_CONCURRENT` | No | Peticiones simultáneas máximas a intervals (default 2, tope 3) |
| `INTERVALS_MIN_GAP_MS` | No | Hueco mínimo entre arranques de petición a intervals (default 250, unas 4/s; límite oficial 10/s por IP) |
| `INTERVALS_SOFT_START_MS` | No | Hueco inicial tras un 429, que se reduce a la mitad con cada respuesta correcta (default 2000) |
| `INTERVALS_DAILY_BUDGET` | No | Presupuesto diario prudente de peticiones (default 4500; límite oficial con API key 5000/día, reinicio medianoche UTC; `0` lo desactiva) |
| `INTERVALS_QUOTA_MARGIN_15M` | No | Restante de 15 min bajo el que lo no esencial deja de pedir (default 250 de 2500) |
| `INTERVALS_QUOTA_MARGIN_DAILY` | No | Restante diario bajo el que lo no esencial deja de pedir (default 500 de 5000) |
| `INTERVALS_QUOTA_PROBE_MS` | No | Cada cuánto puede sondearse la ventana de 15 min para refrescar cabeceras (default 60000) |
| `APP_ENABLED` | No | `false` apaga la app web (`/app` devuelve 404) sin tocar las herramientas MCP |
| `GARMIN_API_KEY` | No | Clave Personal API de Garmin para `get_garmin_health` y el semáforo |
| `ANTHROPIC_API_KEY` | No | Clave de la API de Anthropic para el chat de entrenador de la app. Sin ella la pestaña Chat explica cómo activarlo y el resto funciona igual. Nunca se pega en el chat ni en el repo |
| `CHAT_MODEL` | No | Modelo del chat (default `claude-sonnet-5-5`; p. ej. `claude-opus-5-5`) |
| `CHAT_PRICES_JSON` | No | Precios por millón de tokens para el contador de gasto, si Anthropic los cambia |

### Migración a v7.3.0

Hasta v7.2 el ritmo objetivo, la fecha y el nombre de la carrera y la zona horaria estaban incrustados en el código como valores por defecto. Desde v7.3.0 viven solo en variables de entorno. **Antes de desplegar esta versión**, fija en tu despliegue (Railway → Variables) los valores que antes eran los defaults de tu instalación:

- `TIMEZONE` con tu zona horaria IANA (si no, el servidor trabajará en UTC).
- `TARGET_PACE` con tu ritmo objetivo en `m:ss` (si no, desaparecen los bloques a ritmo objetivo del informe post-entreno y de la revisión semanal, y `get_mp_trend` pedirá el ritmo como parámetro).
- `RACE_DATE` con la fecha de tu carrera objetivo y, si quieres, `RACE_NAME` con su nombre (si no, no habrá cuenta atrás y `project_fitness` pedirá `until`).

Con esas variables fijadas, el comportamiento es el mismo que antes.

---

## Novedades v7.84.0

- **Predicciones que se mueven con la forma reciente**: el modelo unificado (tarjeta de Hoy, `get_race_prediction` y punto de hoy de la gráfica de evolución, siempre idénticos) deja de quedarse plano en recuperación. El peso de los mejores esfuerzos decae de forma continua con su edad (sin escalones a los 42/90 días), el volumen medio de 4 semanas ajusta por interpolación continua escalada por distancia (pesa mucho en maratón y poco en 5K, sin interruptor a 45/70 km/semana), la tendencia de CTL de 4 semanas mueve el central de forma acotada (tope ±1,5 % en maratón) y el rango se ensancha poco a poco cuando las señales envejecen. Sin peticiones extra a Intervals. El punto de hoy se recalcula con el modelo nuevo; el histórico pasado no se reescribe.

## Novedades v7.83.1

- **Sin tope mensual**: se retira el tope mensual de gasto del chat (`CHAT_MONTHLY_CAP_USD` ya no se usa; puede quedarse en las variables sin efecto). El panel muestra simplemente el gasto de este mes y, si está ajustado, el saldo estimado como titular. La única pausa por gasto es el saldo estimado llegando a 0 con saldo ajustado; sin ajuste no hay pausa por gasto.

## Novedades v7.83.0

- **Saldo estimado del chat**: la API de Anthropic no expone el crédito de la cuenta, así que el panel del chat muestra un saldo estimado con ajuste manual — copias el saldo que ves en la consola de Anthropic al recargar (`Ajustar saldo` en el panel lateral) y la app resta el gasto que el propio chat registra desde ese ajuste, también en el mini de la barra (`Saldo ~X,XX USD`). Es estimado: otros usos de la misma cuenta fuera de la app no se descuentan hasta el siguiente ajuste. Sin ajuste no se inventa ningún saldo. El tope mensual (`CHAT_MONTHLY_CAP_USD`) se mantiene como seguridad y sigue visible como dato secundario; si el saldo estimado llega a 0 el chat se pausa pidiendo ajustar el saldo tras recargar, con un motivo distinto del tope.
- **Caché de prompts más completa**: además de herramientas e instrucciones/contexto, ahora llevan breakpoint efímero de 5 minutos el bloque dinámico de sistema (fecha, perfil, datos consultados, histórico, adherencia, objetivos y resumen) y, de forma rodante, el último bloque del último mensaje — 4 breakpoints en total, el máximo. Dentro del bucle de herramientas esos bloques se reenvían idénticos entre iteraciones, así la segunda llamada los lee de caché en vez de pagarlos enteros; el historial guardado nunca lleva `cache_control`.
- **Estadísticas de caché en el panel**: tokens de lectura/escritura/sin caché del mes, ratio de lecturas como la consola (lectura / (lectura + sin caché)) y ahorro estimado del mes calculado por modelo en cada llamada (leer ahorra entrada−lectura; escribir cuesta escritura−entrada), sin peticiones extra.

## Novedades v7.82.0

- **«Sin molestias» como estado propio en el formulario post-entreno**: el desplegable distingue tres estados — «No registrar» (por defecto: no consta nada y nunca equivale a sin molestias), «Sin molestias» (declaración expresa tras ese entreno, registrada con fecha y actividad en el diario de la sesión y en la línea de review, sin crear zona ficticia) y zona conocida/nueva con nota 0–10.
- **Estado vigente**: un «sin molestias» posterior al último registro de una zona conocida la deja efectivamente sin molestia desde ese reporte (panel, `get_injury_risk` y chat lo leen así y no se sigue preguntando por esa zona), sin escribir registros a 0 por zona ni borrar el histórico; un registro de zona posterior vuelve a mandar. «No registrar» en entrenos posteriores no borra ni renueva ese estado.
- **Chat**: `update_activity` acepta `sin_molestias` para registrar esa declaración de una sesión concreta dicha en el chat, verificado al leer de vuelta; `get_activities`, `get_post_workout_report` y `get_injury_risk` (con `no_pain_reports`) muestran el reporte fechado. Siguen siendo 38 herramientas.

## Novedades v7.81.0

- **Una carrera corta ya no es «tirada larga»**: el panel de carga y riesgo usa el mismo criterio que el formulario y el detalle (tirada larga = carrera de 15 km o 90 min o más). Por debajo se muestra como «Carrera más larga», en verde, y su porcentaje del volumen semanal no suma puntos ni genera motivo, aunque sea la única carrera de la semana; el salto frente a la semana anterior tampoco suma si la carrera actual no llega a tirada larga. La herramienta `get_injury_risk` dice lo mismo con las mismas cifras.
- **Desplegable de molestias conocidas en el formulario post-entreno**: en vez de escribir la zona cada vez, se elige entre las molestias registradas en los últimos 28 días (con su última nota y fecha), se marca la nota 0–10 precargada con el último valor —incluido 0 para darla por resuelta— o se añade una zona nueva. Por defecto no se registra nada. El registro va por la misma vía verificada de siempre y la confirmación nombra zona y nota.
- **Sin duplicados en Carga 7 días**: el desglose por deporte ya no repite Running junto a la carga de impacto.

## Novedades v7.80.2

- **Lo que registra el chat se ve en el panel al instante, sin excepciones**: auditoría completa de la cadena escritura → invalidación → refresco. Causa raíz encontrada: la escritura del snapshot diario `[pred]` se detectaba porque «los comentarios contienen `[pred]`», y como el comentario de hoy ya lleva esa línea, todo registro de hoy (molestia del chat, app o formulario) se tomaba por snapshot y no invalidaba el panel; ahora el snapshot se marca explícitamente y cualquier otra escritura invalida siempre. Una lectura que empezó antes de una escritura ya no se comparte con quien pide después ni repuebla la caché con datos anteriores; el cálculo de insights que empezó antes de registrar una molestia se recalcula en vez de servirse como fresco (pedir el panel después de escribir sumándose a ese cálculo devolvía la copia vieja sin etiquetar); y si el refresco no llega, la copia se etiqueta con su hora y la app reintenta sola. Al volver a Gráficas o al reanudar la app se revalida, así lo registrado se ve al abrir la pestaña sin cerrar ni recargar.
- **Una sola vía de registro de molestias**: chat, app y formulario post-entreno escriben por el mismo camino serializado con el resto de escrituras wellness (antes el chat escribía fuera del cerrojo y un guardado simultáneo podía pisar su línea) y solo confirman tras leer de vuelta la línea exacta desde la misma fuente que muestra el panel. Si wellness no se puede leer, el panel se marca parcial en vez de mostrarse vacío como si fuera verdad.
- **El chat no dice «anotado» sin haber escrito**: la captura determinista acepta varias molestias en un mensaje («pie derecho 4/10 y tibial 3/10»), más zonas (sóleo, peroneo, aductor, piramidal, metatarso, tendón rotuliano, cintilla…) y más formas de decirlo («sigue a 3/10»); la guarda reconoce «anotado/registrada» como afirmación de escritura y, si tras las correcciones internas el modelo sigue afirmando sin respaldo verificado, la respuesta se sustituye por un aviso honesto de que no consta guardado. La fecha que manda es la que dice el atleta («hoy»/«ayer»), aunque el modelo pase otra.

## Novedades v7.80.1

- Body Battery a primera hora: un 0 en la serie intradía de Garmin es un placeholder antes de calcular el día, nunca un nivel real. Se descartan los 0, los valores imposibles y las muestras futuras; «ahora» es la última muestra válida (con su hora si es de hace más de 45 min) y, si no hay ninguna, la app muestra «— sin dato aún» y el chat dice lo mismo, nunca 0%. La misma cifra en anillo, chip y briefing. Además, la copia de Garmin servida mientras refresca en segundo plano se etiqueta como copia en actualización, no como lectura fresca.

## Novedades v7.80.0

- El entrenador del chat consulta antes de preguntar: regla expresa de no pedir RPE, sensaciones, diario, notas, nutrición ni molestias que ya consten en la app, con prefetch de las actividades recientes (RPE y diario incluidos) cuando el mensaje habla de una sesión.
- Bici estática/virtual sin distancia: el formulario post-entreno acepta la distancia manual en km, guardada como token estructurado en la línea `[diario]`; detalle, tarjeta, calendario y chat muestran esa distancia y la velocidad media (distancia/tiempo en movimiento) con la misma cifra.
- Editar notas de entrenos ya realizados desde el detalle: el formulario se reabre precargado (RPE, sensaciones, respuestas por deporte, distancia manual y nota) y guarda sobre la misma línea `[diario]`/`[review]` sin duplicar ni borrar notas ajenas.

## Novedades v7.79.0

- **Carga y riesgo con impacto por deporte**: el panel calcula además la carga de impacto, que pondera cada deporte por su impacto mecánico (running 1,0, caminar 0,6, fuerza 0,45, bici 0,3, natación 0,2, otros 0,5). La tarjeta Tensión muestra la tensión de impacto y la de Carga 7 días añade impacto, running y desglose por deporte; `get_injury_risk` dice lo mismo desde el mismo cálculo. El punto de riesgo por salto de tensión usa la tensión de impacto y solo suma si sube más del 30 % con nivel absoluto relevante (actual de 100 o más y anterior de 30 o más), así retomar carga sin impacto tras una semana casi parada ya no dispara ámbar por el porcentaje. En las tarjetas, alto/atención por salto lleva el mismo freno y, si el nivel es bajo, se explica que la subida viene de una semana casi parada.
- **Molestia a 0/10 no va a peor**: si el último registro de una zona es 0/10, su tendencia es «va a mejor» (o estable si siempre fue 0) aunque la media reciente supere a la anterior, y el punto por empeoramiento solo suma con último registro de 2/10 o más.

## Novedades v7.78.2

- **El entrenador ya no pregunta si hiciste una sesión hecha**: `get_events` cruza los eventos de hoy y del pasado con las actividades completadas usando el mismo emparejado que la tarjeta de adherencia de la app (`adherenceOutcomes`, única verdad de estado), y cada sesión sale con su estado: ✅ hecha/modificada con la fecha en que se hizo (también si se movió al día siguiente), ❌ no hecha, ⚠️ sin emparejar si hay una actividad cercana de otro tipo (duda, no un «no la hiciste»), o pendiente/planificada. Antes devolvía el evento planificado en bruto y, como el evento sigue en el calendario aunque esté hecho, el entrenador podía preguntar si se había hecho una bici que la app ya marcaba hecha y ofrecer moverla o borrarla. El contexto del chat inyecta además las sesiones vencidas recientes una a una con su estado, el briefing marca si la sesión de hoy ya está hecha y la propuesta de adaptación ya no propone recuperar una sesión hecha al día siguiente. Coste: 1 lectura de actividades (caché compartida de 120 s) solo cuando el rango de `get_events` toca hoy o el pasado; rangos solo futuros, cero. Si el cruce falla, la herramienta lo dice y el estado queda sin comprobar, nunca como no hecha.
- **Molestia contada en el chat = registrada en el panel**: si el atleta dice una molestia con zona e intensidad explícitas («tengo el tibial en 3/10»), el servidor la registra él mismo con `log_pain` antes de llamar al modelo y le inyecta el resultado; antes dependía solo de que el modelo obedeciera el prompt. Sin intensidad, con zona ambigua o en hipotético no se inventa nada: manda el prompt (preguntar). `log_pain` además lee de vuelta tras escribir y solo confirma ✅ si el registro se lee en el wellness del día, que es lo que muestra el panel; si no se verifica, lo dice. La guarda de respuestas retiene cualquier respuesta a un mensaje con molestia e intensidad que no conste registrada en el turno. Y tras una escritura del chat, la app refresca el panel en segundo plano, así el registro se ve al volver a Hoy/Gráficas sin recargar a mano (antes cada pestaña solo cargaba la primera vez). Coste: la lectura de vuelta de `log_pain` (1 GET solo al registrar una molestia).
- **El chat puede añadir y editar todo lo editable de la app** (38 herramientas): los 27 campos del perfil con `update_app_profile` (lectura de vuelta campo a campo), molestias con `log_pain` y ahora también editarlas/borrarlas con `update_pain_record`/`delete_pain_record` (misma mutación que el panel), diario post-entreno con `update_activity` (RPE, sensación y línea `[diario]` como el formulario), nutrición con `log_fueling`, calendario con `create_events`/`update_event`/`delete_event` (`update_event` ahora también cambia hora, tipo, categoría y distancia, como el editor de la app), wellness y umbrales con `update_wellness`/`update_sport_settings`, y notas del histórico de carrera con `update_race_prep_notes`. Todas las escrituras leen de vuelta y solo confirman ✅ si el cambio se lee guardado. El prompt ordena guardar en el mismo turno la información relevante que el atleta cuenta hablando, donde toca, sin esperar a que pida «guárdalo», con límites: nada de charla sin importancia, nada inventado, preguntar si falta un dato y decir en una frase qué se guardó y dónde. La guarda de respuestas retiene también una petición expresa de guardar sin escritura que la respalde. No toca el chat, por diseño: la configuración visual de tarjetas y el objetivo de deuda de sueño (viven en el dispositivo), los archivos de contexto del chat (se suben en la app) y el material de Intervals/Garmin (solo lectura; el material del atleta vive en el perfil).
- **Sin IDs internos en el chat**: el entrenador ya no enseña el ID del evento entre paréntesis; nombre y fecha bastan. La guarda de respuestas retiene respuestas con IDs internos salvo que el atleta los pida.

## Novedades v7.78.1

- **Sin luz de borde**: retirada la luz que recorría el borde de la tarjeta del semáforo en Hoy; no vuelve el pulso del anillo ni entra otra animación infinita. Los otros cuatro efectos de v7.78.0 se quedan.
- **HRV como en el reloj**: en la tarjeta «HRV · 7 días» de Hoy la cifra grande y el punto de la barra son la media de los últimos 7 días, y la franja verde con la que se compara es el rango de referencia de las últimas 4 semanas; el estado («Dentro», «X ms por debajo/encima») es de esa media contra esa franja, y el HRV de hoy sigue en el panel superior y bajo la barra («4 semanas · Hoy 87 ms»). Si la lectura del reloj trae su media semanal y su baseline, mandan esos valores, porque ya son la media de 7 días y el rango de 4 semanas del reloj; si no, la media se calcula de Intervals (mínimo 4 registros en 7 días) y la franja es el rango propio de 28 días previos (media ± desviación, mínimo 14 registros), etiquetado «Banda propia 4 semanas». La gráfica «HRV y sueño · 30 días» usa la misma franja (leyenda «Banda 4 semanas») y su nota compara la misma media de 7 días; el briefing del entrenador dice lo mismo. Sin peticiones extra.

## Novedades v7.78.0

- **Cinco efectos de movimiento, sin librerías**: todo CSS/JS ligero dentro del panel, con movimiento reducido respetado y sin peticiones extra. (1) Luz de borde en la tarjeta del semáforo: un punto recorre despacio el borde en verde, ámbar o rojo según el estado, se pausa fuera de pantalla y es la única animación infinita (el pulso del anillo se retira para no competir). (2) El marcador HRV entra deslizándose hasta su posición y las cifras cuentan hasta su valor (HRV, días de cuenta atrás, tiempos de predicción y anillo), solo al entrar o cuando el valor cambia, nunca en cada refresco silencioso; la cifra final es siempre la real. (3) Barra de cercanía bajo cada objetivo de la cuenta atrás, que se llena en los últimos 180 días y mide lo cerca que está la fecha, nunca el progreso de entrenamiento. (4) La pastilla de navegación se desliza a la pestaña tocada en vez de saltar, recolocándose sin animación al rotar o cambiar el ancho. (5) Cada gráfica de Gráficas entra y se dibuja cuando llega a pantalla haciendo scroll, una sola vez; el contenido se ve por defecto, así que si el observador falla la tarjeta se ve igual.

## Novedades v7.77.3

- **Hoy sin la palabra «banda»**: la tarjeta «HRV hoy» muestra solo el estado y los valores («Dentro · 78–90 ms», «5 ms por debajo · 78–90 ms»). La leyenda de la gráfica «HRV y sueño · 30 días» conserva «Banda» con su rango y el chat sigue llamándola banda; la cifra y el rango son los mismos en todas partes.
- **Tabla de intervalos sin solape**: el tiempo de cada intervalo se lee compacto en m:ss («16:30», descansos cortos en segundos) y la distancia en km con coma decimal (2 decimales bajo 10 km, 1 desde ahí), con anchos de columna rebalanceados y fuente/padding móviles ajustados. Antes «16 min 30 s» no cabía en su columna fija y se encimaba al ritmo («16 min 30s2:12/100m»). «Calentamiento»/«Enfriamiento» pueden partir en dos líneas sin guion. La auditoría de layout ahora mide geométricamente cada columna contra el contenido máximo que producen los formateadores reales a 360 y 390px, así una regresión de formato rompe los tests antes de publicar. Sin peticiones extra.

## Novedades v7.77.2

- **La banda HRV se llama «banda»**: fuera la etiqueta «Banda equilibrada Garmin» del panel de Hoy, de la leyenda de la gráfica «HRV y sueño · 30 días», de las ayudas y del chat. Ahora la gráfica pone «Banda» con su rango y Hoy «Banda 70–90 ms» junto al estado (dentro, o cuántos ms por debajo/encima); si la banda es el rango propio, sigue distinguiéndose como «Banda propia 30 días». Solo textos: el cálculo de la banda no cambia y no hay peticiones extra.

## Novedades v7.77.1

- **Arreglo urgente: la app salía en negro**: en la nota de la gráfica «HRV y sueño» faltaba un `+` al concatenar el texto de la banda, un error de sintaxis que impedía ejecutar todo el script del panel (el servidor estaba sano; solo se veía el fondo). Corregido.
- **Defensa de render**: cada tarjeta/gráfica del panel se pinta aislada (`safeCard`): si un dato llega nulo o con forma inesperada, esa tarjeta degrada a «Sin datos ahora mismo» y el resto se ve igual. La banda HRV se valida antes de pintarse (`validBand`): sin límites numéricos válidos, la tarjeta vuelve a la media de 30 días. Y la suite ahora parsea el script completo de `dashboard.html` (test de integración y auditoría de layout), así un error de sintaxis como el de v7.77.0 rompe los tests antes de publicar, no la app en el móvil. Sin peticiones extra.

## Novedades v7.77.0

- **Cadencia por deporte, igual en app y chat**: Intervals da la cadencia en rpm de una pierna/pedal, así que en carrera se duplica a pasos/min y en bici se muestra en rpm sin duplicar (antes la gráfica del detalle duplicaba también en bici y etiquetaba pasos/min, y el chat imprimía la cifra cruda: «spm» en intervalos, sin unidad en splits, post-entreno y durabilidad). Una sola conversión compartida (`fmtCadence` en el servidor y su equivalente en la app) para gráfica del detalle —con la media de la actividad, la misma que el chat—, intervalos y splits de `get_activity_data`, informe post-entreno, tercios de durabilidad y cadencia de eficiencia. Caminar/senderismo también va en pasos/min; el resto de deportes con cadencia, en ciclos/min sin duplicar. Sin peticiones extra.
- **Ritmo medio único**: el ritmo/velocidad media de una sesión es distancia entre tiempo en movimiento, la misma cifra en tarjeta, gráfica del detalle, tabla de intervalos, lista de entrenos y herramientas del chat. Antes la tarjeta usaba el `average_speed` de Intervals (en piscina puede excluir paradas dentro del bloque), la gráfica hacía la media aritmética de los puntos del stream y cada fila de la tabla traía su propio `average_speed`, así que en una natación podían salir 1:58 en la tarjeta y 2:00 en la gráfica. La línea de media de la gráfica y su cifra son ahora la canónica, y el ritmo de cada intervalo es su distancia entre su tiempo, con el tiempo de la fila en minutos y segundos para que cuadre a ojo. Igual en carrera (min/km), natación (min/100m) y bici (km/h); la FC media y máxima de la gráfica también son las de la tarjeta.
- **HRV estilo reloj, con banda**: la gráfica «HRV y sueño · 30 días» lleva de fondo la franja verde de la banda equilibrada, etiquetada con su rango, y la tarjeta «HRV hoy» de Hoy añade la barra de zona verde/naranja con marcador del valor de hoy y su estado (dentro, o cuántos ms por debajo/encima). La banda es una sola en app y chat (`hrvBand`): manda el baseline equilibrado de Garmin si la lectura lo trae; si no, el rango propio de los 30 días previos (media ± desviación) de Intervals, etiquetado como propio. Sin peticiones extra: sale de las lecturas de Garmin y wellness que ya se hacen.

## Novedades v7.76.0

- **Bici en km/h**: la velocidad de ciclismo se muestra en km/h en todas partes — tarjeta de la sesión, detalle (métrica «Velocidad media», gráfica «Velocidad» y columna «Velocidad» de la tabla de intervalos) y herramientas del chat (`get_activities`, intervalos y splits de `get_activity_data`, última actividad del briefing). Carrera sigue en min/km y natación en min/100m.
- **Resto final fuera de los intervalos**: el detalle y `get_activity_data` comparten la misma lista (`displayIntervals`): fuera los fragmentos ínfimos (<10 s y <25 m) en cualquier posición y el resto final entre parar el entreno y finalizarlo en el reloj — la cola tras el último intervalo real que suma ≤180 s parado o casi parado (cada uno ≤25 m y ≤1 m/s), sin tocar un enfriamiento etiquetado como tal. Si la sesión no trae distancia ni velocidad (rodillo sin sensor), la cola oculta se limita a ≤60 s porque no se puede distinguir pedalear suave de estar parado. Una serie corta real marcada a propósito lleva distancia y velocidad, así que se sigue viendo.
- **Bloques de natación sin partir**: en natación, los WORK seguidos sin descanso entre medias se fusionan en un solo bloque entre pausa y pausa (son cortes de la detección automática de Intervals.icu al cambiar el ritmo, no series marcadas; en piscina marcar vuelta crea un descanso). Las series separadas por una pausa real nunca se fusionan.
- **Tabla de intervalos legible en el móvil**: anchos fijos por columna sin scroll lateral (la FC ya no se corta), tipos en español (Trabajo/Descanso/Calentamiento/Enfriamiento) y descansos cortos en segundos en vez de «0 min».

## Novedades v7.75.0

- **HRV, sueño y FC en reposo a 30 días**: las tarjetas «HRV y sueño» y «FC en reposo» de Gráficas muestran los últimos 30 días de calendario (antes 7), con hueco honesto en el día sin registro y las medias de la nota recalculadas a 30 días y etiquetadas como tales. La tendencia sigue comparando los últimos 7 días con los 7 anteriores, con su periodo declarado. Sin peticiones extra a Intervals: sale de la misma descarga de wellness que ya hacía el panel, y la gráfica de carga y la deuda de sueño no cambian.

## Novedades v7.74.0

- **Sesión movida al día siguiente**: en la adherencia al plan, una sesión hecha al día siguiente cuenta como modificada con la nota «Movida al día siguiente», aunque no se mueva el evento en el calendario ni se avise. Solo vale un día de desplazamiento y la actividad tiene que quedar libre tras emparejar todo lo del mismo día: si al día siguiente había otra sesión del mismo deporte, manda la de ese día y la anterior queda saltada. La tarjeta de adherencia y `get_consistency_report` salen del mismo cálculo (`planAdherence`) y muestran la nota donde listan sesiones.

## Novedades v7.73.0

- **Registro de molestias compacto**: cada molestia muestra por defecto solo su último registro; el resto del histórico se despliega con «Ver histórico» y se recoge con «Ocultar», sin listar todos los días en el panel. Editar sigue disponible en cada registro, también en los desplegados, y el estado desplegado se conserva al refrescar la vista.

## Novedades v7.72.0

- **Lesiones fuera del perfil**: el perfil del atleta ya no tiene campo de lesiones/molestias (la sección pasa a «Protocolos y límites», con protocolos y límites como hasta ahora). La única fuente sobre lesiones es el registro editable de molestias (`[pain]`), cruzado por el entrenador con las notas y el diario de los entrenos y con el feedback del chat; el prompt le prohíbe buscarlas o escribirlas en el perfil y le manda registrar cualquier cambio con `log_pain`. Un perfil guardado que aún traiga el campo (o sus claves antiguas `historial_salud`/`molestias_habituales`) se ignora sin romper nada: no se muestra, no entra en el contexto del entrenador y no se vuelve a guardar en la siguiente escritura del perfil. La importación y `update_app_profile` descartan esas claves; si solo traen eso, devuelven un error que apunta al registro de molestias. El texto histórico que hubiera en el campo no se migra automáticamente al registro, porque convertirlo en registros exigiría inventar zona, fecha e intensidad: queda en el perfil guardado hasta la siguiente escritura del perfil y entonces desaparece, así que conviene copiar antes a mano lo que se quiera conservar como nota de un registro.

## Novedades v7.71.0

- **Una molestia, una fila**: las zonas se guardan y agrupan con nombre canónico, así «tibial», «tibial anterior», «tibial anterior izquierdo» y «espinilla» son la misma molestia con su histórico completo, no filas duplicadas en el panel. Alias genéricos equivalentes para aquiles, fascia plantar, pantorrilla, isquiotibiales, cuádriceps, glúteo y espalda baja; el lado se conserva en cada registro.
- **Registros de molestias editables en la app**: cada molestia muestra su histórico (fecha, intensidad, momento y nota) con botón «Editar» por registro. La hoja permite cambiar fecha, zona, intensidad, momento y nota, y borrar con confirmación. Todo se guarda en la misma línea `[pain]` del comentario wellness, conservando el resto de comentarios del día, y lo leen igual panel, briefing y entrenador.
- **El entrenador cruza registro, notas y chat**: `get_injury_risk` devuelve además las menciones de molestias en notas y diario (`[diario]`) de los entrenos recientes, sin peticiones extra, con fecha y fuente; manda la fuente más reciente si difieren. Ante un mensaje sobre molestias/lesiones el servidor inyecta esa consulta, y el prompt ordena registrar con `log_pain` cualquier cambio que el atleta cuente en el chat (con la intensidad que él dé, sin inventarla), para que quede una sola verdad editable en la app.

## Novedades v7.70.0

- **La gráfica de predicciones coincide con la tarjeta**: el punto del día actual en «Evolución de predicciones» es siempre la predicción unificada de la tarjeta de Hoy y del entrenador. Si la foto diaria `[pred]` de hoy se escribió con valores distintos (p. ej. antes de un cambio de modelo), se reescribe esa línea una sola vez conservando el resto de comentarios; si ya coincide no se escribe nada, y los días pasados quedan como histórico sin tocar. Sin señal no se pisa una foto buena con huecos.

## Novedades v7.69.0

- **El entrenador edita el perfil desde el chat**: nueva herramienta `update_app_profile` (35 herramientas) que actualiza campos concretos del perfil clasificado con la misma validación que la importación (claves conocidas, límites de longitud, fusión sin borrar el resto). Para editar una frase, el modelo lee el campo y manda su texto nuevo completo; el servidor guarda, relee y confirma campo a campo. El prompt le ordena hacerlo él cuando el atleta lo pida, sin mandarle a editar a mano en la pestaña Perfil, que sigue siendo editable directamente. La guarda anti-invenciones cubre también esta escritura.
- **Notas visibles en el detalle de cada entreno**: sección «Notas» con la descripción de la actividad (donde escribe el entrenador con `update_activity`) y el diario post-entreno (`[diario]`) separados y legibles. Sin notas, sin hueco vacío.

## Novedades v7.68.0

- **El entrenador responde solo a lo preguntado**: el prefetch del servidor solo inyecta el informe del día ante un saludo a secas o una petición expresa del día, y predicciones solo ante petición expresa de predicción/marca estimada; saludo con pregunta concreta o preguntas de entrenos/calendario ya no arrastran briefing ni tabla de predicciones. El prompt ordena no repetir secciones ya dichas ni usar el contexto inyectado como guion, y la guarda del servidor retira respuestas que añadan informe de hoy o predicciones no pedidos, pidiendo reescribir solo lo preguntado.
- **Predicciones estables el mismo día**: las entradas del modelo (mejores esfuerzos, CS/D', durabilidad, volumen y CTL) se cargan una vez por día y ventana en un snapshot en memoria compartido por tarjeta y herramienta; repetir la consulta da exactamente el mismo central y rango al segundo, sin peticiones nuevas. Solo se invalida al cambiar el día o ante cambios de actividad/configuración deportiva; una carga sin señales no se fija. La selección de candidatas y tiradas largas además desempata de forma determinista.

## Novedades v7.67.0

- **Una sola cifra en app y chat**: la tarjeta de predicciones de Hoy y `get_race_prediction` salen del mismo modelo (`racePredictionModel`) con las mismas entradas (mejores esfuerzos de 180 días, CS/D' con penalización de resistencia por distancia, durabilidad de tiradas y volumen reciente) y el mismo redondeo: central, rango, ritmo y confianza coinciden al segundo. Se eligió el modelo de la herramienta, más defendible que el antiguo de la tarjeta (combinación geométrica ponderada, penalización por volumen bajo en distancias largas y rango por confianza/dispersión en vez de porcentaje fijo). El coste cardíaco a un ritmo objetivo se sigue informando pero ya no mueve el central: un objetivo arbitrario no cambia la forma actual. `get_best_efforts` usa la misma ventana y cálculo que las marcas de la app y ya no extrapola un maratón por Riegel suelto.
- **Auditoría de consistencia completa**: semáforo (misma sesión principal, RPE de ayer y ventana de 30 días en app, briefing y adaptación), Body Battery ahora/al despertar, sueño (duración de intervals y puntuación de Garmin en ambos), HRV y baseline, FC en reposo de hoy exacto (nunca ayer disfrazado), CTL/ATL/TSB con un decimal y misma palabra de frescura, km de la semana, cuenta atrás inyectada en el contexto del chat con días ya calculados, mejores marcas, VO2máx (Garmin solo si es de 30 días y con fecha; si no, estimado desde la predicción 5K en tarjeta y herramienta), adherencia y zonas (`get_consistency_report` reutiliza `planAdherence` y la agregación de zonas de la gráfica), carga y riesgo (`get_injury_risk` reutiliza el panel de la app; lo subjetivo informa pero no puntúa), histórico de preparación compartido, volumen semanal y detalle de sesión (deriva GAP con las mismas guardas, zonas y nutrición registrada iguales en detalle e informe post-entreno). La deuda de sueño sigue usando el objetivo editable del dispositivo, que el entrenador no ve: el prompt le prohíbe inventarla.
- **Héroe de Hoy sin repetición**: con Garmin fresco desaparece la línea inferior que repetía sueño y puntuación ya presentes en las píldoras; solo queda la fuente/antigüedad cuando es copia de Garmin o estimación sin Garmin. Los motivos del semáforo quedan en su tarjeta.
- **Caché-primero en todas las pestañas**: al abrir se pinta al instante la última copia del dispositivo (Hoy, Gráficas, Entrenos, Calendario, Chat, Perfil, predicciones e histórico) con su hora discreta si es vieja o de otro día, y el refresco de siempre llega detrás sin vaciar tarjetas. Sin peticiones nuevas: solo cambia el orden de pintado.
- **Notificaciones push retiradas** a petición del atleta: fuera tarjeta de Perfil, endpoints `/api/push/*`, temporizador de comprobación, handlers push del service worker y dependencia `web-push`. La PWA instalable y su shell en caché se quedan.

## Novedades v7.66.0

- **Chat entrenador fiable**: reglas duras en el prompt (consultar la herramienta en el mismo turno antes de dar datos de hoy/recuperación/carga/entrenos/calendario; predicciones solo desde `get_race_prediction`; nunca afirmar una escritura sin resultado de la herramienta ni citar IDs no devueltos por una herramienta; corrección en una frase, sin bucle de disculpas).
- **Briefing y predicciones consultados por el servidor**: ante un saludo, una petición del día o de predicciones, el servidor llama `get_daily_briefing`/`get_race_prediction` antes que el modelo y le inyecta el resultado con su hora. Caché en memoria (briefing 5 min, predicciones 10 min, configurables con `CHAT_BRIEFING_CACHE_MS`/`CHAT_PREDICTION_CACHE_MS`): repetir dentro de la ventana no gasta peticiones nuevas a Intervals, y cualquier escritura del chat invalida la caché.
- **Guarda anti-invenciones**: si la respuesta afirma una escritura hecha sin herramienta de escritura correcta en ese turno, cita un ID que ninguna herramienta devolvió o presenta predicciones sin consultarlas, el servidor no la entrega: pide una corrección interna (máximo dos) para que el modelo consulte de verdad o retire la afirmación.
- **Verificación tras escribir en el calendario**: tras `create_events`/`update_event`/`delete_event` correctos, el servidor lee de vuelta con `get_events` (una lectura extra por escritura) y adjunta la verificación al resultado, para confirmar solo lo comprobado.

## Novedades v7.65.0

- **Mapa de ruta retirado** del detalle de sesión a petición del atleta, tras verlo en su móvil: fuera render, ayuda y código muerto del cliente, y el servidor ya no pide ni procesa el stream GPS `latlng`. Sin hueco vacío en el detalle.
- **Natación cumplida en Entrenos**: el emparejado planificado–realizado ya no exige que el nombre coincida. Se empareja por familia deportiva (Swim/OpenWaterSwim, Ride/VirtualRide, Run/TrailRun, fuerza) el mismo día, primero por nombre y luego por duración/distancia más parecida, asignando cada actividad a una sola sesión. «Natación suave» planificada la cubre «Natación en piscina» hecha; una fuerza nunca cubre una natación. Mismo criterio en servidor (adherencia y herramientas) y cliente (Entrenos y Calendario).
- **Anillo de Hoy honesto**: sin Body Battery ni puntuación de sueño de Garmin, el número es una puntuación propia del semáforo (100 menos penalizaciones) y ahora se etiqueta «Preparación» con «Estimada sin Garmin · cálculo propio» y su ayuda, no «Readiness». Si Garmin no responde y se sirve la copia en caché, el anillo dice «Body Battery copia» con la hora de la última lectura y la cabecera lo declara.

## Novedades v7.64.0

- **Adherencia al plan** en Gráficas: tarjeta configurable con ⚙ y ayuda «?» que muestra, por semana de las últimas 8, sesiones planificadas vencidas, cumplidas, modificadas y saltadas, porcentaje de adherencia y carga planificada frente a real, con detalle al tocar cada barra. Cumplida es la emparejada y parecida a lo planificado; modificada, la hecha con más de un 25 % de desvío en distancia o duración o sustituida por otra sesión ese día; saltada, la vencida sin actividad que la cubra. La sesión de hoy aún sin hacer, las futuras y los días de descanso no penalizan. Se calcula de las actividades y eventos que insights ya lee: cero peticiones extra a Intervals, y un resumen compacto entra en el contexto del chat solo desde esa copia ya calculada.
- **Mapa de ruta arreglado**: Intervals devuelve el stream `latlng` con las latitudes en `data` y las longitudes en `data2`, no como pares `[lat, lng]` estilo Strava. El servidor esperaba pares, así que ninguna sesión real tenía coordenadas y el mapa nunca aparecía. Ahora se cruzan `data` y `data2` (null donde no hay señal), el detalle cuenta solo puntos GPS válidos y la app dibuja el mapa solo si hay coordenadas, sin hueco vacío en sesiones sin GPS.

## Novedades v7.63.0

- **Auditoría completa y optimización**: cuenta atrás única en toda la app con el `Retry-After` real decreciendo cada segundo (cabecera y tarjetas ya no discrepan) y reintentos que respetan la espera completa; durante un enfriamiento largo no se sondea la persistencia cada pocos segundos. Histórico de carrera con caché de resultado de 1 h, consistencia sin streams cuando Intervals ya trae las zonas, mejores esfuerzos solo en candidatas y streams cacheados 7 días.
- **Escrituras seguras**: `create_events` y el evento de carrera no duplican al reintentar, `delete_event` es idempotente, los errores de herramientas llevan `isError`, ritmos y fechas imposibles se rechazan y las notas del histórico nunca se pisan si la lectura falló. El estado del chat se guarda con doble buffer y generación: un corte a mitad conserva la versión anterior y un estado ilegible no se sobrescribe.
- **Push y PWA**: tras un despliegue se carga una vez el estado push persistido para que los avisos no mueran, la comprobación periódica pasa a 30 minutos y el service worker cachea el shell de la app. Calendario con fecha local, `#chat` en frío sin error, guardados con aviso sin perder texto ni fotos.

## Novedades v7.62.0

- **Sin ráfaga al levantarse el límite**: al abrirse el enfriamiento, las lecturas encoladas caducan y se descartan; al expirar solo sale la sonda única iniciada por el atleta y después las peticiones nuevas, con ritmo limitado. En el cliente, los reintentos de cada tarjeta se escalonan para no volver todas en el mismo segundo.
- **Ritmo de salida conservador permanente**: concurrencia máxima 2 y arranques espaciados 250 ms (unas 4 peticiones/s, muy por debajo del límite oficial de 10/s por IP). Tras un 429 el arranque es suave: hueco inicial de 2 s que se reduce a la mitad con cada respuesta correcta hasta el ritmo normal. Si la sonda de recuperación recibe otro 429, la ventana se reabre más larga y sin reintentos en ráfaga.
- **Límites oficiales y cabeceras de cuota**: con API key, 5000 peticiones/día (reinicio a medianoche UTC) y 2500 por ventana móvil de 15 minutos. Cada respuesta trae `X-RateLimit-Limit` y `X-RateLimit-Remaining` (`<15m>,<diario>`); el servidor los lee y, si el restante baja del margen seguro (250 en 15 min, 500 diario), lo no esencial deja de pedir y se sirven copias con aviso y hora de reinicio, sondeando la ventana de 15 min como mucho una vez por minuto. El `Retry-After` del 429 se respeta exacto, sin suelo ni tope.
- **Presupuesto diario prudente**: contador en memoria (día UTC) con tope configurable de 4500; al 90 % las lecturas no esenciales se sirven de copia y el resto queda reservado a persistencia y escrituras. `/health` expone contador, presupuesto, restante conocido de 15 min y diario y hora de reinicio, sin pedir nada a Intervals.

## Novedades v7.61.0

- **El fondo ya no reabre el enfriamiento**: la comprobación push periódica pedía a Intervals cada 10 minutos (leía si había suscripciones y el gasto del chat, y la sonda esencial de persistencia la dejaba pasar), recibía 429 y reabría la ventana de enfriamiento sin parar. Ahora, sin suscripciones conocidas en memoria no pide nada; con suscripciones respeta el enfriamiento igual que todo; y ningún proceso de fondo (push, refrescos de insights) sondea durante el enfriamiento ni al expirar: solo una petición del atleta en la app hace la única sonda de recuperación.
- **Una sola ventana global**: lecturas simultáneas que reciben 429 cuentan como una, y un 429 durante el enfriamiento ni lo extiende ni crea ventanas paralelas. `/health` expone el estado del límite (`intervals.rate_limited`, `retry_after_ms`) sin pedir nada a Intervals.

## Novedades v7.60.0

- **Recuperación automática tras el límite de Intervals**: si Intervals limita (429) con el servidor en frío y sin copias que servir, la app ya no se queda en error. Muestra «Intervals está limitando · reintentando en X» en la cabecera y en cada tarjeta afectada, y reintenta sola al expirar el enfriamiento; al recuperar, todo se pinta sin pulsar nada. Los errores de la app llevan `rate_limited` y `retry_after_ms` para que el cliente sepa cuándo volver.
- **Perfil y chat esenciales**: durante el enfriamiento se permite una sola sonda de persistencia (perfil/chat) cada ventana corta, sin ráfagas; si Intervals ya responde, el enfriamiento se levanta entero. Un despliegue ya no deja sin perfil ni chat hasta que expire la ventana larga. En el dispositivo, el estado del chat solo se guarda como copia si cargó bien (antes un error podía guardarse como copia) y la última conversación queda en copia local.
- **Sin gráficas mudas**: evolución de predicciones, VO2máx, zonas, FC en reposo y calorías muestran datos, copia o estado de espera claro, nunca solo el título. El aviso de enfriamiento se ve en la cabecera aunque aún no haya hora de última lectura (antes quedaba oculto tras un despliegue).

## Novedades v7.59.0

- **Circuit breaker ante el límite de Intervals (429)**: la causa raíz de que la app no cargara era golpear el rate limit de Intervals (más de mil respuestas 429 en un día en producción) y perpetuarlo con reintentos por petición. Ahora un 429 nunca se reintenta: abre una ventana global de enfriamiento compartida por todas las lecturas y escrituras (con `Retry-After` si viene, si no backoff serio creciente), durante la que no sale ninguna petición a Intervals y se sirven las copias en caché con aviso «Intervals está limitando · datos de las HH:MM». Al expirar, una sola sonda prueba la recuperación.
- **Cola con prioridades y plazos reales**: la cola de lecturas a Intervals tiene límite de espera por prioridad (persistencia de perfil/chat/push primero, streams e histórico al final), plazo total por lectura y liberación garantizada del hueco aunque falle la respuesta. Ningún endpoint de la app queda colgado: plazo duro de servidor con error claro, y el calendario pinta su rejilla aunque los eventos fallen.
- **Optimización de peticiones**: caché breve de wellness/activities/events/settings con copia anterior en enfriamiento, deduplicación en vuelo, eventos del dashboard en una sola lectura, insights sin duplicar la lectura de actividades y streams solo de actividades candidatas a marca, Garmin cacheado con plazo corto, histórico y comprobación push en baja prioridad (push no lee nada en enfriamiento) y copia local en el dispositivo de dashboard, insights, calendario, perfil y chat. Abrir la app repetido apenas pide nada nuevo a Intervals.
- **Persistencia protegida**: si la lectura del perfil, el chat o las suscripciones push falla, ya no se cachea un estado vacío que un guardado posterior pudiera pisar sobre los datos reales.

## Novedades v7.58.0

- **Las predicciones ya no se quedan en «Calculando...»**: el cálculo de insights (mejores esfuerzos de 60 actividades) era pesado con la caché fría tras cada despliegue y el cliente no tenía timeout. Ahora los streams de mejores esfuerzos piden solo tiempo y distancia, en tandas más anchas; el servidor cachea el resultado de `/api/insights` y lo sirve al instante refrescando en segundo plano (en frío espera con límite y error claro); y la app guarda la última copia en el dispositivo, pone timeout a sus peticiones y, si algo falla, muestra error con botón de reintentar en predicciones, riesgo, deuda de sueño, marcas y perfil en vez de quedarse cargando.
- **Carga general más rápida en todas las pestañas**: la causa era que al abrir la app se lanzaban a la vez dashboard, calendario de tres años, perfil, insights e histórico, compitiendo por solo 3 peticiones simultáneas a Intervals y repitiendo las mismas lecturas. Ahora cada pestaña carga sus datos al abrirla, el calendario pide solo el año visible (y el adyacente en enero/diciembre), las lecturas idénticas en vuelo se deduplican en el servidor, el resumen de Garmin se cachea 5 minutos y chat/calendario/dashboard también tienen timeout con error y reintento en vez de quedarse cargando.

## Novedades v7.57.0

- **Fuera la gráfica «Sueño · 7 días» de Gráficas**: estaba repetida, porque las barras de horas de sueño ya se ven en «HRV y sueño · 7 días» (y la deuda de sueño sigue en su tarjeta). Se retiran también su ayuda, su entrada en la configuración de tarjetas y el dato de servidor que solo alimentaba esa gráfica; una configuración guardada que la mencione se poda sin romper el orden del resto.

## Novedades v7.56.0

- **Configuración de paneles en Perfil**: el engranaje ⚙ también aparece en Perfil, como en Hoy y Gráficas, para mostrar/ocultar y reordenar sus paneles (mejores marcas, notificaciones push y perfil del atleta) y cada sección del perfil por separado, con la preferencia guardada en el dispositivo. El panel del perfil siempre se ve, para que el lápiz de edición quede accesible aunque se oculten todas sus secciones; el editor sigue mostrando todas las secciones para poder rellenarlas.

## Novedades v7.55.0

- **Notificaciones push reales en el móvil (Web Push)**: botón en Perfil para activarlas o desactivarlas en cada dispositivo, con estado visible. Solo dos avisos: entrenamiento terminado con el formulario post-entreno pendiente (comprobación periódica en el servidor, una sola vez por actividad y sin avisar de madrugada) y gasto del chat al acercarse al tope mensual (80/95/100 %, una vez por umbral y mes). Al tocar el aviso se abre la app en Hoy (formulario) o en Chat (gasto).
- Para recibirlas hay que instalar la app en la pantalla de inicio (PWA) y aceptar el permiso de notificaciones; si el navegador no soporta push, la propia tarjeta lo dice. Las claves VAPID se generan en el servidor y, junto con las suscripciones y los avisos ya enviados, se guardan fuera del repo (comentario wellness de fecha fija, como el perfil); las suscripciones caducadas se limpian solas. Nueva dependencia `web-push`. Variables opcionales: `PUSH_VAPID_SUBJECT`, `PUSH_CHECK_INTERVAL_MS` (defecto 10 min, `off` desactiva la comprobación periódica) y `PUSH_QUIET_HOURS` (defecto `23-7`, `off` desactiva el silencio nocturno).

## Novedades v7.54.0

- **Panel del chat con el historial como protagonista**: fuente más pequeña y compacta en todo el desplegable, historial de chats visible al abrir y ocupando el espacio principal (sin pestañas), y memoria/archivos en una sección plegada y discreta abajo. Gasto, selector de modelo y nueva conversación siguen accesibles arriba sin dominar.
- **Modelo con versión**: el selector indica «Sonnet 5.5» y «Opus 5.5», y la barra del chat muestra el modelo en uso.

## Novedades v7.53.0

- **Histórico solo con carreras marcadas**: fuera la detección por nombre —una actividad con «Carrera» en el título ya no cuenta como carrera—. El desplegable del histórico de preparación muestra solo eventos en modo carrera (RACE_A/B/C) ya disputados, actividades con categoría de carrera real en Intervals (RACE*) y fechas con notas guardadas en el histórico, para no dejar notas huérfanas.

## Novedades v7.52.0

- **Histórico solo de carreras**: el desplegable del histórico de preparación muestra únicamente carreras —eventos en modo carrera (RACE_A/B/C) ya disputados con su actividad, y actividades clasificadas como carrera—, no cualquier tirada larga. Una carrera futura marcada no entra hasta que se corre.
- **Semanas numeradas en la gráfica del histórico**: el eje de km semanales va numerado de la semana 1 a la 18, sin fechas solapadas.
- **Hero de Hoy siempre íntegro**: el círculo de Body Battery ya no se descuadra a veces; el panel no hereda la animación de entrada ni se rompe en dos filas en móvil.
- **VO2máx en Perfil con fuente honesta**: si la Personal API de Garmin no devuelve el VO2máx, se usa el último valor de la serie que alimenta la gráfica (Garmin sincronizado en Intervals), etiquetado «Garmin vía Intervals» con su fecha, en vez de «Sin datos de Garmin» habiendo gráfica.

## Novedades v7.51.0

- **Notas del histórico que crecen con su contenido**: el campo de notas y lecciones del histórico de preparación se ajusta a la cantidad de texto al abrir y al teclear, igual que los campos del perfil, sin scroll interno.
- **Formulario post-entreno siempre visible tras entrenar**: sale de la configuración de Hoy (ya no se puede ocultar ni reordenar; una preferencia antigua que lo ocultara se ignora), aparece arriba del todo en la pantalla de inicio cuando hay un entrenamiento reciente sin revisar y desaparece al completarlo.
- **Mejores marcas en Perfil**: la tarjeta pasa de Gráficas al principio de la pestaña Perfil, manteniendo el enlace de cada marca a la carrera o entrenamiento donde se consiguió.

## Novedades v7.50.0

- **Engranaje ⚙ siempre visible en Hoy**: la causa del fallo intermitente era que al abrir la app nadie marcaba la pestaña activa ni mostraba el botón; solo aparecía tras tocar una pestaña. Ahora la vista inicial ya es Hoy en el HTML y el botón nace visible; sigue solo en Hoy y Gráficas.
- **Cuenta atrás compacta**: solo el nombre corto de cada carrera u objetivo y cuánto falta (días y semanas). Fuera la fase, el próximo hito y la parrafada del perfil.
- **Predicciones en Hoy**: la tarjeta de predicciones 5K/10K/media/maratón pasa de Perfil a la pestaña de inicio, configurable con el ⚙ de Hoy (mostrar/ocultar/reordenar).
- **Fuera la calculadora de nutrición de carrera** de la app (interfaz y endpoint): la nutrición la calcula el entrenador en el chat con `get_fueling_plan`, que se queda.
- **Histórico de preparación de carrera**: tarjeta nueva en Gráficas (ordenable/ocultable) que, para una carrera pasada elegida —por defecto el maratón más reciente—, resume las 18 semanas previas desde Intervals: gráfica de km por semana, volumen y carga totales, tiradas largas, sesiones de calidad y fuerza, semana pico, taper, progresión de forma (CTL) y resultado. Notas/lecciones editables por carrera, guardadas fuera del repo.
- **Nueva herramienta MCP `get_race_prep_history` (34 en total)**: el mismo histórico para Claude, y un resumen compacto entra automáticamente en el contexto del chat de la app, para que el entrenador lo tenga en cuenta al planificar el running, especialmente en preparación de maratón, comparando progresión, semana pico, tiradas largas y taper con la preparación actual.

## Novedades v7.49.0

- **Perfil deduplicado**: de 62 a 28 campos; cada dato vive en un solo sitio. Los campos repetitivos se fusionaron (objetivo principal, próxima carrera y prioridades dentro de «Objetivos y carreras»; geles, sal, cafeína e hidratación dentro de «Nutrición en carrera y tiradas»; disponibilidad, días y horarios dentro de «Disponibilidad y semana tipo»; historial y molestias dentro de «Lesiones…»; notas e instrucciones en un solo campo, etc.) y el contenido ya guardado migra automáticamente al campo que queda, sin perder texto ni duplicar líneas. La importación en bloque sigue aceptando las claves antiguas y las fusiona igual.
- **VO2máx y HRV basal directos de Garmin**: ya no se teclean en el perfil; se leen de la Personal API de Garmin y se muestran en Fisiología con fuente y fecha (también los recibe el chat y `get_app_profile`). Sin clave o sin respuesta se muestra el último valor conocido o «Sin datos de Garmin», nunca un valor inventado ni leído de Intervals.
- **Campos del perfil que crecen con su contenido**: en la edición, cada textarea ajusta su altura al texto al abrir y al teclear, sin scroll interno ni huecos enormes.
- **Engranaje visible en Hoy**: corregida una regla CSS antigua que lo ocultaba fuera de Gráficas y pisaba a la configuración de tarjetas de inicio.
- **Cuenta atrás con fechas en español**: detecta fechas escritas en el perfil como «20 mar 2027» o «5 de diciembre de 2027», además de ISO y eventos de calendario.

## Novedades v7.48.0

- **Configuración de tarjetas en Hoy**: el ⚙ de la cabecera también aparece en la pestaña de inicio para mostrar/ocultar y reordenar las tarjetas de abajo (cuenta atrás de objetivos, tarjetas de métricas —cada una por separado— y formulario post-entreno), con la preferencia guardada en el dispositivo como en Gráficas. El panel superior de Body Battery/semáforo siempre se ve. El ⚙ sigue apareciendo solo donde configura algo: Hoy y Gráficas.
- **Perfil del atleta por secciones, todo como inputs de la app**: datos básicos, fisiología y umbrales, objetivos y carreras, disponibilidad y semana tipo, lesiones y protocolos, nutrición e hidratación, sueño y recuperación, material, y preferencias y entrenador. Vista limpia de solo lectura por secciones, campos vacíos como «Sin rellenar» y lápiz abajo para editarlo todo en todo momento. Ya no se lee ningún dato del atleta desde Intervals para el perfil (fuera los valores de referencia «(Intervals)»): lo que no esté en el perfil está vacío. Las actividades, el wellness y las gráficas siguen viniendo de Intervals/Garmin como hasta ahora. Las claves antiguas se conservan en su sección, sin perder datos guardados.
- **Importación en bloque del perfil**: `POST /api/profile/import` (token de la app) acepta el perfil completo o parcial clasificado por las claves de las secciones, lo valida (claves desconocidas o valores no textuales se rechazan con error claro) y fusiona solo los campos que trae, para volcar de una vez la información del atleta sin teclear campo a campo. `GET /api/profile` devuelve además el esquema de secciones y campos. El chat sigue leyendo el perfil completo y clasificado en cada mensaje como fuente de verdad, y `get_app_profile` lo devuelve igual a Claude.

## Novedades v7.47.0

- **Molestias a todo el ancho** en el panel de carga y riesgo: cada zona ocupa una fila completa y su nombre ya no se trunca; si hay varias zonas, se apilan a todo ancho.
- **Registrar molestias desde la app**: botón «＋ Registrar molestia» en la sección Molestias, con hoja para elegir zona (lista genérica o texto libre acotado), intensidad 0-10 con selector visual, momento y nota opcional. Se guarda con la misma persistencia `[pain]` en el comentario de wellness que usa `log_pain` (endpoint `POST /api/pain` protegido con el token de la app, con validación y sin duplicar registros exactos), así que lo leen el panel, `get_injury_risk` y el informe diario. Al guardar, el panel se actualiza.

## Novedades v7.46.0

- **Botón «Nuevo evento» más pequeño** y con aire alrededor en Calendario y Entrenos, sin casi tocar la fila de navegación del mes.
- **Carga y riesgo sin frescura**: quedan monotonía, tensión, carga de 7 días y días sin descanso, más molestias. La frescura sigue en Hoy como palabra visual y en la tarjeta Forma · Fatiga · Frescura con su dato TSB numérico.
- **Indicador de última actualización** bajo el título del panel: cuándo leyó el servidor por última vez datos de Garmin («Garmin actualizado hace X min · hora»). Si Garmin no responde se dice y se muestra la última lectura buena y la de Intervals; sin clave de Garmin se muestra la de Intervals etiquetada como tal. La hora es la de la lectura en el servidor de los datos que se están viendo, no la de sincronización del reloj.

## Novedades v7.45.0

- **Carga y riesgo que se entiende sin abrir la ayuda**: cada métrica (monotonía, tensión, carga de 7 días, días sin descanso, tirada larga, frescura y molestias) lleva estado con color —Bien, Atención o Alto— y una frase corta de qué significa ese valor; tensión y carga se interpretan frente a la semana anterior. La ayuda «?» recoge los rangos de referencia de cada métrica y de los puntos de factores.
- **Fuera la gráfica de eficiencia aeróbica histórica y el comparador de entrenos**, a petición del usuario; la deriva cardiaca sigue en el detalle de cada tirada larga. La configuración guardada de gráficas poda la tarjeta retirada sin romper orden ni visibilidad.
- **Engranaje solo donde configura**: el ⚙ solo aparece en Gráficas (doble defensa en código y CSS por pestaña activa).
- **Botón «Nuevo evento» más pequeño** en Calendario y Entrenos, manteniendo un target táctil razonable.
- **Frescura visual en Hoy**: en vez del valor TSB suelto, estado con palabra y color (Muy fresco, Fresco, Neutro, Cargado o Muy cargado según rangos de TSB); el número queda en el detalle de la ayuda y en la tarjeta de riesgo.

## Novedades v7.44.0

- **Panel de carga y riesgo** en Gráficas (ordenable/ocultable en ⚙): semáforo con motivos en lenguaje claro reutilizando la lectura de `get_injury_risk` — monotonía y tensión de Foster, salto de tirada larga, días sin descanso, frescura y molestias registradas — sin diagnosticar.
- **Calculadora de nutrición de carrera** en Perfil: distancia, ritmo objetivo, temperatura, peso opcional, gramos por gel y sodio por pastilla → hidratos g/h y total, número de geles, líquidos, sodio y pastillas de sal, con la misma recomendación genérica de `get_fueling_plan` y ajuste por tolerancia registrada.
- **Cuenta atrás de objetivos** compacta en Hoy: objetivos con fecha del perfil del atleta y carreras del calendario, con días/semanas que faltan, fase genérica de macrociclo y próximo hito. Sin objetivos con fecha, estado vacío que invita a rellenar el perfil; nada personal en el código.
- **Comparador de entrenos** en Entrenos: dos sesiones recientes lado a lado (distancia, tiempo, ritmo, FC, cadencia, carga, desnivel, deriva en tiradas largas y % Z1–Z2) con la diferencia de B frente a A.
- **Deuda de sueño** en Gráficas (ordenable/ocultable): deuda acumulada de 7 días frente a un objetivo editable guardado en el dispositivo, media, noches registradas y hora recomendada de acostarse según la hora de despertar.
- **Eficiencia aeróbica histórica** en Gráficas (ordenable/ocultable): deriva cardiaca de las tiradas largas recientes donde el cálculo es fiable, con tendencia declarada; si hay pocas, se dice.
- **Modo carrera** en el editor de eventos de running: al activarlo, el evento se guarda como carrera en Intervals (`RACE_A`, como `get_race_day_plan`) y la descripción lleva, tras los bloques estructurados, la estrategia con parciales por tramo (salida controlada y ajuste por calor), puntos de gel según la calculadora y checklist del día D, con marcador `[race]` parseable. Sigue editable en bloques con ida y vuelta estable y sin duplicar la estrategia al reeditar; al desactivarlo vuelve a entrenamiento normal.
- Las tarjetas nuevas entran en el sistema de orden/visibilidad de ⚙, llevan ayuda «?» donde aporta y la auditoría de layout las cubre. Las 33 herramientas MCP no cambian.

## Novedades v7.43.0

- La gráfica de altitud del detalle resume el desnivel total del entrenamiento («Desnivel +120 m / −118 m») en vez de la altitud máxima y mínima. El servidor lo toma del campo de intervals si existe y, si no, lo calcula del stream de altitud completo con un umbral de 2 m que filtra el ruido; la ayuda «?» de la gráfica explica qué significa cada valor.

## Novedades v7.42.0

- Tarjeta de tirada larga más bonita y alineada: la deriva cardiaca se muestra como valor grande con el % pegado y la etiqueta debajo, la interpretación como píldora de color según rango (verde <5 %, ámbar 5–8 %, roja >8 %), las dos mitades en una línea legible y la nutrición en píldoras (geles, hidratos, pastillas de sal, líquidos, sodio y molestias GI), con la nota debajo si consta.
- Anillo Body Battery de Hoy sin solape: la etiqueta «BODY BATTERY AHORA» va acotada al diámetro útil interior del anillo (fuente y espaciado menores, ancho máximo según la cuerda a esa altura), así que ya no se sale ni pisa el arco en móvil.
- Auditoría de layout ampliada con ambos casos: falla si la etiqueta del anillo supera la cuerda útil calculada o si la tarjeta de tirada larga vuelve al formato desalineado.

## Novedades v7.41.0

- El engranaje ⚙ de configuración de Gráficas sube a la cabecera, alineado con el título, y solo se ve en esa pestaña: se recupera la fila que ocupaba sobre la primera gráfica.
- Detalle de tirada larga de running (≥90 min o ≥15 km) con tarjeta propia: deriva cardiaca calculada de los streams (eficiencia ritmo/FC de la primera mitad frente a la segunda, con ritmo ajustado por pendiente) en porcentaje, con interpretación breve y botón «?» que explica qué es y qué supone alta o baja. Si no se puede calcular con fiabilidad (sin FC, cinta o pausas largas) se dice en vez de inventar un número.
- En esa misma tarjeta, la nutrición registrada de la sesión: número de geles y gramos de HC por gel y en total, pastillas de sal y, si constan, líquidos, sodio y molestias GI, leídos del registro `[fuel]` del día (el de esa actividad si consta; si no, el del día sin actividad asociada, p. ej. de `log_fueling`). Sin registro se muestra «Sin registrar», con acceso al formulario post-entreno cuando está pendiente.

## Novedades v7.40.0

- El botón «?» de cada gráfica ya no se solapa con los valores de la derecha (ritmo, FC, cadencia…): la cabecera de cada gráfica reserva hueco real para el botón y nada puede quedar debajo.
- Auditoría automática de solapes: `npm test` incluye `test/layout-audit.js`, que falla si desaparece alguna defensa anti-solape (hueco del «?», títulos truncados, detalle superpuesto) e incluye una simulación geométrica a 390px. Para el layout real con datos, la app expone `auditOverlaps()` en la consola del navegador: detecta el «?» sobre texto, texto que desborda su caja y desbordamiento horizontal de la página.
- La gráfica de evolución de predicciones ya no lleva el titular «Última predicción 10K»; quedan las tendencias por distancia y la leyenda.
- Sin información repetida en Entrenos y Calendario: si una sesión planificada ya está hecha, se muestra una sola tarjeta con «✓ Hecho · carga · RPE» en vez de la línea de la actividad más la tarjeta del plan con el mismo título; en el calendario la fecha va solo en la cabecera del día, no repetida en cada tarjeta. Los títulos largos se truncan a dos líneas con elipsis (nombre completo al abrir el detalle o el editor).
- El detalle de una actividad se abre como vista propia a pantalla completa con botón «← Volver», desde Entrenos, Calendario o mejores marcas; al volver regresas a la misma pestaña y posición, en vez de aparecer incrustado al final de la lista.

## Novedades v7.39.0

- Botón «?» de ayuda de cada gráfica más pequeño y discreto, con el área táctil ampliada para seguir tocándolo sin dificultad.
- Configuración ⚙ de Gráficas con orden: además de mostrar u ocultar cada gráfica, flechas para subirla o bajarla. Visibilidad y orden se guardan en el dispositivo.
- Mejores marcas con la carrera o entrenamiento donde se consiguió cada una (nombre y fecha); al tocar una marca se abre el detalle de esa actividad.
- El peso ya no aparece como tarjeta en el panel principal (Hoy); sigue en el perfil del atleta.
- Perfil rediseñado: vista limpia de solo lectura con todos los datos del atleta (lo vacío se muestra como «Sin rellenar», sin cajas de formulario) y botón lápiz «Editar» abajo del todo que abre el formulario completo. Todos los datos son editables y se guardan fuera del repo, como hasta ahora.
- El perfil de la app es la fuente de verdad de los datos del atleta: el chat lo incluye automáticamente en su contexto en cada conversación y, si un archivo de instrucciones o memoria dice otra cosa sobre peso, umbrales, objetivos, lesiones, protocolos o disponibilidad, manda el perfil. `get_app_profile` devuelve el perfil completo con etiquetas y los campos vacíos marcados, para Claude vía MCP. Si el perfil está vacío, el entrenador lo sabe y sugiere rellenarlo sin inventar datos.

## Novedades v7.38.0

- Espacio optimizado en toda la app: paneles, píldoras, márgenes, huecos y fuentes más compactos para que quepa más contenido por pantalla en el móvil, sin reducir los botones ni la navegación por debajo de un tamaño cómodo al tacto.
- Cada gráfica lleva un botón «?» arriba a la derecha que abre una explicación breve: qué representa, qué es la métrica (HRV, CTL/ATL/TSB, sueño, FC en reposo, volumen, zonas de FC, calorías, VO2máx, predicciones, ritmo, FC, cadencia y altitud), qué supone tenerla alta o baja y qué conviene mirar. También en el anillo de Body Battery y en las tarjetas clave de Hoy.

## Novedades v7.37.0

- Creador/editor de eventos en el Calendario (y desde el plan de la semana en Entrenos): botón «Nuevo evento» y tocar cualquier evento planificado para editarlo, incluidos los creados por el entrenador en el chat.
- Pesas, bici y natación con formulario básico (nombre, fecha, hora, duración, distancia opcional en bici/natación y notas). Running con constructor por bloques: calentamiento, carrera, series con repeticiones y descansos, descansos sueltos y enfriamiento; cada bloque con duración o distancia y objetivo por ritmo, zona de FC, FC en ppm, porcentaje o libre, con vista previa y totales estimados.
- Al guardar se genera la descripción en el formato estructurado de intervals.icu (el mismo de los eventos del entrenador) y se escribe en intervals al momento vía API, para que lo parsee como entrenamiento estructurado. La edición parsea esa descripción de vuelta a bloques (repeticiones, ritmos y descansos editables); si un evento trae un formato que no se puede convertir con seguridad, se edita el texto tal cual con aviso, sin romper su estructura. También se puede borrar un evento con confirmación.
- Que el entrenamiento llegue a Garmin depende de la sincronización de entrenamientos planificados que tengas activada en intervals; la app lo dice así y no promete más.

## Novedades v7.36.0

- Tendencias de las gráficas con periodo explícito («media de los últimos 7 días vs 7 anteriores», etc.) y unidad interpretable: forma, fatiga y frescura en puntos (el porcentaje en series que cruzan cero o valen poco engaña), sueño en minutos, FC en reposo en ppm, predicciones en tiempo y VO2máx en valor absoluto; el porcentaje se mantiene en HRV, volumen y calorías.
- Zonas de FC por semana: segmentos de colores pegados dentro de cada barra, sin huecos entre ellos (se mantiene el detalle pulsable por semana).

## Novedades v7.35.0

- Chat: gasto del mes, selector de modelo, nueva conversación, archivos de memoria e historial pasan a un panel lateral que se abre desde arriba a la izquierda (botón ☰), deslizando desde el lado con fondo oscurecido para cerrar tocando fuera. La conversación gana ese espacio y además va con fuente y márgenes más compactos, así que el chat se ve más grande.
- Gráficas compuestas: cada tendencia lleva el nombre y el color de su serie (HRV y sueño; forma, fatiga y frescura; predicciones por distancia), para que se sepa a cuál se refiere cada flecha.
- Detalle de entrenamiento: resúmenes de gráfica sin extremos que no aportan (sin FC mínima ni ritmo más lento; cadencia media/máxima, altitud máxima/mínima), unidad una sola vez junto al valor y ejes con margen suficiente para que las etiquetas no se corten ni se solapen.
- Zonas de FC por semana: ejes indicados (horas por semana y semana) y cada barra pulsable para ver el porcentaje y el tiempo de cada zona en esa semana.

## Novedades v7.34.0

- Pestaña Chat rediseñada como mensajería moderna: conversación grande a casi toda la pantalla, burbujas diferenciadas con hora, caja de escritura fija abajo con botón de enviar, indicador de escritura y sugerencias para empezar.
- Adjuntar fotos al entrenador (botón de clip, hasta 4 por mensaje): vista previa antes de enviar y opción de quitarlas; se redimensionan en el dispositivo (máx. 1568 px) y viajan como bloque de imagen a la API de Anthropic. En el historial se guarda solo una miniatura ligera, nunca el original; la foto anterior más reciente se reenvía en miniatura para seguir hablando de ella y las demás quedan como marcador, para acotar el coste. El gasto de las fotos cuenta en el contador del mes y en el saldo estimado como cualquier uso.
- Subpestaña «Memoria e historial» dentro del Chat: archivos de memoria subidos (nombre, tamaño y fecha; subir, ver/editar y borrar) e historial de conversaciones (título, fecha, mensajes y vista previa; abrir para seguir, nueva y borrar), sin perder la conversación actual.
- Almacén del chat ampliado (96 días de comentarios wellness de fechas fijas) para dar cabida a las miniaturas, con presupuesto que conserva las más recientes.

## Novedades v7.33.0

- Chat de entrenador completo en la app (pestaña Chat): modelo Claude configurable (Sonnet 5.5 por defecto, Opus 5.5 seleccionable), las mismas 38 herramientas del MCP reutilizando su lógica interna, búsqueda web de Anthropic, archivos de contexto subibles/editables (instrucciones y memoria del atleta), historial de conversaciones, resumen vivo de estado y ventana reciente de mensajes (nunca se reenvía todo el historial), caché de prompts, contador de gasto del mes visible y saldo estimado ajustable desde el panel (pausa solo si el saldo estimado llega a 0).
- El estado del chat (contexto, conversaciones, resumen y gasto) se guarda fuera del repo, comprimido y troceado en comentarios wellness de fechas fijas, igual que el perfil de la app. Sin `ANTHROPIC_API_KEY` la pestaña muestra cómo activarlo sin romper nada.

## Novedades v7.32.0

- Panel: predicciones movidas a la pestaña Perfil; sección de molestias retirada de la vista (los datos y herramientas de dolor no cambian); auditoría de alineación/centrado en todas las pestañas.
- Diseño: tipografía Mona Sans (con fallback del sistema), fondo con degradados sutiles tipo Pattern Craft e iconos de navegación con transición elástica tipo Morphicons, todo con CSS ligero y respeto a `prefers-reduced-motion`.
- Formulario post-entreno personalizado por deporte (fuerza, running, natación y bici). En tiradas largas de running (≥90 min o ≥15 km) pide geles (número y gramos de carbohidratos por gel, con total calculado), pastillas de sal y cómo fue la nutrición en carrera; se guarda en la línea estructurada `[fuel]` que leen las herramientas de nutrición.
- Natación: el ritmo se muestra siempre en min/100m (tarjetas, detalle, intervalos y gráfica), nunca en min/km.

## Novedades v7.31.0

- Body Battery al despertar real: se calcula cruzando la hora de fin del sueño de Garmin con su serie intradía de Body Battery (primera muestra tras despertar). El semáforo y el panel distinguen «al despertar» de «ahora»; si Garmin no da una hora de despertar fiable, no se inventa el valor.
- Corregido el formato de duraciones de sueño (7h 59min ya no se muestra como 7h 60min).
- Panel: cabecera limpia, textos breves con mayúscula inicial, métricas de actividad diseñadas (icono, etiqueta y valor con color por tipo), molestias visuales con indicador de intensidad y gráficas con resumen (actual, media y tendencia).

## Novedades v7.30.0

- Rediseño visual profesional de la app: sistema de diseño oscuro coherente (espaciado 4/8 px, tarjetas, botones y navegación inferior tipo app nativa con iconos), micro-interacciones y respeto a `prefers-reduced-motion`.
- Detalle de entrenamiento simplificado: cabecera, métricas clave y gráficas; sin listado exhaustivo de campos. En sesiones de fuerza solo se muestra la gráfica de frecuencia cardiaca, y ninguna gráfica vacía se renderiza.
- Entrenos planificados de la semana y del calendario con descripción detallada por bloques (calentamiento, parte principal, vuelta a la calma) leída de la descripción del evento.

## Novedades v7.29.0
- App web mucho más vistosa: anillo animado de readiness con Body
  Battery/HRV/sueño (Garmin si hay clave), fondo según el semáforo del
  día, tarjetas en cascada, gráficas y barras que se animan al
  dibujarse, ruta del mapa que se traza sola y números que cuentan.
  Respeta prefers-reduced-motion.
- Arreglado el solape del menú inferior en móvil: el margen inferior
  del contenido ya no queda pisado por otra regla CSS.
- /api/dashboard incluye un resumen Garmin opcional y el semáforo del
  panel suma las mismas señales Garmin que el informe matutino.

## Novedades v7.28.0
- El semáforo de readiness suma señales Garmin si hay clave: Body
  Battery al despertar, estrés medio de ayer, puntuación de sueño y
  estado HRV de Garmin.

## Novedades v7.27.0
- La app web se puede apagar sin tocar las herramientas MCP con la
  variable de entorno APP_ENABLED=false (/app y /api/* devuelven 404).

## Novedades v7.25.0
- El informe matutino (get_daily_briefing) incluye automáticamente la
  sección Garmin si hay clave: sueño con fases y puntuación, siesta de
  ayer, Body Battery, estrés y estado HRV de Garmin.

## Novedades v7.24.0
- get_garmin_health devuelve un resumen compacto solo con lo que no llega
  a intervals (siestas, fases y puntuación de sueño, necesidad de sueño,
  Body Battery, estrés, pasos, minutos de intensidad y estado HRV de
  Garmin), sin volcar el JSON crudo.

## Novedades v7.23.0
- Nueva herramienta get_garmin_health: sueño con fases y puntuación
  (siestas incluidas si Garmin las reporta), Body Battery, estrés, SpO2
  y HRV vía la Personal API oficial de Garmin. Requiere GARMIN_API_KEY
  en el entorno del servidor; sin clave explica cómo activarla.
- Retirada get_gear_alerts (sin uso).

## Novedades v7.22.0
- Retirado el chat de la app (decisión de separar app y entrenador).
- Sueño con horas y minutos en las barras, engranaje de configuración
  visible y más margen inferior en Perfil y Gráficas.

## Novedades v7.21.0
- Chat completo con herramientas (actividades, wellness, calendario,
  crear/mover/borrar entrenos, registrar molestias, perfil) e
  instrucciones del entrenador guardadas en el perfil de la app, con
  prompt caching. Requiere ANTHROPIC_API_KEY.
- Configuración discreta (⚙ en esquina), gráficas semanales a 8 semanas,
  fuera kilometraje 7 días y totales por mes, sueño en barras.
- Carga instantánea con los últimos datos guardados y refresco deslizando
  hacia abajo.

## Novedades v7.20.0
- HRV/sueño/FC en reposo de 7 días; calorías en barras; fuera peso, HRV
  180 días, eficiencia y cadencia; totales por mes como tarjetas.
- Configuración para mostrar/ocultar gráficas (guardada en el dispositivo).
- Perfil en solo lectura con botón Editar; zonas de FC compactas y
  editables, guardadas en el perfil.

## Novedades v7.19.0
- Gráficas de eficiencia aeróbica (velocidad/FC) y cadencia media por
  carrera, y totales del año en curso.

## Novedades v7.18.0
- Pestaña Chat con Claude dentro de la app (POST /api/chat): contexto con
  perfil, últimos entrenos y wellness; requiere ANTHROPIC_API_KEY en el
  servidor (modelo configurable con ANTHROPIC_MODEL), solo lectura.
- App instalable (PWA): manifest, icono y service worker; botón de
  notificaciones en Perfil.
- Diseño renovado (tarjetas con degradado y sombra, título con degradado)
  y gráficas de sueño, peso y HRV de 180 días.

## Novedades v7.17.0
- Gráficas de entrenamiento estilo Garmin: área rellena, línea de media y
  cabecera con media/máximo por métrica.

## Novedades v7.16.0
- Gráficas estilo intervals: zonas de FC apiladas por semana, kilometraje
  total 7 días, FC en reposo, calorías por semana y totales por mes.
- Fuera la tarjeta de consistencia/riesgo; mejores marcas al final.
- Detalle de entrenamiento con 4 gráficas separadas: ritmo, FC, cadencia
  y altitud.

## Novedades v7.15.1
- El VO2máx sale de Garmin (wellness de intervals) cuando existe, con su
  historial real de 180 días; la estimación solo se usa como respaldo.

## Novedades v7.15.0
- Corregido de verdad el solape inferior con el menú flotante y el scroll
  vertical sobre las gráficas (touch-action pan-y).
- Entrenos muestra solo la última semana.
- Mejores marcas incluye maratón.
- Gráficas de evolución de predicciones (5K/10K/media/maratón) y de VO2máx
  estimado, con snapshot diario guardado automáticamente.

## Novedades v7.14.0
- Tiempo en zonas de FC dentro del detalle de cada entrenamiento (barras
  con minutos y porcentaje, calculadas desde los streams).
- Zonas de FC y zonas de ritmo (desde la CS) en la pestaña Perfil.
- Corregido el solape del menú flotante con el final de cada pestaña.

## Novedades v7.13.0
- Predicciones de 5K, 10K, media maratón y maratón en la pestaña Hoy
  (forma actual, con rango y ritmo) desde mejores esfuerzos + CS.
- Nuevas tarjetas en Gráficas: mejores marcas recientes, tiempo en zonas
  de FC y consistencia/riesgo de 8 semanas. Endpoint `/api/insights`.
- Ajuste de pantalla: nada desborda horizontalmente en móvil.

## Novedades v7.12.1
- Móvil: entrenamientos y plan de la semana como tarjetas (sin tablas que
  desborden) y calendario mensual compacto con km por día.

## Novedades v7.12.0
- Menú de pestañas siempre visible (fijo).
- Calendario tipo Google Calendar con vistas Mes / Semana / Día, navegación
  anterior/siguiente/hoy, actividades y planificado por día, y detalle al
  pulsar (sustituye al mapa de calor).
- Perfil del atleta editable en la app (objetivos, próxima carrera, peso,
  umbrales, lesiones, protocolos, disponibilidad y notas), persistido sin
  base de datos propia ni datos en el repo, y legible por Claude con la
  nueva herramienta MCP `get_app_profile` (33 herramientas en total).

## Novedades v7.11.0
- Panel en formato app con pestañas (Hoy, Gráficas, Entrenos, Calendario,
  Perfil): navegación inferior fija en móvil y superior en pantalla grande,
  cada vista a ancho completo sin necesidad de zoom; las gráficas se
  redibujan al cambiar de pestaña.

## Novedades v7.10.0
- Formulario rápido post-entreno en el panel: al abrirlo tras completar una
  actividad (últimos 3 días, sin revisar) pregunta RPE, sensaciones, cómo
  fueron las series/bloque, molestias (zona e intensidad), nutrición en
  sesiones de 1 h o más (carbohidratos, líquidos, molestias GI) y nota libre.
  Guarda RPE/sensación en la actividad y líneas [review]/[pain]/[fuel] en el
  wellness del día, las mismas que leen las herramientas del MCP.

## Novedades v7.9.2
- Ajustes móviles del panel: tarjetas en dos columnas, tablas con scroll
  horizontal propio (sin desbordar la página), gráficas y tipografía
  adaptadas a pantallas pequeñas.

## Novedades v7.9.1
- Rediseño del panel: gráficas con ejes etiquetados y unidades, rejilla,
  leyendas, tooltip al pasar el dedo/ratón y zoom arrastrando (doble toque
  restablece); barras semanales con valores; detalle de actividad con campos
  humanizados en español, con unidades, agrupados y sin nulos (el resto
  técnico queda plegado).

## Novedades v7.9.0
- Panel con detalle máximo: cada entrenamiento pulsable abre su detalle con
  gráficas de ritmo/FC/cadencia/altitud desde los streams, tabla de
  intervalos/vueltas y TODOS los campos que devuelve intervals (origen
  Garmin/Strava sincronizado). Calendario anual completo tipo mapa de calor
  con actividades y planificado, navegable por años y pulsable por día.
  Nuevos endpoints protegidos `/api/activity/:id` y `/api/calendar?year=`.

## Novedades v7.8.0
- Panel web privado de solo lectura en `/app`: semáforo del día, HRV/sueño,
  CTL/ATL/TSB, volumen semanal, plan de la semana, entrenamientos recientes,
  molestias y perfil, con gráficas. Datos vía `/api/dashboard`, protegido con
  el mismo token que el MCP (se introduce en la página y se guarda solo en el
  dispositivo). El MCP y sus herramientas no cambian.

## Novedades v7.7.0

- `analyze_threshold_test` ya no sugiere LTHR desde esfuerzos de más de 30 min (la FC media de una media maratón subestima el umbral); solo desde esfuerzos máximos de 20-30 min.
- `get_consistency_report`: la zona gris se calcula también excluyendo carreras y el aviso usa ese valor.

## Novedades v7.6.4

- Arreglo crítico: en Node 18 el SDK MCP fallaba al inicializar sesión (`crypto is not defined`, HTTP 400) y Claude no podía conectar. Se expone `webcrypto` como `crypto` global.

## Novedades v7.6.3

- El sondeo GET sin sesión responde 405 (Streamable HTTP) en vez de 400, para que la comprobación automática del conector de Claude reconozca el servidor.

## Novedades v7.6.2

- Ruta `/sse/<TOKEN>` además de `/mcp/<TOKEN>`, para clientes que solo aceptan la URL terminada en `/sse` con el token en la ruta.

## Novedades v7.6.1
- El conteo de herramientas del log de arranque (y de `/health`) ahora es dinámico: se cuenta al registrar cada herramienta, así que siempre coincide con `tools/list` y no se desincroniza al añadir herramientas nuevas. Test de integración que lo verifica.

## Novedades v7.6.0
- **Siete herramientas nuevas (32 en total)**, genéricas:
  - `get_race_prediction`: predicción de marca como rango con confianza para una distancia objetivo. Combina mejores esfuerzos recientes (Riegel), CS/D' de la configuración, coste cardíaco a ritmo objetivo si está configurado o se pasa, durabilidad/desacoplamiento de tiradas largas y volumen/CTL recientes. Explica qué señales usa, cuáles faltan y cómo afecta a la confianza, con escenarios conservador/objetivo/optimista y qué requiere cada uno. Predice la forma actual, no la del día de la carrera. Solo lectura.
  - `get_strength_review`: adherencia a la fuerza planificada vs hecha, carga/RPE, interferencia temporal con calidad y tirada larga (mismo día, víspera, día después), reparto pierna/tren superior inferido genéricamente de nombres/descripciones y recomendación genérica de taper de fuerza si se pasa una fecha de objetivo cercana. Solo lectura.
  - `get_fueling_plan` + `log_fueling`: plan genérico de carbohidratos (g/h y total), líquidos y sodio según duración (o distancia + ritmo), temperatura, humedad, peso e intensidad, con supuestos explícitos y sin productos concretos. `log_fueling` registra lo realmente ingerido y las molestias GI (0-10) como línea parseable `[fuel] carbs_g=… fluids_ml=… sodium_mg=… gi=… activity=… note="…"` en el comentario de wellness del día, igual que `log_pain` (append sin borrar ni duplicar exactos); `get_fueling_plan` lee ese histórico y ajusta la recomendación según la tolerancia registrada.
  - `get_taper_check`: comprobación del taper hacia una carrera (fecha por parámetro o `RACE_DATE`): reducción de volumen/carga planificados semana a semana frente a la semana pico reciente, intensidad breve mantenida, TSB proyectado la mañana de la carrera y semáforo con motivos. Si no hay plan suficiente en el calendario, lo dice en vez de inventarlo. Solo lectura.
  - `get_race_day_plan`: plan de día de carrera desde tiempo o ritmo objetivo: parciales por tramos con salida controlada, ajuste por calor documentado si se pasa previsión, ajuste por pendiente si se pasa un perfil simplificado, puntos de avituallamiento genéricos según g/h de carbohidratos y plan B si FC/sensaciones van por encima de lo previsto. Solo lectura salvo `create_event=true` con `race_date`, que crea el evento de carrera con el plan en la descripción.
- **Modelos orientativos documentados:** Riegel + CS con penalización de resistencia y ajustes heurísticos (predicción), ajuste por calor frente a ~15 °C y rangos de ingesta por duración/temperatura (nutrición/carrera). Son heurísticas genéricas, no prescripción; el protocolo concreto de cada atleta vive fuera del repo.
- **Tests:** la suite crece a 33 tests de integración, incluidas las siete herramientas nuevas, el ciclo `log_fueling` → lectura en `get_fueling_plan`, casos sin datos suficientes y predicción con señales parciales.
- **Trabajo futuro (sin implementar):** explorar una fuente de datos adicional de reloj/plataforma de salud (p. ej. siestas, readiness) si su API oficial lo permite con clave del propio usuario; no se integra nada hasta verificar qué datos devuelve.

## Novedades v7.5.0
- **Cuatro herramientas nuevas (25 en total)**, genéricas:
  - `log_pain`: registro estructurado de molestias (fecha, zona corporal genérica o texto libre acotado, intensidad 0-10, momento y nota). Persiste entre chats sin base de datos propia: añade una línea parseable `[pain] zone=… intensity=… moment=… note="…"` al comentario de wellness del día en intervals, leyendo antes de escribir para no borrar notas existentes y sin duplicar el mismo registro exacto. Límite conocido: si dos escrituras simultáneas tocaran el mismo día, la última ganaría; en uso normal (un registro cada vez) no ocurre.
  - `get_injury_risk`: panel de riesgo y seguimiento de molestias. Lee los registros de `log_pain` de los últimos N días y los cruza con monotonía/strain de Foster, salto de tirada larga semana a semana, proporción de la tirada larga sobre el volumen semanal, días consecutivos sin descanso, tendencias subjetivas de wellness (fatigue/soreness/mood/motivation) y ramp rate/TSB. Semáforo de riesgo con motivos, evolución por zona (mejora/estable/empeora) y recomendaciones genéricas prudentes, sin diagnosticar. Funciona también sin registros de dolor.
  - `get_long_run_analysis`: durabilidad en tirada larga por tercios (ritmo, GAP, FC, cadencia), caída de cadencia, deriva de FC/ritmo, desacoplamiento, bloque final a ritmo objetivo si está configurado y temperatura. Por defecto la tirada larga más reciente que cumpla el mínimo (km o minutos, configurable; cinta excluida) y comparación con 2-3 tiradas anteriores comparables.
  - `get_consistency_report`: adherencia planificado vs hecho por tipo de sesión (calidad, tirada larga, rodaje, fuerza, descanso) con completadas/modificadas/perdidas, rachas y qué tipo se cae más; distribución de intensidad por zonas de FC agregada desde streams, por semana y total, con aviso parametrizable de exceso de zona intermedia («gris»); volumen y carga por semana con variación.
- **Integración aditiva:** el briefing diario muestra las molestias registradas en los últimos 7 días y alerta si alguna llega a 5/10; la propuesta de adaptación propone mover/sustituir/recortar la sesión exigente de hoy si hay molestias recientes de intensidad alta, aunque el semáforo no sea rojo. Sin registros, ambas salidas son idénticas a las de v7.4.0.
- **Tests:** la suite crece a 25 tests de integración, incluido el ciclo completo `log_pain` → `get_injury_risk` leyendo lo registrado, casos sin datos y la integración con briefing/adaptación.

## Novedades v7.4.0
- **Tres herramientas nuevas (21 en total)**, genéricas y sin escritura en intervals:
  - `get_macrocycle`: vista de macrociclo desde los objetivos que pasa el cliente (`goals` con nombre, fecha y prioridad; el servidor no guarda ninguno). Semanas hasta cada objetivo, fase sugerida según umbrales genéricos (recuperación post-carrera ≤14 días; taper ≤3 semanas; específico ≤8; construcción ≤16; base ≤26; general más allá), volumen/carga recientes reales frente a lo esperable en la fase, CTL/ATL/TSB e hitos genéricos.
  - `analyze_threshold_test`: interpreta uno o dos esfuerzos máximos de test y propone CS, D', VAM estimada, LTHR sugerida y zonas, con avisos de calidad del test y los parámetros listos para `update_sport_settings`. No escribe nada.
  - `get_adaptation_proposal`: cruza semáforo, plan vs hecho de la semana, carga reciente y sesiones restantes, y devuelve cambios concretos (mover/recortar/sustituir/mantener) con motivo y la llamada exacta para aplicarlos tras confirmación. Reglas parametrizables: fechas intocables, eventos clave protegidos y subida máxima de carga. No escribe nada.
- **Tests automáticos** (`npm test`): mock local de la API de intervals con datos inventados y tests de integración MCP de las herramientas principales, las tres nuevas, reintentos, timeout y validación. Sin credenciales reales.
- **Robustez:** los reintentos ante 429/5xx/red solo se aplican a lecturas (GET); las escrituras no se reintentan para no duplicar eventos. Timeout configurable en las peticiones a intervals. Validación de entradas endurecida (fechas reales, rangos numéricos). `update_event` conserva la hora original al mover un evento de día. Al actualizar una actividad se invalidan también sus streams/intervalos/tramos en caché.

## Novedades v7.3.0
- **Despersonalización:** ningún dato del atleta queda en el código ni en este README. Ritmo objetivo, fecha y nombre de la carrera objetivo y zona horaria se configuran solo con variables de entorno (`TARGET_PACE`, `RACE_DATE`, `RACE_NAME`, `TIMEZONE`); ver la nota de migración. Sin ritmo objetivo configurado ni pasado como parámetro, los análisis de bloque a ritmo objetivo se omiten y `get_mp_trend` lo pide en vez de asumir uno.
- La banda de detección de tramos a ritmo objetivo se deriva del ritmo objetivo (−11/+9 s/km) si no se pasan `pace_fast`/`pace_slow`.
- `get_post_workout_report` y `get_weekly_review` aceptan un parámetro opcional `target_pace` que tiene prioridad sobre `TARGET_PACE`.
- `project_fitness` usa `RACE_DATE` como fecha final por defecto (antes tenía una fecha escrita en el código).
- Versión unificada en `package.json`, el servidor MCP, `/health` y el log de arranque.

## Novedades v7.1.0
- Cumplimiento por repetición: alineación secuencial paso a paso por duración/distancia; tolera vueltas extra y fragmentos de Garmin (modo "exacto" en fartleks reales).
- Intervalos de menos de 10 s descartados en todos los análisis.
- Tramos a ritmo maratón que terminan al final de la actividad: el índice final se acota al stream (vuelven desacoplamiento y desnivel).
- Splits: un último km parcial de menos de 100 m se suma al anterior.

## Novedades v7.0.0
- **Ahorro de cuota**: 18 herramientas (antes 29) y análisis completos en una sola llamada.
- `get_post_workout_report`: análisis post-entreno completo (métricas, GAP, plan vs hecho, zonas, cumplimiento repetición a repetición contra los ritmos del entreno planificado, bloque a ritmo objetivo con FC normalizada al objetivo y desacoplamiento, splits compactos, RPE/sensaciones).
- `get_weekly_review`: revisión dominical en una llamada (plan vs hecho día a día, volumen vs 4 semanas, HRV/sueño/FC reposo vs baseline, CTL/ATL/TSB, sesiones clave, RPE pendientes, semana siguiente, cuenta atrás y tendencia de ritmo maratón).
- Semáforo 🟢🟠🔴 dentro de `get_daily_briefing`, con acción concreta según la sesión del día.
- Caché en memoria: streams (24 h), intervalos (6 h) y tramos a ritmo maratón por actividad (7 días). `get_mp_trend` solo procesa las carreras nuevas; menos errores 429. `/health` muestra el estado de la caché.
- Fusiones: `get_athlete` (perfil + ajustes + zonas + material), `get_activities` (+ `by_week`), `get_activity_data` (splits / intervalos / desacoplamiento / zonas), `get_wellness` (+ `raw_date`), `get_fitness` (+ `weeks`), `get_events` (+ `event_id`), `create_events` (una o varias, con `category` para carreras).
- Eliminadas: `get_records` (no disponible en el plan gratuito) y las herramientas sustituidas por las anteriores.
- Nuevas variables opcionales: `RACE_DATE`, `STREAM_CACHE_MAX` (default 50), `INTERVALS_BASE_URL` (pruebas).

## Novedades v6.5.0

- `get_daily_briefing` y `get_wellness`: muestran el VO2max que Garmin sincroniza en wellness, con su evolución en 30 días

## Novedades v6.4.0

- Todas las llamadas a intervals: máximo 3 peticiones simultáneas y reintentos automáticos con espera progresiva ante 429 (límite de peticiones) y errores 5xx. Antes, un 429 hacía que actividades desaparecieran en silencio de `get_mp_trend` y `get_best_efforts`
- Los errores de intervals se registran en los logs de Railway (`⏳` reintento, `⚠️` fallo)
- `get_mp_trend` avisa si alguna actividad no se pudo leer

## Novedades v6.3.0

- `get_mp_trend`: fuente principal = intervalos de intervals (pasos del entreno estructurado o vueltas), uniendo los consecutivos dentro de la banda (sirve también con autolap de 1 km). Distancia y ritmo exactos del intervalo; GAP, FC sin retardo inicial y desacoplamiento desde los streams. La detección por GPS queda como respaldo para carreras sin vueltas (marcada con *)

## Novedades v6.2.0

- `project_fitness`: calibración automática de la carga planificada. intervals calcula la carga de los entrenos planificados con un modelo por ritmo que puede diferir mucho de la real (por FC); ahora se escala con el factor real/planificado de las últimas 8 semanas. Muestra también la conversión real TSS/km

## Novedades v6.1.0

- `get_mp_trend`: detección por ritmo ajustado a pendiente (GAP aproximado), media móvil de 60 s, banda derivada del ritmo objetivo y tolerancia de 45 s fuera de banda → los tramos con cuestas ya no se cortan. Desacoplamiento calculado también con GAP. La tendencia solo se calcula con ≥3 sesiones en ≥21 días

## Novedades v6.0.0

**Herramientas nuevas (2) → 29 en total:**

| Tool | Qué hace |
|---|---|
| `get_mp_trend` | Indicador de preparación para el ritmo maratón: localiza todos los tramos continuos dentro de una banda de ritmo alrededor del ritmo objetivo y da, por tramo, ritmo, FC, FC normalizada al ritmo objetivo, desacoplamiento, desnivel y km de inicio (fatiga). Calcula la tendencia del coste cardíaco del ritmo maratón |
| `project_fitness` | Proyecta CTL/ATL/TSB día a día hasta una fecha usando cargas reales, entrenos planificados (con carga estimada por duración si no la traen) y cargas semanales supuestas. Incluye las 8 últimas semanas reales para calibrar y la forma la mañana de las fechas clave |

## Novedades v5.2.0

- Selección de la configuración de running: prioridad al tipo exacto `Run`. Antes podía coger la configuración "Otro" (Walk/Hike), con zonas por defecto distintas, y mostrar etiquetas de zona erróneas — y `update_sport_settings` habría escrito en la configuración equivocada
- Sesiones caducadas tras un redespliegue → HTTP 404 según la especificación MCP, para que el cliente reconecte solo en lugar de fallar

## Novedades v5.1.0 (tras pruebas con la API real)

- `create_events_bulk`: intervals devuelve los eventos ordenados por fecha → ahora se emparejan por fecha + nombre (antes la corrección de duración de fuerza podía caer en otro evento)
- Zonas FC: soporte para cualquier número de zonas (intervals usa 7: Z1-Z4, Z5a, Z5b, Z5c)
- `get_sport_settings`: muestra las zonas FC reales configuradas en intervals además de las teóricas
- `update_sport_settings`: nuevo parámetro `hr_zones` para fijar zonas explícitas
- `get_daily_briefing`: busca la última actividad hasta 14 días atrás y avisa si hace ≥3 días (posible fallo de sincronización)

## Novedades v5.0.0

**Herramientas nuevas (7):**

| Tool | Qué hace |
|---|---|
| `get_daily_briefing` | Informe matutino en 1 llamada: HRV vs baseline 30d (media ± SD), FC reposo, sueño (Xh XXmin), CTL/ATL/TSB, entrenos de hoy y mañana, última actividad, km de la semana y alertas automáticas |
| `get_decoupling` | Desacoplamiento Pa:HR de una actividad o de un tramo (`from_km`/`to_km`), p.ej. el bloque a ritmo maratón de una tirada |
| `update_activity` | Escribe RPE (1-10), feel (1-5), nombre, descripción o añade una nota de diario a una actividad |
| `update_sport_settings` | Actualiza LTHR, FC máx, ritmo umbral/CS (m:ss) y D'. Reescala las zonas FC |
| `create_events_bulk` | Crea la semana completa en una sola llamada. Fija automáticamente la duración de las sesiones de fuerza |
| `get_gear` | Kilometraje de zapatillas/material |
| `get_best_efforts` | Mejores esfuerzos (1k-30k) desde los streams + predicción de maratón (Riegel) |

**Mejoras y correcciones:**
- `get_activity_detail`: funciona con actividades de cualquier fecha (antes solo 60 días); añade GAP, carga, intensidad, TRIMP, desacoplamiento (de intervals o calculado desde streams), Efficiency Factor, RPE/feel y material
- Zonas de FC leídas de intervals en vez de fijas en el código → si cambia el LTHR, todos los análisis se actualizan
- `get_activity_streams`: nuevo parámetro `compact` (una línea por km) para ahorrar contexto
- `get_wellness`: sueño en formato Xh XXmin
- `get_performance_data`: corregida la conversión de la CS (m/s → min/km)
- `create_event`: corrige automáticamente la duración de las sesiones de fuerza
- Fechas calculadas en la zona horaria local del atleta (antes UTC: de madrugada "hoy" podía ser ayer)
- Autenticación opcional por token

---

## Tools disponibles (32)

| Uso | Herramienta |
|---|---|
| Informe matutino + semáforo | `get_daily_briefing` |
| Post-entreno | `get_post_workout_report` · `update_activity` |
| Revisión dominical | `get_weekly_review` · `get_mp_trend` · `project_fitness` |
| Planificación | `create_events` · `update_event` · `delete_event` · `get_events` |
| Datos | `get_athlete` · `get_activities` · `get_activity_data` · `get_wellness` · `get_fitness` · `update_wellness` |
| Controles y umbrales | `get_best_efforts` · `update_sport_settings` · `analyze_threshold_test` |
| Planificación del ciclo | `get_macrocycle` · `get_adaptation_proposal` |
| Salud y consistencia | `log_pain` · `get_injury_risk` · `get_long_run_analysis` · `get_consistency_report` |
| Predicción y carrera | `get_race_prediction` · `get_taper_check` · `get_race_day_plan` · `get_race_prep_history` |
| Fuerza, nutrición y material | `get_strength_review` · `get_fueling_plan` · `log_fueling` · `get_garmin_health` |

## Formato de workout estructurado

Intervals.icu interpreta la descripción del evento si sigue este formato:

```
- [distancia o tiempo] [ritmo] Pace intensity=[tipo]
```

**Distancia/tiempo:** `4km`, `800m`, `90s`, `15m`

**Ritmo:** `5:00-5:10 Pace` (rango). Todos los pasos deben usar el mismo tipo.

**Intensidades disponibles:**

| Valor | Uso |
|---|---|
| `warmup` | Calentamiento |
| `active` | Bloque principal / carrera |
| `recovery` | Recuperación entre series |
| `cooldown` | Enfriamiento |

**Series repetidas:** añadir línea `Nx` antes del bloque (ej: `4x`, `8x`)

---

## Notas técnicas

- TSB se calcula como `CTL - ATL` cuando la API no lo devuelve directamente
- Zonas de ritmo calculadas matemáticamente desde el CS (threshold_pace en m/s)
- Zonas de FC calculadas desde el LTHR usando porcentajes estándar de intervals.icu
- VO2max leído del campo `vo2max` del endpoint de wellness (sincronizado desde Garmin)
- Body Battery y estrés no disponibles en sincronización Garmin → intervals.icu (plan FREE)
- Récords personales no disponibles en plan FREE
- Curvas de rendimiento (MMP/pace curve) no expuestas en la API pública

---

## Endpoints de la API utilizados

| Endpoint | Método | Uso |
|---|---|---|
| `/athlete/{id}` | GET | Perfil del atleta |
| `/athlete/{id}/sport-settings` | GET | Configuración por deporte |
| `/athlete/{id}/activities` | GET | Lista de actividades |
| `/activity/{id}` | GET | Detalle de actividad |
| `/activity/{id}/intervals` | GET | Intervalos de actividad |
| `/activity/{id}/streams` | GET | Streams segundo a segundo |
| `/athlete/{id}/wellness` | GET/PUT | Wellness diario |
| `/athlete/{id}/events` | GET/POST | Calendario |
| `/athlete/{id}/events/{id}` | GET/PUT/DELETE | Evento específico |
| `/athlete/{id}/gear` | GET | Material y kilometraje |
