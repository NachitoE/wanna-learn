# Wanna Learn

Wanna Learn is a study app where subjects (workspaces) contain notes,
uploaded PDFs, and exam images. Quizzes are generated only from the files
the user uploads, using an AI API key that the user provides (BYOK).

## Stack

- Next.js 16 (App Router) deployed on Vercel, with React 19.
- Supabase: Postgres with pgvector, Storage, and Auth.
- AI: any OpenAI-compatible provider configured by each user in Settings;
  API keys are encrypted on the server and are not sent back to the browser.

## Run locally

```bash
npm install
cp .env.example .env.local   # then fill in the three variables below
npm run dev                  # http://localhost:3000
```

The migrations in `supabase/migrations/` are already applied to the hosted
Supabase project. To create your own Supabase project, apply them in order.

## Environment variables

| Variable | Description |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon/publishable key. |
| `AI_KEY_ENCRYPTION_KEY` | Server-only key (base64, 32 random bytes) used to encrypt users' AI keys. |

## Demo flow (hackathon)

Production: https://wanna-learn-alpha.vercel.app

For instant signup, email confirmation must be off in Supabase
(Auth > Providers > Email) for project `qrpnqcfurgtvlerqjcuv`.

In Settings, for OpenRouter use:

- Base URL: `https://openrouter.ai/api/v1`
- Chat model: `openai/gpt-4o-mini`
- Vision model: `openai/gpt-4o-mini`
- Embedding model: `openai/text-embedding-3-small` (1536 dimensions)

Then:

1. Create a subject.
2. Add a note, or upload a PDF or exam image with a topic and tags.
3. Generate a quiz with 3 multiple-choice questions.

Request budget: 1 connection test, 1 embedding batch, and 1 generate call;
use multiple choice and avoid fill-in-the-blank judging, which adds calls.

## Scripts

```bash
npm run dev
npm run build
npm run lint
node scripts/smoke.mjs [baseUrl]   # default: production URL above
```

## Limitations

- Scanned PDFs need Vision OCR: image-only PDFs have no text layer to extract.
- Exam review UI exists; check its current state before relying on it.
- No GitHub auto-deploy until the Vercel GitHub integration is installed.
- No Tesseract OCR fallback is included.

Product decisions are documented in [SPEC.md](SPEC.md).
