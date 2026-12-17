-- Two clients can work on one app: one runs the growth work, another works in
-- the app's code and website. A step says which of them it waits for: the
-- owner, or the client that works in the code.
alter table public.growth_tasks
  add column assignee text not null default 'owner' check (assignee in ('owner', 'code'));

-- A release of the app is made outside GitDex and recorded here, so growth
-- work knows what else changed when it reads the numbers.
alter table public.growth_changes drop constraint growth_changes_kind_check;
alter table public.growth_changes
  add constraint growth_changes_kind_check check (kind in ('listing', 'price', 'rollback', 'page', 'release'));
