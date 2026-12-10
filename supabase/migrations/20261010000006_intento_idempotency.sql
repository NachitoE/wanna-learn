-- Intent idempotency: a lost response + manual retry (or a double-tab)
-- must not insert a second intento/respuestas/errores set for one attempt.
alter table public.intentos
  add column if not exists idempotency_key text;

create unique index if not exists intentos_user_idempotency_key_unique
  on public.intentos (user_id, idempotency_key)
  where idempotency_key is not null;
