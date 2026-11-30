-- ДЗ: facturi PDF. Rulează o singură dată în Supabase → SQL Editor → Run.
-- Numărul vine dintr-o secvență Postgres: crește mereu, nu se repetă niciodată.
create sequence if not exists public.invoice_number_seq start 1;

create table if not exists public.invoices (
  id          text primary key,
  number      integer not null unique default nextval('public.invoice_number_seq'),
  lead_id     text not null references public.leads(id) on delete cascade,
  created_at  timestamptz not null default now(),
  issue_date  date not null,
  due_date    date not null,
  client      jsonb not null default '{}'::jsonb,
  items       jsonb not null default '[]'::jsonb,
  total       numeric(12,2) not null,
  currency    text not null default 'EUR',
  status      text not null default 'emisa' check (status in ('emisa', 'achitata', 'anulata')),
  paid_at     timestamptz,
  sent_at     timestamptz,
  sent_via    text not null default '',
  auto        boolean not null default false
);

alter sequence public.invoice_number_seq owned by public.invoices.number;

-- O singură factură activă pe client: a doua trecere în „Contract” nu mai creează alta.
create unique index if not exists invoices_one_active_per_lead on public.invoices (lead_id) where status <> 'anulata';
create index if not exists invoices_number_idx on public.invoices (number desc);

-- Ca la leads: RLS pornit, fără politici. Doar serverul (cheia secretă din Vercel) citește și scrie.
alter table public.invoices enable row level security;
