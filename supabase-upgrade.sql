-- Upgrade the existing КРУГ schema. Run against the existing project as postgres.
-- This migration keeps rows and auth users, replaces permissions on the four КРУГ tables,
-- and adds RPCs used by the updated app. Disable public signup in Auth settings.
begin;

alter table public.profiles enable row level security;
alter table public.chats enable row level security;
alter table public.chat_members enable row level security;
alter table public.messages enable row level security;

create or replace function public.krug_is_member(target_chat uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.chat_members m
    where m.chat_id = target_chat and m.user_id = (select auth.uid())
  );
$$;

do $$
declare policy record;
begin
  for policy in
    select tablename, policyname from pg_catalog.pg_policies
    where schemaname = 'public' and tablename in ('profiles', 'chats', 'chat_members', 'messages')
  loop
    execute format('drop policy %I on public.%I', policy.policyname, policy.tablename);
  end loop;
end
$$;

revoke all on public.profiles, public.chats, public.chat_members, public.messages
  from public, anon, authenticated;
grant select on public.profiles, public.chats, public.chat_members, public.messages to authenticated;
grant insert (id, username), update (username) on public.profiles to authenticated;
grant insert (chat_id, sender_id, content) on public.messages to authenticated;

-- Some existing versions use a sequence for messages.id.
do $$
declare sequence_name text := pg_get_serial_sequence('public.messages', 'id');
begin
  if sequence_name is not null then
    execute format('grant usage on sequence %s to authenticated', sequence_name);
  end if;
end
$$;

create policy krug_profiles_read on public.profiles for select to authenticated using (true);
create policy krug_profiles_insert on public.profiles for insert to authenticated
  with check (id = (select auth.uid()) and char_length(btrim(username)) between 1 and 40);
create policy krug_profiles_update on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()) and char_length(btrim(username)) between 1 and 40);
create policy krug_chats_read on public.chats for select to authenticated
  using (public.krug_is_member(id));
create policy krug_members_read on public.chat_members for select to authenticated
  using (public.krug_is_member(chat_id));
create policy krug_messages_read on public.messages for select to authenticated
  using (public.krug_is_member(chat_id));
create policy krug_messages_insert on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid()) and public.krug_is_member(chat_id)
    and char_length(btrim(content)) between 1 and 10000
  );

create index if not exists krug_messages_history on public.messages (chat_id, created_at desc, id desc);
create index if not exists krug_members_user on public.chat_members (user_id, chat_id);

create or replace function public.krug_chat_list()
returns table (id uuid, name text, created_by uuid, last_content text, last_at timestamptz)
language sql stable security invoker set search_path = ''
as $$
  select c.id, c.name::text, c.created_by, m.content::text, m.created_at::timestamptz
  from public.chats c
  join public.chat_members member on member.chat_id = c.id and member.user_id = (select auth.uid())
  left join lateral (
    select message.content, message.created_at
    from public.messages message where message.chat_id = c.id
    order by message.created_at desc, message.id desc limit 1
  ) m on true
  order by coalesce(m.created_at, c.created_at) desc, c.id;
$$;

create or replace function public.krug_add_members(target_chat uuid, member_ids uuid[])
returns void language plpgsql security definer set search_path = ''
as $$
declare actor uuid := auth.uid();
begin
  if actor is null or not exists (
    select 1 from public.chats c join public.chat_members m on m.chat_id = c.id
    where c.id = target_chat and c.created_by = actor and m.user_id = actor
  ) then
    raise exception 'Добавлять участников может создатель чата.' using errcode = '42501';
  end if;
  if coalesce(cardinality(member_ids), 0) not between 1 and 50
    or exists (
      select 1 from unnest(member_ids) requested(id)
      where not exists (select 1 from public.profiles p where p.id = requested.id)
    ) then
    raise exception 'Выбери от 1 до 50 существующих участников.' using errcode = '22023';
  end if;
  insert into public.chat_members (chat_id, user_id)
  select target_chat, id from unnest(member_ids) requested(id)
  on conflict do nothing;
end;
$$;

create or replace function public.krug_create_chat(chat_name text, member_ids uuid[])
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  new_chat uuid;
begin
  if actor is null or not exists (select 1 from public.profiles p where p.id = actor) then
    raise exception 'Сначала создай профиль.' using errcode = '42501';
  end if;
  if chat_name is null or char_length(btrim(chat_name)) not between 1 and 100
    or not exists (select 1 from unnest(member_ids) requested(id) where id <> actor) then
    raise exception 'Укажи название и выбери хотя бы одного участника.' using errcode = '22023';
  end if;
  insert into public.chats (name, created_by)
  values (btrim(chat_name), actor) returning id into new_chat;
  insert into public.chat_members (chat_id, user_id) values (new_chat, actor);
  perform public.krug_add_members(new_chat, member_ids);
  return new_chat;
end;
$$;

do $$
declare signature regprocedure;
begin
  for signature in
    select p.oid::regprocedure from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'create_chat'
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', signature);
  end loop;
end
$$;

revoke execute on function public.krug_is_member(uuid), public.krug_chat_list(),
  public.krug_add_members(uuid, uuid[]), public.krug_create_chat(text, uuid[]) from public, anon;
grant execute on function public.krug_is_member(uuid), public.krug_chat_list(),
  public.krug_add_members(uuid, uuid[]), public.krug_create_chat(text, uuid[]) to authenticated;

do $$
begin
  if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime' and not puballtables)
    and not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
    ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end
$$;

notify pgrst, 'reload schema';
commit;
