-- Wanna Learn — grant hardening (RLS audit P1-1 / P1-3 / P1-5).
--
-- Why:
-- * P1-1 (anon): `anon` must have no table access at all. RLS policies only
--   grant rows to `authenticated`, but Supabase default privileges can drift
--   and silently hand `anon` grants on current/future tables. Revoke
--   everything from `anon` on every public table so the effective access is
--   only what the explicit `authenticated` grants + RLS policies allow.
-- * P1-3 (authenticated): only SELECT/INSERT/UPDATE/DELETE are intended for
--   `authenticated` (see 000000). TRUNCATE bypasses RLS entirely (it is not
--   row-level), and REFERENCES/TRIGGER are never needed by app clients, so
--   revoke them explicitly; authenticated DML below stays intact.
-- * P1-5 (match_chunks): Postgres grants EXECUTE on every new function to
--   PUBLIC by default, which (on top of the explicit grants in 000002) would
--   let `anon` call the RPC. Revoking from PUBLIC removes that implicit
--   access while keeping the explicit EXECUTE grants to `authenticated`
--   (user-JWT RAG calls) and `service_role` untouched.
--
-- Deferred (P1-2): column-level revocation of the BYOK cipher columns
-- (user_ai_config.api_key_cifrada / api_key_iv) is intentionally NOT done
-- here. The server reads the cipher through the user-JWT Supabase client
-- (which RLS-scopes to the owner's row) to decrypt BYOK keys today, so
-- revoking those columns from `authenticated` would break AI config loads.
-- Revisit once cipher reads move to a service_role-only path.
--
-- Note on future tables: these REVOKEs cover tables that exist now. New
-- tables created later can still pick up grants from default privileges, so
-- re-running/auditing default privileges is needed whenever a table is added.

revoke all on all tables in schema public from anon;

revoke truncate, references, trigger on all tables in schema public from authenticated;

-- Exact signature from 20261010000002_match_chunks.sql:
--   match_chunks(extensions.vector(1536), uuid, uuid[], uuid[], int)
-- Function identity ignores the vector typmod, and `int` is `integer`.
revoke execute on function public.match_chunks(extensions.vector, uuid, uuid[], uuid[], integer) from public;

-- Verification on the live DB showed Supabase default privileges had ALSO
-- granted EXECUTE to `anon` explicitly (proacl: anon=X/postgres), so the
-- PUBLIC revoke alone left anon_exec=true. Revoke it explicitly too;
-- `authenticated` and `service_role` keep their grants from 000002.
revoke execute on function public.match_chunks(extensions.vector, uuid, uuid[], uuid[], integer) from anon;
