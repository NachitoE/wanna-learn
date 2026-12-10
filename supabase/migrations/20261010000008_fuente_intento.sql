-- Fuente intento: allow a student's attempt at an exam as tipo 'intento'.
-- 'examen' remains the exam paper itself (la consigna); 'intento' is a
-- student's attempt at that exam. The check in 20261010000007_fuente_media.sql
-- was the current definition of fuentes_tipo_check.
alter table public.fuentes
  drop constraint if exists fuentes_tipo_check;

alter table public.fuentes
  add constraint fuentes_tipo_check
  check (tipo in ('nota', 'pdf', 'imagen', 'examen', 'media', 'intento'));
