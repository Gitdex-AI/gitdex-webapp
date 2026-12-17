-- Sending a version to App Review, and taking it back, is logged with the other
-- changes. Such an entry has no measure_after: what is measured is the release.
alter table public.growth_changes drop constraint growth_changes_kind_check;
alter table public.growth_changes
  add constraint growth_changes_kind_check check (kind in ('listing', 'price', 'rollback', 'page', 'release', 'review'));
