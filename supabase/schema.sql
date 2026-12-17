-- ============================================================
-- PR.Social Worker — skema antrean task (Supabase / PostgreSQL)
-- Jalankan seluruh file ini di Supabase → SQL Editor.
-- ============================================================

create extension if not exists pgcrypto;

create table if not exists public.tasks (
  id          uuid primary key default gen_random_uuid(),
  order_id    text not null unique,          -- ID order dari PR.Social
  url         text not null,                 -- link Instagram target
  action      text not null check (action in ('LIKE', 'FOLLOW')),
  account     text not null,                 -- username IG worker
  status      text not null default 'pending'
              check (status in ('pending', 'processing', 'done', 'failed', 'skipped')),
  worker      text,                          -- id extension yang mengerjakan
  reward      numeric(10, 4),
  error       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  claimed_at  timestamptz,
  finished_at timestamptz
);

create index if not exists tasks_status_created_idx
  on public.tasks (status, created_at);

-- Auto-update kolom updated_at
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists tasks_touch_updated_at on public.tasks;
create trigger tasks_touch_updated_at
  before update on public.tasks
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------------
-- RLS: Termux (insert/select) dan extension (select/update)
-- memakai anon key. Tabel ini khusus antrean pribadi.
-- ------------------------------------------------------------
alter table public.tasks enable row level security;

drop policy if exists tasks_read on public.tasks;
create policy tasks_read on public.tasks
  for select to anon, authenticated using (true);

drop policy if exists tasks_insert on public.tasks;
create policy tasks_insert on public.tasks
  for insert to anon, authenticated with check (true);

drop policy if exists tasks_update on public.tasks;
create policy tasks_update on public.tasks
  for update to anon, authenticated using (true) with check (true);

grant usage on schema public to anon, authenticated;
grant select, insert, update on public.tasks to anon, authenticated;
revoke delete on public.tasks from anon, authenticated;

-- ------------------------------------------------------------
-- Query monitoring (jalankan manual di SQL Editor)
-- ------------------------------------------------------------
-- Antrean yang belum selesai:
--   select order_id, action, status, created_at
--   from public.tasks
--   where status in ('pending', 'processing')
--   order by created_at;
--
-- Rekap hari ini:
--   select status, count(*), coalesce(sum(reward), 0) as reward
--   from public.tasks
--   where created_at >= current_date
--   group by status;
