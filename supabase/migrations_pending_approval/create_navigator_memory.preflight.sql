-- Read-only. All checks must be true before applying create_navigator_memory.sql.
with expected(table_name, column_name, type_name) as (
  values
    ('chatbot_sessions', 'id', 'uuid'), ('chatbot_sessions', 'user_id', 'text'), ('chatbot_sessions', 'case_id', 'uuid'),
    ('chatbot_messages', 'id', 'uuid'), ('chatbot_messages', 'user_id', 'text'), ('chatbot_messages', 'session_id', 'uuid'),
    ('chatbot_messages', 'role', 'text'),
    ('navigator_matters', 'id', 'uuid'), ('navigator_matters', 'account_id', 'uuid'),
    ('accounts', 'id', 'uuid'), ('accounts', 'firebase_uid', 'text'), ('accounts', 'status', 'text')
)
select 'column:' || e.table_name || '.' || e.column_name as check_name,
  exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = to_regclass(format('public.%I', e.table_name)) and a.attname = e.column_name
      and not a.attisdropped and a.atttypid = to_regtype(e.type_name)
  ) as ok
from expected e
union all
select 'roles', (select count(*) = 3 from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role'))
union all
select 'memory_not_installed', to_regclass('public.navigator_memory') is null
  and to_regprocedure('public.navigator_memory_apply(text,uuid,jsonb)') is null
  and to_regprocedure('public.navigator_memory_forget_chain(text,uuid)') is null
  and to_regprocedure('public.navigator_memory_clear_deleted_source()') is null;
