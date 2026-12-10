-- Wanna Learn v1 — exam_analyses (SPEC §10 / §13 criterio 6).
-- Análisis de un intento de examen (fuente tipo 'examen') generado por IA.
-- Queda en estado 'pendiente' hasta que el usuario lo revisa y confirma;
-- recién al confirmar se crean filas en public.errores (origen 'examen').
-- Sin unique sobre fuente_id: una misma fuente puede analizarse varias
-- veces a lo largo del tiempo (reintentos / nueva foto del examen).

create table if not exists public.exam_analyses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  materia_id uuid not null references public.materias (id) on delete cascade,
  fuente_id uuid not null references public.fuentes (id) on delete cascade,
  items jsonb not null default '[]'::jsonb,
  estado text not null default 'pendiente'
    check (estado in ('pendiente', 'confirmado')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists exam_analyses_fuente_id_idx on public.exam_analyses (fuente_id);
create index if not exists exam_analyses_materia_id_idx on public.exam_analyses (materia_id);
create index if not exists exam_analyses_user_id_idx on public.exam_analyses (user_id);
create index if not exists exam_analyses_estado_idx on public.exam_analyses (estado);

-- updated_at automático (función creada en 20261010000000_init_v1.sql)
drop trigger if exists exam_analyses_set_updated_at on public.exam_analyses;
create trigger exam_analyses_set_updated_at before update on public.exam_analyses
  for each row execute function public.set_updated_at();

-- RLS: cada usuario ve solo lo suyo (user_id = auth.uid()), igual que el resto.
alter table public.exam_analyses enable row level security;

drop policy if exists exam_analyses_select_own on public.exam_analyses;
create policy exam_analyses_select_own on public.exam_analyses
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists exam_analyses_insert_own on public.exam_analyses;
create policy exam_analyses_insert_own on public.exam_analyses
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists exam_analyses_update_own on public.exam_analyses;
create policy exam_analyses_update_own on public.exam_analyses
  for update to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists exam_analyses_delete_own on public.exam_analyses;
create policy exam_analyses_delete_own on public.exam_analyses
  for delete to authenticated using (auth.uid() = user_id);

grant select, insert, update, delete on public.exam_analyses to authenticated;
grant all on public.exam_analyses to service_role;
