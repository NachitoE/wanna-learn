# Spec Obsidian: frontmatter, tags, Properties y Live Preview

Fecha: 2026-12-10. Auditoría de solo lectura sobre `src/**` (agente frontend
en edición activa; líneas citadas = estado al momento de la auditoría).

## Fuentes oficiales consultadas

- Properties: https://help.obsidian.md/Editing+and+formatting/Properties
  (permalink actual: https://obsidian.md/help/properties)
- Tags: https://help.obsidian.md/Editing+and+formatting/Tags
  (https://obsidian.md/help/tags)
- Basic formatting syntax ("Format your notes"):
  https://help.obsidian.md/Editing+and+formatting/Basic+formatting+syntax
  (https://obsidian.md/help/syntax)
- Views and editing mode (Live Preview):
  https://help.obsidian.md/Editing+and+formatting/Views+and+editing+mode
  (https://obsidian.md/help/edit-and-read)
- Internal links: https://help.obsidian.md/Linking+notes+and+files/Internal+links
  (https://obsidian.md/help/links)
- Aliases: https://help.obsidian.md/Linking+notes+and+files/Aliases
  (https://obsidian.md/help/aliases)

Nota: `help.obsidian.md` redirige a `obsidian.md/help/...`. El texto se leyó
del `.md` servido por Obsidian Publish (`publish-01.obsidian.md/.../*.md`).

## 1. YAML frontmatter / Properties (formato de almacenamiento)

- Bloque YAML al inicio del archivo, delimitado por `---` en la primera
  línea y otro `---` de cierre. Pares `nombre: valor` (colon + espacio);
  cada nombre es único por nota (no puede haber dos `tags`). El orden no
  importa. La primera línea `---` también crea la propiedad inicial.
  (Properties, "Property format" y "Add properties to a note")
- Tipos de propiedad soportados: Text, List, Number, Checkbox, Date,
  Date & time y Tags. El tipo se asigna por nombre en todo el vault.
  Valores: texto de una línea (sin Markdown renderizado; un `#` en texto
  NO crea tag), listas, números literales, `true`/`false`, fechas
  `2020-08-21` y datetime `2020-08-21T10:30:00`. (Properties, "Property types")
- `tags` es tipo Tags, exclusivo de la propiedad `tags` (no asignable a
  otras). Forma canónica en YAML: lista bloque, un `- item` por línea,
  SIN `#`:

  ```yaml
  ---
  tags:
    - journal
    - personal
  ---
  ```

  (Properties "Tags"; Tags, "Add a tag to a note": "Tags in YAML should
  always be formatted as a list"). La forma inline `tags: [a, b]` es
  YAML válido pero no es la forma canónica documentada.
- Defaults del sistema: `tags`, `aliases` y `cssclasses`, todos tipo List.
  `aliases` también "should always be formatted as a list in YAML".
  (Properties "Default properties"; Aliases)
- Existe formato JSON entre `---` … `---`, pero Obsidian lo re-guarda
  como YAML. No aplica a esta app. (Properties, "JSON properties")

## 2. Tags inline en el cuerpo

- Sintaxis: `#` + palabra, ej. `#meeting`. Coexisten con el `tags` de
  Properties: ambos alimentan el mismo conjunto de tags de la nota.
  (Tags, "Add a tag to a note")
- Caracteres válidos: letras, números, `_`, `-`, `/` (anidamiento) y
  "commonly accepted Unicode characters, including emojis and other
  symbols". Sin espacios (usar `camelCase`, `snake_case`, `kebab-case`).
  Debe contener al menos un carácter no numérico: `#1984` no es válido,
  `#y1984` sí. Case-insensitive para identidad; la vista muestra el
  casing de la primera creación. (Tags, "Tag format")
- Anidados: `#inbox/to-read`. En Search, `tag:inbox` matchea `#inbox` y
  todos sus anidados. (Tags, "Nested tags")
- En headings/listas: la doc oficial consultada no excluye headings ni
  listas como contexto (las reglas son de token, no de bloque); solo
  excluye implícitamente el `#` de texto en propiedades Text (§1).

## 3. UI de Properties

- Al agregar una propiedad aparece una fila arriba de la nota con dos
  inputs: nombre y valor. Se edita inline, sin salir de la nota; hay
  navegación por teclado (Tab/↑/↓), renombrado y borrado por fila.
  (Properties, "Add properties to a note" y tablas de hotkeys)
- Modo de visualización configurable (Settings → Editor → Properties in
  document): Visible (default, filas arriba de la nota), Hidden (solo
  en sidebar) o Source (YAML crudo). Es decir: en modo Visible el YAML
  NO se muestra como texto; lo reemplazan las filas. (Properties,
  "Display modes")
- No anidados (para eso: source mode), sin Markdown en valores y sin
  edición masiva nativa. (Properties, "Not supported")
- Tags en la UI: el valor persistido no lleva `#` (ver §1). La doc en
  texto no describe los gestos del input (chips, coma/Enter); el
  comportamiento 1:1 esperado por esta app se toma del formato
  almacenado: chips sin `#`, coma o Enter confirma, input vacío +
  Backspace borra el último chip.
- `aliases`: se agregan como propiedad List; al escribir `[[` el alias
  aparece con ícono de flecha curva y se inserta como
  `[[Nombre real|alias]]`, no como `[[alias]]`. (Aliases)

## 4. Live Preview (relevante)

- Muestra texto formateado inline ocultando la mayoría de la sintaxis
  Markdown; al entrar el cursor en contenido formateado, la sintaxis
  subyacente se hace visible para editar. (Views and editing mode,
  "Live Preview"). Regla operativa: marcadores visibles (atenuados)
  solo en la línea activa.
- Heading = 1–6 `#` + texto; el nivel define tamaño/jerarquía.
  (Basic formatting syntax, "Headings")
- Wikilink `[[Nota]]` se muestra como texto del enlace; con pipe
  `[[Nota|Texto]]` solo se muestra "Texto" fuera de la línea activa,
  y `[[` dispara autocompletado de notas/aliases/headings.
  (Internal links, "Change the link display text" y "Link to a file")

## 5. Auditoría (al momento de la auditoría)

| # | Comportamiento | Esperado (oficial) | Actual (código) | Sev. |
|---|---|---|---|---|
| 1 | Delimitadores | `---` §1 en línea 1 | OK: parse exige línea 1 `---`, cierre `---`/`...` (`frontmatter.ts:105-114`) | baja |
| 2 | Forma canónica `tags` | Lista bloque `- item` | OK desde fix reciente: serializa lista (`frontmatter.ts:161-180`); vacío emite `tags: []` (`:169-170`) | baja |
| 3 | Parseo tolerante | YAML válido | Acepta inline/coma/bloque (`frontmatter.ts:87-133`); claves solo `[A-Za-z0-9_-]` (`:136`), sin espacios ni duplicados detectados | baja |
| 4 | Tipos de propiedad | Text/List/Number/Checkbox/Date/Date&time/Tags | Solo `string \| string[]` (`frontmatter.ts:27`); sin selectores de tipo en UI | media |
| 5 | Tags en Properties UI | Sin `#` en valor; chips | OK: chips sin `#` (`Workspace.tsx:1051-1067`), coma confirma (`:1074-1083`), Enter confirma y Backspace borra último (`:1084-1097`) | baja |
| 6 | Sección Properties | Filas arriba, Visible oculta YAML | Panel colapsable arriba (`Workspace.tsx:1020-1030`, abierto default `:146`) pero el editor también muestra el YAML crudo atenuado (`LiveMarkdownEditor.tsx:328-365`): duplicación | alta |
| 7 | Filas genéricas de propiedades | Nombre+valor editables, add/rename | Solo `tema` (select), `tags` y `kind` read-only (`Workspace.tsx:1032-1116`) | media |
| 8 | `aliases` | Prop. List default + sugerencia en `[[` | Sin UI; solo se preservan claves desconocidas al serializar (`frontmatter.ts:161-180`). Sin autocompletado | media |
| 9 | Chars inline (`#tag`) | Unicode/emoji válidos | Regex ASCII `[A-Za-z0-9][A-Za-z0-9_/-]*`: `#álgebra`, `#日本語` no matchean (`frontmatter.ts:210`) | alta |
|10 | Tag numérico puro | `#1984` inválido | Aceptado: regex permite todo-dígitos (`frontmatter.ts:210`) | media |
|11 | Anidados `/` | `tag:inbox` incluye `#inbox/*` | Se extraen con `/` (`frontmatter.ts:210`) pero el filtro es exacto (`Workspace.tsx:58`): no matchea hijos por padre | alta |
|12 | Tags en headings | Doc no excluye headings | Se salta la línea heading entera (`frontmatter.ts:199`) | media |
|13 | `#tag` en Live Preview | Formateado inline como tag | Sin token `#tag` en `INLINE_TOKEN_RE` (`LiveMarkdownEditor.tsx:52-53`): no se distingue en el cuerpo | baja |
|14 | Sincronía alta/baja | Un solo conjunto de tags | Unión FM+inline+DB (`Workspace.tsx:47-50`) pero sync a DB es aditivo: borrar un `#tag` no lo quita de DB (comentado en `Workspace.tsx:227-245`) | media |
|15 | Casing de tags | Identidad case-insensitive, display = 1ª creación | Se fuerza lowercase (`frontmatter.ts:37`); `store.ts:90-113` preserva casing: inconsistente entre rutas | baja |
|16 | Marcadores LP | Visibles solo en línea activa | OK: `markerClass` + `caretLine` (`LiveMarkdownEditor.tsx:41-47,282,342`) | baja |
|17 | Tamaño headings LP | Jerarquía 1–6 visible | Solo H1–H3 grandes, resto bold; caja de línea fija para no derivar caret (`LiveMarkdownEditor.tsx:38-39,194-201`) | media |
|18 | Wikilinks LP | Muestra display text; `[[` autocompleta | Alias coloreado y `[[ ]]` ocultos fuera de línea activa (`LiveMarkdownEditor.tsx:65-86`); sin autocompletado | baja |

Ya correcto al momento de la auditoría (no re-tocar): ítems 1, 2, 5 y 16.
El ítem 2 y los chips sin `#` del 5 llegaron con fixes del agente frontend
durante esta auditoría; verificar antes de cerrar el ítem 6.
