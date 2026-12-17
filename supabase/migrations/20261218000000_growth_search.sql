-- Growth endpoint, part 2: the owner's own website. The owner links their
-- Google account (read-only) so their AI client can read Search Console and
-- Google Analytics for the site of a connected app, and changes made to that
-- site are logged and measured like store changes.
--
-- Same access model as the rest: row level security on, no policies.

-- One Google grant per account. Only the refresh token is kept, encrypted
-- like the store key; access tokens are fetched per request and never stored.
create table public.growth_google (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  refresh_token_enc text not null,
  scopes text not null default '',
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

-- Binds a Google sign-in that was started on the account page to the account
-- that started it. Only a hash of the state value is stored; rows are single
-- use and short-lived.
create table public.growth_oauth_states (
  state_hash text primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  expires_at timestamptz not null
);

-- The website of a connected app. The Google grant reaches every property of
-- the Google account, so the service only reads the ones listed here.
create table public.growth_sites (
  app_id text primary key references public.growth_apps (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  site_url text not null check (site_url like 'https://%'),
  -- Search Console property, e.g. "sc-domain:example.com" or "https://example.com/"
  search_site text,
  -- Google Analytics property, e.g. "properties/123456789"
  analytics_property text,
  created_at timestamptz not null default now()
);

-- A change to the owner's site is made outside GitDex (in the site's own
-- repository or CMS) and recorded here so it is measured with everything else.
alter table public.growth_changes drop constraint growth_changes_kind_check;
alter table public.growth_changes
  add constraint growth_changes_kind_check check (kind in ('listing', 'price', 'rollback', 'page'));

alter table public.growth_google enable row level security;
alter table public.growth_oauth_states enable row level security;
alter table public.growth_sites enable row level security;

revoke all on public.growth_google, public.growth_oauth_states, public.growth_sites from anon, authenticated;
