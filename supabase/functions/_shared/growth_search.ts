// Growth endpoint, the owner's website: Search Console and Google Analytics
// read with the owner's own read-only Google grant, and a log of the changes
// made to the site so they are measured with the store changes.
//
// Guards that live here:
//   - the Google grant is started, finished and removed from a browser
//     session only; the refresh token is stored encrypted and never returned
//   - the grant reaches every property of the Google account, so reads are
//     limited to the properties the owner linked to a connected app
//   - GitDex never changes the site. A page change is made by the owner's
//     client in the site's own repository, or by the owner, and recorded here
//   - new pages are capped per month, so a client cannot be turned into a
//     page mill on the owner's domain

import { type Ctx, audit, requireActor } from "./common.ts";
import { one, rows } from "./db.ts";
import { GitdexError } from "./errors.ts";
import {
  accessToken,
  analyticsReport,
  exchangeCode,
  GOOGLE_SCOPES,
  googleAuthUrl,
  listAnalyticsProperties,
  listSearchSites,
  revokeToken,
  searchAnalytics,
} from "./google.ts";
import { type AppRow, deps, isoDay, loadApp, recordChange, requireSession, today } from "./growth.ts";
import { decryptSecret, encryptSecret, toBase64Url } from "./secrets.ts";
import type { WriteOptions } from "./software.ts";
import { Validator } from "./validate.ts";

/** New pages a client may record for one app in any 30 days. */
export const NEW_PAGES_PER_MONTH = 4;
/** Search Console data for the last days is still changing; reports end this many days back. */
const SEARCH_LAG_DAYS = 3;
const STATE_MINUTES = 10;

const binding = (userId: string) => `${userId}:google`;
const redirectUri = (ctx: Ctx) => `${ctx.baseUrl}/growth/google/callback`;

function google(ctx: Ctx) {
  const d = deps(ctx);
  if (!d.google) throw new GitdexError("INVALID_STATE", "Search and analytics are not enabled on this GitDex deployment.");
  return { d, client: d.google };
}

async function sha256(text: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

// ---- the Google grant -------------------------------------------------------

async function grantStatus(ctx: Ctx, userId: string) {
  const row = await one<{ scopes: string; last_used_at: string | null; created_at: string }>(
    ctx.db,
    `select g.scopes, g.last_used_at, g.created_at from growth_google g where g.user_id = $1::uuid`,
    [userId],
  );
  if (!row) return { connected: false };
  const granted = row.scopes.split(" ");
  return {
    connected: true,
    search_console: granted.includes(GOOGLE_SCOPES[0]),
    analytics: granted.includes(GOOGLE_SCOPES[1]),
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

export async function getGoogle(ctx: Ctx) {
  const actor = requireActor(ctx);
  return { enabled: Boolean(ctx.growth?.google), ...(await grantStatus(ctx, actor.id)) };
}

/** Starts the Google consent screen for the signed-in owner. */
export async function startGoogle(ctx: Ctx) {
  const actor = requireSession(ctx);
  const { client } = google(ctx);
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  await ctx.db.query(`delete from growth_oauth_states where user_id = $1::uuid or expires_at < now()`, [actor.id]);
  await ctx.db.query(
    `insert into growth_oauth_states (state_hash, user_id, expires_at) values ($1::text, $2::uuid, now() + ($3::int || ' minutes')::interval)`,
    [await sha256(state), actor.id, STATE_MINUTES],
  );
  return { url: googleAuthUrl(client, redirectUri(ctx), state), expires_in_minutes: STATE_MINUTES };
}

/**
 * Finishes the consent screen. Called by the site's callback route, which has no session: the
 * single-use state value is what ties the answer to the account that started it.
 */
export async function finishGoogle(ctx: Ctx, input: unknown) {
  const { d, client } = google(ctx);
  const v = new Validator(input);
  const code = v.str("code", { required: true, max: 2000 });
  const state = v.str("state", { required: true, max: 200 });
  v.done();
  const claimed = await ctx.db.query(
    `delete from growth_oauth_states where state_hash = $1::text and expires_at > now() returning user_id`,
    [await sha256(state!)],
  );
  if (!claimed.length) throw new GitdexError("INVALID_STATE", "This Google sign-in was not started from your account page, or it expired. Start it again there.");
  const userId = String(claimed[0].user_id);

  const grant = await exchangeCode(client, d.fetch, code!, redirectUri(ctx));
  const useful = grant.scopes.filter((scope) => (GOOGLE_SCOPES as readonly string[]).includes(scope));
  if (!useful.length) {
    await revokeToken(d.fetch, grant.refreshToken);
    throw new GitdexError("INVALID_STATE", "Neither Search Console nor Analytics access was granted, so there is nothing to store. Connect again and leave at least one box ticked.");
  }
  await ctx.db.query(
    `insert into growth_google (user_id, refresh_token_enc, scopes) values ($1::uuid, $2::text, $3::text)
     on conflict (user_id) do update set refresh_token_enc = excluded.refresh_token_enc, scopes = excluded.scopes,
       last_used_at = null, created_at = now()`,
    [userId, await encryptSecret(d.secretKey, grant.refreshToken, binding(userId)), useful.join(" ")],
  );
  await ctx.db.query(
    `insert into audit_events (actor_user_id, client_id, event_type, entity_type, entity_id, summary)
     values ($1::uuid, $2::text, 'growth.google.connected', 'user', $1::text, $3::text)`,
    [userId, ctx.client.slice(0, 120), `Linked Google (read-only): ${useful.map((s) => s.split("/").pop()).join(", ")}`],
  );
  return { connected: true };
}

export async function deleteGoogle(ctx: Ctx) {
  const actor = requireSession(ctx);
  const removed = await ctx.db.query(`delete from growth_google where user_id = $1::uuid returning refresh_token_enc`, [actor.id]);
  if (!removed.length) throw new GitdexError("NOT_FOUND", "No Google account is linked.");
  // Tell Google too, when this deployment can: the grant should not outlive its copy here.
  if (ctx.growth) {
    try {
      await revokeToken(ctx.growth.fetch, await decryptSecret(ctx.growth.secretKey, String(removed[0].refresh_token_enc), binding(actor.id)));
    } catch {
      // Deleted here regardless.
    }
  }
  await ctx.db.query(`delete from growth_sites where user_id = $1::uuid`, [actor.id]);
  await audit(ctx, "growth.google.removed", "user", actor.id, "Removed the linked Google account and its site links");
  return { connected: false };
}

async function tokenFor(ctx: Ctx, userId: string, need: 0 | 1): Promise<string> {
  const { d, client } = google(ctx);
  const row = await one<{ refresh_token_enc: string; scopes: string }>(
    ctx.db,
    `select g.refresh_token_enc, g.scopes from growth_google g where g.user_id = $1::uuid`,
    [userId],
  );
  if (!row) {
    throw new GitdexError("INVALID_STATE", `No Google account is linked. The owner links one (read-only) in a browser at ${ctx.baseUrl}/account.`);
  }
  if (!row.scopes.split(" ").includes(GOOGLE_SCOPES[need])) {
    throw new GitdexError(
      "INVALID_STATE",
      `The linked Google account did not grant ${need === 0 ? "Search Console" : "Analytics"} access. The owner connects Google again at ${ctx.baseUrl}/account and leaves that box ticked.`,
    );
  }
  const token = await accessToken(client, d.fetch, await decryptSecret(d.secretKey, row.refresh_token_enc, binding(userId)));
  await ctx.db.query(`update growth_google set last_used_at = now() where user_id = $1::uuid`, [userId]);
  return token;
}

// ---- the site of a connected app -------------------------------------------

interface SiteRow {
  app_id: string;
  site_url: string;
  search_site: string | null;
  analytics_property: string | null;
}

export async function siteOf(ctx: Ctx, appId: string): Promise<SiteRow | null> {
  return await one<SiteRow>(
    ctx.db,
    `select s.app_id, s.site_url, s.search_site, s.analytics_property from growth_sites s where s.app_id = $1::text`,
    [appId],
  );
}

async function requireSite(ctx: Ctx, app: AppRow): Promise<SiteRow> {
  const site = await siteOf(ctx, app.id);
  if (!site) throw new GitdexError("INVALID_STATE", `"${app.name}" has no website linked. Use growth_list_sites, then growth_connect_site.`);
  return site;
}

/** Everything the linked Google account can read, so the owner can pick what belongs to an app. */
export async function listSites(ctx: Ctx) {
  const actor = requireActor(ctx);
  const status = await grantStatus(ctx, actor.id);
  if (!status.connected) {
    return { google: status, note: `No Google account is linked. The owner links one (read-only) in a browser at ${ctx.baseUrl}/account.`, search_sites: [], analytics_properties: [] };
  }
  const { d } = google(ctx);
  const search = status.search_console ? await listSearchSites(d.fetch, await tokenFor(ctx, actor.id, 0)) : [];
  const analytics = status.analytics ? await listAnalyticsProperties(d.fetch, await tokenFor(ctx, actor.id, 1)) : [];
  const linked = await rows<SiteRow>(
    ctx.db,
    `select s.app_id, s.site_url, s.search_site, s.analytics_property from growth_sites s where s.user_id = $1::uuid`,
    [actor.id],
  );
  return { google: status, search_sites: search, analytics_properties: analytics, linked };
}

export async function connectSite(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const site = v.url("site_url", { required: true });
  const searchSite = v.str("search_site", { max: 200 });
  const analyticsProperty = v.str("analytics_property", { max: 60 });
  if (!searchSite && !analyticsProperty) v.fail("search_site", "give search_site, analytics_property, or both (values from growth_list_sites)");
  if (analyticsProperty && !/^properties\/\d+$/.test(analyticsProperty)) v.fail("analytics_property", "must look like properties/123456789");
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const origin = new URL(site!.url).origin;

  // Only properties the linked Google account really has, and only ones that belong to this site.
  const { d } = google(ctx);
  if (searchSite) {
    const available = await listSearchSites(d.fetch, await tokenFor(ctx, actor.id, 0));
    if (!available.some((entry) => entry.site === searchSite)) {
      throw new GitdexError("NOT_FOUND", "The linked Google account has no such verified Search Console property. Use growth_list_sites.");
    }
    const host = new URL(origin).hostname.replace(/^www\./, "");
    const covers = searchSite.startsWith("sc-domain:")
      ? host === searchSite.slice(10) || host.endsWith(`.${searchSite.slice(10)}`)
      : origin.replace("://www.", "://") === searchSite.replace(/\/$/, "").replace("://www.", "://") || `${origin}/`.startsWith(searchSite);
    if (!covers) {
      throw new GitdexError("VALIDATION_FAILED", "That Search Console property is for a different site.", {
        fields: [{ field: "search_site", issue: `does not cover ${origin}` }],
      });
    }
  }
  let analyticsName: string | null = null;
  if (analyticsProperty) {
    const available = await listAnalyticsProperties(d.fetch, await tokenFor(ctx, actor.id, 1));
    const match = available.find((entry) => entry.property === analyticsProperty);
    if (!match) throw new GitdexError("NOT_FOUND", "The linked Google account has no such Analytics property. Use growth_list_sites.");
    analyticsName = match.name;
  }

  if (!opts.confirmed) {
    throw new GitdexError(
      "CONFIRMATION_REQUIRED",
      "Linking a site lets this client read its search and visitor statistics. Show the owner exactly what follows and link it only after they approve it in their own words.",
      {
        preview: {
          app: app.name,
          site: origin,
          search_console: searchSite ?? "not linked",
          analytics: analyticsProperty ? `${analyticsName} (${analyticsProperty})` : "not linked",
          access: "Read-only. GitDex cannot change anything in Google or on the site.",
          removing_it: `The owner removes the Google link in a browser at ${ctx.baseUrl}/account.`,
        },
        user_prompt: `Let this client read search and visitor statistics of ${origin} for "${app.name}"?`,
      },
    );
  }
  await ctx.db.query(
    `insert into growth_sites (app_id, user_id, site_url, search_site, analytics_property)
     values ($1::text, $2::uuid, $3::text, $4::text, $5::text)
     on conflict (app_id) do update set site_url = excluded.site_url, search_site = excluded.search_site,
       analytics_property = excluded.analytics_property, created_at = now()`,
    [app.id, actor.id, origin, searchSite, analyticsProperty],
  );
  await audit(ctx, "growth.site.linked", "growth_app", app.id, `Linked ${origin}`);
  return { app_id: app.id, site_url: origin, search_site: searchSite, analytics_property: analyticsProperty };
}

// ---- reading ----------------------------------------------------------------

function window(ctx: Ctx, days: number, lag: number): { startDate: string; endDate: string } {
  const end = new Date(today(ctx).getTime() - lag * 86400000);
  return { startDate: isoDay(new Date(end.getTime() - (days - 1) * 86400000)), endDate: isoDay(end) };
}

export async function getSearch(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const days = v.int("days", { min: 7, max: 90, fallback: 28 });
  const by = v.oneOf("by", ["query", "page"] as const) ?? "query";
  const queryContains = v.str("query_contains", { max: 100 });
  const pageContains = v.str("page_contains", { max: 200 });
  const limit = v.int("limit", { min: 1, max: 200, fallback: 50 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const site = await requireSite(ctx, app);
  if (!site.search_site) throw new GitdexError("INVALID_STATE", "No Search Console property is linked for this app's site. Use growth_connect_site.");
  const { d } = google(ctx);
  const token = await tokenFor(ctx, actor.id, 0);
  const range = window(ctx, days, SEARCH_LAG_DAYS);
  const filters = [
    ...(queryContains ? [{ dimension: "query" as const, expression: queryContains }] : []),
    ...(pageContains ? [{ dimension: "page" as const, expression: pageContains }] : []),
  ];
  const [total, items] = await Promise.all([
    searchAnalytics(d.fetch, token, site.search_site, { ...range, dimension: null, filters, rowLimit: 1 }),
    searchAnalytics(d.fetch, token, site.search_site, { ...range, dimension: by, filters, rowLimit: limit }),
  ]);
  return {
    site: site.site_url,
    range,
    by,
    totals: total[0] ? { clicks: total[0].clicks, impressions: total[0].impressions, ctr: total[0].ctr, position: total[0].position } : { clicks: 0, impressions: 0, ctr: 0, position: 0 },
    rows: items.map((row) => ({ [by]: row.key, clicks: row.clicks, impressions: row.impressions, ctr: row.ctr, position: row.position })),
    note:
      `Google web search only, finalized data, so the range ends ${SEARCH_LAG_DAYS} days ago. Rows are the top ones by clicks; rare queries are withheld by Google, so rows do not add up to the totals. position is an average: lower is better, 1 to 10 is the first page.`,
  };
}

export async function getTraffic(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const days = v.int("days", { min: 1, max: 90, fallback: 28 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const site = await requireSite(ctx, app);
  if (!site.analytics_property) throw new GitdexError("INVALID_STATE", "No Analytics property is linked for this app's site. Use growth_connect_site.");
  const { d } = google(ctx);
  const token = await tokenFor(ctx, actor.id, 1);
  const range = window(ctx, days, 1);
  const [channels, landing, storeClicks] = await Promise.all([
    analyticsReport(d.fetch, token, site.analytics_property, { ...range, dimension: "sessionDefaultChannelGroup", metric: "sessions", limit: 15 }),
    analyticsReport(d.fetch, token, site.analytics_property, { ...range, dimension: "landingPage", metric: "sessions", limit: 30 }),
    // Outbound clicks are recorded by Analytics' enhanced measurement as a "click" event with the link's domain.
    analyticsReport(d.fetch, token, site.analytics_property, {
      ...range,
      dimension: "pagePath",
      metric: "eventCount",
      limit: 30,
      where: [{ field: "eventName", match: "EXACT", value: "click" }, { field: "linkDomain", match: "CONTAINS", value: "apps.apple.com" }],
    }),
  ]);
  const sum = (items: { value: number }[]) => items.reduce((n, item) => n + item.value, 0);
  return {
    site: site.site_url,
    range,
    sessions_by_channel: channels.map((row) => ({ channel: row.key, sessions: row.value })),
    sessions_by_landing_page: landing.map((row) => ({ page: row.key, sessions: row.value })),
    store_clicks_by_page: storeClicks.map((row) => ({ page: row.key, clicks: row.value })),
    totals: { sessions: sum(channels), store_clicks: sum(storeClicks) },
    note:
      "store_clicks counts clicks on links to apps.apple.com, which needs enhanced measurement (outbound clicks) switched on in Analytics; if it is 0 while sessions are not, say that it may be off rather than that nobody clicked. Analytics only counts visitors who accepted measurement. A store click is not a download: compare with downloads from growth_get_status over the same days, as a correlation.",
  };
}

// ---- changes to the site ----------------------------------------------------

export async function recordPageChange(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const page = v.url("url", { required: true });
  const summary = v.str("summary", { required: true, min: 10, max: 300 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  const isNew = v.bool("new_page") ?? false;
  const targetQuery = v.str("target_query", { max: 120 });
  const measureDays = v.int("measure_after_days", { min: 7, max: 90, fallback: 28 });
  if (isNew && !targetQuery) v.fail("target_query", "required for a new page: the search query it answers");
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const site = await requireSite(ctx, app);
  if (new URL(page!.url).origin !== site.site_url) {
    throw new GitdexError("VALIDATION_FAILED", "The page is not on the site linked to this app.", {
      fields: [{ field: "url", issue: `must be under ${site.site_url}` }],
    });
  }

  if (isNew) {
    const recent = await ctx.db.query(
      `select count(*)::int as n from growth_changes
       where app_id = $1::text and kind = 'page' and (after->>'new_page')::boolean and created_at > now() - interval '30 days'`,
      [app.id],
    );
    if (Number(recent[0].n) >= NEW_PAGES_PER_MONTH) {
      throw new GitdexError(
        "CONFLICT",
        `${NEW_PAGES_PER_MONTH} new pages were already recorded for this app in the last 30 days. Improve an existing page instead: many thin pages made for search can get a whole site demoted.`,
      );
    }
  }

  // Whether Google has already shown the site for this query. Reported, not enforced: a new site has no history.
  let seen: { impressions: number; position: number } | null = null;
  if (targetQuery && site.search_site && ctx.growth?.google) {
    try {
      const { d } = google(ctx);
      const found = await searchAnalytics(d.fetch, await tokenFor(ctx, actor.id, 0), site.search_site, {
        ...window(ctx, 90, SEARCH_LAG_DAYS),
        dimension: null,
        filters: [{ dimension: "query", expression: targetQuery }],
        rowLimit: 1,
      });
      seen = found[0] ? { impressions: found[0].impressions, position: found[0].position } : { impressions: 0, position: 0 };
    } catch {
      seen = null;
    }
  }

  const changeId = await recordChange(ctx, app, {
    kind: "page",
    summary: `${isNew ? "New page" : "Page"}: ${summary}`,
    reason,
    before: {},
    after: { url: page!.url, new_page: isNew, target_query: targetQuery, search_before: seen },
    status: "applied",
    measureDays,
  });
  return {
    change_id: changeId,
    status: "applied",
    measure_after_days: measureDays,
    ...(targetQuery
      ? {
        target_query_in_search_console: seen === null
          ? "not checked (no Search Console property linked)"
          : seen.impressions > 0
          ? `already shown ${seen.impressions} times in 90 days at average position ${seen.position}`
          : "never shown for this query in 90 days: there is no evidence yet that people search for it",
      }
      : {}),
    note: "Search results move slowly. Watch impressions and position for this page first; clicks and downloads follow later, if at all.",
  };
}
