// Growth endpoint: store key handling, the mandate, listing and price changes,
// measurement, owner steps and tracked links. Apple is replaced by an
// in-process stand-in that verifies the request signature like the real API.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { parseSalesReport } from "../supabase/functions/_shared/appstore.ts";
import { decryptSecret, encryptSecret } from "../supabase/functions/_shared/secrets.ts";
import { createHarness, type Harness, newKey, publishSoftware } from "./helpers.ts";

const SECRET = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const NOW = Date.parse("2026-12-20T12:00:00Z");
const APP_ID = "6762179455";
const OTHER_APP_ID = "5550001112";

const b64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

interface Fake {
  pem: string;
  calls: { method: string; path: string; body: any }[];
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Adds a version in preparation, which is what makes keywords and description editable. */
  addEditableVersion(): void;
  state: {
    subtitle: string;
    keywords: string;
    description: string;
    whatsNew: string;
    /** Every version has its own promotional text: the live one, and the one in preparation. */
    promo: string;
    promoNext: string;
    /** Version numbers, so a test can release the version in preparation. */
    liveVersion: string;
    nextVersion: string;
    prices: { id: string; point: string; startDate: string | null; preserved: boolean }[];
    /** The first day the store takes for a price change of an approved subscription. */
    earliestPriceStart: string;
    refusePatchOf: string | null;
    rejectKey: boolean;
    /** App Review: state of the version in preparation, its build, and the submission that is open. */
    nextState: string;
    build: { version: string; processingState: string; expired: boolean } | null;
    submission: { state: string; items: { id: string; version: string | null }[] } | null;
    refuseSubmit: boolean;
  };
}

async function createFake(): Promise<Fake> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
  const state: Fake["state"] = {
    subtitle: "Auto GPS Tracker, Log & Map",
    keywords: "drive,route",
    description: "Hit the road.",
    whatsNew: "Bug fixes.",
    promo: "",
    promoNext: "Text waiting for 1.3.0.",
    liveVersion: "1.2.2",
    nextVersion: "1.3.0",
    prices: [{ id: "price-1", point: "pp-299", startDate: null, preserved: false }],
    earliestPriceStart: "2026-12-22",
    refusePatchOf: null,
    rejectKey: false,
    nextState: "PREPARE_FOR_SUBMISSION",
    build: { version: "110", processingState: "VALID", expired: false },
    submission: null,
    refuseSubmit: false,
  };
  let editable = false;
  const calls: Fake["calls"] = [];
  const points: Record<string, string> = { "pp-199": "1.99", "pp-299": "2.99", "pp-499": "4.99", "pp-599": "5.99", "pp-999": "9.99" };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, detail: string) => json({ errors: [{ status: String(status), detail }] }, status);

  const report = (day: string): string => {
    const header = ["Provider", "SKU", "Title", "Product Type Identifier", "Units", "Developer Proceeds", "Currency of Proceeds", "Apple Identifier", "Parent Identifier"];
    const rows = [
      ["APPLE", "DRIVIO1", "Drivio", "1F", "12", "0", "USD", APP_ID, " "],
      ["APPLE", "DRIVIO1", "Drivio", "7", "30", "0", "USD", APP_ID, " "], // updates are not downloads
      ["APPLE", "drivio.pro.monthly", "Pro Monthly", "IAY", "2", "2.09", "USD", "777", "DRIVIO1"],
      ["APPLE", "OTHER1", "Other app", "1F", "500", "0", "USD", OTHER_APP_ID, " "],
      ["APPLE", "other.pro", "Other Pro", "IAY", "40", "9.00", "USD", "888", "OTHER1"],
    ];
    return day === "2026-12-19" ? "" : [header, ...rows].map((r) => r.join("\t")).join("\n");
  };

  async function fetchFake(url: string, init: RequestInit = {}): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: pathname, body });
    // Like the real API: with fields[type]=a,b a record comes back with only those
    // attributes, and only those relationships. A relationship left out is missing.
    const json = (payload: any, status = 200) => {
      const trim = (record: any) => {
        const listed = record && searchParams.get(`fields[${record.type}]`)?.split(",");
        if (!listed) return record;
        const only = (part: any) => part && Object.fromEntries(Object.entries(part).filter(([name]) => listed.includes(name)));
        return { ...record, attributes: only(record.attributes), relationships: only(record.relationships) };
      };
      const each = (part: any) => (Array.isArray(part) ? part.map(trim) : trim(part));
      return new Response(JSON.stringify({ ...payload, data: each(payload.data), ...(payload.included ? { included: each(payload.included) } : {}) }), {
        status,
        headers: { "content-type": "application/json" },
      });
    };

    // Signature, audience and lifetime are checked the way Apple documents them.
    const token = String(new Headers(init.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    const [head, payload, signature] = token.split(".");
    if (!head || !payload || !signature) return error(401, "no token");
    const claims = JSON.parse(new TextDecoder().decode(b64url(payload)));
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, b64url(signature), new TextEncoder().encode(`${head}.${payload}`));
    if (!valid || claims.aud !== "appstoreconnect-v1" || claims.exp - claims.iat > 1200 || state.rejectKey) return error(401, "bad token");

    if (pathname === "/v1/apps") return json({ data: [{ type: "apps", id: APP_ID }] });
    if (pathname === `/v1/apps/${APP_ID}` || pathname === `/v1/apps/${OTHER_APP_ID}`) {
      const mine = pathname.endsWith(APP_ID);
      return json({
        data: { type: "apps", id: mine ? APP_ID : OTHER_APP_ID, attributes: { name: mine ? "Drivio" : "Other app", bundleId: "to.drivio.app", sku: mine ? "DRIVIO1" : "OTHER1", primaryLocale: "en-US" } },
      });
    }
    if (pathname === `/v1/apps/${APP_ID}/appInfos`) {
      const infos = [{ type: "appInfos", id: "info-live", attributes: { state: "READY_FOR_DISTRIBUTION" }, relationships: { appInfoLocalizations: { data: [{ type: "appInfoLocalizations", id: "il-live" }] } } }];
      const included = [{ type: "appInfoLocalizations", id: "il-live", attributes: { locale: "en-US", name: "Drivio - Road Trip Journal", subtitle: state.subtitle } }];
      if (editable) {
        infos.push({ type: "appInfos", id: "info-new", attributes: { state: "PREPARE_FOR_SUBMISSION" }, relationships: { appInfoLocalizations: { data: [{ type: "appInfoLocalizations", id: "il-new" }] } } });
        included.push({ type: "appInfoLocalizations", id: "il-new", attributes: { locale: "en-US", name: "Drivio - Road Trip Journal", subtitle: state.subtitle } });
      }
      return json({ data: infos, included });
    }
    if (pathname === `/v1/apps/${APP_ID}/appStoreVersions`) {
      const versions: any[] = [{ type: "appStoreVersions", id: "v-live", attributes: { versionString: state.liveVersion, appVersionState: "READY_FOR_DISTRIBUTION" }, relationships: { appStoreVersionLocalizations: { data: [{ type: "appStoreVersionLocalizations", id: "vl-live" }] } } }];
      const loc = (id: string) => ({ type: "appStoreVersionLocalizations", id, attributes: { locale: "en-US", keywords: state.keywords, description: state.description, promotionalText: id === "vl-new" ? state.promoNext : state.promo, whatsNew: state.whatsNew } });
      const included: any[] = [loc("vl-live")];
      if (editable) {
        versions.push({ type: "appStoreVersions", id: "v-new", attributes: { versionString: state.nextVersion, appVersionState: state.nextState, releaseType: "AFTER_APPROVAL" }, relationships: { build: { data: state.build && { type: "builds", id: "b-new" } }, appStoreVersionLocalizations: { data: [{ type: "appStoreVersionLocalizations", id: "vl-new" }] } } });
        included.push(loc("vl-new"));
        if (state.build) included.push({ type: "builds", id: "b-new", attributes: state.build });
      }
      return json({ data: versions, included });
    }
    if (method === "PATCH" && pathname.startsWith("/v1/appInfoLocalizations/")) {
      if (state.refusePatchOf === "subtitle") return error(409, "The subtitle cannot be edited in the current state.");
      if (body.data.attributes.subtitle !== undefined) state.subtitle = body.data.attributes.subtitle;
      return json({ data: body.data });
    }
    if (method === "PATCH" && pathname.startsWith("/v1/appStoreVersionLocalizations/")) {
      const a = body.data.attributes;
      if (state.refusePatchOf === "keywords" && a.keywords !== undefined) return error(409, "Keywords cannot be edited in the current state.");
      if (a.keywords !== undefined) state.keywords = a.keywords;
      if (a.description !== undefined) state.description = a.description;
      if (a.whatsNew !== undefined) state.whatsNew = a.whatsNew;
      if (a.promotionalText !== undefined) state[pathname.endsWith("/vl-new") ? "promoNext" : "promo"] = a.promotionalText;
      return json({ data: body.data });
    }
    if (pathname === "/v1/reviewSubmissions" && method === "GET") {
      const open = state.submission && searchParams.get("filter[state]")!.split(",").includes(state.submission.state);
      return json({ data: open ? [{ type: "reviewSubmissions", id: "rs-1", attributes: { state: state.submission!.state, submittedDate: null } }] : [] });
    }
    if (pathname === "/v1/reviewSubmissions/rs-1/items") {
      return json({
        data: state.submission!.items.map((item) => ({ type: "reviewSubmissionItems", id: item.id, attributes: { state: "READY_FOR_REVIEW" }, relationships: { appStoreVersion: { data: item.version && { type: "appStoreVersions", id: item.version } } } })),
      });
    }
    if (pathname === "/v1/reviewSubmissions" && method === "POST") {
      assert.deepEqual([body.data.attributes.platform, body.data.relationships.app.data.id], ["IOS", APP_ID]);
      state.submission = { state: "READY_FOR_REVIEW", items: [] };
      return json({ data: { type: "reviewSubmissions", id: "rs-1" } }, 201);
    }
    if (pathname === "/v1/reviewSubmissionItems" && method === "POST") {
      state.submission!.items.push({ id: "rsi-1", version: body.data.relationships.appStoreVersion.data.id });
      state.nextState = "READY_FOR_REVIEW";
      return json({ data: { type: "reviewSubmissionItems", id: "rsi-1" } }, 201);
    }
    if (pathname === "/v1/reviewSubmissionItems/rsi-1" && method === "DELETE") {
      state.submission!.items = state.submission!.items.filter((item) => item.id !== "rsi-1");
      state.nextState = "PREPARE_FOR_SUBMISSION";
      return new Response(null, { status: 204 });
    }
    if (pathname === "/v1/reviewSubmissions/rs-1" && method === "PATCH") {
      if (body.data.attributes.submitted) {
        if (state.refuseSubmit) {
          const missing = { "/v1/appStoreVersions/v-new": [{ status: "409", detail: "An export compliance answer is required." }] };
          return json({ errors: [{ status: "409", detail: "The version is not in a valid state.", meta: { associatedErrors: missing } }] }, 409);
        }
        state.nextState = state.submission!.state = "WAITING_FOR_REVIEW";
      } else {
        assert.equal(body.data.attributes.canceled, true);
        state.submission = null;
        state.nextState = "DEVELOPER_REJECTED";
      }
      return json({ data: body.data });
    }
    if (pathname === `/v1/apps/${APP_ID}/subscriptionGroups`) {
      return json({
        data: [{ type: "subscriptionGroups", id: "g1" }],
        included: [{ type: "subscriptions", id: "sub-month", attributes: { name: "Drivio Pro Monthly", productId: "drivio.pro.monthly", subscriptionPeriod: "ONE_MONTH", state: "APPROVED" } }],
      });
    }
    if (pathname === "/v1/subscriptions/sub-month/prices") {
      return json({
        data: state.prices.map((p) => ({ type: "subscriptionPrices", id: p.id, attributes: { startDate: p.startDate, preserved: p.preserved }, relationships: { subscriptionPricePoint: { data: { type: "subscriptionPricePoints", id: p.point } } } })),
        included: Object.entries(points).map(([id, customerPrice]) => ({ type: "subscriptionPricePoints", id, attributes: { customerPrice } })),
      });
    }
    if (pathname === "/v1/subscriptions/sub-month/pricePoints") {
      // Two pages, to exercise following `links.next`.
      const all = Object.entries(points).map(([id, customerPrice]) => ({ type: "subscriptionPricePoints", id, attributes: { customerPrice } }));
      if (searchParams.get("cursor") === "2") return json({ data: all.slice(2), links: {} });
      return json({ data: all.slice(0, 2), links: { next: "https://api.appstoreconnect.apple.com/v1/subscriptions/sub-month/pricePoints?cursor=2" } });
    }
    if (method === "POST" && pathname === "/v1/subscriptionPrices") {
      const id = `price-${state.prices.length + 1}`;
      const startDate = body.data.attributes.startDate;
      // As the store answers for a subscription that is approved.
      if (!startDate) return error(409, "Initial price cannot be created again after subscription is approved.");
      if (startDate < state.earliestPriceStart) return error(409, `The provided start date is invalid. It must be on or after ${state.earliestPriceStart}.`);
      // Keeping the price for existing subscribers marks the one in effect as preserved from the moment the change is scheduled.
      if (body.data.attributes.preserveCurrentPrice) for (const p of state.prices) if (!p.startDate || p.startDate <= "2026-12-20") p.preserved = true;
      state.prices.push({ id, point: body.data.relationships.subscriptionPricePoint.data.id, startDate, preserved: false });
      return json({ data: { type: "subscriptionPrices", id } }, 201);
    }
    if (pathname === "/v1/salesReports") {
      assert.equal(searchParams.get("filter[vendorNumber]"), "85001234");
      assert.equal(searchParams.get("filter[version]"), "1_0");
      const text = report(searchParams.get("filter[reportDate]")!);
      if (!text) return error(404, "There were no sales for the date specified.");
      return new Response(gzipSync(Buffer.from(text)), { status: 200, headers: { "content-type": "application/a-gzip" } });
    }
    return error(404, `fake has no ${method} ${pathname}`);
  }

  return { pem, calls, fetch: fetchFake, state, addEditableVersion: () => (editable = true) };
}

describe("growth endpoint", () => {
  let h: Harness;
  let fake: Fake;
  let appId: string;

  const storeKey = (as: string, overrides: Record<string, unknown> = {}) =>
    h.api("POST", "/growth/store-key", {
      as,
      body: { issuer_id: "57246542-96fe-1a63-e053-0824d011072a", key_id: "2X9R4HXF34", vendor_number: "85001234", private_key: fake.pem, ...overrides },
    });
  const grow = (name: string, args: Record<string, unknown>, as = "alice-oauth") => h.tool(name, args, { as, grow: true });
  const connect = (as: string, args: Record<string, unknown>, key = newKey()) =>
    grow("growth_connect_app", { app_store_url: `https://apps.apple.com/us/app/drivio/id${APP_ID}`, idempotency_key: key, ...args }, as);

  before(async () => {
    fake = await createFake();
    h = await createHarness({ growth: { secretKey: SECRET, fetch: fake.fetch, now: () => NOW } });
  });
  after(() => h.close());

  test("the growth tools live on their own endpoint and need sign-in", async () => {
    const directory = await h.mcp("tools/list", {}, { as: "alice" });
    const names: string[] = directory.body.result.tools.map((t: any) => t.name);
    assert.ok(names.includes("search_software"));
    assert.equal(names.filter((n) => n.startsWith("growth_")).length, 0);

    const growTools = await h.mcp("tools/list", {}, { as: "alice", grow: true });
    const growNames: string[] = growTools.body.result.tools.map((t: any) => t.name);
    assert.ok(growNames.length >= 10);
    assert.ok(growNames.every((n) => n.startsWith("growth_")));
    // Key handling and disconnecting are never tools.
    for (const hidden of ["growth_set_store_key", "growth_delete_store_key", "growth_get_store_key", "growth_disconnect_app", "growth_hit_link"]) {
      assert.ok(!growNames.includes(hidden), hidden);
    }
    for (const tool of growTools.body.result.tools) assert.ok(tool.description.length > 80, tool.name);

    const wrongEndpoint = await h.mcp("tools/call", { name: "growth_list_apps", arguments: {} }, { as: "alice" });
    assert.match(wrongEndpoint.body.error.message, /Unknown tool/);
    const otherWay = await h.mcp("tools/call", { name: "search_software", arguments: {} }, { as: "alice", grow: true });
    assert.match(otherWay.body.error.message, /Unknown tool/);

    const anonymous = await h.mcp("tools/list", {}, { grow: true });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp\/grow/);

    const init = await h.mcp("initialize", { protocolVersion: "2025-06-18" }, { as: "alice", grow: true });
    assert.equal(init.body.result.serverInfo.name, "gitdex-grow");
    assert.match(init.body.result.instructions, /Never ask for or accept a store key/);
  });

  test("a store key is entered from a browser session only, checked with the store, and never comes back", async () => {
    assert.equal((await storeKey("alice-oauth")).status, 403);
    assert.equal((await h.api("DELETE", "/growth/store-key", { as: "alice-oauth" })).status, 403);
    assert.equal((await storeKey(null as unknown as string)).status, 401);

    const noKeyYet = await grow("growth_list_apps", {});
    assert.equal(noKeyYet.data.store_key.connected, false);
    const early = await connect("alice-oauth", {});
    assert.equal(early.data.error.code, "INVALID_STATE");

    const garbage = await storeKey("alice", { private_key: "-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5IGF0IGFsbCwganVzdCBzb21lIGJhc2U2NCB0ZXh0IHRoYXQgaXMgbG9uZyBlbm91Z2ggdG8gcGFzcyB0aGUgbGVuZ3RoIGNoZWNr\n-----END PRIVATE KEY-----" });
    assert.equal(garbage.status, 422);
    assert.equal(garbage.body.error.details.fields[0].field, "private_key");

    fake.state.rejectKey = true;
    const refused = await storeKey("alice");
    assert.equal(refused.status, 409);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_credentials`))[0].n, 0);
    fake.state.rejectKey = false;

    const saved = await storeKey("alice");
    assert.equal(saved.status, 200);
    assert.deepEqual({ connected: saved.body.connected, key_id: saved.body.key_id, sales: saved.body.sales_reports }, { connected: true, key_id: "2X9R4HXF34", sales: true });
    assert.ok(!JSON.stringify(saved.body).includes("PRIVATE KEY"));

    const row = (await h.db.query(`select private_key_enc from growth_credentials`))[0];
    const stored = String(row.private_key_enc);
    assert.match(stored, /^v1\./);
    assert.ok(!stored.includes("PRIVATE") && !stored.includes(fake.pem.split("\n")[1]));
    // Bound to the owner: the same ciphertext under another account does not open.
    assert.equal(await decryptSecret(SECRET, stored, `${h.userId("alice")}:app_store`), fake.pem.trim());
    await assert.rejects(decryptSecret(SECRET, stored, `${h.userId("bob")}:app_store`));

    const status = await h.api("GET", "/growth/store-key", { as: "alice-oauth" });
    assert.equal(status.body.connected, true);
    assert.ok(!JSON.stringify(status.body).includes("private"));
    assert.equal((await h.db.query(`select count(*)::int as n from audit_events where event_type = 'growth.key.saved'`))[0].n, 1);
  });

  test("connecting an app shows the mandate first, writes once, and stays with its owner", async () => {
    const key = newKey();
    const preview = await connect("alice-oauth", { allow_price: true, price_min: 1.99, price_max: 5.99 }, key);
    assert.equal(preview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(preview.data.error.details.preview.app.name, "Drivio");
    assert.match(preview.data.error.details.preview.in_words, /every change is shown to the owner first/);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_apps`))[0].n, 0);

    // Asking for "auto" is itself something only the owner can approve.
    const auto = await connect("alice-oauth", { autonomy: "auto" });
    assert.equal(auto.data.error.code, "CONFIRMATION_REQUIRED");
    assert.match(auto.data.error.recovery, /Do not set confirmed=true on your own/);

    const autoWithoutRange = await connect("alice-oauth", { allow_price: true, autonomy: "auto", confirmed: true });
    assert.equal(autoWithoutRange.data.error.code, "VALIDATION_FAILED");

    const done = await connect("alice-oauth", { allow_price: true, price_min: 1.99, price_max: 5.99, confirmed: true }, key);
    assert.equal(done.isError, false);
    appId = done.data.app_id;
    assert.equal(done.data.mandate.autonomy, "ask");

    const retry = await connect("alice-oauth", { allow_price: true, price_min: 1.99, price_max: 5.99, confirmed: true }, key);
    assert.equal(retry.data.idempotent_replay, true);
    assert.equal(retry.data.app_id, appId);
    const again = await connect("alice-oauth", { confirmed: true });
    assert.equal(again.data.error.code, "CONFLICT");
    assert.equal((await h.db.query(`select count(*)::int as n from growth_apps`))[0].n, 1);

    // Bob has no key and cannot reach Alice's app by its ID.
    const bob = await grow("growth_get_due", { app_id: appId }, "bob-oauth");
    assert.equal(bob.data.error.code, "NOT_FOUND");
    assert.equal((await grow("growth_list_apps", {}, "bob-oauth")).data.items.length, 0);

    const software = await publishSoftware(h, "bob");
    const linked = await grow("growth_connect_app", { app_store_id: OTHER_APP_ID, software_id: software, idempotency_key: newKey(), confirmed: true });
    assert.equal(linked.data.error.code, "FORBIDDEN");
  });

  test("status reads sales for this app only, the listing and the price", async () => {
    const res = await grow("growth_get_status", { app_id: appId, days: 3 });
    assert.equal(res.isError, false);
    assert.equal(res.data.sales.available, true);
    // Three days ending yesterday; 2026-12-19 has no report (404) and counts as zero.
    assert.deepEqual(res.data.sales.daily.map((d: any) => d.day), ["2026-12-17", "2026-12-18", "2026-12-19"]);
    assert.deepEqual(res.data.sales.totals, { days: 3, downloads: 24, purchase_units: 4, proceeds: { USD: 8.36 } });
    assert.equal(res.data.listing.live.subtitle, "Auto GPS Tracker, Log & Map");
    assert.equal(res.data.listing.live.version, "1.2.2");
    assert.deepEqual(res.data.listing.live.editable_fields, ["promotional_text"]);
    assert.equal(res.data.listing.editable, null);
    assert.equal(res.data.subscriptions[0].price.current, "2.99");

    // A final day is kept and not downloaded again.
    assert.equal((await h.db.query(`select count(*)::int as n from growth_daily`))[0].n, 1);
    const before = fake.calls.filter((c) => c.path === "/v1/salesReports").length;
    await grow("growth_get_status", { app_id: appId, days: 3 });
    assert.equal(fake.calls.filter((c) => c.path === "/v1/salesReports").length - before, 2);
  });

  test("a listing change is previewed, limited by what the store accepts, logged and undone", async () => {
    const key = newKey();
    const args = { app_id: appId, promotional_text: "Holiday road trip? Drivio records it for you.", reason: "Holiday travel week: test whether a seasonal line lifts page conversion.", idempotency_key: key };
    const noReason = await grow("growth_update_listing", { app_id: appId, promotional_text: "x", idempotency_key: newKey() });
    assert.equal(noReason.data.error.code, "VALIDATION_FAILED");

    const preview = await grow("growth_update_listing", args);
    assert.equal(preview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.match(preview.data.error.message, /Show the owner this preview/);
    assert.match(preview.data.error.recovery, /Do not set confirmed=true on your own/);
    assert.deepEqual(preview.data.error.details.preview.changes[0], { field: "promotional_text", target: "live", version: "1.2.2", from: "", to: args.promotional_text, editable_now: true });
    assert.equal(fake.calls.filter((c) => c.method === "PATCH").length, 0);

    // Keywords need a version in preparation; the live version alone refuses them.
    const blocked = await grow("growth_update_listing", { app_id: appId, keywords: "drive,driving,route", reason: "Broader keyword coverage for search.", idempotency_key: newKey(), confirmed: true });
    assert.equal(blocked.data.error.code, "INVALID_STATE");
    assert.match(blocked.data.error.message, /version that is being prepared/);
    const spaced = await grow("growth_update_listing", { app_id: appId, keywords: "drive, route", reason: "Broader keyword coverage for search.", idempotency_key: newKey() });
    assert.equal(spaced.data.error.details.fields[0].field, "keywords");

    const applied = await grow("growth_update_listing", { ...args, confirmed: true });
    assert.equal(applied.data.status, "applied");
    assert.equal(fake.state.promo, args.promotional_text);
    const replay = await grow("growth_update_listing", { ...args, confirmed: true });
    assert.equal(replay.data.idempotent_replay, true);
    assert.equal(fake.calls.filter((c) => c.method === "PATCH").length, 1);

    const same = await grow("growth_update_listing", { ...args, idempotency_key: newKey(), confirmed: true });
    assert.equal(same.data.error.code, "VALIDATION_FAILED");

    const log = await grow("growth_list_changes", { app_id: appId });
    assert.equal(log.data.total, 1);
    assert.deepEqual(log.data.items[0].before, { locale: "en-US", fields: { promotional_text: "" } });
    assert.equal(log.data.items[0].reason, args.reason);

    // With a version in preparation the store takes subtitle and keywords; here it refuses the second one.
    fake.addEditableVersion();
    fake.state.refusePatchOf = "keywords";
    const partial = await grow("growth_update_listing", { app_id: appId, subtitle: "Automatic Road Trip Log", keywords: "drive,driving,route", reason: "Subtitle and keywords aligned on road trip searches.", idempotency_key: newKey(), confirmed: true });
    assert.equal(partial.data.status, "partial");
    assert.deepEqual(partial.data.applied_fields, ["subtitle"]);
    assert.match(partial.data.refused, /Keywords cannot be edited/);
    fake.state.refusePatchOf = null;

    // Every field of the version in preparation is read and can be changed, "What's New" included.
    const ready = (await grow("growth_get_status", { app_id: appId, days: 1 })).data.listing;
    assert.equal(ready.editable.version, "1.3.0");
    assert.equal(ready.editable.state, "PREPARE_FOR_SUBMISSION");
    assert.deepEqual(ready.editable.editable_fields, ["name", "subtitle", "keywords", "description", "whats_new", "promotional_text"]);
    assert.deepEqual([ready.editable.keywords, ready.editable.description, ready.editable.whats_new], ["drive,route", "Hit the road.", "Bug fixes."]);
    const news = await grow("growth_update_listing", { app_id: appId, whats_new: "Yearly free trial.", reason: "Tell people about the new free trial.", idempotency_key: newKey(), confirmed: true });
    assert.deepEqual(news.data.applied_fields, ["whats_new"]);
    assert.equal(fake.state.whatsNew, "Yearly free trial.");
    const patch = fake.calls.filter((c) => c.method === "PATCH").at(-1)!;
    assert.equal(patch.path, "/v1/appStoreVersionLocalizations/vl-new");
    assert.deepEqual(patch.body.data.attributes, { whatsNew: "Yearly free trial." });
    const restored = await grow("growth_rollback_change", { change_id: news.data.change_id, reason: "The trial is not in this version.", idempotency_key: newKey(), confirmed: true });
    assert.equal(restored.data.status, "applied");
    assert.equal(fake.state.whatsNew, "Bug fixes.");

    const undoKey = newKey();
    const undoPreview = await grow("growth_rollback_change", { change_id: partial.data.change_id, reason: "Owner prefers the earlier subtitle.", idempotency_key: undoKey });
    assert.equal(undoPreview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.deepEqual(undoPreview.data.error.details.preview.restores, { subtitle: "Auto GPS Tracker, Log & Map" });
    const undone = await grow("growth_rollback_change", { change_id: partial.data.change_id, reason: "Owner prefers the earlier subtitle.", idempotency_key: undoKey, confirmed: true });
    assert.equal(undone.data.status, "applied");
    assert.equal(fake.state.subtitle, "Auto GPS Tracker, Log & Map");
    const twice = await grow("growth_rollback_change", { change_id: partial.data.change_id, reason: "Owner prefers the earlier subtitle.", idempotency_key: newKey(), confirmed: true });
    assert.equal(twice.data.error.code, "INVALID_STATE");
  });

  test("promotional text is read, changed and undone on the version it belongs to", async () => {
    const reason = "The new line goes out with the next release.";
    const { live, editable } = (await grow("growth_get_status", { app_id: appId, days: 1 })).data.listing;
    assert.deepEqual([live.version, live.promotional_text], ["1.2.2", "Holiday road trip? Drivio records it for you."]);
    assert.deepEqual([editable.version, editable.promotional_text], ["1.3.0", "Text waiting for 1.3.0."]);

    const args = { app_id: appId, promotional_text: "Start driving.", promotional_text_target: "editable", reason, idempotency_key: newKey() };
    const preview = await grow("growth_update_listing", args);
    assert.deepEqual(preview.data.error.details.preview.changes, [
      { field: "promotional_text", target: "editable", version: "1.3.0", from: "Text waiting for 1.3.0.", to: "Start driving.", editable_now: true },
    ]);
    const next = await grow("growth_update_listing", { ...args, confirmed: true });
    assert.deepEqual(next.data.written, [{ field: "promotional_text", target: "editable", version: "1.3.0" }]);
    assert.deepEqual([fake.state.promo, fake.state.promoNext], ["Holiday road trip? Drivio records it for you.", "Start driving."]);
    const logged = (await grow("growth_list_changes", { app_id: appId })).data.items.find((c: any) => c.id === next.data.change_id);
    assert.match(logged.summary, /promotional_text on 1\.3\.0 \(in preparation\)/);
    assert.deepEqual(logged.after.written, next.data.written);
    assert.equal(logged.before.fields.promotional_text, "Text waiting for 1.3.0.");

    // Fields of both versions in one call go to two different records.
    const both = await grow("growth_update_listing", { app_id: appId, promotional_text: "Live line.", whats_new: "Faster map.", reason, idempotency_key: newKey(), confirmed: true });
    assert.deepEqual(both.data.written.map((w: any) => [w.field, w.version]), [["promotional_text", "1.2.2"], ["whats_new", "1.3.0"]]);
    assert.deepEqual([fake.state.promo, fake.state.promoNext, fake.state.whatsNew], ["Live line.", "Start driving.", "Faster map."]);

    const stray = await grow("growth_update_listing", { app_id: appId, keywords: "drive", promotional_text_target: "editable", reason, idempotency_key: newKey() });
    assert.equal(stray.data.error.details.fields[0].field, "promotional_text_target");

    // 1.3.0 is released with its text: undoing the change now means the live page, not the version after it.
    Object.assign(fake.state, { liveVersion: "1.3.0", nextVersion: "1.4.0", promo: "Start driving.", promoNext: "Text waiting for 1.4.0." });
    const lost = await grow("growth_rollback_change", { change_id: both.data.change_id, reason: "Trying to undo text of a replaced version.", idempotency_key: newKey(), confirmed: true });
    assert.equal(lost.data.error.code, "INVALID_STATE");
    assert.match(lost.data.error.message, /can no longer be changed/);
    const undone = await grow("growth_rollback_change", { change_id: next.data.change_id, reason: "The earlier line was better.", idempotency_key: newKey(), confirmed: true });
    assert.deepEqual(undone.data.written, [{ field: "promotional_text", target: "live", version: "1.3.0" }]);
    assert.deepEqual([fake.state.promo, fake.state.promoNext], ["Text waiting for 1.3.0.", "Text waiting for 1.4.0."]);

    Object.assign(fake.state, { liveVersion: "1.2.2", nextVersion: "1.3.0" });
    await h.db.query(`delete from growth_changes where id = any($1::text[]) or reverts_change_id = $2`, [[both.data.change_id, next.data.change_id], next.data.change_id]);
  });

  test("a version is submitted to App Review and taken back, with the build the caller named", async () => {
    const reason = "Texts are final and the build is tested.";
    const submit = (args: Record<string, unknown> = {}, as?: string) =>
      grow("growth_submit_for_review", { app_id: appId, version: "1.3.0", build: "110", reason, idempotency_key: newKey(), ...args }, as);
    const sent = () => fake.calls.filter((c) => c.method !== "GET" && c.path.startsWith("/v1/reviewSubmission")).length;

    const status = (await grow("growth_get_status", { app_id: appId, days: 1 })).data.review;
    assert.deepEqual([status.version, status.state, status.build.number, status.release_type, status.submission], ["1.3.0", "PREPARE_FOR_SUBMISSION", "110", "AFTER_APPROVAL", null]);

    const key = newKey();
    const preview = await submit({ idempotency_key: key });
    assert.equal(preview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.match(preview.data.error.recovery, /Do not set confirmed=true on your own/);
    const shown = preview.data.error.details.preview;
    assert.deepEqual([shown.version, shown.replaces, shown.build.number, shown.whats_new], ["1.3.0", "1.2.2", "110", { "en-US": "Faster map." }]);
    assert.match(shown.release, /released to users automatically/);

    // Nothing is sent for another account, another version or build, a build that is not ready, or a draft with other things in it.
    assert.equal((await submit({ confirmed: true }, "bob-oauth")).data.error.code, "NOT_FOUND");
    assert.equal((await submit({ confirmed: true, build: "109" })).data.error.details.fields[0].field, "build");
    assert.equal((await submit({ confirmed: true, version: "1.2.2" })).data.error.details.fields[0].field, "version");
    fake.state.build!.processingState = "PROCESSING";
    assert.equal((await submit({ confirmed: true })).data.error.code, "INVALID_STATE");
    fake.state.build!.processingState = "VALID";
    fake.state.submission = { state: "READY_FOR_REVIEW", items: [{ id: "rsi-event", version: null }] };
    assert.match((await submit({ confirmed: true })).data.error.message, /1 other item/);
    fake.state.submission = null;
    fake.state.nextState = "REJECTED";
    assert.equal((await submit({ confirmed: true })).data.error.code, "INVALID_STATE");
    fake.state.nextState = "PREPARE_FOR_SUBMISSION";
    assert.equal(sent(), 0);

    // Apple refuses: its reason is passed on, and the version is left as editable as before.
    fake.state.refuseSubmit = true;
    const refused = await submit({ confirmed: true });
    assert.equal(refused.data.error.code, "INVALID_STATE");
    assert.match(refused.data.error.message, /export compliance answer is required/);
    assert.equal(fake.state.nextState, "PREPARE_FOR_SUBMISSION");
    fake.state.refuseSubmit = false;

    const done = await submit({ idempotency_key: key, confirmed: true });
    assert.equal(done.data.status, "submitted");
    assert.equal(fake.state.submission!.state, "WAITING_FOR_REVIEW");
    const before = sent();
    assert.equal((await submit({ idempotency_key: key, confirmed: true })).data.idempotent_replay, true);
    assert.match((await submit({ confirmed: true })).data.error.message, /already with App Review/);
    assert.equal(sent(), before);

    // Logged, never due for measurement, and not undone by the general undo.
    const log = (await grow("growth_list_changes", { app_id: appId })).data.items[0];
    assert.deepEqual([log.kind, log.measure_after, log.after.build], ["review", null, "110"]);
    const undo = await grow("growth_rollback_change", { change_id: log.id, reason: "Trying the general undo.", idempotency_key: newKey(), confirmed: true });
    assert.match(undo.data.error.message, /growth_cancel_review/);

    const cancelArgs = { app_id: appId, version: "1.3.0", reason: "A crash turned up in the submitted build.", idempotency_key: newKey() };
    const cancelPreview = await grow("growth_cancel_review", cancelArgs);
    assert.equal(cancelPreview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(fake.state.submission!.state, "WAITING_FOR_REVIEW");
    const cancelled = await grow("growth_cancel_review", { ...cancelArgs, confirmed: true });
    assert.equal(cancelled.data.status, "cancelling");
    assert.equal((await grow("growth_cancel_review", { ...cancelArgs, confirmed: true })).data.idempotent_replay, true);
    assert.equal((await grow("growth_cancel_review", { ...cancelArgs, idempotency_key: newKey(), confirmed: true })).data.error.code, "INVALID_STATE");

    fake.state.nextState = "PREPARE_FOR_SUBMISSION";
    await h.db.query(`delete from growth_changes where kind = 'review'`);
  });

  test("a price change stays inside the owner's range and the app's own subscriptions", async () => {
    const base = { app_id: appId, subscription_id: "sub-month", reason: "Two payers at 2.99; test whether 4.99 holds conversion." };
    const outside = await grow("growth_set_subscription_price", { ...base, price: 9.99, idempotency_key: newKey(), confirmed: true });
    assert.equal(outside.data.error.code, "FORBIDDEN");
    const notAPoint = await grow("growth_set_subscription_price", { ...base, price: 4.5, idempotency_key: newKey(), confirmed: true });
    assert.equal(notAPoint.data.error.code, "VALIDATION_FAILED");
    assert.match(notAPoint.data.error.details.fields[0].issue, /nearest: 4\.99/);
    const foreign = await grow("growth_set_subscription_price", { ...base, subscription_id: "sub-of-other-app", price: 4.99, idempotency_key: newKey(), confirmed: true });
    assert.equal(foreign.data.error.code, "NOT_FOUND");
    const unchanged = await grow("growth_set_subscription_price", { ...base, price: 2.99, idempotency_key: newKey(), confirmed: true });
    assert.equal(unchanged.data.error.code, "VALIDATION_FAILED");
    assert.equal(fake.calls.filter((c) => c.path === "/v1/subscriptionPrices").length, 0);

    // No date: an approved subscription cannot change price at once, so the first day the store takes is used and shown.
    const key = newKey();
    const preview = await grow("growth_set_subscription_price", { ...base, price: 4.99, idempotency_key: key });
    assert.equal(preview.data.error.code, "CONFIRMATION_REQUIRED");
    assert.equal(preview.data.error.details.preview.from, "2.99");
    assert.equal(preview.data.error.details.preview.starts, "2026-12-22");
    assert.equal(preview.data.error.details.preview.existing_subscribers, "keep paying their current price");
    assert.equal(fake.calls.filter((c) => c.path === "/v1/subscriptionPrices").length, 0);

    // A date that is too early is refused in the preview already, with the earliest one.
    const tooEarly = await grow("growth_set_subscription_price", { ...base, price: 4.99, start_date: "2026-12-21", idempotency_key: newKey() });
    assert.equal(tooEarly.data.error.code, "VALIDATION_FAILED");
    assert.match(tooEarly.data.error.details.fields[0].issue, /on or after 2026-12-22/);
    // The store has the last word: when it asks for a later day than expected, a date that was asked for is refused with
    // the store's day and nothing is recorded.
    fake.state.earliestPriceStart = "2026-12-23";
    const refused = await grow("growth_set_subscription_price", { ...base, price: 4.99, start_date: "2026-12-22", idempotency_key: newKey(), confirmed: true });
    assert.equal(refused.data.error.code, "VALIDATION_FAILED");
    assert.equal(refused.data.error.details.earliest_start_date, "2026-12-23");
    assert.equal(fake.state.prices.length, 1);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_changes where kind = 'price'`))[0].n, 0);

    // With no date asked for, the store's day is taken instead, returned, and the measurement counts from it.
    const applied = await grow("growth_set_subscription_price", { ...base, price: 4.99, idempotency_key: key, confirmed: true });
    assert.equal(applied.data.status, "applied");
    assert.equal(applied.data.starts, "2026-12-23");
    const posts = fake.calls.filter((c) => c.path === "/v1/subscriptionPrices");
    assert.deepEqual(posts.slice(-2).map((c) => c.body.data.attributes.startDate), ["2026-12-22", "2026-12-23"]);
    const sent = posts.at(-1)!.body.data;
    assert.equal(sent.attributes.preserveCurrentPrice, true);
    assert.equal(sent.relationships.subscriptionPricePoint.data.id, "pp-499");
    assert.equal(sent.relationships.subscription.data.id, "sub-month");
    const recorded = (await h.db.query(`select after, to_char(measure_after at time zone 'UTC', 'YYYY-MM-DD') as day from growth_changes where id = $1`, [applied.data.change_id]))[0] as any;
    assert.equal(recorded.after.start_date, "2026-12-23");
    assert.equal(recorded.day, "2027-01-06");

    // A price that is scheduled does not hide the one still in effect, also when the store marks that one as preserved.
    const status = await grow("growth_get_status", { app_id: appId });
    assert.equal(status.data.subscriptions[0].price.current, "2.99");
    assert.deepEqual(status.data.subscriptions[0].price.scheduled, [{ price: "4.99", start_date: "2026-12-23" }]);
    assert.deepEqual(status.data.subscriptions[0].price.records, [
      { price: "2.99", start_date: null, preserved: true },
      { price: "4.99", start_date: "2026-12-23", preserved: false },
    ]);
    const twice = await grow("growth_set_subscription_price", { ...base, price: 4.99, idempotency_key: newKey(), confirmed: true });
    assert.equal(twice.data.error.code, "VALIDATION_FAILED");
    assert.match(twice.data.error.message, /already scheduled to start on 2026-12-23/);
    const other = await grow("growth_set_subscription_price", { ...base, price: 5.99, idempotency_key: newKey() });
    assert.equal(other.data.error.details.preview.from, "2.99");
    assert.deepEqual(other.data.error.details.preview.already_scheduled, [{ price: "4.99", start_date: "2026-12-23" }]);

    // Once the day has come the new price is the current one.
    const started = fake.state.prices.at(-1)!;
    started.startDate = "2026-12-19";
    const later = await grow("growth_get_status", { app_id: appId });
    assert.equal(later.data.subscriptions[0].price.current, "4.99");
    assert.deepEqual(later.data.subscriptions[0].price.scheduled, []);

    const undo = await grow("growth_rollback_change", { change_id: applied.data.change_id, reason: "Conversion dropped after the increase.", idempotency_key: newKey(), confirmed: true });
    assert.equal(undo.data.price, "2.99");
    assert.equal(undo.data.starts, "2026-12-23");
    const back = fake.calls.filter((c) => c.path === "/v1/subscriptionPrices").at(-1)!.body.data;
    assert.equal(back.relationships.subscriptionPricePoint.data.id, "pp-299");
    assert.equal(back.attributes.startDate, "2026-12-23");
  });

  test("a mandate that forbids a kind of change is final, and 'auto' says so in the preview", async () => {
    await h.db.query(`update growth_apps set mandate = mandate || '{"allow_listing": false, "allow_price": false}'::jsonb where id = $1`, [appId]);
    const listing = await grow("growth_update_listing", { app_id: appId, promotional_text: "Another line.", reason: "Trying a second seasonal line.", idempotency_key: newKey(), confirmed: true });
    assert.equal(listing.data.error.code, "FORBIDDEN");
    const price = await grow("growth_set_subscription_price", { app_id: appId, subscription_id: "sub-month", price: 4.99, reason: "Trying the higher price again.", idempotency_key: newKey(), confirmed: true });
    assert.equal(price.data.error.code, "FORBIDDEN");
    const review = { app_id: appId, version: "1.3.0", build: "110", reason: "Trying to submit without permission.", idempotency_key: newKey() };
    assert.equal((await grow("growth_submit_for_review", { ...review, confirmed: true })).data.error.code, "FORBIDDEN");

    await h.db.query(`update growth_apps set mandate = mandate || '{"allow_listing": true, "autonomy": "auto"}'::jsonb where id = $1`, [appId]);
    const preview = await grow("growth_update_listing", { app_id: appId, promotional_text: "Another line.", reason: "Trying a second seasonal line.", idempotency_key: newKey() });
    assert.match(preview.data.error.message, /without being asked each time/);
    // The advice follows the mandate too, and does not ask for an approval the owner already gave.
    assert.match(preview.data.error.recovery, /retry with confirmed=true/);
    assert.doesNotMatch(preview.data.error.recovery, /on your own|explicit approval/);
    const autoReview = await grow("growth_submit_for_review", review);
    assert.match(autoReview.data.error.message, /without being asked each time/);
    assert.match(autoReview.data.error.recovery, /version and build the owner wants out/);

    // Who confirms is the mandate's decision only for changes inside it; connecting always needs the owner.
    const tools = (await h.mcp("tools/list", {}, { as: "alice", grow: true })).body.result.tools;
    const confirmed = (name: string) => tools.find((t: any) => t.name === name).inputSchema.properties.confirmed.description;
    for (const name of ["growth_update_listing", "growth_set_subscription_price", "growth_rollback_change", "growth_submit_for_review", "growth_cancel_review"]) assert.match(confirmed(name), /with 'auto', you may set it/);
    for (const name of ["growth_connect_app", "growth_connect_site"]) assert.match(confirmed(name), /Never set it on your own initiative/);
  });

  test("a run returns what is due, proposes a schedule once, and records measurements", async () => {
    const first = await grow("growth_get_due", { app_id: appId });
    assert.equal(first.data.run.first_run, true);
    assert.match(first.data.schedule.ask_the_owner, /only if they say yes/i);
    assert.ok(first.data.schedule.suggested_prompt.includes(appId));
    assert.equal(first.data.measure_now.length, 0);
    assert.ok(first.data.waiting_for_measurement.length >= 1);
    assert.match(first.data.playbook.note, /No suggestions are stored/);

    await h.db.query(`insert into growth_playbook (stage, position, title, body) values (1, 1, 'Paywall at the first export', 'Show the paywall when a trip is first exported.'), (2, 1, 'Stage two idea', 'Not for stage one.')`);
    await h.db.query(`update growth_changes set measure_after = now() - interval '1 day' where kind = 'listing' and status = 'applied'`);
    const second = await grow("growth_get_due", { app_id: appId });
    assert.equal(second.data.run.first_run, false);
    assert.equal(second.data.schedule, undefined);
    assert.deepEqual(second.data.playbook.entries.map((e: any) => e.title), ["Paywall at the first export"]);
    assert.equal(second.data.measure_now.length, 1);

    const changeId = second.data.measure_now[0].id;
    const measured = await grow("growth_record_measurement", { change_id: changeId, outcome: "unclear", note: "7 days before: 41 downloads, 1 purchase; after: 44 and 1. Too little to tell.", idempotency_key: newKey() });
    assert.equal(measured.data.measured, true);
    assert.equal((await grow("growth_get_due", { app_id: appId })).data.measure_now.length, 0);
    const bob = await grow("growth_record_measurement", { change_id: changeId, outcome: "better", note: "Not my change, should not work.", idempotency_key: newKey() }, "bob-oauth");
    assert.equal(bob.data.error.code, "NOT_FOUND");

    // Counted against the service's clock, which the test holds still, not the database's.
    await h.db.query(`update growth_apps set last_run_at = $2::timestamptz - interval '5 days' where id = $1`, [appId, new Date(NOW).toISOString()]);
    const stale = await grow("growth_get_due", { app_id: appId });
    assert.equal(stale.data.run.schedule_looks_stopped, true);
    assert.ok(stale.data.schedule);

    const staged = await grow("growth_set_stage", { app_id: appId, stage: 2, evidence: "Two paying subscribers in the last 30 days.", idempotency_key: newKey() });
    assert.equal(staged.data.stage, 2);
    assert.deepEqual((await grow("growth_get_due", { app_id: appId })).data.playbook.entries.map((e: any) => e.title), ["Stage two idea"]);
  });

  test("owner steps carry a tracked link, and the link counts visits without revealing anything else", async () => {
    const task = await grow("growth_create_task", {
      app_id: appId,
      title: "Post the trip report in r/roadtrip",
      channel: "Reddit r/roadtrip",
      instructions: "1. Read the subreddit's self-promotion rule. 2. Post the text below as a trip report. 3. Mention the app only if someone asks how the map was made.",
      content: "We drove the coast for nine days...",
      with_tracked_link: true,
      idempotency_key: newKey(),
    });
    assert.equal(task.isError, false);
    assert.match(task.data.tracked_link, /^https:\/\/gitdex\.test\/go\/[a-z0-9]{8}$/);
    assert.match(task.data.next, /GitDex sends no email/);
    const slug = task.data.tracked_link.split("/").pop();

    const hit = await h.api("GET", `/growth/links/${slug}/hit`);
    assert.deepEqual(hit.body, { target_url: `https://apps.apple.com/app/id${APP_ID}` });
    await h.api("GET", `/growth/links/${slug}/hit`);
    assert.equal((await h.api("GET", "/growth/links/nope1234/hit")).status, 404);

    const due = await grow("growth_get_due", { app_id: appId });
    assert.equal(due.data.owner_steps_open.length, 1);
    assert.equal(due.data.owner_steps_open[0].overdue, false);
    const status = await grow("growth_get_status", { app_id: appId, days: 1 });
    assert.equal(status.data.links[0].clicks, 2);

    const notes = await h.api("GET", "/me/notifications", { as: "alice" });
    assert.ok(notes.body.items.some((n: any) => n.type === "growth_task"));

    const bob = await grow("growth_complete_task", { task_id: task.data.task_id, status: "done", idempotency_key: newKey() }, "bob-oauth");
    assert.equal(bob.data.error.code, "NOT_FOUND");
    const done = await grow("growth_complete_task", { task_id: task.data.task_id, status: "done", proof_url: "https://www.reddit.com/r/roadtrip/comments/abc123/", idempotency_key: newKey() });
    assert.equal(done.data.status, "done");
    assert.equal((await grow("growth_get_due", { app_id: appId })).data.owner_steps_open.length, 0);
  });

  test("a code step goes to the client that works in the code, which can read it without counting as a run", async () => {
    const step = {
      app_id: appId,
      assignee: "code",
      title: "Update the price on the landing page",
      channel: "website",
      instructions: "The monthly price is now 4.99. Change it in the pricing section and the FAQ. Done when no page says 2.99.",
    };
    const key = newKey();
    const made = await grow("growth_create_task", { ...step, idempotency_key: key });
    assert.equal(made.data.assignee, "code");
    assert.match(made.data.next, /does not start the other client/);
    assert.equal((await grow("growth_create_task", { ...step, idempotency_key: key })).data.task_id, made.data.task_id);
    const owner = await grow("growth_create_task", { app_id: appId, title: "Sign the new agreement", instructions: "Open App Store Connect, Business, and accept it.", idempotency_key: newKey() });
    assert.equal(owner.data.assignee, "owner");
    const wrong = await grow("growth_create_task", { ...step, assignee: "robot", idempotency_key: newKey() });
    assert.equal(wrong.data.error.code, "VALIDATION_FAILED");

    const lastRun = async () => String((await h.db.query(`select last_run_at::text as at from growth_apps where id = $1`, [appId]))[0].at);
    const before = await lastRun();
    const code = await grow("growth_list_tasks", { app_id: appId, assignee: "code" });
    assert.deepEqual(code.data.items.map((t: any) => t.task_id), [made.data.task_id]);
    assert.equal((await grow("growth_list_tasks", { app_id: appId })).data.total, 2);
    assert.equal(await lastRun(), before);
    assert.equal((await grow("growth_list_tasks", { app_id: appId }, "bob-oauth")).data.error.code, "NOT_FOUND");
    assert.equal((await h.api("GET", `/growth/apps/${appId}/tasks`)).status, 401);

    const due = await grow("growth_get_due", { app_id: appId });
    assert.deepEqual(due.data.code_tasks_open.map((t: any) => t.task_id), [made.data.task_id]);
    assert.deepEqual(due.data.owner_steps_open.map((t: any) => t.task_id), [owner.data.task_id]);

    // The limit is per side: a full code list does not stop a step for the owner.
    for (let i = 2; i <= 10; i++) assert.equal((await grow("growth_create_task", { ...step, title: `Code step ${i}`, idempotency_key: newKey() })).isError, false);
    assert.equal((await grow("growth_create_task", { ...step, idempotency_key: newKey() })).data.error.code, "CONFLICT");
    assert.equal((await grow("growth_create_task", { app_id: appId, title: "Upload the build", instructions: "Upload it from Xcode, then submit.", idempotency_key: newKey() })).isError, false);

    await grow("growth_complete_task", { task_id: made.data.task_id, status: "done", outcome: "Live on the landing page.", idempotency_key: newKey() });
    const done = await grow("growth_list_tasks", { app_id: appId, assignee: "code", status: "done" });
    assert.equal(done.data.items[0].outcome, "Live on the landing page.");
  });

  test("a release is recorded once, compared with the store, measured, and not undone here", async () => {
    const base = { app_id: appId, summary: "Simplified Chinese and a yearly free trial." };
    const key = newKey();
    const early = await grow("growth_record_release", { ...base, version: "9.9.0", idempotency_key: key });
    assert.equal(early.data.status, "applied");
    assert.equal(early.data.released_on, "2026-12-20");
    assert.equal(early.data.store_live_version, "1.2.2");
    assert.match(early.data.warning, /not 9\.9\.0/);
    assert.equal((await grow("growth_record_release", { ...base, version: "9.9.0", idempotency_key: key })).data.idempotent_replay, true);
    assert.equal((await grow("growth_record_release", { ...base, version: "9.9.0", idempotency_key: newKey() })).data.error.code, "CONFLICT");

    const live = await grow("growth_record_release", { ...base, version: "1.2.2", released_on: "2026-12-18", idempotency_key: newKey() });
    assert.equal(live.data.warning, undefined);
    for (const released_on of ["2026-12-21", "2026-02-30", "yesterday"]) {
      const bad = await grow("growth_record_release", { ...base, version: "1.1.0", released_on, idempotency_key: newKey() });
      assert.equal(bad.data.error.code, "VALIDATION_FAILED", released_on);
    }
    assert.equal((await grow("growth_record_release", { ...base, version: "1.1.0", idempotency_key: newKey() }, "bob-oauth")).data.error.code, "NOT_FOUND");
    assert.equal((await h.api("POST", `/growth/apps/${appId}/releases`, { body: { version: "1.1.0", summary: base.summary } })).status, 401);

    const due = await grow("growth_get_due", { app_id: appId });
    assert.ok(due.data.waiting_for_measurement.some((c: any) => c.kind === "release" && c.summary.startsWith("Release 1.2.2")));
    const undo = await grow("growth_rollback_change", { change_id: live.data.change_id, reason: "Trying to undo a release from here.", idempotency_key: newKey(), confirmed: true });
    assert.equal(undo.data.error.code, "INVALID_STATE");
  });

  test("the guide and the connection instructions say who does what when two clients share an app", async () => {
    const init = await h.mcp("initialize", { protocolVersion: "2025-06-18" }, { as: "alice", grow: true });
    const guide = await h.mcp("resources/read", { uri: "gitdex://ai/grow.md" }, { as: "alice", grow: true });
    for (const text of [init.body.result.instructions, guide.body.result.contents[0].text]) {
      assert.match(text, /code client/);
      assert.match(text, /growth client/);
      assert.match(text, /growth_list_tasks/);
      assert.match(text, /growth_record_release/);
    }
  });

  test("disconnecting and deleting the key are for the owner's browser session", async () => {
    assert.equal((await h.api("DELETE", `/growth/apps/${appId}`, { as: "alice-oauth" })).status, 403);
    assert.equal((await h.api("DELETE", `/growth/apps/${appId}`, { as: "bob" })).status, 404);
    assert.equal((await h.api("DELETE", `/growth/apps/${appId}`, { as: "alice" })).status, 200);
    assert.equal((await h.db.query(`select count(*)::int as n from growth_changes`))[0].n, 0);

    assert.equal((await h.api("DELETE", "/growth/store-key", { as: "alice" })).status, 200);
    const after = await grow("growth_connect_app", { app_store_id: APP_ID, idempotency_key: newKey() });
    assert.equal(after.data.error.code, "INVALID_STATE");
  });
});

describe("growth building blocks", () => {
  test("the endpoint answers that it is off when no encryption key is configured", async () => {
    const h = await createHarness();
    try {
      const list = await h.tool("growth_list_apps", {}, { as: "alice", grow: true });
      assert.equal(list.data.enabled, false);
      const set = await h.api("POST", "/growth/store-key", { as: "alice", body: { issuer_id: "57246542-96fe-1a63-e053-0824d011072a", key_id: "2X9R4HXF34", private_key: "x".repeat(200) } });
      assert.equal(set.status, 409);
      assert.match(set.body.error.message, /not enabled/);
    } finally {
      await h.close();
    }
  });

  test("secrets round-trip and fail closed", async () => {
    const sealed = await encryptSecret(SECRET, "hello", "owner:app_store");
    assert.equal(await decryptSecret(SECRET, sealed, "owner:app_store"), "hello");
    assert.notEqual(sealed, await encryptSecret(SECRET, "hello", "owner:app_store"));
    await assert.rejects(decryptSecret(Buffer.from(new Uint8Array(32).fill(8)).toString("base64"), sealed, "owner:app_store"));
    await assert.rejects(decryptSecret(SECRET, sealed.slice(0, -4) + "AAAA", "owner:app_store"));
    await assert.rejects(encryptSecret("too-short", "hello", "x"));
  });

  test("a sales report is read by column name", () => {
    const text = "SKU\tUnits\tDeveloper Proceeds\tProduct Type Identifier\tApple Identifier\tParent Identifier\tCurrency of Proceeds\nA1\t3\t1.50\tIAY\t42\tAPP\tEUR\n";
    assert.deepEqual(parseSalesReport(text, "2026-12-01"), [
      { day: "2026-12-01", appleId: "42", parentSku: "APP", sku: "A1", productType: "IAY", units: 3, proceeds: 4.5, currency: "EUR" },
    ]);
    assert.deepEqual(parseSalesReport("", "2026-12-01"), []);
  });
});
