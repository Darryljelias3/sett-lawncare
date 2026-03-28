-- Clients table: stores leads from the quote tool
create table if not exists public.clients (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null,
  phone text not null,
  email text not null,
  address text not null default '',
  sqft integer not null default 0,
  estimated_rate numeric(10, 2) not null default 0,
  status text not null default 'new' check (status in ('new', 'contacted', 'converted')),
  add_ons text[] not null default '{}'
);

-- Settings table: configurable pricing
create table if not exists public.settings (
  id uuid primary key default gen_random_uuid(),
  key text not null unique,
  value text not null
);

-- Seed default pricing
insert into public.settings (key, value) values
  ('price_per_sqft', '0.008'),
  ('minimum_charge',  '40'),
  ('edging_addon',    '15'),
  ('blowing_addon',   '10'),
  ('weed_eating_addon', '20')
on conflict (key) do nothing;

-- RLS: Allow anonymous inserts on clients (public quote form)
alter table public.clients enable row level security;

create policy "Allow anon insert" on public.clients
  for insert to anon with check (true);

create policy "Allow authenticated read" on public.clients
  for select to authenticated using (true);

create policy "Allow authenticated update" on public.clients
  for update to authenticated using (true);

-- RLS: Allow anonymous read on settings (pricing)
alter table public.settings enable row level security;

create policy "Allow public read settings" on public.settings
  for select to anon, authenticated using (true);
