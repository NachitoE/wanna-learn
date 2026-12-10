# Wanna Learn

Your notes, turned into practice. Wanna Learn is a study app where your own
material (Markdown notes, PDFs and images of exams/pages) is ingested,
chunked and embedded, and quizzes are generated **only from what you upload**.
Every question cites its source chunks; wrong answers feed an error-pattern
view so you can see which concepts you keep missing.

Hackathon MVP: subjects → topics → sources, BYOK AI configuration (your key
never leaves the server unencrypted), grounded quiz generation with
rule/hybrid grading, and an exam-analysis API.

## Stack

- **Next.js 16** (App Router) + React 19, deployed on **Vercel**
- **Supabase** (Postgres + Auth + Storage) with **pgvector** for chunk embeddings
- **BYOK AI**: any OpenAI-compatible provider configured per user in Settings
  (chat, vision/OCR and embedding models); API keys are AES-256-GCM encrypted
  server-side and never sent back to the browser
- Tailwind CSS, EN/ES i18n (default English)

## Local development

```bash
npm install
cp .env.example .env.local   # then fill in the values below
npm run dev                  # http://localhost:3000
npm run build                # production build
npm run lint
```

Database schema lives in `supabase/migrations/` (applied to the hosted
Supabase project; run new migrations there or via the Supabase CLI when
working locally):

| Migration | Contents |
|---|---|
| `20261010000000_init_v1.sql` | v1 schema (SPEC §4): materias, temas, fuentes, chunks, quizzes, preguntas, intentos, respuestas, errores |
| `20261010000001_fix_updated_at_search_path.sql` | `set_updated_at()` hardening |
| `20261010000002_match_chunks.sql` | pgvector similarity RPC (`match_chunks`) |
| `20261010000003_exam_analyses.sql` | exam analyses pending user confirmation |

TypeScript types in `src/lib/supabase/types.ts` are generated from the live
schema (`generate_typescript_types`, schema `public`); regenerate them when
the schema changes instead of hand-editing the generated core.

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | yes | Project URL, e.g. `https://qrpnqcfurgtvlerqjcuv.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | Publishable/anon key (safe for the browser; RLS protects rows) |
| `AI_KEY_ENCRYPTION_KEY` | yes (for BYOK) | Base64-encoded 32-byte master key. Generate with `openssl rand -base64 32`. Server-only, never committed. |

See `.env.example`. Without the Supabase variables the app still builds/runs
in a limited local mode, but auth, persistence and BYOK require them.

## AI provider configuration (BYOK)

In **Settings** each user configures an OpenAI-compatible endpoint:

- **Base URL**, **chat model**, **vision model** (OCR) and **embedding model**
- Example (OpenRouter): base URL `https://openrouter.ai/api/v1`, then pick
  your chat/vision/embedding model IDs from that provider and paste your API key.
- The embedding model must produce **1536-dimensional** vectors (fixed v1
  schema). The key is stored encrypted (`AI_KEY_ENCRYPTION_KEY`) and is
  write-only from the browser's perspective.

## Project structure

```
src/
  app/            pages + API routes (ai-config, ingest, quizzes, exams)
  components/     LocaleProvider, Workspace (Obsidian-style), …
  i18n/           EN/ES dictionaries
  lib/
    supabase/     browser/server clients, env, generated Database types
    data/         server DAL (e.g. user_ai_config)
    ingest/       chunking, PDF text extraction, image OCR, pipeline
    quiz/         grounded generation + grading
    exam/         exam-attempt analysis
    ai/           OpenAI-compatible client + key crypto
    store.ts      subjects store (Supabase when signed in, localStorage otherwise)
supabase/migrations/
```

## Deployment notes

The Vercel project exists but is **not yet linked to this GitHub repo**, so
automatic deploys on push are still pending GitHub-integration setup. Until
then, deploy manually with `vercel` or link the project from the Vercel dashboard.

## Hackathon status / known limitations

- **PDFs**: text-layer PDFs are extracted natively (`unpdf`). Scanned/image-only
  PDFs have no OCR fallback yet — upload them as images instead (OCR runs through
  your BYOK vision model).
- **Exam analyses**: the analyze/confirm API exists; reviewing and confirming an
  analysis from the UI is still pending.
- No demo/seed data: anonymous visitors are redirected to `/login`, and an
  authenticated user with no subjects sees an empty dashboard.
- Supabase email confirmation must be off (or handled in the login flow) for
  fresh sign-ups to sign in immediately.

## Demo flow (hackathon)

Prod: https://wanna-learn-alpha.vercel.app — verify anytime with
`node scripts/smoke.mjs` (no deps, Node ≥ 18).

1. **Sign up** in prod. For an instant session, Supabase email confirmation
   must be **OFF** (dashboard → Auth → Providers → Email):
   https://supabase.com/dashboard/project/qrpnqcfurgtvlerqjcuv
2. **Settings (BYOK):** paste your own OpenRouter key (never commit it or
   put it in chat) and set exactly:
   - Base URL: `https://openrouter.ai/api/v1`
   - Chat model: `openai/gpt-4o-mini`
   - Vision model: `openai/gpt-4o-mini`
   - Embedding model: `openai/text-embedding-3-small` (1536 dims)
3. **Create a subject**, then a **`.md` note** in the Live Preview editor.
4. **Upload a PDF / exam image** with its topic + tags so chunks are grounded.
5. **Generate a quiz: 3 MCQ questions.** Budget prudence: ~1 call to test the
   Settings connection, 1 embedding batch on ingest, 1 generate call — use
   MCQ only and avoid fill-in-the-blank judging (extra judge calls).
6. Answer the quiz and open the **error-patterns view** to show which
   concepts were missed, with sources cited per question.
