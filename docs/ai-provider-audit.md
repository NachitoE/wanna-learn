# Auditoría de proveedores de IA — costo, timeouts y confiabilidad

- **Fecha:** 2026-12-10 (~19:35 local). Auditoría read-only del working tree en ese momento.
- **Contexto:** presupuesto del usuario = 50 requests OpenRouter; modelo reasoning
  (`meta/muse-ember-1.1:free`) ya falló una vez con contenido vacío.
- Ojo: agentes concurrentes están editando hoy `src/**` sin commitear (p. ej. `client.ts`,
  `quiz/generate.ts`, `exam/analysis.ts`, rutas de test/generate/analyze). Las líneas son de
  esta foto; re-grep antes de actuar sobre un hallazgo.
- Único cliente: `src/lib/ai/client.ts` (BYOK, OpenAI-compatible). No hay retries en ningún
  sitio: `requestJson` hace **un solo** `fetch` (`client.ts:198`).

## Cliente base (`src/lib/ai/client.ts`)

- Timeout por defecto **30 s** (`DEFAULT_TIMEOUT_MS`, `client.ts:50`); override por cliente
  (`:170`) o por llamada (`opts.timeoutMs`, `:178`). `embed()` no acepta opts → siempre 30 s (`:367-378`).
- `maxTokens`: si el caller no lo pasa, el campo `max_tokens` se **omite** (`:302-304`, `:323-325`)
  → decide el proveedor (en reasoning, ese presupuesto se gasta razonando).
- `chatJson` manda `response_format:{type:"json_object"}` salvo `jsonMode:false` (`:326-328`); sin fallback.
- Reasoning sin contenido: `finish_reason="length"` → error explícito (`:263-274%); sin ese
  flag → `"no choices[0].message.content"` (`:275-277`). Nunca se devuelve string vacío silencioso.
- Red: throw genérico enriquecido con código/mensaje de la causa (`describeFetchCause`, `:84`;
  uso `:208-222`). HTTP no-OK: status + excerpt ≤500 chars (`:229-234`). JSON inválido: excerpt (`:136-146`).
- Errores nunca incluyen la API key (redact en `:61-71`).

## Inventario de call sites

| # | Sitio | Operación | maxTokens | Timeout | Requests por acción de usuario |
|---|-------|-----------|-----------|---------|-------------------------------|
| 1 | `src/app/api/ai-config/test/route.ts:121-126` | `chatText("ping")` test de Settings | 512 | 30 s (explícito) | 1 |
| 2 | `src/app/api/ai-config/test-embedding/route.ts:118` | `embed(["ping"])` test nuevo | n/a | 30 s (default, sin override posible) | 1 (1 texto) |
| 3 | `src/lib/quiz/generate.ts:279-280` (focus) | `embed([focus])` antes del chat | n/a | 30 s | 0 si no hay focus; 1 si hay |
| 4 | `src/lib/quiz/generate.ts:621-628` | `chatJson` genera el quiz | 4096 | 45 s | 1 (sin importar nº de preguntas) |
| 5 | `src/lib/exam/analysis.ts:228-233` | `chatJson` analiza examen completo | 2048 | 45 s | 1 por click en Analizar |
| 6 | `src/lib/ai/client.ts:421-427` (`judgeFill`) vía `quiz/grading.ts:363` y `quizzes/[id]/attempts/route.ts:114-121` | juez de fill que falló la regla | **sin definir → default del proveedor** | 30 s | 1 **por cada** fill que falla la regla, en serie (`attempts:108-137`) |
| 7 | `src/lib/ingest/extract.ts:135-137` → `client.ts:335-364` (`vision`) en `ingest/upload/route.ts:254` y `sources/[id]/retry-ingest/route.ts:337` | OCR de imagen (fallback: modelo chat si no hay vision, `client.ts:342`) | **sin definir → default del proveedor** | 30 s | 1 por imagen (PDF local = 0) |
| 8 | `src/lib/ingest/pipeline.ts:179-183` (batch 32, `:68`) | embed de chunks al ingerir texto/upload | n/a | 30 s por batch, secuencial | `ceil(N/32)` |
| 9 | `src/app/api/sources/[id]/reindex/route.ts:218-222` (batch 32, `:20`) | re-embed completo de la fuente | n/a | 30 s por batch, secuencial | `ceil(N/32)` |
| 10 | `src/app/api/sources/[id]/retry-ingest/route.ts:93-97` (texto) y `:337,345` (imagen→pipeline) | reintento de ingesta fallida | n/a (+ vision fila 7 si imagen) | 30 s por batch | `ceil(N/32)` (+1 vision si imagen) |

Rutas que disparan lo anterior: test Settings (`test/route.ts:121`), quiz
(`quizzes/generate/route.ts:99`), examen (`exams/analyze/route.ts:88-90`), intento con fills
(`attempts/route.ts:114-126`), upload (`ingest/upload/route.ts:254,279`), texto
(`ingest/text/route.ts:66`), reindex manual/background (`lib/store.ts:748`, cada guardado
manual `saveDraft` en `components/Workspace.tsx:610-624`), retry (`retry-ingest/route.ts:287,345,363`).

## Ejemplos numéricos (chunking: 2400 chars, overlap 400 → ~2000 chars netos/chunk, `ingest/chunking.ts:25-26`)

- Nota de 10.000 chars ≈ 5 chunks → **1 request** embed. PDF 20 págs × ~3.000 chars/pág ≈
  60.000 chars ≈ 30 chunks → **1 request** embed; denso (5.000/pág) ≈ 50 chunks → **2 requests**.
  El batch de 32 hace que embeds casi nunca quemen el presupuesto de 50; el riesgo es tiempo
  (batches secuenciales de hasta 30 s c/u), no requests.
- Quiz de 9 preguntas = 1 `chatJson` (fila 4) pero con tope de 4096 tokens de salida y entrada
  de hasta 20 chunks × 1800 chars (`generate.ts:84-88,360-367`). Máx. configurable: 20 por tipo,
  60 total (`generate.ts:86`) — con 4096 tokens de salida, pedidos grandes se truncan → JSON
  inválido o 0 preguntas válidas (`generate.ts:642-654`), habiendo gastado la request igual.
- Intento con, p. ej., 15 fill mal por regla y juez configurado = hasta **15 requests en serie**
  (fila 6). Si el juez falla (p. ej. reasoning vacío), `grading.ts:375-381` lo traga y marca
  incorrecto por regla: se gastó la request y la corrección es silenciosamente peor.
- Presupuesto orientativo de 50: cada quiz/examen/test/OCR = 1; un intento con fills puede
  comer 10-20; reindex/retry de un PDF típico = 1-2 embeds. Los reintentos manuales tras un
  fallo repiten el gasto completo (sin deduplicación ni guard de estado en retry/reindex).

## Plataforma: Next `maxDuration` + `cacheComponents` (Vercel)

- `next.config.ts:5` tiene `cacheComponents: true`. En los docs locales instalados,
  `maxDuration` **no** fue removido con Cache Components (lo removido fue `dynamic`/`runtime`/etc.):
  `node_modules/next/dist/docs/app/api-reference/file-conventions/route-segment-config/index.md:13,25`.
- `maxDuration` es un pedido a la plataforma, que puede clamplarlo a su tope de plan:
  `.../route-segment-config/maxDuration.md:6,13` y `:22` (trabajo largo → background job).
- Definido hoy (cambios concurrentes sin commitear): `quizzes/generate/route.ts:15`,
  `exams/analyze/route.ts:14`, `ai-config/test/route.ts:26`, todos `=60`.
  **Sin** `maxDuration`: attempts, test-embedding, upload, ingest/text, reindex, retry-ingest
  → rige el default de plataforma, que puede ser menor que el timeout de 30 s del cliente.
- Los números de tope por plan (Fluid 300 s Hobby/800 s Pro; legacy con clamp menor) constan
  solo en un comentario en código (`ai-config/test/route.ts:16-20`) — **no verificados** contra
  docs de Vercel en esta auditoría. Nadie debería asumir 60 s garantizados sin confirmar el plan.
- Guía oficial: trabajo con modelos de IA no debería bloquear la request; `after()` sigue
  limitado por `maxDuration` (`docs/app/guides/background-jobs.md:14,28,72-76`).

## Modos de falla por sitio

| Modo | Dónde | Efecto hoy |
|------|-------|------------|
| Reasoning agota tokens → contenido vacío | `client.ts:263-277` | Error claro en test/quiz/examen; en judge se disfraza de "incorrecto" (`grading.ts:375-381`); en OCR → "vision model returned no text" (`extract.ts:138-141`) |
| Timeout de proveedor (30/45 s) | `client.ts:211` | 502 genérico en rutas; en generate el quiz queda en `error` con el mensaje (`generate.ts:630-634`) |
| HTTP 429/5xx del proveedor | `client.ts:229-234` | Excerpt ≤500 chars llega a la UI; sin retry ni backoff en ningún sitio |
| Salida truncada (>maxTokens) | quiz 4096 / examen 2048 | JSON inválido o menos ítems válidos; la request ya se gastó |
| Examen con texto enorme | `analysis.ts` mete el texto completo en el prompt (`:202-203` aprox.) | Puede exceder contexto del modelo o truncar salida; 1 sola request sin partir |
| PDF escaneado sin OCR | `ingest/upload/route.ts:241-245` | 502 inmediato; no se intenta vision sobre el PDF |
| Reindex concurrente | `reindex/route.ts:151-152` | Sin lock: last-writer-wins; doble gasto si se guarda dos veces rápido |
| Juez en serie | `attempts/route.ts:108-137` | Suma de latencias 30 s × fill; puede superar el `maxDuration`/default de plataforma y cortar a mitad |

## Recomendaciones

| Prioridad | Acción | Motivo con número |
|-----------|--------|-------------------|
| P0 | No usar modelo reasoning como chat/vision/juez, o darle `maxTokens`/`reasoning` explícito por uso: test (`test/route.ts:125`, hoy 512), judge (`client.ts:426`, hoy default proveedor), vision (`extract.ts:135`, hoy default) | Con reasoning, 512 puede gastarse antes del primer token visible → falla determinista (`client.ts:270-272`); el judge además marca incorrecto en silencio |
| P0 | Poner `maxDuration` (o background) en attempts, upload, reindex y retry-ingest; y acotar el peor caso quiz con focus (embed ≤30 s + chat 45 s > 60 s de ruta) | Hoy esas rutas dependen del default de plataforma; el peor caso secuencial lo supera |
| P0 | Ideas al mensaje de error de judge: loguear/contar fallos del proveedor y no degradar a "incorrecto" sin señal | `grading.ts:375-381` convierte caídas del proveedor en correcciones falsas |
| P1 | Guard anti-repetición: no reindexar si el texto no cambió (hash), no reintentar fuentes ya `lista`, lock/debounce en reindex+retry | Cada guardado manual re-embeda todo (`store.ts:748`); cada retry repite `ceil(N/32)` (+vision) |
| P1 | Estimación previa visible: mostrar "esto gastará ~N requests" antes de generar/ingerir/analizar; tope de requests por intento (p. ej. juez solo para primeros K fill o 1 request batched con todos) | Intento con 15 fill = 15 requests en serie hoy, sin aviso |
| P1 | Paralelizar batches de embed con concurrencia acotada (2-3) o mover ingesta/reindex a background job | 2 batches secuenciales ya son hasta 60 s peor caso por fuente grande |
| P1 | Partir el texto de examen si supera X chars (con aviso) en vez de 1 prompt gigante | Evita truncamiento silencioso y errores de contexto |
| P2 | Exponer contador de requests por acción/usuario y log de `finish_reason` | Permite vigilar el presupuesto de 50 sin estimaciones |
| P2 | OCR por vision para PDF escaneados en la ruta de retry | Hoy `upload:241-245` abandona esos PDF |
| P2 | Fallback `jsonMode:false` solo ante rechazo explícito del proveedor (con costo doble consciente) | `response_format` (`client.ts:326-328`) puede ser rechazado por algunos proveedores/modelos |
| P2 | Subir timeouts solo donde `maxDuration` lo garantiza (confirmado en el plan Vercel real) | Si plataforma clampa <30 s, el timeout del cliente nunca se alcanza y corta la plataforma sin excerpt útil |
