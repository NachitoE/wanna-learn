-- Wanna Learn v1 — match_chunks RPC for RAG retrieval (SPEC §7).
-- Cosine similarity search over chunks.embedding (vector(1536), pgvector in
-- the `extensions` schema), scoped to a materia and optionally filtered by
-- fuente_ids / tema_ids. security invoker: RLS on public.chunks still applies,
-- so a user only ever retrieves their own chunks.

create or replace function public.match_chunks(
  query_embedding extensions.vector(1536),
  p_materia_id uuid,
  p_fuente_ids uuid[] default null,
  p_tema_ids uuid[] default null,
  p_match_count int default 16
)
returns table (
  id uuid,
  fuente_id uuid,
  tema_id uuid,
  contenido text,
  orden int,
  similarity float8
)
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select
    c.id,
    c.fuente_id,
    c.tema_id,
    c.contenido,
    c.orden,
    1 - (c.embedding <=> query_embedding) as similarity
  from public.chunks c
  where c.materia_id = p_materia_id
    and c.embedding is not null
    and (
      p_fuente_ids is null
      or cardinality(p_fuente_ids) = 0
      or c.fuente_id = any (p_fuente_ids)
    )
    and (
      p_tema_ids is null
      or cardinality(p_tema_ids) = 0
      or c.tema_id = any (p_tema_ids)
    )
  order by c.embedding <=> query_embedding
  limit greatest(coalesce(p_match_count, 16), 0);
$$;

grant execute on function public.match_chunks(
  extensions.vector, uuid, uuid[], uuid[], int
) to authenticated, service_role;
