-- Growth endpoint (/mcp/grow). A developer connects their own store account
-- and lets their own AI client run promotion work on apps they chose: read
-- sales, change the store listing, change subscription prices, hand the
-- developer the steps only a person can do, and measure what each change did.
--
-- Everything here is private to the account that owns it. Same access model as
-- the rest of the schema: row level security on, no policies, all access
-- through the `api` function.

-- One store API key per account and store. The private key is stored
-- encrypted (AES-256-GCM) with a key that lives only in the function's
-- secrets; the database alone cannot decrypt it. No operation returns it.
create table public.growth_credentials (
  id text primary key default public.gitdex_id('gcr'),
  user_id uuid not null references public.profiles (id) on delete cascade,
  store text not null default 'app_store' check (store in ('app_store')),
  issuer_id text not null,
  key_id text not null,
  -- needed for sales reports; found under Payments and Financial Reports
  vendor_number text,
  private_key_enc text not null,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, store)
);

-- An app the owner put under management. A store key reaches every app of
-- the developer account, so the service only ever acts on apps listed here.
create table public.growth_apps (
  id text primary key default public.gitdex_id('gap'),
  user_id uuid not null references public.profiles (id) on delete cascade,
  software_id text references public.software (id) on delete set null,
  store text not null default 'app_store' check (store in ('app_store')),
  store_app_id text not null,
  name text not null,
  bundle_id text,
  sku text,
  -- 1 = find the first paying user, 2 = reach the monthly revenue goal of
  -- stage 2, 3 = reach the goal of stage 3. Set by the owner's client from the
  -- numbers it reads; never inferred by the server.
  stage integer not null default 1 check (stage between 1 and 3),
  -- What the client may change without asking each time, as the owner
  -- approved it when connecting the app. Enforced in the service.
  mandate jsonb not null default '{}'::jsonb,
  last_run_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, store, store_app_id)
);
create index growth_apps_user_idx on public.growth_apps (user_id);

-- Every change made through the endpoint, with what it replaced, so it can be
-- reviewed, measured and undone.
create table public.growth_changes (
  id text primary key default public.gitdex_id('gch'),
  app_id text not null references public.growth_apps (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  kind text not null check (kind in ('listing', 'price', 'rollback')),
  summary text not null,
  reason text,
  before jsonb not null default '{}'::jsonb,
  after jsonb not null default '{}'::jsonb,
  -- 'partial': the store accepted some of the fields and refused others
  status text not null default 'applied' check (status in ('applied', 'partial', 'rolled_back')),
  reverts_change_id text references public.growth_changes (id) on delete set null,
  measure_after timestamptz,
  measured_at timestamptz,
  measurement jsonb,
  client_id text,
  created_at timestamptz not null default now()
);
create index growth_changes_app_idx on public.growth_changes (app_id, created_at desc);

-- A tracked link: /go/<slug> counts the visit and redirects to the store.
create table public.growth_links (
  id text primary key default public.gitdex_id('gln'),
  app_id text not null references public.growth_apps (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  slug text not null unique,
  label text not null,
  target_url text not null check (target_url like 'https://apps.apple.com/%'),
  created_at timestamptz not null default now()
);
create index growth_links_app_idx on public.growth_links (app_id);

create table public.growth_link_days (
  link_id text not null references public.growth_links (id) on delete cascade,
  day date not null,
  clicks integer not null default 0,
  primary key (link_id, day)
);

-- A step only the owner can do (post in a community, sign an agreement). The
-- client writes the exact text and steps here and tells the owner; the server
-- keeps the state so a later run knows what is still open.
create table public.growth_tasks (
  id text primary key default public.gitdex_id('gtk'),
  app_id text not null references public.growth_apps (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  title text not null,
  channel text,
  instructions text not null,
  content text,
  link_id text references public.growth_links (id) on delete set null,
  due_at timestamptz,
  status text not null default 'open' check (status in ('open', 'done', 'skipped')),
  proof_url text,
  outcome text,
  completed_at timestamptz,
  created_at timestamptz not null default now()
);
create index growth_tasks_app_idx on public.growth_tasks (app_id, status, created_at desc);

-- Daily store numbers per app, kept once a day is final so a later run does
-- not download the same report again.
create table public.growth_daily (
  app_id text not null references public.growth_apps (id) on delete cascade,
  day date not null,
  downloads integer not null default 0,
  -- in-app purchase and subscription units, renewals included; refunds negative
  purchase_units integer not null default 0,
  -- developer proceeds by currency, e.g. {"USD": 12.6}
  proceeds jsonb not null default '{}'::jsonb,
  primary key (app_id, day)
);

-- What to try at each stage. Kept in the database, not in the repository:
-- the operator maintains it, and `growth_get_due` hands the entries of the
-- app's stage to the owner's client as suggestions.
create table public.growth_playbook (
  id text primary key default public.gitdex_id('gpb'),
  stage integer not null check (stage between 1 and 3),
  position integer not null default 0,
  title text not null,
  body text not null,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);
create index growth_playbook_stage_idx on public.growth_playbook (stage, position);

alter table public.growth_credentials enable row level security;
alter table public.growth_apps enable row level security;
alter table public.growth_changes enable row level security;
alter table public.growth_links enable row level security;
alter table public.growth_link_days enable row level security;
alter table public.growth_tasks enable row level security;
alter table public.growth_daily enable row level security;
alter table public.growth_playbook enable row level security;

revoke all on public.growth_credentials, public.growth_apps, public.growth_changes, public.growth_links,
  public.growth_link_days, public.growth_tasks, public.growth_daily, public.growth_playbook
  from anon, authenticated;
