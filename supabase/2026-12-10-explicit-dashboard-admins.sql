-- Run in the Supabase SQL editor. Existing admins keep their access.
-- To provision an admin, verify the intended account ID in Auth > Users, then run:
-- insert into public.admins (user_id) values ('<verified-user-uuid>') on conflict do nothing.

-- Provision admins explicitly in the SQL editor using the intended auth.users ID.
-- Keep the existing RPC name for dashboard clients.
create or replace function public.claim_admin() returns boolean
language sql stable set search_path = '' as $$
  select public.is_admin();
$$;
revoke all on function public.claim_admin() from public, anon;
grant execute on function public.claim_admin() to authenticated;

notify pgrst, 'reload schema';
