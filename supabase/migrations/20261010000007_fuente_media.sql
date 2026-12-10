-- Fuente media: allow image/video/gif uploads as tipo 'media'.
-- The original check in 20261010000000_init_v1.sql was an unnamed inline
-- constraint on fuentes.tipo, so Postgres auto-named it fuentes_tipo_check.
alter table public.fuentes
  drop constraint if exists fuentes_tipo_check;

alter table public.fuentes
  add constraint fuentes_tipo_check
  check (tipo in ('nota', 'pdf', 'imagen', 'examen', 'media'));
