-- 차계부 가족 공유용 Supabase 설정
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여 넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전하도록 작성했습니다.

create extension if not exists pgcrypto with schema extensions;

-- 가족(household)
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default '우리 집',
  invite_code text not null unique,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- 가족 구성원
create table if not exists public.members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (household_id, user_id)
);

-- 기록 (차, 주행거리, 정비 항목, 정비 기록, 주유, 주행). 앱의 기록 하나 = 한 줄.
create table if not exists public.entries (
  household_id uuid not null references public.households(id) on delete cascade,
  id text not null,
  kind text not null check (kind in ('vehicle', 'reading', 'item', 'record', 'fuel', 'trip', 'station')),
  data jsonb,
  deleted boolean not null default false,
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now(),
  primary key (household_id, id)
);
create index if not exists entries_sync_idx on public.entries (household_id, updated_at);
-- 이미 만든 표에도 새 기록 종류(station = 내 주유소)를 허용
alter table public.entries drop constraint if exists entries_kind_check;
alter table public.entries add constraint entries_kind_check
  check (kind in ('vehicle', 'reading', 'item', 'record', 'fuel', 'trip', 'station'));

-- 저장할 때마다 서버 시각과 저장한 사람을 기록 (동기화 기준)
create or replace function public.touch_entry() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists entries_touch on public.entries;
create trigger entries_touch before insert or update on public.entries
  for each row execute function public.touch_entry();

-- 지금 로그인한 사람이 그 가족의 구성원인지
create or replace function public.is_member(h uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.members where household_id = h and user_id = auth.uid());
$$;

-- 보안 규칙(RLS): 같은 가족 구성원만 읽고 쓸 수 있음
alter table public.households enable row level security;
alter table public.members enable row level security;
alter table public.entries enable row level security;

drop policy if exists "household: members read" on public.households;
create policy "household: members read" on public.households for select to authenticated using (public.is_member(id));

drop policy if exists "members: members read" on public.members;
create policy "members: members read" on public.members for select to authenticated using (public.is_member(household_id));
drop policy if exists "members: leave" on public.members;
create policy "members: leave" on public.members for delete to authenticated using (user_id = auth.uid());

drop policy if exists "entries: members read" on public.entries;
create policy "entries: members read" on public.entries for select to authenticated using (public.is_member(household_id));
drop policy if exists "entries: members insert" on public.entries;
create policy "entries: members insert" on public.entries for insert to authenticated with check (public.is_member(household_id));
drop policy if exists "entries: members update" on public.entries;
create policy "entries: members update" on public.entries for update to authenticated
  using (public.is_member(household_id)) with check (public.is_member(household_id));
-- 삭제는 행을 지우지 않고 deleted = true 로 표시합니다(다른 휴대폰에 삭제를 전달하기 위해). 그래서 delete 규칙은 두지 않습니다.

-- 새 가족 만들기: 8자리 초대 코드를 만들어 돌려줍니다
create or replace function public.create_household(p_name text) returns public.households
language plpgsql security definer set search_path = public as $$
declare
  h public.households;
  code text;
  b bytea;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 헷갈리는 O/0, I/1 제외
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  loop
    b := extensions.gen_random_bytes(8);
    code := '';
    for i in 0..7 loop
      code := code || substr(alphabet, (get_byte(b, i) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.households where invite_code = code);
  end loop;
  insert into public.households (name, invite_code, created_by)
    values (coalesce(nullif(trim(p_name), ''), '우리 집'), code, auth.uid())
    returning * into h;
  insert into public.members (household_id, user_id) values (h.id, auth.uid());
  return h;
end $$;

-- 초대 코드로 가족에 참여하기
create or replace function public.join_household(p_code text) returns public.households
language plpgsql security definer set search_path = public as $$
declare
  h public.households;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into h from public.households where invite_code = upper(trim(p_code));
  if not found then raise exception 'invalid code'; end if;
  insert into public.members (household_id, user_id) values (h.id, auth.uid()) on conflict do nothing;
  return h;
end $$;

revoke execute on function public.create_household(text) from public, anon;
revoke execute on function public.join_household(text) from public, anon;
grant execute on function public.create_household(text) to authenticated;
grant execute on function public.join_household(text) to authenticated;
revoke execute on function public.is_member(uuid) from public, anon;
grant execute on function public.is_member(uuid) to authenticated;

grant select on public.households to authenticated;
grant select, delete on public.members to authenticated;
grant select, insert, update on public.entries to authenticated;

-- ───────── 2026-12 추가: 초대 코드 바꾸기 · 가족 내보내기 · 계정 삭제 시 가족 기록 보존 ─────────
-- (이 파일 전체를 다시 실행해도 안전합니다)

-- 가족을 만든 사람이 계정을 지워도 가족 기록은 남도록
alter table public.households alter column created_by drop not null;
alter table public.households drop constraint if exists households_created_by_fkey;
alter table public.households add constraint households_created_by_fkey
  foreign key (created_by) references auth.users(id) on delete set null;

-- 8자리 초대 코드 만들기
create or replace function public.new_invite_code() returns text
language plpgsql volatile set search_path = public as $$
declare
  code text;
  b bytea;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
begin
  loop
    b := extensions.gen_random_bytes(8);
    code := '';
    for i in 0..7 loop
      code := code || substr(alphabet, (get_byte(b, i) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.households where invite_code = code);
  end loop;
  return code;
end $$;

-- 관리할 수 있는 사람: 가족을 만든 사람(만든 사람 계정이 없어졌으면 구성원 누구나)
create or replace function public.can_manage(h uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (
    select 1 from public.households
    where id = h and (created_by = auth.uid() or (created_by is null and public.is_member(h)))
  );
$$;

-- 가족 구성원 목록(이메일 포함). 같은 가족만 볼 수 있음
create or replace function public.household_members(h uuid)
returns table (user_id uuid, email text, joined_at timestamptz, is_creator boolean)
language sql security definer stable set search_path = public as $$
  select m.user_id, u.email::text, m.joined_at, (hh.created_by = m.user_id)
  from public.members m
  join auth.users u on u.id = m.user_id
  join public.households hh on hh.id = m.household_id
  where m.household_id = h and public.is_member(h)
  order by m.joined_at;
$$;

-- 초대 코드 바꾸기(예전 코드는 더 이상 쓸 수 없음)
create or replace function public.rotate_invite(h uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  code text;
begin
  if not public.can_manage(h) then raise exception 'not allowed'; end if;
  code := public.new_invite_code();
  update public.households set invite_code = code where id = h;
  return code;
end $$;

-- 구성원 내보내기(본인은 '공유 끄기'로 나감)
create or replace function public.remove_member(h uuid, u uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage(h) then raise exception 'not allowed'; end if;
  if u = auth.uid() then raise exception 'cannot remove self'; end if;
  delete from public.members where household_id = h and user_id = u;
end $$;

revoke execute on function public.new_invite_code() from public, anon, authenticated;
revoke execute on function public.can_manage(uuid) from public, anon;
revoke execute on function public.household_members(uuid) from public, anon;
revoke execute on function public.rotate_invite(uuid) from public, anon;
revoke execute on function public.remove_member(uuid, uuid) from public, anon;
grant execute on function public.can_manage(uuid) to authenticated;
grant execute on function public.household_members(uuid) to authenticated;
grant execute on function public.rotate_invite(uuid) to authenticated;
grant execute on function public.remove_member(uuid, uuid) to authenticated;
