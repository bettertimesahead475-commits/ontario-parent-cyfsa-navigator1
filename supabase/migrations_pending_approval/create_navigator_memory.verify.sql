-- Read-only. All checks must be true after applying create_navigator_memory.sql.
with memory as (
  select * from pg_catalog.pg_class where oid = to_regclass('public.navigator_memory')
), expected_rpc(signature, expected_return) as (
  values ('public.navigator_memory_apply(text,uuid,jsonb)', 'public.navigator_memory'),
    ('public.navigator_memory_forget_chain(text,uuid)', 'integer')
)
select 'owner_access' as check_name, exists (
  select 1 from memory m
  where m.relrowsecurity and not m.relforcerowsecurity
    and (select count(*) = 2 and bool_and(
        p.polcmd in ('r', 'd') and p.polroles = array[to_regrole('service_role')::oid]
          and pg_get_expr(p.polqual, p.polrelid) = 'true'
      ) and count(distinct p.polcmd) = 2
      from pg_catalog.pg_policy p where p.polrelid = m.oid)
    and has_table_privilege('service_role', m.oid, 'select')
    and has_table_privilege('service_role', m.oid, 'delete')
    and not has_table_privilege('service_role', m.oid, 'insert, update, truncate, references, trigger')
    and not has_table_privilege('anon', m.oid, 'select, insert, update, delete, truncate, references, trigger')
    and not has_table_privilege('authenticated', m.oid, 'select, insert, update, delete, truncate, references, trigger')
    and not exists (
      select 1 from aclexplode(m.relacl) acl
      where acl.grantee <> m.relowner and acl.grantee <> to_regrole('service_role')
    )
) as ok
union all
select 'rpc:' || e.signature, exists (
  select 1 from pg_catalog.pg_proc f cross join memory m
  where f.oid = to_regprocedure(e.signature) and f.proowner = m.relowner and f.prosecdef
    and f.prorettype = to_regtype(e.expected_return)
    and f.proretset = (e.expected_return = 'public.navigator_memory')
    and f.proconfig = array['search_path=pg_catalog, pg_temp']
    and has_function_privilege('service_role', f.oid, 'execute')
    and not has_function_privilege('anon', f.oid, 'execute')
    and not has_function_privilege('authenticated', f.oid, 'execute')
    and not exists (
      select 1 from aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) acl
      where acl.grantee <> f.proowner and acl.grantee <> to_regrole('service_role')
    )
)
from expected_rpc e
union all
select 'source_delete_cleanup', exists (
  select 1 from pg_catalog.pg_trigger t cross join memory m
  where t.tgrelid = m.oid and t.tgname = 'navigator_memory_clear_deleted_source' and t.tgenabled in ('O', 'A')
    and t.tgfoid = to_regprocedure('public.navigator_memory_clear_deleted_source()')
    and (select count(distinct c.confrelid) = 2 from pg_catalog.pg_constraint c
      where c.conrelid = m.oid and c.contype = 'f' and c.convalidated and c.confdeltype = 'n'
        and c.confrelid in (to_regclass('public.chatbot_sessions'), to_regclass('public.chatbot_messages')))
);
