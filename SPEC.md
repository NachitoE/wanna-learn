# Wanna Learn — SPEC v1

> App web con **inglés (EN) como idioma por defecto** y switch **EN/ES** en toda
> la UI, tipo Obsidian + NotebookLM: notas en `.md` guardadas en Supabase, a la
> que le subís PDFs, imágenes y exámenes rendidos, y te genera ejercicios
> **solo desde el contenido que tenés cargado** en cada materia.
> Sin workflow fijo: todo se basa en lo que haya contenido dentro de la materia.

- Estado: definición de producto previa al scaffold (repo vacío, sin código).
- Última decisión de stack: **Next.js en Vercel + Supabase** (Postgres + Storage + Auth).

---

## 1. Principios

1. **Grounding estricto**: un quiz solo puede usar las fuentes/temas seleccionados.
   Nada de conocimiento general del modelo: cada pregunta cita los pasajes (*chunks*)
   de los que salió. Si el material no alcanza, se avisa en vez de inventar.
2. **BYOK (bring your own key)**: la IA la paga/configura cada usuario con su propia
   key OpenAI-compatible. Wanna Learn no vende tokens en v1.
3. **El `.md` es la fuente de verdad** de las notas editables; los archivos originales
   (PDF/imagen) viven en Storage y su texto extraído en Postgres.
4. **Tus errores son datos**: exámenes rendidos y quizzes alimentan un registro de
   errores por tema/concepto para detectar patrones recurrentes en el tiempo.
5. **English first, switchable**: la UI nace en EN (default para usuarios nuevos)
   con un switch EN/ES siempre visible. El idioma elegido se persiste por usuario
   y también queda registrado en cada quiz al generarlo (ver §11).

## 2. Alcance

### v1 (incluye)

- Multiusuario con Supabase Auth + RLS (cada usuario ve solo lo suyo).
- **i18n EN/ES**: EN por defecto, switch global EN/ES, preferencia persistida por usuario.
- Materias > Temas > Fuentes (notas `.md`, PDFs, imágenes, intentos de examen).
- Editor Markdown con preview, `[[wikilinks]]` navegables y backlinks básicos.
- Ingesta PDF/MD/imágenes: extracción nativa JS → OCR híbrido (Vision BYOK → Tesseract `spa`).
- Embeds de imágenes dentro de notas `.md` resueltos e incluidos en el contexto.
- RAG con pgvector (chunks + embeddings) desde v1.
- Generación de quizzes estilo NotebookLM: elegís temas/fuentes + tipos de pregunta.
- Tipos de pregunta: **opción múltiple (MCQ), verdadero/falso, completar huecos (fill)**.
- Corrección híbrida: reglas/normalización primero, IA solo si la regla no alcanza.
- Historial de intentos guardado (puntaje, respuestas, explicación).
- Análisis de intentos de examen y detección de patrones de errores repetidas.

### Fuera de v1 (roadmap v2)

- Microservicio Python con **MarkItDown** para DOCX/PPTX/XLSX/EPUB complejos
  (hoy no: obliga a un servicio extra fuera de Vercel+Supabase).
- Grafo de conocimiento tipo Obsidian, aliases/embeds transclusivos completos.
- Flashcards y SRS (repetición espaciada).
- App de escritorio/móvil, sync de vault local, compartir materias entre usuarios.

## 3. Modelo de dominio

```
Usuario (Supabase Auth)
└── Materia (ej. "Algebra I")
    └── Tema (ej. "Funciones")
        ├── Fuente: nota .md editable
        ├── Fuente: PDF (original en Storage + texto extraído)
        ├── Fuente: imagen (original en Storage + OCR)
        └── Fuente: intento de examen (imagen o nota .md con embeds)
    └── Quiz (generado desde temas/fuentes elegidos)
        ├── Preguntas (MCQ / V-F / Fill, con cita a chunks)
        └── Intentos → Respuestas → Errores registrados
```

- **Materia**: contenedor principal. Todo el contenido y los quizzes cuelgan de ella.
- **Tema**: unidad interna (capítulo/unidad). Es la unidad de selección al generar.
- **Fuente**: unidad indexable. Una nota `.md` es una fuente editable; un PDF o una
  imagen son fuentes cuyo `extracted_md` proviene de la ingesta.
- **Concepto**: etiqueta corta del tema puntual de una pregunta/error
  (ej. "derivada de `x^n`"), usada para agrupar errores repetidos.

## 4. Esquema de datos (propuesta Postgres)

Todas las tablas llevan `user_id` (FK a `auth.users`) y RLS `user_id = auth.uid()`.

| Tabla | Columnas clave |
|---|---|
| `materias` | `id, user_id, nombre, descripcion, color, created_at` |
| `temas` | `id, materia_id, user_id, titulo, orden` |
| `fuentes` | `id, tema_id, materia_id, user_id, tipo` (`nota`/`pdf`/`imagen`/`examen`), `titulo`, `storage_path` (null en notas), `md_content` (solo notas, editable), `extracted_md` (PDF/imagen/examen), `estado_ingesta` (`pendiente`/`procesando`/`lista`/`error`), `error_ingesta`, `created_at`, `updated_at` |
| `nota_links` | `id, fuente_id (nota origen), target_titulo_normalizado, materia_id` — se deriva al guardar una nota parseando `[[...]]`; backlinks = lookup inverso |
| `chunks` | `id, fuente_id, tema_id, materia_id, user_id, contenido, orden, embedding_model, embedding vector(1536), created_at` |
| `user_ai_config` | `user_id` (PK), `locale` (`en` default / `es`), `base_url`, `modelo_chat`, `modelo_vision`, `modelo_embedding`, `embedding_dim`, `api_key_cifrada`, `api_key_iv`, `updated_at` |
| `quizzes` | `id, materia_id, user_id, titulo, dificultad, idioma` (`en`/`es`, snapshot del locale al generar), `prompt_foco`, `config` jsonb `{tipos:[...], cantidad_por_tipo:{...}}`, `fuente_ids`/`tema_ids` seleccionados, `estado` (`generando`/`listo`/`error`) |
| `preguntas` | `id, quiz_id, tipo` (`mcq`/`vf`/`fill`), `enunciado`, `opciones` jsonb, `respuesta_correcta` jsonb, `aceptadas` jsonb (fill: variantes válidas), `explicacion`, `concepto`, `chunk_ids` jsonb (citas), `orden` |
| `intentos` | `id, quiz_id, user_id, puntaje_pct, iniciado_en, finalizado_en` |
| `respuestas_intento` | `id, intento_id, pregunta_id, respuesta_usuario` jsonb, `es_correcta`, `metodo_correccion` (`regla`/`ia`), `feedback`, `concepto` |
| `errores` | `id, user_id, materia_id, tema_id, concepto`, `origen` (`quiz`/`examen`), `ref_id` (respuesta o análisis), `created_at` — vista/agregación sobre esto = patrones |

### Storage (bucket privado)

```
{user_id}/{materia_id}/fuentes/{fuente_id}/original.pdf
{user_id}/{materia_id}/fuentes/{fuente_id}/examen.jpg
{user_id}/{materia_id}/embeds/{archivo.png}   ← imágenes embebidas en notas .md
```

Policies de Storage espejando RLS: solo el dueño accede a su prefijo.

## 5. Seguridad: BYOK cifrada

- Al guardar, la key se cifra **server-side** (AES-256-GCM, clave maestra en env
  `AI_KEY_ENCRYPTION_KEY`, nunca en la DB) y se persiste `ciphertext + iv`.
- La key **nunca vuelve al cliente**: la UI muestra solo "configurada" / últimos 4.
- Solo se usa en llamadas server-side salientes al `base_url` del usuario.
- Si el usuario no configuró IA, las funciones de IA se deshabilitan con aviso claro
  (el editor de notas funciona igual).

### Dimensión de embeddings (riesgo conocido)

pgvector exige dimensión fija por columna. El modelo de embeddings BYOK de cada
usuario puede emitir otra dimensión (768/1024/1536/3072…).

Decisión v1: **una sola dimensión por despliegue** (`vector(1536)`, default).
Al guardar la config se valida que `modelo_embedding` emita esa dimensión; si no,
error claro pidiendo un modelo compatible. Cada chunk guarda `embedding_model`
para poder reindexar la materia si el usuario cambia de modelo.

## 6. Ingesta y OCR (pipeline por fuente)

Decisión: **combinación**, sin MarkItDown en v1 (solo Vercel + Supabase).

1. **Nota `.md`** → `md_content` directo. Al guardar: parsear `[[wikilinks]]`
   (→ `nota_links`) y embeds `![alt](ruta)` / `![[archivo]]`:
   resolver el archivo en Storage, OCR-earlo si es imagen y anexar su texto
   al `extracted_md` indexable en la posición del embed.
2. **PDF con capa de texto** → extracción nativa JS (pdfjs/unpdf) a Markdown.
3. **PDF escaneado o imagen** (texto extraído vacío/pobre) → OCR híbrido:
   a) Vision LLM con la key BYOK del usuario (`modelo_vision`), prompt
   "extraé todo el texto visible, sin resumir, respetá tablas";
   b) fallback Tesseract.js con idiomas `eng` (default) + `spa` si no hay modelo vision.
4. **DOCX simple** (si entra en v1): mammoth en JS. PPTX/XLSX complejos → v2 MarkItDown.

Por qué no MarkItDown en v1: es Python (pdfplumber/mammoth/python-pptx) y no corre
cómodo en serverless de Vercel — exige un microservicio aparte. Además, su core
**no hace OCR de imágenes** (devuelve metadata); el OCR real requiere el plugin
`markitdown-ocr` con LLM Vision o Azure Document Intelligence. Es decir:
MarkItDown no reemplaza al OCR, lo necesita igual. Se reevalúa en v2 si los
formatos Office complejos pasan a ser requisito.

- Cada fuente queda con `estado_ingesta` y se puede **reintentar** la ingesta.
- Defaults orientativos (ajustables): PDF ≤ 25 MB, imagen ≤ 10 MB.
- Al completar la ingesta: chunking + embeddings (ver §7).

## 7. Chunking y RAG

- Chunking respetando la estructura del Markdown (secciones `##`, párrafos, listas,
  tablas): chunks de ~500–900 tokens con overlap ~100 (ajustable en config interna).
- Cada chunk guarda `fuente_id/tema_id/materia_id` para filtrar por selección.
- **Generación de quiz**: 
  1. El usuario selecciona temas/fuentes (como NotebookLM: tildar fuentes).
  2. Si hay *prompt de foco*, se embebe y se recuperan los top-K chunks más
     similares **solo dentro de la selección**; sin foco, se muestrean chunks
     cubriendo todas las fuentes/temas elegidos (para no sesgar a una sola).
  3. Se llama al chat BYOK con esos chunks, pidiendo JSON estricto (validado con
     zod en server): preguntas con explicación **y cita obligatoria `chunk_ids`**.
  4. Preguntas sin cita o fuera del material → descartadas; si quedan pocas,
     se informa ("el material seleccionado no alcanza para N preguntas de tipo X").

## 8. Quizzes

Configuración **al momento de generar** (estilo NotebookLM), no por materia:

- Fuentes/temas a usar (selección múltiple).
- Tipos: MCQ, verdadero/falso, fill — cada uno activable, con cantidad por tipo.
- Cantidad total y dificultad (fácil/estándar/difícil).
- *Prompt de foco* libre (ej. "centrate en las definiciones del tema 3").

Tipos:

| Tipo | Estructura | Corrección |
|---|---|---|
| `mcq` | 4 opciones, 1 correcta, distractores plausibles del material | exacta |
| `vf` | enunciado + correcto/incorrecto, explicación con matiz | exacta |
| `fill` | enunciado con `____`, lista `aceptadas` (variantes/sinónimos del propio material) | **híbrida** (ver §9) |

Cada pregunta guarda `concepto` (para patrones) y explicación visible tras responder.

**Idioma del quiz**: se genera en el `locale` activo al generarlo (snapshot en
`quizzes.idioma`), aunque el material fuente esté en otro idioma. Enunciados,
opciones, explicaciones y `concepto` salen en ese idioma; cambiar el switch
después no reescribe quizzes ya generados.

Generación en segundo plano por estado del quiz (`generando` → `listo`/`error`),
con polling desde la UI, igual que NotebookLM.

## 9. Corrección híbrida (fill y respuestas abiertas)

1. **Reglas**: normalizar (minúsculas, sin acentos/tildes, sin puntuación, trim,
   espacios) y comparar contra `aceptadas`. Match → correcta por `regla`.
2. **IA** (solo si la regla falla y hay BYOK): juez con la respuesta correcta,
   explicación y chunk citado; devuelve correcta/incorrecta + feedback breve.
   Se guarda `metodo_correccion=ia` para auditar.
3. En MCQ/VF la corrección es siempre exacta (sin costo de IA).

## 10. Intentos, exámenes y patrones de error

### Intentos de quiz
Se guardan siempre: puntaje, respuesta del usuario, corrección aplicada y feedback.
Toda respuesta incorrecta crea un registro en `errores` con su `concepto` y `tema`.

### Intentos de examen
Un intento de examen es una fuente de tipo `examen`: una **imagen** (foto del examen
rendido) o una **nota `.md`** (con imágenes embebidas). Al terminar su ingesta:

1. La IA extrae estructura: preguntas, tu respuesta, respuesta correcta y tema/concepto
   de cada una (solo lo que se pueda inferir del examen + material de la materia).
2. El análisis queda en estado **pendiente de revisión**: el usuario puede corregir
   conceptos/respuestas antes de confirmar (la IA puede equivocarse leyendo a mano).
3. Al confirmar, los errores alimentan la misma tabla `errores` que los quizzes,
   con `origen=examen`.

### Patrones (vista por materia)
Agregación sobre `errores` + `respuestas_intento`:

- Errores por **tema** y por **concepto**, ordenados por recurrencia.
- Conceptos que se repiten en **distintos intentos** (quiz y examen mezclados):
  conteo de ocurrencias en intentos distintos, no solo total de fallos.
- Serie temporal: errores por semana/intento para ver progreso o regresión.
- Botón opcional "resumir patrones con IA" (BYOK, a pedido): texto breve tipo
  *"fallás siempre en X cuando la pregunta pide Y; reforzá el tema Z"*.
  Nunca automático (costo).

## 11. Pantallas e idioma (EN default, switch EN/ES)

- **Inglés por defecto**: todo usuario nuevo arranca en `en`. Ningún string de UI
  hardcodeado: diccionarios `locales/en.json` (base) y `locales/es.json`, vía i18n
  (ej. `next-intl`) o capa propia equivalente; fallback siempre a EN.
- **Switch siempre visible** en el layout global (no solo en Settings),
  persiste en `user_ai_config.locale` + cookie para el primer render sin flash.
- Fechas/números con `Intl` según locale. La SPEC se mantiene como documento de
  trabajo; el producto se escribe en EN primero.

| Elemento | Detalle |

| Ruta | Contenido |
|---|---|
| `/login`, `/registro` | Supabase Auth |
| `/materias` | Lista de materias, alta/baja |
| `/materias/[id]` | Workspace tipo Obsidian: árbol Materia > Temas > Fuentes · editor/vista de la fuente · panel lateral |
| Editor (panel central) | Markdown + preview, toolbar básica, autocompletado de `[[wikilinks]]`, embeds de imágenes |
| Panel lateral | Backlinks de la nota actual, fuentes del tema, accesos a Quizzes y Patrones |
| Generador de quiz | Modal/panel estilo NotebookLM: selección de fuentes, tipos+cantidades, dificultad, foco |
| `/quizzes/[id]` | Resolución pregunta a pregunta, explicación tras responder, barra de progreso |
| `/quizzes/[id]/intentos/[n]` | Resultado: puntaje, respuestas, feedback, conceptos fallados |
| `/materias/[id]/patrones` | Errores recurrentes por tema/concepto, origen quiz vs examen |
| `/configuracion` | IA: `base_url`, modelos (chat/vision/embedding), key BYOK, botón "probar conexión" |

## 12. Abstracción de IA (OpenAI-compatible)

Cliente único server-side construido desde `user_ai_config` (descifra la key en
memoria, nunca la loguea). Operaciones:

- `chat(messages, {json})` — generación de preguntas y patrones.
- `vision(image, prompt)` — OCR/descripción de imágenes y páginas escaneadas.
- `embed(texts[])` — embeddings de chunks y del prompt de foco.
- `judge(...)` — corrección IA de fill (salida estructurada corta).

Timeouts y reintentos acotados; errores del proveedor se muestran tal cual
(sin filtrar la key) y dejan la operación reintentable.

## 13. Criterios de aceptación v1

- [ ] Usuario se registra, crea una materia con temas y una nota `.md` con un
      `[[wikilink]]` y una imagen embebida; el link navega y la nota destino
      muestra el backlink.
- [ ] Sube un PDF con texto y una foto de examen; ambos quedan `lista` con texto
      extraído visible aún sin IA configurada (Tesseract) o con Vision BYOK.
- [ ] Configura BYOK (base_url/modelos/key); "probar conexión" responde OK y la
      key no aparece en ninguna respuesta del servidor.
- [ ] Genera un quiz eligiendo un tema + MCQ/VF/Fill: cada pregunta cita chunks
      de ese tema y ninguna de otro.
- [ ] Resuelve el quiz: MCQ/VF corrigen exacto; un fill con tilde/sinónimo lo
      resuelve la regla o, en su defecto, el juez IA, quedando registrado el método.
- [ ] Sube un examen rendido, revisa el análisis de errores y lo confirma.
- [ ] Vista de Patrones: un concepto fallado en un quiz y en el examen aparece
      como recurrente, con su tema y cantidad de intentos distintos.
- [ ] RLS: un segundo usuario no ve materias, fuentes, quizzes ni archivos del primero.
- [ ] i18n: usuario nuevo ve la UI en EN; el switch EN/ES está en todas las
      pantallas, persiste entre sesiones y un quiz se genera en el locale activo.

## 14. Decisiones tomadas / pendientes

**Tomadas**: Next.js+Vercel+Supabase · **EN default + switch EN/ES en toda la UI** ·
Materia>Temas · editor con
wikilinks+backlinks · PDF/MD/imágenes en v1 · OCR híbrido · sin MarkItDown en v1 ·
BYOK cifrada en Postgres · RAG pgvector v1 · quiz estilo NotebookLM (selección al
generar) · MCQ/VF/Fill · corrección híbrida · guardar intentos · errores de examen
y quiz unificados para patrones.

**Pendientes de definir al implementar** (con default propuesto):

| Tema | Default propuesto |
|---|---|
| Dimensión pgvector | 1536 (ver §5) |
| Tamaño de chunk / top-K | 500–900 tokens, overlap 100 / top-K 12–20 según foco |
| MCQ: ¿siempre 4 opciones? | 4 |
| Confirmación del análisis de examen | obligatoria antes de contar errores |
| Límites de archivo | PDF 25 MB, imagen 10 MB |
| Dificultad en la generación | fácil / estándar / difícil (afecta prompt, no hay banco previo) |

## 15. Proceso de desarrollo

- **Commits regulares**: un commit por incremento verificable (SPEC, scaffold,
  cada pantalla funcional), nunca acumular todo el trabajo sin commitear.
- Mensajes cortos tipo conventional commits: `docs:`, `feat:`, `fix:`, `chore:`.
