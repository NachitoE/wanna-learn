-- Wanna Learn v1 — initial schema (SPEC §4/§5)
-- Multiusuario: todas las tablas llevan user_id (FK auth.users) + RLS user_id = auth.uid().
-- pgvector: una sola dimensión por despliegue, vector(1536) (SPEC §5).

set search_path = public, extensions;

create extension if not exists pgcrypto with schema extensions;
create extension if not exists vector with schema extensions;

-- updated_at automático -------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- materias --------------------------------------------------------------------
create table if not exists public.materias (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  nombre text not null,
  descripcion text,
  color text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- temas -----------------------------------------------------------------------
create table if not exists public.temas (
  id uuid primary key default gen_random_uuid(),
  materia_id uuid not null references public.materias (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  titulo text not null,
  orden int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists temas_materia_id_idx on public.temas (materia_id);
create index if not exists temas_user_id_idx on public.temas (user_id);

-- fuentes ---------------------------------------------------------------------
create table if not exists public.fuentes (
  id uuid primary key default gen_random_uuid(),
  tema_id uuid references public.temas (id) on delete set null,
  materia_id uuid not null references public.materias (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  tipo text not null check (tipo in ('nota', 'pdf', 'imagen', 'examen')),
  titulo text not null default '',
  storage_path text,
  md_content text,
  extracted_md text,
  estado_ingesta text not null default 'pendiente'
    check (estado_ingesta in ('pendiente', 'procesando', 'lista', 'error')),
  error_ingesta text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists fuentes_tema_id_idx on public.fuentes (tema_id);
create index if not exists fuentes_materia_id_idx on public.fuentes (materia_id);
create index if not exists fuentes_user_id_idx on public.fuentes (user_id);

-- nota_links (se deriva parseando [[wikilinks]] al guardar una nota) ----------
create table if not exists public.nota_links (
  id uuid primary key default gen_random_uuid(),
  fuente_id uuid not null references public.fuentes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  materia_id uuid not null references public.materias (id) on delete cascade,
  target_titulo_normalizado text not null,
  created_at timestamptz not null default now(),
  unique (fuente_id, materia_id, target_titulo_normalizado)
);
create index if not exists nota_links_fuente_id_idx on public.nota_links (fuente_id);
create index if not exists nota_links_materia_target_idx
  on public.nota_links (materia_id, target_titulo_normalizado);

-- chunks (RAG pgvector) --------------------------------------------------------
create table if not exists public.chunks (
  id uuid primary key default gen_random_uuid(),
  fuente_id uuid not null references public.fuentes (id) on delete cascade,
  tema_id uuid references public.temas (id) on delete set null,
  materia_id uuid not null references public.materias (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  contenido text not null,
  orden int not null default 0,
  embedding_model text,
  embedding vector(1536),
  created_at timestamptz not null default now()
);
create index if not exists chunks_fuente_id_idx on public.chunks (fuente_id);
create index if not exists chunks_tema_id_idx on public.chunks (tema_id);
create index if not exists chunks_materia_id_idx on public.chunks (materia_id);
create index if not exists chunks_user_id_idx on public.chunks (user_id);
create index if not exists chunks_embedding_hnsw_idx
  on public.chunks using hnsw (embedding vector_cosine_ops)
  with (m = 16, ef_construction = 64);

-- user_ai_config (BYOK; la key viaja cifrada AES-256-GCM, SPEC §5) -------------
create table if not exists public.user_ai_config (
  user_id uuid primary key references auth.users (id) on delete cascade,
  locale text not null default 'en' check (locale in ('en', 'es')),
  base_url text,
  modelo_chat text,
  modelo_vision text,
  modelo_embedding text,
  embedding_dim int default 1536 check (embedding_dim is null or embedding_dim = 1536),
  api_key_cifrada text,
  api_key_iv text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- quizzes ---------------------------------------------------------------------
create table if not exists public.quizzes (
  id uuid primary key default gen_random_uuid(),
  materia_id uuid not null references public.materias (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  titulo text not null default '',
  dificultad text
    check (dificultad in ('facil', 'estandar', 'dificil', 'easy', 'standard', 'hard')),
  idioma text not null default 'en' check (idioma in ('en', 'es')),
  prompt_foco text,
  config jsonb not null default '{}'::jsonb,
  fuente_ids jsonb not null default '[]'::jsonb,
  tema_ids jsonb not null default '[]'::jsonb,
  estado text not null default 'generando'
    check (estado in ('generando', 'listo', 'error')),
  error_generacion text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists quizzes_materia_id_idx on public.quizzes (materia_id);
create index if not exists quizzes_user_id_idx on public.quizzes (user_id);

-- preguntas -------------------------------------------------------------------
create table if not exists public.preguntas (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null references public.quizzes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  tipo text not null check (tipo in ('mcq', 'vf', 'fill')),
  enunciado text not null,
  opciones jsonb,
  respuesta_correcta jsonb,
  aceptadas jsonb,
  explicacion text,
  concepto text,
  chunk_ids jsonb not null default '[]'::jsonb,
  orden int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists preguntas_quiz_id_idx on public.preguntas (quiz_id);
create index if not exists preguntas_user_id_idx on public.preguntas (user_id);

-- intentos --------------------------------------------------------------------
create table if not exists public.intentos (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null references public.quizzes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  puntaje_pct numeric(5, 2) check (puntaje_pct is null or (puntaje_pct >= 0 and puntaje_pct <= 100)),
  iniciado_en timestamptz not null default now(),
  finalizado_en timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists intentos_quiz_id_idx on public.intentos (quiz_id);
create index if not exists intentos_user_id_idx on public.intentos (user_id);

-- respuestas_intento ----------------------------------------------------------
create table if not exists public.respuestas_intento (
  id uuid primary key default gen_random_uuid(),
  intento_id uuid not null references public.intentos (id) on delete cascade,
  pregunta_id uuid not null references public.preguntas (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  respuesta_usuario jsonb,
  es_correcta boolean,
  metodo_correccion text check (metodo_correccion in ('regla', 'ia')),
  feedback text,
  concepto text,
  created_at timestamptz not null default now(),
  unique (intento_id, pregunta_id)
);
create index if not exists respuestas_intento_intento_id_idx
  on public.respuestas_intento (intento_id);
create index if not exists respuestas_intento_pregunta_id_idx
  on public.respuestas_intento (pregunta_id);
create index if not exists respuestas_intento_user_id_idx
  on public.respuestas_intento (user_id);

-- errores (patrones: origen quiz/examen; ref_id polimórfico sin FK) ----------
create table if not exists public.errores (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  materia_id uuid not null references public.materias (id) on delete cascade,
  tema_id uuid references public.temas (id) on delete set null,
  concepto text,
  origen text not null check (origen in ('quiz', 'examen')),
  ref_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists errores_materia_id_idx on public.errores (materia_id);
create index if not exists errores_tema_id_idx on public.errores (tema_id);
create index if not exists errores_user_id_idx on public.errores (user_id);
create index if not exists errores_user_concepto_idx on public.errores (user_id, concepto);

-- triggers updated_at ----------------------------------------------------------
drop trigger if exists materias_set_updated_at on public.materias;
create trigger materias_set_updated_at before update on public.materias
  for each row execute function public.set_updated_at();

drop trigger if exists temas_set_updated_at on public.temas;
create trigger temas_set_updated_at before update on public.temas
  for each row execute function public.set_updated_at();

drop trigger if exists fuentes_set_updated_at on public.fuentes;
create trigger fuentes_set_updated_at before update on public.fuentes
  for each row execute function public.set_updated_at();

drop trigger if exists user_ai_config_set_updated_at on public.user_ai_config;
create trigger user_ai_config_set_updated_at before update on public.user_ai_config
  for each row execute function public.set_updated_at();

drop trigger if exists quizzes_set_updated_at on public.quizzes;
create trigger quizzes_set_updated_at before update on public.quizzes
  for each row execute function public.set_updated_at();

drop trigger if exists preguntas_set_updated_at on public.preguntas;
create trigger preguntas_set_updated_at before update on public.preguntas
  for each row execute function public.set_updated_at();

-- RLS: cada usuario ve solo lo suyo (user_id = auth.uid()) ---------------------
do $$
declare
  t text;
  tablas text[] := array[
    'materias', 'temas', 'fuentes', 'nota_links', 'chunks', 'user_ai_config',
    'quizzes', 'preguntas', 'intentos', 'respuestas_intento', 'errores'
  ];
begin
  foreach t in array tablas loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_select_own', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using (auth.uid() = user_id)',
      t || '_select_own', t);
    execute format('drop policy if exists %I on public.%I', t || '_insert_own', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated with check (auth.uid() = user_id)',
      t || '_insert_own', t);
    execute format('drop policy if exists %I on public.%I', t || '_update_own', t);
    execute format(
      'create policy %I on public.%I for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)',
      t || '_update_own', t);
    execute format('drop policy if exists %I on public.%I', t || '_delete_own', t);
    execute format(
      'create policy %I on public.%I for delete to authenticated using (auth.uid() = user_id)',
      t || '_delete_own', t);
  end loop;
end;
$$;

grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;

-- Storage: bucket privado 'fuentes' -------------------------------------------
-- Paths: {user_id}/{materia_id}/fuentes/{fuente_id}/original.* y
--        {user_id}/{materia_id}/embeds/{archivo}  (SPEC §4)
insert into storage.buckets (id, name, public)
values ('fuentes', 'fuentes', false)
on conflict (id) do nothing;

drop policy if exists fuentes_storage_select_own on storage.objects;
create policy fuentes_storage_select_own on storage.objects
  for select to authenticated
  using (bucket_id = 'fuentes' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists fuentes_storage_insert_own on storage.objects;
create policy fuentes_storage_insert_own on storage.objects
  for insert to authenticated
  with check (bucket_id = 'fuentes' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists fuentes_storage_update_own on storage.objects;
create policy fuentes_storage_update_own on storage.objects
  for update to authenticated
  using (bucket_id = 'fuentes' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'fuentes' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists fuentes_storage_delete_own on storage.objects;
create policy fuentes_storage_delete_own on storage.objects
  for delete to authenticated
  using (bucket_id = 'fuentes' and (storage.foldername(name))[1] = auth.uid()::text);
