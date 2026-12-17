// Growth endpoint, the owner's website: linking Google (read-only), linking a
// site to a connected app, reading Search Console and Analytics, and logging
// page changes. Google is replaced by an in-process stand-in.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createHarness, type Harness, newKey } from "./helpers.ts";

const SECRET = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const NOW = Date.parse("2026-12-20T12:00:00Z");
const SEARCH = "https://www.googleapis.com/auth/webmasters.readonly";
const ANALYTICS = "https://www.googleapis.com/auth/analytics.readonly";

interface FakeGoogle {
  calls: { url: string; method: string; body: any; auth: string }[];
  fetch(url: string, init?: RequestInit): Promise<Response>;
  state: { grantScopes: string; refreshRevoked: boolean; noRefreshToken: boolean };
}

function createGoogle(): FakeGoogle {
  const state = { grantScopes: `${SEARCH} ${ANALYTICS}`, refreshRevoked: false, noRefreshToken: false };
  const calls: FakeGoogle["calls"] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function fetchFake(url: string, init: RequestInit = {}): Promise<Response> {
    const { origin, pathname } = new URL(url);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const form = headers.get("content-type")?.includes("x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(String(init.body))) : null;
    const body = form ?? (init.body ? JSON.parse(String(init.body)) : null);
    calls.push({ url, method, body, auth: headers.get("authorization") ?? "" });

    if (url === "https://oauth2.googleapis.com/token") {
      if (body.client_id !== "client-id" || body.client_secret !== "client-secret") return json({ error: "invalid_client" }, 401);
      if (body.grant_type === "authorization_code") {
        if (body.code !== "good-code" || body.redirect_uri !== "https://gitdex.test/growth/google/callback") return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "at-1", expires_in: 3600, scope: state.grantScopes, ...(state.noRefreshToken ? {} : { refresh_token: "rt-secret-1" }) });
      }
      if (body.grant_type === "refresh_token") {
        if (body.refresh_token !== "rt-secret-1" || state.refreshRevoked) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
        return json({ access_token: "at-2", expires_in: 3600 });
      }
    }
    if (url === "https://oauth2.googleapis.com/revoke") {
      state.refreshRevoked = true;
      return json({});
    }
    if (headers.get("authorization") !== "Bearer at-2") return json({ error: { message: "Invalid Credentials" } }, 401);

    if (origin === "https://www.googleapis.com" && pathname === "/webmasters/v3/sites") {
      return json({
        siteEntry: [
          { siteUrl: "sc-domain:drivio.to", permissionLevel: "siteOwner" },
          { siteUrl: "https://other-site.example/", permissionLevel: "siteFullUser" },
          { siteUrl: "https://not-mine.example/", permissionLevel: "siteUnverifiedUser" },
        ],
      });
    }
    if (origin === "https://www.googleapis.com" && pathname.endsWith("/searchAnalytics/query")) {
      assert.ok(pathname.includes(encodeURIComponent("sc-domain:drivio.to")), "only the linked property is read");
      const filter = body.dimensionFilterGroups?.[0]?.filters?.[0];
      if (!body.dimensions) {
        if (filter?.expression === "road trip tracker app") return json({ rows: [{ clicks: 3, impressions: 420, ctr: 0.00714, position: 14.26 }] });
        if (filter) return json({});
        return json({ rows: [{ clicks: 31, impressions: 2100, ctr: 0.01476, position: 18.44 }] });
      }
      if (body.dimensions[0] === "query") {
        return json({ rows: [{ keys: ["road trip tracker app"], clicks: 3, impressions: 420, ctr: 0.00714, position: 14.26 }, { keys: ["drivio"], clicks: 20, impressions: 60, ctr: 0.3333, position: 1.2 }] });
      }
      return json({ rows: [{ keys: ["https://drivio.to/blog/record-a-road-trip"], clicks: 9, impressions: 900, ctr: 0.01, position: 11 }] });
    }
    if (origin === "https://analyticsadmin.googleapis.com" && pathname === "/v1beta/accountSummaries") {
      return json({ accountSummaries: [{ displayName: "Paworld Labs", propertySummaries: [{ property: "properties/111", displayName: "drivio.to" }, { property: "properties/222", displayName: "Other site" }] }] });
    }
    if (origin === "https://analyticsdata.googleapis.com" && pathname === "/v1beta/properties/111:runReport") {
      const dimension = body.dimensions[0].name;
      const row = (key: string, value: number) => ({ dimensionValues: [{ value: key }], metricValues: [{ value: String(value) }] });
      if (dimension === "sessionDefaultChannelGroup") return json({ rows: [row("Organic Search", 120), row("Direct", 60)] });
      if (dimension === "landingPage") return json({ rows: [row("/blog/record-a-road-trip", 80), row("/", 70)] });
      if (dimension === "pagePath") {
        assert.deepEqual(body.dimensionFilter.andGroup.expressions.map((e: any) => e.filter.fieldName), ["eventName", "linkDomain"]);
        return json({ rows: [row("/", 14), row("/blog/record-a-road-trip", 5)] });
      }
    }
    return json({ error: { message: `fake has no ${method} ${url}` } }, 404);
  }
  return { calls, fetch: fetchFake, state };
}

describe("growth: the owner's website", () => {
  let h: Harness;
  let fake: FakeGoogle;
  let appId: string;
  const grow = (name: string, args: Record<string, unknown>, as = "alice-oauth") => h.tool(name, args, { as, grow: true });

  async function linkGoogle(as = "alice") {
    const start = await h.api("POST", "/growth/google/start", { as, body: {} });
    assert.equal(start.status, 200);
    const state = new URL(start.body.url).searchParams.get("state")!;
    // The callback arrives without a session, exactly as the site's route forwards it.
    return { start, finish: await h.api("POST", "/growth/google/callback", { body: { code: "good-code", state } }), state };
  }

  before(async () => {
    fake = createGoogle();
    h = await createHarness({ growth: { secretKey: SECRET, fetch: fake.fetch, now: () => NOW, google: { clientId: "client-id", clientSecret: "client-secret" } } });
    await h.api("GET", "/me", { as: "alice" });
    await h.api("GET", "/me", { as: "bob" });
    const inserted = await h.db.query(
      `insert into growth_apps (user_id, store_app_id, name, sku, mandate) values ($1::uuid, '6762179455', 'Drivio', 'DRIVIO1', '{"autonomy":"ask","allow_listing":true,"allow_price":false,"price_min":null,"price_max":null}'::jsonb) returning id`,
      [h.userId("alice")],
    );
    appId = String(inserted[0].id);
  });
  after(() => h.close());

  test("linking Google is a browser matter, bound to the account that started it, and stores no readable token", async () => {
    assert.equal((await h.api("POST", "/growth/google/start", { as: "alice-oauth", body: {} })).status, 403);
    assert.equal((await h.api("DELETE", "/growth/google", { as: "alice-oauth" })).status, 403);

    const before = await grow("growth_list_sites", {});
    assert.equal(before.data.google.connected, false);
    assert.match(before.data.note, /in a browser/);

    const { start, finish, state } = await linkGoogle();
    const url = new URL(start.body.url);
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("scope"), `${SEARCH} ${ANALYTICS}`);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("redirect_uri"), "https://gitdex.test/growth/google/callback");
    assert.equal(finish.status, 200);
    assert.deepEqual(finish.body, { connected: true });

    // The state is single use, and only its hash was ever stored.
    assert.equal((await h.api("POST", "/growth/google/callback", { body: { code: "good-code", state } })).status, 409);
    assert.equal((await h.api("POST", "/growth/google/callback", { body: { code: "good-code", state: "made-up" } })).status, 409);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_oauth_states`))[0].n, 0);

    const stored = String((await h.db.query(`select refresh_token_enc from growth_google`))[0].refresh_token_enc);
    assert.match(stored, /^v1\./);
    assert.ok(!stored.includes("rt-secret-1"));
    const status = await h.api("GET", "/growth/google", { as: "alice-oauth" });
    assert.deepEqual({ c: status.body.connected, s: status.body.search_console, a: status.body.analytics }, { c: true, s: true, a: true });
    assert.ok(!JSON.stringify(status.body).includes("rt-secret"));
    // Bob started nothing and has nothing.
    assert.equal((await h.api("GET", "/growth/google", { as: "bob" })).body.connected, false);
  });

  test("a grant without the long-lived token, or without either scope, is not stored", async () => {
    fake.state.noRefreshToken = true;
    const none = await linkGoogle("bob");
    assert.equal(none.finish.status, 409);
    fake.state.noRefreshToken = false;
    fake.state.grantScopes = "openid";
    const useless = await linkGoogle("bob");
    assert.equal(useless.finish.status, 409);
    assert.match(useless.finish.body.error.message, /Neither Search Console nor Analytics/);
    fake.state.grantScopes = `${SEARCH} ${ANALYTICS}`;
    fake.state.refreshRevoked = false;
    assert.equal((await h.db.query(`select count(*)::int as n from growth_google where user_id = $1::uuid`, [h.userId("bob")]))[0].n, 0);
  });

  test("a site is linked only with a property the Google account has and that covers the site, after the owner approves", async () => {
    const list = await grow("growth_list_sites", {});
    assert.deepEqual(list.data.search_sites.map((s: any) => s.site), ["sc-domain:drivio.to", "https://other-site.example/"]);
    assert.deepEqual(list.data.analytics_properties.map((p: any) => p.property), ["properties/111", "properties/222"]);

    const base = { app_id: appId, site_url: "https://drivio.to/", search_site: "sc-domain:drivio.to", analytics_property: "properties/111" };
    const wrongSite = await grow("growth_connect_site", { ...base, search_site: "https://other-site.example/", idempotency_key: newKey(), confirmed: true });
    assert.equal(wrongSite.data.error.code, "VALIDATION_FAILED");
    const notMine = await grow("growth_connect_site", { ...base, search_site: "https://not-mine.example/", idempotency_key: newKey(), confirmed: true });
    assert.equal(notMine.data.error.code, "NOT_FOUND");
    const noProperty = await grow("growth_connect_site", { ...base, analytics_property: "properties/999", idempotency_key: newKey(), confirmed: true });
    assert.equal(noProperty.data.error.code, "NOT_FOUND");
    const bobsApp = await grow("growth_connect_site", { ...base, idempotency_key: newKey(), confirmed: true }, "bob-oauth");
    assert.equal(bobsApp.data.error.code, "NOT_FOUND");

    const key = newKey();
    const preview = await grow("growth_connect_site", { ...base, idempotency_key: key });
    assert.equal(preview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(preview.data.error.details.preview.analytics, "drivio.to (properties/111)");
    assert.match(preview.data.error.details.preview.access, /Read-only/);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_sites`))[0].n, 0);

    const done = await grow("growth_connect_site", { ...base, idempotency_key: key, confirmed: true });
    assert.equal(done.data.site_url, "https://drivio.to");
    assert.equal((await grow("growth_connect_site", { ...base, idempotency_key: key, confirmed: true })).data.idempotent_replay, true);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_sites`))[0].n, 1);

    const apps = await grow("growth_list_apps", {});
    assert.deepEqual(apps.data.items[0].site, { url: "https://drivio.to", search_console: true, analytics: true });
    assert.equal((await grow("growth_get_due", { app_id: appId })).data.site.url, "https://drivio.to");
  });

  test("search and traffic are read for the linked properties only", async () => {
    const search = await grow("growth_get_search", { app_id: appId });
    assert.equal(search.isError, false);
    // 28 days of finalized data, ending three days before "today".
    assert.deepEqual(search.data.range, { startDate: "2026-11-20", endDate: "2026-12-17" });
    assert.deepEqual(search.data.totals, { clicks: 31, impressions: 2100, ctr: 0.0148, position: 18.4 });
    assert.deepEqual(search.data.rows[0], { query: "road trip tracker app", clicks: 3, impressions: 420, ctr: 0.0071, position: 14.3 });

    const pages = await grow("growth_get_search", { app_id: appId, by: "page", page_contains: "/blog/" });
    assert.equal(pages.data.rows[0].page, "https://drivio.to/blog/record-a-road-trip");
    const sent = fake.calls.filter((c) => c.url.endsWith("/searchAnalytics/query")).at(-1)!.body;
    assert.deepEqual(sent.dimensionFilterGroups[0].filters, [{ dimension: "page", operator: "contains", expression: "/blog/" }]);
    assert.equal(sent.type, "web");

    const traffic = await grow("growth_get_traffic", { app_id: appId, days: 7 });
    assert.deepEqual(traffic.data.totals, { sessions: 180, store_clicks: 19 });
    assert.deepEqual(traffic.data.store_clicks_by_page[0], { page: "/", clicks: 14 });
    assert.match(traffic.data.note, /not a download/);

    assert.equal((await grow("growth_get_search", { app_id: appId }, "bob-oauth")).data.error.code, "NOT_FOUND");
    // No call ever carried the refresh token outside the token endpoint.
    assert.ok(fake.calls.every((c) => c.url.startsWith("https://oauth2.googleapis.com/") || !JSON.stringify(c).includes("rt-secret-1")));
  });

  test("page changes are logged for measurement, stay on the linked site, and new pages are capped", async () => {
    const base = { app_id: appId, summary: "Rewrote title and intro to answer how to record a road trip route.", reason: "420 impressions at position 14 for 'road trip tracker app'; aim for page one." };
    const offSite = await grow("growth_record_page_change", { ...base, url: "https://elsewhere.example/post", idempotency_key: newKey() });
    assert.equal(offSite.data.error.code, "VALIDATION_FAILED");
    const newWithoutQuery = await grow("growth_record_page_change", { ...base, url: "https://drivio.to/blog/new", new_page: true, idempotency_key: newKey() });
    assert.equal(newWithoutQuery.data.error.details.fields[0].field, "target_query");

    const key = newKey();
    const edit = await grow("growth_record_page_change", { ...base, url: "https://drivio.to/blog/record-a-road-trip", target_query: "road trip tracker app", idempotency_key: key });
    assert.equal(edit.data.status, "applied");
    assert.equal(edit.data.measure_after_days, 28);
    assert.match(edit.data.target_query_in_search_console, /already shown 420 times/);
    assert.equal((await grow("growth_record_page_change", { ...base, url: "https://drivio.to/blog/record-a-road-trip", target_query: "road trip tracker app", idempotency_key: key })).data.idempotent_replay, true);

    for (let i = 1; i <= 4; i++) {
      const made = await grow("growth_record_page_change", { ...base, url: `https://drivio.to/blog/page-${i}`, new_page: true, target_query: `unseen query ${i}`, idempotency_key: newKey() });
      assert.equal(made.isError, false);
      assert.match(made.data.target_query_in_search_console, /never shown/);
    }
    const fifth = await grow("growth_record_page_change", { ...base, url: "https://drivio.to/blog/page-5", new_page: true, target_query: "one more", idempotency_key: newKey() });
    assert.equal(fifth.data.error.code, "CONFLICT");
    assert.match(fifth.data.error.message, /4 new pages/);

    const log = await grow("growth_list_changes", { app_id: appId });
    assert.equal(log.data.total, 5);
    assert.ok(log.data.items.every((c: any) => c.kind === "page"));
    const undo = await grow("growth_rollback_change", { change_id: edit.data.change_id, reason: "Trying to undo a page change from here.", idempotency_key: newKey(), confirmed: true });
    assert.equal(undo.data.error.code, "INVALID_STATE");
    assert.match(undo.data.error.message, /undone there/);
  });

  test("removing the link deletes the grant and the site links and tells Google; a revoked grant is reported plainly", async () => {
    fake.state.refreshRevoked = true;
    const revoked = await grow("growth_get_search", { app_id: appId });
    assert.equal(revoked.data.error.code, "INVALID_STATE");
    assert.match(revoked.data.error.message, /connects Google again/);
    fake.state.refreshRevoked = false;

    assert.equal((await h.api("DELETE", "/growth/google", { as: "alice" })).status, 200);
    assert.ok(fake.calls.some((c) => c.url === "https://oauth2.googleapis.com/revoke" && c.body.token === "rt-secret-1"));
    assert.equal((await h.db.query(`select count(*)::int as n from growth_google`))[0].n, 0);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_sites`))[0].n, 0);
    assert.equal((await grow("growth_get_search", { app_id: appId })).data.error.code, "INVALID_STATE");
  });

  test("without a Google client configured the site tools say they are off", async () => {
    const plain = await createHarness({ growth: { secretKey: SECRET, fetch: fake.fetch } });
    try {
      assert.equal((await plain.api("GET", "/growth/google", { as: "alice" })).body.enabled, false);
      const start = await plain.api("POST", "/growth/google/start", { as: "alice", body: {} });
      assert.equal(start.status, 409);
      assert.match(start.body.error.message, /not enabled/);
    } finally {
      await plain.close();
    }
  });
});
