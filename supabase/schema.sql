-- Safety Zone Alert System - Supabase Schema
-- Run this SQL in the Supabase SQL Editor.

-- 1. User profiles (one row per authenticated user)
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  webhook_url text,
  tour_done boolean not null default false,
  admin_copy_consent boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.profiles add column if not exists admin_copy_consent boolean default false;

alter table public.profiles enable row level security;

create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = user_id);

create policy "Users can insert own profile"
  on public.profiles for insert
  with check (auth.uid() = user_id);

create policy "Users can update own profile"
  on public.profiles for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete own profile"
  on public.profiles for delete
  using (auth.uid() = user_id);

-- 2. Violation events (no images stored)
create table if not exists public.events (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  event_time text not null,
  person_type text not null,
  source text not null,
  video_time_s double precision
);

create index if not exists events_user_created_idx
  on public.events (user_id, created_at desc);

alter table public.events enable row level security;

create policy "Users can view own events"
  on public.events for select
  using (auth.uid() = user_id);

create policy "Users can insert own events"
  on public.events for insert
  with check (auth.uid() = user_id);

create policy "Users can delete own events"
  on public.events for delete
  using (auth.uid() = user_id);
