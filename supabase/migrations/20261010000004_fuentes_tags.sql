-- Fuentes tags (Obsidian-style labels synced with tema assignment)
alter table public.fuentes
  add column if not exists tags text[] not null default '{}';

create index if not exists fuentes_tags_gin
  on public.fuentes using gin (tags);
