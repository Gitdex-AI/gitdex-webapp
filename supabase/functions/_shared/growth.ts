// Growth endpoint services (/mcp/grow): a developer's own AI client runs
// promotion work on apps the developer connected, with the developer's own
// store key. GitDex stores state and talks to the store; it calls no model
// and never acts on its own schedule.
//
// Guards that live here, not in a tool description:
//   - a store key is entered, replaced and deleted from a browser session
//     only, is stored encrypted, and is never returned by any operation
//   - the key reaches every app of the developer account, so each call is
//     checked against the apps this account connected
//   - each connected app carries a mandate the owner approved; a change
//     outside it is refused even with `confirmed`
//   - every change keeps what it replaced, so it can be measured and undone

import { AppStore, DOWNLOAD_TYPES, importSigningKey, type Listing, type SalesRow, type VersionSlot } from "./appstore.ts";
import { type Actor, audit, type Ctx, type GrowthDeps, notify, paged, pageOf, requireActor } from "./common.ts";
import { one, rows } from "./db.ts";
import { GitdexError } from "./errors.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";
import type { WriteOptions } from "./software.ts";
import { Validator } from "./validate.ts";

const STORE = "app_store";
/** Price changes are made for the United States storefront; other storefronts keep their price. */
const PRICE_TERRITORY = "USA";
const LISTING_LIMITS = { name: 30, subtitle: 30, keywords: 100, promotional_text: 170, description: 4000, whats_new: 4000 } as const;
type ListingField = keyof typeof LISTING_LIMITS;
const LISTING_FIELDS = Object.keys(LISTING_LIMITS) as ListingField[];
const OUTCOMES = ["better", "worse", "no_change", "unclear"] as const;
/** A run less often than this and the schedule is treated as not running. */
const STALE_RUN_DAYS = 3;
/** Who a step waits for: the owner, or the owner's client that works in the app's code and website. */
const ASSIGNEES = ["owner", "code"] as const;
const OPEN_TASKS_PER_ASSIGNEE = 10;

export interface Mandate {
  /** "ask": the client shows every change first. "auto": changes inside the mandate need no question. */
  autonomy: "ask" | "auto";
  allow_listing: boolean;
  allow_price: boolean;
  /** Bounds for a subscription price in USD (United States storefront). */
  price_min: number | null;
  price_max: number | null;
}

export interface AppRow {
  id: string;
  user_id: string;
  software_id: string | null;
  store_app_id: string;
  name: string;
  bundle_id: string | null;
  sku: string | null;
  stage: number;
  mandate: Mandate;
  last_run_at: string | null;
  created_at: string;
}

export function deps(ctx: Ctx): GrowthDeps {
  if (!ctx.growth) throw new GitdexError("INVALID_STATE", "The growth tools are not enabled on this GitDex deployment.");
  return ctx.growth;
}

export function requireSession(ctx: Ctx): Actor {
  const actor = requireActor(ctx);
  if (actor.via !== "session") {
    throw new GitdexError(
      "FORBIDDEN",
      `Store keys and connected apps are managed by the account owner in a browser at ${ctx.baseUrl}/account, never through an AI client or an API token.`,
    );
  }
  return actor;
}

export function today(ctx: Ctx): Date {
  return new Date(ctx.growth?.now?.() ?? Date.now());
}

export const isoDay = (date: Date) => date.toISOString().slice(0, 10);

function number(v: Validator, field: string, opts: { min: number; max: number; required?: boolean }): number | null {
  const raw = v.input[field];
  if (raw === undefined || raw === null || raw === "") {
    if (opts.required) v.fail(field, "required");
    return null;
  }
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value < opts.min || value > opts.max) {
    v.fail(field, `must be a number between ${opts.min} and ${opts.max}`);
    return null;
  }
  return Math.round(value * 100) / 100;
}

// ---- store key -------------------------------------------------------------

const keyBinding = (userId: string) => `${userId}:${STORE}`;

export async function storeFor(ctx: Ctx, actor: Actor): Promise<AppStore> {
  const d = deps(ctx);
  const row = await one<{ issuer_id: string; key_id: string; vendor_number: string | null; private_key_enc: string }>(
    ctx.db,
    `select c.issuer_id, c.key_id, c.vendor_number, c.private_key_enc
     from growth_credentials c where c.user_id = $1::uuid and c.store = $2::text`,
    [actor.id, STORE],
  );
  if (!row) {
    throw new GitdexError(
      "INVALID_STATE",
      `No App Store Connect key is stored for this account. The owner adds one at ${ctx.baseUrl}/account (in a browser, never through an AI client).`,
    );
  }
  const privateKey = await decryptSecret(d.secretKey, row.private_key_enc, keyBinding(actor.id));
  await ctx.db.query(`update growth_credentials set last_used_at = now() where user_id = $1::uuid and store = $2::text`, [actor.id, STORE]);
  return new AppStore({ issuerId: row.issuer_id, keyId: row.key_id, vendorNumber: row.vendor_number, privateKey }, d.fetch, d.now);
}

async function keyStatus(ctx: Ctx, userId: string) {
  const row = await one<{ key_id: string; vendor_number: string | null; last_used_at: string | null; created_at: string }>(
    ctx.db,
    `select c.key_id, c.vendor_number, c.last_used_at, c.created_at
     from growth_credentials c where c.user_id = $1::uuid and c.store = $2::text`,
    [userId, STORE],
  );
  if (!row) return { connected: false };
  return {
    connected: true,
    key_id: row.key_id,
    sales_reports: Boolean(row.vendor_number),
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

export async function getStoreKey(ctx: Ctx) {
  const actor = requireActor(ctx);
  return { store: STORE, enabled: Boolean(ctx.growth), ...(await keyStatus(ctx, actor.id)) };
}

export async function setStoreKey(ctx: Ctx, input: unknown) {
  const actor = requireSession(ctx);
  const d = deps(ctx);
  const v = new Validator(input);
  const issuerId = v.str("issuer_id", { required: true, min: 8, max: 80 });
  const keyId = v.str("key_id", { required: true, min: 4, max: 40 });
  const privateKey = v.str("private_key", { required: true, min: 100, max: 6000 });
  const vendorNumber = v.str("vendor_number", { max: 20 });
  if (issuerId && !/^[0-9a-fA-F-]+$/.test(issuerId)) v.fail("issuer_id", "must be the Issuer ID shown above the key list (a UUID)");
  if (keyId && !/^[A-Za-z0-9]+$/.test(keyId)) v.fail("key_id", "must be the Key ID of the key (letters and digits)");
  if (vendorNumber && !/^\d+$/.test(vendorNumber)) v.fail("vendor_number", "must be digits only");
  if (privateKey) {
    try {
      await importSigningKey(privateKey);
    } catch {
      v.fail("private_key", "must be the contents of the .p8 file, including the BEGIN and END lines");
    }
  }
  v.done();

  // One read proves the store accepts the key before it is saved.
  const store = new AppStore({ issuerId: issuerId!, keyId: keyId!, privateKey: privateKey!, vendorNumber }, d.fetch, d.now);
  await store.json("GET", "/v1/apps?limit=1&fields[apps]=name");

  const sealed = await encryptSecret(d.secretKey, privateKey!, keyBinding(actor.id));
  await ctx.db.query(
    `insert into growth_credentials (user_id, store, issuer_id, key_id, vendor_number, private_key_enc)
     values ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text)
     on conflict (user_id, store) do update set
       issuer_id = excluded.issuer_id, key_id = excluded.key_id, vendor_number = excluded.vendor_number,
       private_key_enc = excluded.private_key_enc, last_used_at = null, created_at = now()`,
    [actor.id, STORE, issuerId, keyId, vendorNumber, sealed],
  );
  await audit(ctx, "growth.key.saved", "user", actor.id, `Stored App Store Connect key ${keyId}`);
  return { store: STORE, enabled: true, ...(await keyStatus(ctx, actor.id)) };
}

export async function deleteStoreKey(ctx: Ctx) {
  const actor = requireSession(ctx);
  const removed = await ctx.db.query(`delete from growth_credentials where user_id = $1::uuid and store = $2::text returning key_id`, [
    actor.id,
    STORE,
  ]);
  if (!removed.length) throw new GitdexError("NOT_FOUND", "No store key is stored for this account.");
  await audit(ctx, "growth.key.deleted", "user", actor.id, `Deleted App Store Connect key ${String(removed[0].key_id)}`);
  return { store: STORE, connected: false };
}

// ---- connected apps --------------------------------------------------------

const APP_COLUMNS =
  `a.id, a.user_id, a.software_id, a.store_app_id, a.name, a.bundle_id, a.sku, a.stage, a.mandate, a.last_run_at, a.created_at`;

export async function loadApp(ctx: Ctx, actor: Actor, appId: string): Promise<AppRow> {
  const app = await one<AppRow>(ctx.db, `select ${APP_COLUMNS} from growth_apps a where a.id = $1::text and a.user_id = $2::uuid`, [
    appId,
    actor.id,
  ]);
  // Another account's app looks the same as one that does not exist.
  if (!app) throw new GitdexError("NOT_FOUND", `No connected app "${appId}" on this account. Use growth_list_apps.`);
  return app;
}

function publicApp(app: AppRow) {
  return {
    app_id: app.id,
    name: app.name,
    store: STORE,
    store_app_id: app.store_app_id,
    bundle_id: app.bundle_id,
    software_id: app.software_id,
    stage: app.stage,
    mandate: app.mandate,
    last_run_at: app.last_run_at,
    connected_at: app.created_at,
  };
}

function describeMandate(m: Mandate): string {
  const parts: string[] = [];
  parts.push(m.allow_listing ? "may change the store listing text and submit versions to App Review" : "may NOT change the store listing or submit versions to App Review");
  if (m.allow_price) {
    const range = m.price_min !== null || m.price_max !== null
      ? ` between ${m.price_min ?? "any"} and ${m.price_max ?? "any"} USD`
      : " (no price range set)";
    parts.push(`may change subscription prices${range}`);
  } else {
    parts.push("may NOT change prices");
  }
  parts.push(
    m.autonomy === "auto"
      ? "changes inside these limits are applied without asking the owner each time"
      : "every change is shown to the owner first",
  );
  return parts.join("; ");
}

export async function listApps(ctx: Ctx) {
  const actor = requireActor(ctx);
  const items = await rows<AppRow>(ctx.db, `select ${APP_COLUMNS} from growth_apps a where a.user_id = $1::uuid order by a.created_at`, [
    actor.id,
  ]);
  const sites = await rows<{ app_id: string; site_url: string; search_site: string | null; analytics_property: string | null }>(
    ctx.db,
    `select s.app_id, s.site_url, s.search_site, s.analytics_property from growth_sites s where s.user_id = $1::uuid`,
    [actor.id],
  );
  const siteOf = new Map(sites.map((site) => [site.app_id, site]));
  return {
    enabled: Boolean(ctx.growth),
    store_key: await keyStatus(ctx, actor.id),
    items: items.map((app) => {
      const site = siteOf.get(app.id);
      return {
        ...publicApp(app),
        site: site ? { url: site.site_url, search_console: Boolean(site.search_site), analytics: Boolean(site.analytics_property) } : null,
      };
    }),
  };
}

export async function connectApp(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const url = v.str("app_store_url", { max: 300 });
  let storeAppId = v.str("app_store_id", { max: 20 });
  if (!storeAppId && url) storeAppId = /^https:\/\/apps\.apple\.com\/.*\bid(\d{5,15})\b/.exec(url)?.[1] ?? null;
  if (!storeAppId || !/^\d{5,15}$/.test(storeAppId)) {
    v.fail("app_store_id", "required: the numeric Apple ID of the app, or app_store_url with it (https://apps.apple.com/app/id123456789)");
  }
  const softwareId = v.str("software_id", { max: 80 });
  const autonomy = v.oneOf("autonomy", ["ask", "auto"] as const) ?? "ask";
  const allowListing = v.bool("allow_listing") ?? true;
  const allowPrice = v.bool("allow_price") ?? false;
  const priceMin = number(v, "price_min", { min: 0.29, max: 999.99 });
  const priceMax = number(v, "price_max", { min: 0.29, max: 999.99 });
  if (priceMin !== null && priceMax !== null && priceMin > priceMax) v.fail("price_min", "must not be above price_max");
  if (allowPrice && autonomy === "auto" && (priceMin === null || priceMax === null)) {
    v.fail("price_max", "price_min and price_max are required when prices may change without asking");
  }
  v.done();

  const mandate: Mandate = { autonomy, allow_listing: allowListing, allow_price: allowPrice, price_min: priceMin, price_max: priceMax };
  const existing = await ctx.db.query(
    `select id from growth_apps where user_id = $1::uuid and store = $2::text and store_app_id = $3::text`,
    [actor.id, STORE, storeAppId],
  );
  if (existing.length) {
    throw new GitdexError("CONFLICT", "This app is already connected. To change what the client may do, the owner disconnects it on the account page and connects it again.", {
      app_id: String(existing[0].id),
    });
  }
  if (softwareId) {
    const software = await ctx.db.query(`select submitted_by from software where id = $1::text and review_status <> 'removed'`, [softwareId]);
    if (!software.length) throw new GitdexError("NOT_FOUND", `No software record "${softwareId}".`);
    if (String(software[0].submitted_by) !== actor.id) {
      throw new GitdexError("FORBIDDEN", "Only the account that submitted a software record can link it to a connected app.");
    }
  }

  const store = await storeFor(ctx, actor);
  const app = await store.getApp(storeAppId!);

  if (!opts.confirmed) {
    throw new GitdexError(
      "CONFIRMATION_REQUIRED",
      "Connecting an app lets this client act on it in the App Store. Show the owner exactly what follows and connect only after they approve it in their own words.",
      {
        preview: {
          app: { name: app.name, bundle_id: app.bundle_id, store_app_id: app.id },
          mandate,
          in_words: `For "${app.name}", the AI client ${describeMandate(mandate)}.`,
          changing_it_later: `Only the owner, in a browser at ${ctx.baseUrl}/account: disconnect the app and connect it again.`,
        },
        user_prompt: `Allow this client to work on "${app.name}" with these limits?`,
      },
    );
  }

  const inserted = await ctx.db.query(
    `insert into growth_apps (user_id, software_id, store, store_app_id, name, bundle_id, sku, mandate)
     values ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text::jsonb) returning id`,
    [actor.id, softwareId, STORE, app.id, app.name.slice(0, 200), app.bundle_id, app.sku, JSON.stringify(mandate)],
  );
  const appId = String(inserted[0].id);
  await audit(ctx, "growth.app.connected", "growth_app", appId, `Connected "${app.name}": ${describeMandate(mandate)}`);
  return {
    ...publicApp(await loadApp(ctx, actor, appId)),
    next: "Call growth_get_due for this app: it returns what to do first and the schedule to propose to the owner.",
  };
}

export async function disconnectApp(ctx: Ctx, input: unknown) {
  const actor = requireSession(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  await ctx.db.query(`delete from growth_apps where id = $1::text and user_id = $2::uuid`, [app.id, actor.id]);
  await audit(ctx, "growth.app.disconnected", "growth_app", app.id, `Disconnected "${app.name}"`);
  return { app_id: app.id, disconnected: true };
}

export async function setStage(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const stage = v.int("stage", { min: 1, max: 3, fallback: 0 });
  const evidence = v.str("evidence", { required: true, min: 5, max: 300 });
  if (!stage) v.fail("stage", "required (1, 2 or 3)");
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  await ctx.db.query(`update growth_apps set stage = $2::int where id = $1::text`, [app.id, stage]);
  await audit(ctx, "growth.stage.set", "growth_app", app.id, `Stage ${app.stage} -> ${stage}: ${evidence}`);
  return publicApp(await loadApp(ctx, actor, app.id));
}

// ---- reading the store -----------------------------------------------------

interface DayNumbers {
  day: string;
  downloads: number;
  purchase_units: number;
  proceeds: Record<string, number>;
}

function summarize(app: AppRow, day: string, report: SalesRow[]): DayNumbers {
  const out: DayNumbers = { day, downloads: 0, purchase_units: 0, proceeds: {} };
  for (const row of report) {
    const isApp = row.appleId === app.store_app_id;
    const isPurchase = Boolean(app.sku) && row.parentSku === app.sku;
    if (!isApp && !isPurchase) continue;
    if (isApp && DOWNLOAD_TYPES.includes(row.productType)) out.downloads += row.units;
    if (isPurchase && row.productType.startsWith("IA")) out.purchase_units += row.units;
    if (row.proceeds) out.proceeds[row.currency] = Math.round(((out.proceeds[row.currency] ?? 0) + row.proceeds) * 100) / 100;
  }
  return out;
}

/** Numbers for the `count` days ending yesterday. Days old enough to be final are kept and not downloaded twice. */
async function dailyNumbers(ctx: Ctx, store: AppStore, app: AppRow, count: number): Promise<DayNumbers[]> {
  const end = today(ctx);
  const days: string[] = [];
  for (let back = count; back >= 1; back--) days.push(isoDay(new Date(end.getTime() - back * 86400000)));
  const kept = await rows<{ day: string; downloads: number; purchase_units: number; proceeds: Record<string, number> }>(
    ctx.db,
    `select d.day::text as day, d.downloads, d.purchase_units, d.proceeds
     from growth_daily d where d.app_id = $1::text and d.day >= $2::date`,
    [app.id, days[0]],
  );
  const have = new Map(kept.map((row) => [row.day, row]));
  const finalBefore = isoDay(new Date(end.getTime() - 3 * 86400000));
  const out: DayNumbers[] = [];
  for (let i = 0; i < days.length; i += 5) {
    const batch = days.slice(i, i + 5);
    const loaded = await Promise.all(batch.map(async (day) => have.get(day) ?? summarize(app, day, await store.salesReport(day))));
    for (const numbers of loaded) {
      out.push({ day: numbers.day, downloads: numbers.downloads, purchase_units: numbers.purchase_units, proceeds: numbers.proceeds });
      if (!have.has(numbers.day) && numbers.day <= finalBefore) {
        await ctx.db.query(
          `insert into growth_daily (app_id, day, downloads, purchase_units, proceeds)
           values ($1::text, $2::date, $3::int, $4::int, $5::text::jsonb) on conflict (app_id, day) do nothing`,
          [app.id, numbers.day, numbers.downloads, numbers.purchase_units, JSON.stringify(numbers.proceeds)],
        );
      }
    }
  }
  return out;
}

function totals(days: DayNumbers[]) {
  const proceeds: Record<string, number> = {};
  let downloads = 0;
  let purchases = 0;
  for (const day of days) {
    downloads += day.downloads;
    purchases += day.purchase_units;
    for (const [currency, amount] of Object.entries(day.proceeds)) {
      proceeds[currency] = Math.round(((proceeds[currency] ?? 0) + amount) * 100) / 100;
    }
  }
  return { days: days.length, downloads, purchase_units: purchases, proceeds };
}

export async function getStatus(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const count = v.int("days", { min: 1, max: 30, fallback: 14 });
  const locale = v.str("locale", { max: 20 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const store = await storeFor(ctx, actor);

  let sales: Record<string, unknown>;
  if (!store.key.vendorNumber) {
    sales = { available: false, reason: `No vendor number is stored with the key. The owner can add it at ${ctx.baseUrl}/account.` };
  } else {
    const daily = await dailyNumbers(ctx, store, app, count);
    sales = {
      available: true,
      note:
        "Yesterday and the day before can still be incomplete. downloads = first downloads of the app. purchase_units = in-app purchase and subscription units, renewals included; refunds count negative. proceeds = what the developer receives, by currency, not converted.",
      totals: totals(daily),
      daily,
    };
  }

  const info = await store.getApp(app.store_app_id);
  const listing = await store.getListing(app.store_app_id, locale ?? info.primary_locale);
  // Beside the rest, not instead of it: a key without access to submissions still gets the numbers.
  const review = await store.reviewRefs(app.store_app_id).then((refs) => refs.review, (err) => ({
    unavailable: err instanceof GitdexError ? err.message : "App Review status could not be read.",
  }));
  const subscriptions = await store.listSubscriptions(app.store_app_id);
  const day = isoDay(today(ctx));
  const priced = [];
  for (const subscription of subscriptions.slice(0, 20)) {
    priced.push({ ...subscription, price: await store.getPrice(subscription.id, PRICE_TERRITORY, day) });
  }

  const links = await rows(
    ctx.db,
    `select l.id as link_id, l.label, l.slug,
       coalesce((select sum(d.clicks) from growth_link_days d where d.link_id = l.id and d.day >= current_date - $2::int), 0)::int as clicks
     from growth_links l where l.app_id = $1::text order by l.created_at desc limit 50`,
    // Visits are stamped by the database, so the window is taken from its clock too.
    [app.id, count],
  );

  return {
    app: publicApp(app),
    sales,
    listing,
    review,
    subscriptions: priced,
    links: (links as { slug: string }[]).map((link) => ({ ...link, url: `${ctx.baseUrl}/go/${link.slug}` })),
  };
}

// ---- changes ---------------------------------------------------------------

const CHANGE_COLUMNS =
  `c.id, c.app_id, c.kind, c.summary, c.reason, c.before, c.after, c.status, c.reverts_change_id, c.measure_after, c.measured_at, c.measurement, c.created_at`;

function authorization(app: AppRow): string {
  return app.mandate.autonomy === "auto"
    ? "The owner allowed changes inside the app's mandate without being asked each time. You may call again with confirmed=true if this change is one you can justify; tell the owner what you changed in your next report."
    : "Show the owner this preview and call again with confirmed=true only after they approve it in their own words.";
}

/** The preview of a change the mandate covers. Message and recovery must give the same answer about who confirms. */
export function changePreview(app: AppRow, details: Record<string, unknown>, autoAdvice?: string): GitdexError {
  return new GitdexError(
    "CONFIRMATION_REQUIRED",
    authorization(app),
    details,
    app.mandate.autonomy === "auto"
      ? autoAdvice ?? "Check details.preview. If the app's numbers support the change, retry with confirmed=true and the same idempotency_key, and report it to the owner afterwards. If you are not sure, or the owner asked to see this one first, show them the preview and wait."
      : undefined,
  );
}

export async function recordChange(
  ctx: Ctx,
  app: AppRow,
  change: {
    kind: string; summary: string; reason: string | null; before: unknown; after: unknown; status: string; measureDays: number | null; reverts?: string;
    /** The day the change reaches users when that is later than now (YYYY-MM-DD): the measurement counts from it. */
    effectiveOn?: string | null;
  },
): Promise<string> {
  const inserted = await ctx.db.query(
    `insert into growth_changes (app_id, user_id, kind, summary, reason, before, after, status, reverts_change_id, measure_after, client_id)
     values ($1::text, $2::uuid, $3::text, $4::text, $5::text, $6::text::jsonb, $7::text::jsonb, $8::text, $9::text,
       coalesce($12::date::timestamptz, now()) + make_interval(days => $10::int), $11::text) returning id`,
    [
      app.id,
      app.user_id,
      change.kind,
      change.summary.slice(0, 300),
      change.reason,
      JSON.stringify(change.before),
      JSON.stringify(change.after),
      change.status,
      change.reverts ?? null,
      change.measureDays,
      ctx.client.slice(0, 120),
      change.effectiveOn ?? null,
    ],
  );
  const id = String(inserted[0].id);
  await audit(ctx, `growth.${change.kind}.${change.status}`, "growth_app", app.id, change.summary);
  return id;
}

/** Each version has its own text. promotional_text can go to the live version or to the one in preparation; the rest only to the latter. */
function slotOf(field: ListingField, promoTarget: VersionSlot): VersionSlot {
  return field === "promotional_text" ? promoTarget : "editable";
}

/** Without a choice promotional_text goes to the live page, or to the first version when nothing is live yet. */
function promoTargetFor(listing: Listing, chosen: VersionSlot | null): VersionSlot {
  return chosen ?? (listing.live || !listing.editable ? "live" : "editable");
}

/** Every wanted field that differs, with the version it is written to and the text that version has now. */
function plannedChanges(listing: Listing, wanted: Partial<Record<ListingField, string>>, promoTarget: VersionSlot) {
  const planned = LISTING_FIELDS.filter((field) => wanted[field] !== undefined).map((field) => {
    const target = slotOf(field, promoTarget);
    const version = listing[target];
    return {
      field,
      target,
      version: version?.version ?? null,
      from: version?.[field] ?? null,
      to: wanted[field]!,
      editable_now: Boolean(version?.editable_fields.includes(field)),
    };
  }).filter((change) => change.to !== (change.from ?? ""));
  if (!planned.length) {
    throw new GitdexError("VALIDATION_FAILED", "Nothing to change: every field already has this value in the version it would be written to.", {
      fields: [{ field: "fields", issue: "no field differs from the current listing" }],
    });
  }
  return planned;
}

/** Sends the changed listing fields to the store. Returns what went through; the store may refuse a later field. */
async function applyListing(store: AppStore, app: AppRow, locale: string, wanted: Partial<Record<ListingField, string>>, chosen: VersionSlot | null) {
  const refs = await store.listingRefs(app.store_app_id, locale);
  const planned = plannedChanges(refs.listing, wanted, promoTargetFor(refs.listing, chosen));
  const blocked = planned.filter((change) => !change.editable_now);
  if (blocked.length) {
    throw new GitdexError(
      "INVALID_STATE",
      `The store does not accept a change to ${blocked.map((c) => c.field).join(", ")} right now. Name, subtitle, keywords, description and whats_new can only change on a version that is being prepared for submission; promotional_text can change on the live version at any time and on a version in preparation. The owner creates a new version in App Store Connect (or uploads an update) first.`,
      {
        live: refs.listing.live ? { version: refs.listing.live.version, editable_fields: refs.listing.live.editable_fields } : null,
        editable: refs.listing.editable ? { version: refs.listing.editable.version, editable_fields: refs.listing.editable.editable_fields } : null,
      },
    );
  }

  const ATTRIBUTE: Record<ListingField, string> = {
    name: "name",
    subtitle: "subtitle",
    keywords: "keywords",
    description: "description",
    promotional_text: "promotionalText",
    whats_new: "whatsNew",
  };
  // One request per record in the store: app info, version in preparation, live version.
  const steps: { type: string; id: string; changes: typeof planned }[] = [];
  for (const change of planned) {
    const isInfo = change.field === "name" || change.field === "subtitle";
    const type = isInfo ? "appInfoLocalizations" : "appStoreVersionLocalizations";
    const id = isInfo ? refs.infoLocalizationId! : refs.versionLocalizationId[change.target]!;
    const step = steps.find((x) => x.type === type && x.id === id);
    if (step) step.changes.push(change);
    else steps.push({ type, id, changes: [change] });
  }

  const applied: typeof planned = [];
  let refused: string | null = null;
  for (const step of steps) {
    try {
      await store.patch(step.type, step.id, Object.fromEntries(step.changes.map((c) => [ATTRIBUTE[c.field], c.to])));
      applied.push(...step.changes);
    } catch (err) {
      // Nothing sent yet: the caller gets the store's own refusal and no change is recorded.
      if (!applied.length) throw err;
      refused = err instanceof GitdexError ? err.message : "The store refused the rest of the change.";
      break;
    }
  }
  return {
    refused,
    fields: applied.map((c) => c.field),
    /** For the change log: which version each field was written to, and what it replaced there. */
    written: applied.map((c) => ({ field: c.field, target: c.target, version: c.version })),
    before: Object.fromEntries(applied.map((c) => [c.field, c.from])),
    after: Object.fromEntries(applied.map((c) => [c.field, c.to])),
    summary: applied.map((c) => `${c.field} on ${c.version ?? "the version"} (${c.target === "live" ? "live" : "in preparation"})`).join(", "),
  };
}

export async function updateListing(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const locale = v.str("locale", { max: 20 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  const measureDays = v.int("measure_after_days", { min: 1, max: 60, fallback: 7 });
  const wanted: Partial<Record<ListingField, string>> = {};
  for (const field of LISTING_FIELDS) {
    if (v.input[field] === undefined || v.input[field] === null) continue;
    const value = v.str(field, { max: LISTING_LIMITS[field] });
    if (value === null) v.fail(field, "must not be empty; leave the field out to keep it as it is");
    else wanted[field] = value;
  }
  const chosen = v.oneOf("promotional_text_target", ["live", "editable"] as const);
  if (chosen && wanted.promotional_text === undefined) {
    v.fail("promotional_text_target", "only applies together with promotional_text; every other field goes to the version in preparation");
  }
  if (!Object.keys(wanted).length) v.fail("fields", `send at least one of: ${LISTING_FIELDS.join(", ")}`);
  if (wanted.keywords && /,\s|\s,/.test(wanted.keywords)) {
    v.fail("keywords", "separate keywords with commas only, no spaces around them: the store counts every character toward the 100 limit");
  }
  v.done();

  const app = await loadApp(ctx, actor, appId!);
  if (!app.mandate.allow_listing) {
    throw new GitdexError("FORBIDDEN", "The owner did not allow listing changes for this app. Only the owner can change that, by connecting the app again from the account page.");
  }
  const store = await storeFor(ctx, actor);
  const useLocale = locale ?? (await store.getApp(app.store_app_id)).primary_locale;

  if (!opts.confirmed) {
    const { listing } = await store.listingRefs(app.store_app_id, useLocale);
    const changes = plannedChanges(listing, wanted, promoTargetFor(listing, chosen));
    throw changePreview(app, {
      preview: {
        app: app.name,
        locale: useLocale,
        changes,
        reason,
        effect:
          "Each change says which version it is written to. target live: promotional_text changes on the store page at once, and is replaced by the next version's own promotional_text when that is released. target editable: saved on the version in preparation and visible only once that version is released, so measure it from that day.",
        measured_after_days: measureDays,
        can_be_undone: "Yes, with growth_rollback_change, as long as the store still accepts the field.",
      },
      user_prompt: `Change the App Store listing of "${app.name}" as shown?`,
    });
  }

  const result = await applyListing(store, app, useLocale, wanted, chosen);
  const changeId = await recordChange(ctx, app, {
    kind: "listing",
    summary: `Listing (${useLocale}): ${result.summary}`,
    reason,
    before: { locale: useLocale, fields: result.before },
    after: { locale: useLocale, fields: result.after, written: result.written },
    status: result.refused ? "partial" : "applied",
    measureDays,
  });
  return {
    change_id: changeId,
    status: result.refused ? "partial" : "applied",
    applied_fields: result.fields,
    written: result.written,
    ...(result.refused ? { refused: result.refused, note: "Only the fields in applied_fields changed. Tell the owner which ones did not." } : {}),
    measure_after_days: measureDays,
  };
}

/** Finds the subscription on the connected app and the price point for `price`; checks the mandate. */
async function resolvePrice(
  ctx: Ctx,
  store: AppStore,
  app: AppRow,
  subscriptionId: string,
  price: number,
  enforceRange: boolean,
) {
  if (!app.mandate.allow_price) {
    throw new GitdexError("FORBIDDEN", "The owner did not allow price changes for this app. Only the owner can change that, by connecting the app again from the account page.");
  }
  const m = app.mandate;
  if (enforceRange && ((m.price_min !== null && price < m.price_min) || (m.price_max !== null && price > m.price_max))) {
    throw new GitdexError(
      "FORBIDDEN",
      `${price.toFixed(2)} USD is outside the range the owner allowed (${m.price_min ?? "any"} to ${m.price_max ?? "any"} USD). Do not retry with confirmed; tell the owner, who can widen the range from the account page.`,
    );
  }
  const subscription = (await store.listSubscriptions(app.store_app_id)).find((s) => s.id === subscriptionId);
  // The key reaches subscriptions of every app of the developer; only those of this connected app are in scope.
  if (!subscription) throw new GitdexError("NOT_FOUND", `"${app.name}" has no subscription "${subscriptionId}". Use growth_get_status to list them.`);
  const current = await store.getPrice(subscription.id, PRICE_TERRITORY, isoDay(today(ctx)));
  const point = await store.findPricePoint(subscription.id, PRICE_TERRITORY, price);
  if (!point.id) {
    throw new GitdexError("VALIDATION_FAILED", "The store sells subscriptions at fixed price points and this is not one of them.", {
      fields: [{ field: "price", issue: `not a price point; nearest: ${point.nearest.join(", ") || "none found"}` }],
    });
  }
  return { subscription, current, pricePointId: point.id };
}

// A subscription in one of these states was never approved: its price is still its first one and is set without a date.
const NEVER_APPROVED = new Set(["MISSING_METADATA", "READY_TO_SUBMIT", "WAITING_FOR_REVIEW", "IN_REVIEW", "DEVELOPER_ACTION_NEEDED", "PENDING_BINARY_APPROVAL", "REJECTED"]);

/**
 * The first day a price change can probably start. Apple does not document the rule; on 2026-12-31 22:31 UTC it took
 * 2027-01-02 and refused 2027-01-01, which fits two days after today in UTC as well as in Pacific time. This takes the
 * earlier of the two, so nothing the store would take is refused here, and the store's own answer settles the rest.
 */
function earliestPriceStart(ctx: Ctx): string {
  return isoDay(new Date(today(ctx).getTime() - 8 * 3600000 + 2 * 86400000));
}

/** When a new price starts: the day asked for, else the first day the store takes; null = at once, as a first price. */
function priceStart(ctx: Ctx, subscription: { state: string | null }, asked: string | null): string | null {
  if (asked) return asked;
  return subscription.state && NEVER_APPROVED.has(subscription.state) ? null : earliestPriceStart(ctx);
}

/** Sends the price. With no day asked for, a day the store finds too early is replaced once by the one it names. */
async function placePrice(store: AppStore, subscriptionId: string, pricePointId: string, keep: boolean, start: string | null, asked: boolean) {
  const send = (day: string | null) => store.createPrice(subscriptionId, pricePointId, keep, day);
  try {
    return { id: await send(start), start };
  } catch (err) {
    const earliest = err instanceof GitdexError ? err.details?.earliest_start_date : undefined;
    if (typeof earliest !== "string") throw err;
    if (asked) {
      throw new GitdexError("VALIDATION_FAILED", "The store does not start a price change that early. Nothing was changed.", {
        fields: [{ field: "start_date", issue: `must be on or after ${earliest}` }],
        earliest_start_date: earliest,
      });
    }
    return { id: await send(earliest), start: earliest };
  }
}

export async function setSubscriptionPrice(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const subscriptionId = v.str("subscription_id", { required: true, max: 40 });
  const price = number(v, "price", { min: 0.29, max: 999.99, required: true });
  const keepForExisting = v.bool("keep_price_for_existing_subscribers") ?? true;
  const startDate = v.str("start_date", { max: 10 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  const measureDays = v.int("measure_after_days", { min: 1, max: 60, fallback: 14 });
  const earliest = earliestPriceStart(ctx);
  if (startDate && (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || Number.isNaN(Date.parse(startDate)))) v.fail("start_date", "must be a date as YYYY-MM-DD");
  else if (startDate && startDate < earliest) v.fail("start_date", `must be on or after ${earliest}; leave out for the first day the store accepts`);
  v.done();

  const app = await loadApp(ctx, actor, appId!);
  const store = await storeFor(ctx, actor);
  const resolved = await resolvePrice(ctx, store, app, subscriptionId!, price!, true);
  const currentValue = resolved.current.current ? Number(resolved.current.current) : null;
  if (currentValue !== null && Math.abs(currentValue - price!) < 0.0001) {
    throw new GitdexError("VALIDATION_FAILED", "Nothing to change: this is already the price.", {
      fields: [{ field: "price", issue: "equal to the current price" }],
    });
  }
  const pending = resolved.current.scheduled.find((s) => Math.abs(Number(s.price) - price!) < 0.0001);
  if (pending) {
    throw new GitdexError("VALIDATION_FAILED", `Nothing to change: this price is already scheduled to start on ${pending.start_date}.`, {
      fields: [{ field: "price", issue: `already scheduled from ${pending.start_date}` }],
    });
  }
  const raises = currentValue !== null && price! > currentValue;
  const start = priceStart(ctx, resolved.subscription, startDate);

  if (!opts.confirmed) {
    throw changePreview(app, {
      preview: {
        app: app.name,
        subscription: { id: resolved.subscription.id, name: resolved.subscription.name, period: resolved.subscription.period },
        storefront: "United States (USD). Other storefronts keep their current price.",
        from: resolved.current.current,
        to: price!.toFixed(2),
        starts: start ?? "now",
        ...(start && !startDate
          ? { starts_note: "The first day the store is expected to accept. If it asks for a later day, that day is used and returned." }
          : !start
          ? { starts_note: "This subscription was never approved, so this replaces its first price at once." }
          : {}),
        ...(resolved.current.scheduled.length ? { already_scheduled: resolved.current.scheduled } : {}),
        existing_subscribers: keepForExisting
          ? "keep paying their current price"
          : raises
          ? "are moved to the new price; the store notifies them and may require their consent"
          : "are moved to the new, lower price",
        reason,
        can_be_undone:
          "A price that has taken effect cannot be withdrawn. growth_rollback_change schedules a new change back to the old price; people who subscribed in between keep what they agreed to.",
        measured_after_days: measureDays,
      },
      user_prompt: `Change the price of "${resolved.subscription.name}" from ${resolved.current.current ?? "?"} to ${price!.toFixed(2)} USD?`,
    });
  }

  const placed = await placePrice(store, resolved.subscription.id, resolved.pricePointId, keepForExisting, start, !!startDate);
  const changeId = await recordChange(ctx, app, {
    kind: "price",
    summary: `Price of "${resolved.subscription.name}": ${resolved.current.current ?? "?"} -> ${price!.toFixed(2)} USD`,
    reason,
    before: { subscription_id: resolved.subscription.id, price: resolved.current.current, territory: PRICE_TERRITORY },
    after: {
      subscription_id: resolved.subscription.id,
      price: price!.toFixed(2),
      territory: PRICE_TERRITORY,
      keep_price_for_existing_subscribers: keepForExisting,
      start_date: placed.start,
      store_price_id: placed.id,
    },
    status: "applied",
    measureDays,
    effectiveOn: placed.start,
  });
  return { change_id: changeId, status: "applied", subscription_id: resolved.subscription.id, price: price!.toFixed(2), starts: placed.start ?? "now", measure_after_days: measureDays,
    ...(placed.start ? { measured_from: placed.start } : {}),
    elsewhere: "The app's website and other texts may still state the old price. GitDex does not check them: have them checked with growth_create_task (assignee code).",
  };
}

interface ChangeRow {
  id: string;
  app_id: string;
  kind: string;
  summary: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  status: string;
}

export async function rollbackChange(ctx: Ctx, input: unknown, opts: WriteOptions) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const changeId = v.str("change_id", { required: true, max: 80 });
  const reason = v.str("reason", { required: true, min: 10, max: 300 });
  v.done();
  const change = await one<ChangeRow>(
    ctx.db,
    `select c.id, c.app_id, c.kind, c.summary, c.before, c.after, c.status from growth_changes c where c.id = $1::text and c.user_id = $2::uuid`,
    [changeId, actor.id],
  );
  if (!change) throw new GitdexError("NOT_FOUND", `No change "${changeId}" on this account. Use growth_list_changes.`);
  if (change.kind === "rollback") throw new GitdexError("INVALID_STATE", "This entry is itself an undo. Make a new change instead.");
  if (change.kind === "page") {
    throw new GitdexError("INVALID_STATE", "A change to the owner's own site was made outside GitDex and is undone there (for example by reverting it in the site's repository). Record the revert with growth_record_page_change.");
  }
  if (change.kind === "release") {
    throw new GitdexError("INVALID_STATE", "A release of the app was made outside GitDex and cannot be undone here. Ship a new version and record it with growth_record_release.");
  }
  if (change.kind === "review") {
    throw new GitdexError("INVALID_STATE", "A submission is taken back with growth_cancel_review while the review is running, and a cancelled one is submitted again with growth_submit_for_review.");
  }
  if (change.status === "rolled_back") throw new GitdexError("INVALID_STATE", "This change was already undone.");
  const app = await loadApp(ctx, actor, change.app_id);
  const store = await storeFor(ctx, actor);

  if (change.kind === "listing") {
    if (!app.mandate.allow_listing) throw new GitdexError("FORBIDDEN", "The owner did not allow listing changes for this app.");
    const locale = String(change.before.locale ?? "en-US");
    const previous = (change.before.fields ?? {}) as Record<string, string | null>;
    const wanted: Partial<Record<ListingField, string>> = {};
    for (const field of LISTING_FIELDS) if (field in previous) wanted[field] = previous[field] ?? "";
    // promotional_text and whats_new belong to the version they were written to. Once that version is
    // replaced, writing the old text to another version would not be an undo.
    const written = (change.after.written ?? []) as { field: ListingField; target: VersionSlot; version: string | null }[];
    const { listing } = await store.listingRefs(app.store_app_id, locale);
    let promoTarget: VersionSlot | null = null;
    for (const entry of written.filter((x) => x.field === "promotional_text" || x.field === "whats_new")) {
      const now = entry.field === "promotional_text" && listing.live?.version === entry.version
        ? "live"
        : listing.editable?.version === entry.version
        ? "editable"
        : null;
      if (!now) {
        throw new GitdexError(
          "INVALID_STATE",
          `${entry.field} was written to version ${entry.version ?? "?"}, where it can no longer be changed. Other versions have their own text: make a new change with growth_update_listing instead.`,
          { written, live_version: listing.live?.version ?? null, editable_version: listing.editable?.version ?? null },
        );
      }
      if (entry.field === "promotional_text") promoTarget = now;
    }
    if (!opts.confirmed) {
      const changes = plannedChanges(listing, wanted, promoTargetFor(listing, promoTarget));
      throw changePreview(app, {
        preview: { app: app.name, undo_of: change.summary, locale, restores: previous, changes, reason },
        user_prompt: `Put the listing of "${app.name}" back to what it was before this change?`,
      });
    }
    const result = await applyListing(store, app, locale, wanted, promoTarget);
    const id = await recordChange(ctx, app, {
      kind: "rollback",
      summary: `Undo: ${change.summary}`,
      reason,
      before: { locale, fields: result.before },
      after: { locale, fields: result.after, written: result.written },
      status: result.refused ? "partial" : "applied",
      measureDays: 7,
      reverts: change.id,
    });
    if (!result.refused) await ctx.db.query(`update growth_changes set status = 'rolled_back' where id = $1::text`, [change.id]);
    return { change_id: id, undone_change_id: change.id, status: result.refused ? "partial" : "applied", applied_fields: result.fields, written: result.written, ...(result.refused ? { refused: result.refused } : {}) };
  }

  const subscriptionId = String(change.before.subscription_id ?? "");
  const oldPrice = Number(change.before.price);
  if (!subscriptionId || !Number.isFinite(oldPrice)) {
    throw new GitdexError("INVALID_STATE", "The earlier price was not recorded for this change, so it cannot be undone from here.");
  }
  // Going back to a price the owner already had is allowed even when the range was narrowed since.
  const resolved = await resolvePrice(ctx, store, app, subscriptionId, oldPrice, false);
  if (!opts.confirmed) {
    throw changePreview(app, {
      preview: {
        app: app.name,
        undo_of: change.summary,
        from: resolved.current.current,
        to: oldPrice.toFixed(2),
        starts: priceStart(ctx, resolved.subscription, null) ?? "now",
        note: "This schedules a new price change back to the earlier price. Existing subscribers keep the price they have.",
        reason,
      },
      user_prompt: `Set the price of "${resolved.subscription.name}" back to ${oldPrice.toFixed(2)} USD?`,
    });
  }
  const placed = await placePrice(store, resolved.subscription.id, resolved.pricePointId, true, priceStart(ctx, resolved.subscription, null), false);
  const id = await recordChange(ctx, app, {
    kind: "rollback",
    summary: `Undo: ${change.summary}`,
    reason,
    before: { subscription_id: subscriptionId, price: resolved.current.current, territory: PRICE_TERRITORY },
    after: { subscription_id: subscriptionId, price: oldPrice.toFixed(2), territory: PRICE_TERRITORY, start_date: placed.start, store_price_id: placed.id },
    status: "applied",
    measureDays: 14,
    effectiveOn: placed.start,
    reverts: change.id,
  });
  await ctx.db.query(`update growth_changes set status = 'rolled_back' where id = $1::text`, [change.id]);
  return { change_id: id, undone_change_id: change.id, status: "applied", price: oldPrice.toFixed(2), starts: placed.start ?? "now" };
}

export async function listChanges(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const page = pageOf(v);
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const total = await ctx.db.query(`select count(*)::int as n from growth_changes where app_id = $1::text`, [app.id]);
  const items = await rows(
    ctx.db,
    `select ${CHANGE_COLUMNS} from growth_changes c where c.app_id = $1::text order by c.created_at desc, c.id desc limit $2::int offset $3::int`,
    [app.id, page.limit, page.offset],
  );
  return paged(items, Number(total[0].n), page);
}

export async function recordMeasurement(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const changeId = v.str("change_id", { required: true, max: 80 });
  const outcome = v.oneOf("outcome", OUTCOMES, { required: true });
  const note = v.str("note", { required: true, min: 10, max: 600 });
  v.done();
  const updated = await ctx.db.query(
    `update growth_changes set measured_at = now(), measurement = $3::text::jsonb
     where id = $1::text and user_id = $2::uuid returning app_id`,
    [changeId, actor.id, JSON.stringify({ outcome, note })],
  );
  if (!updated.length) throw new GitdexError("NOT_FOUND", `No change "${changeId}" on this account.`);
  await audit(ctx, "growth.change.measured", "growth_app", String(updated[0].app_id), `${changeId}: ${outcome}`);
  return { change_id: changeId, outcome, measured: true };
}

// ---- tracked links ---------------------------------------------------------

function randomSlug(): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => alphabet[b % alphabet.length]).join("");
}

async function insertLink(ctx: Ctx, app: AppRow, label: string): Promise<{ link_id: string; url: string }> {
  const slug = randomSlug();
  const inserted = await ctx.db.query(
    `insert into growth_links (app_id, user_id, slug, label, target_url)
     values ($1::text, $2::uuid, $3::text, $4::text, $5::text) returning id`,
    [app.id, app.user_id, slug, label, `https://apps.apple.com/app/id${app.store_app_id}`],
  );
  return { link_id: String(inserted[0].id), url: `${ctx.baseUrl}/go/${slug}` };
}

export async function createLink(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const label = v.str("label", { required: true, min: 2, max: 80 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const count = await ctx.db.query(`select count(*)::int as n from growth_links where app_id = $1::text`, [app.id]);
  if (Number(count[0].n) >= 200) throw new GitdexError("CONFLICT", "This app already has 200 tracked links. Reuse one.");
  const link = await insertLink(ctx, app, label!);
  return { ...link, label, note: "Counts visits and redirects to the app's store page. Use one link per place it is posted." };
}

/** Public: counts one visit and says where to send the visitor. Called by the web worker for /go/<slug>. */
export async function hitLink(ctx: Ctx, input: unknown) {
  const v = new Validator(input);
  const slug = v.str("slug", { required: true, max: 40 });
  v.done();
  const link = await ctx.db.query(`select id, target_url from growth_links where slug = $1::text`, [slug]);
  if (!link.length) throw new GitdexError("NOT_FOUND", "No such link.");
  await ctx.db.query(
    `insert into growth_link_days (link_id, day, clicks) values ($1::text, current_date, 1)
     on conflict (link_id, day) do update set clicks = growth_link_days.clicks + 1`,
    [String(link[0].id)],
  );
  return { target_url: String(link[0].target_url) };
}

// ---- releases --------------------------------------------------------------

/** A release is made outside GitDex. Recording it tells growth work what else changed when numbers move. */
export async function recordRelease(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const version = v.str("version", { required: true, max: 40 });
  const summary = v.str("summary", { required: true, min: 10, max: 240 });
  const reason = v.str("reason", { max: 300 });
  const releasedOn = v.str("released_on", { max: 10 }) ?? isoDay(today(ctx));
  const measureDays = v.int("measure_after_days", { min: 1, max: 60, fallback: 14 });
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(releasedOn) ? new Date(`${releasedOn}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || isoDay(parsed) !== releasedOn) v.fail("released_on", "must be a date as YYYY-MM-DD");
  else if (releasedOn > isoDay(today(ctx))) v.fail("released_on", "must not be in the future: record a release once users can get it");
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const known = await one<{ id: string }>(
    ctx.db,
    `select c.id from growth_changes c where c.app_id = $1::text and c.kind = 'release' and c.after->>'version' = $2::text`,
    [app.id, version],
  );
  if (known) throw new GitdexError("CONFLICT", `Version ${version} is already recorded for this app.`, { change_id: known.id });

  // What the store shows now. Reported, not enforced: the store may be unreachable, or a later version may be out already.
  let live: string | null = null;
  try {
    const store = await storeFor(ctx, actor);
    const info = await store.getApp(app.store_app_id);
    live = (await store.getListing(app.store_app_id, info.primary_locale)).live?.version ?? null;
  } catch {
    live = null;
  }

  const changeId = await recordChange(ctx, app, {
    kind: "release",
    summary: `Release ${version}: ${summary}`,
    reason,
    before: {},
    after: { version, released_on: releasedOn, live_version_when_recorded: live },
    status: "applied",
    measureDays,
  });
  return {
    change_id: changeId,
    status: "applied",
    version,
    released_on: releasedOn,
    measure_after_days: measureDays,
    store_live_version: live ?? "not checked (the store could not be read)",
    ...(live !== null && live !== version
      ? { warning: `The store shows ${live} as the live version, not ${version}. If ${version} is still in review, tell the owner that this entry was made too early.` }
      : {}),
  };
}

// ---- steps for the owner and for the client that works in the code ---------

const TASK_COLUMNS =
  `t.id as task_id, t.app_id, t.assignee, t.title, t.channel, t.instructions, t.content, t.due_at, t.status, t.proof_url, t.outcome, t.completed_at, t.created_at`;

export async function createTask(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const assignee = v.oneOf("assignee", ASSIGNEES) ?? "owner";
  const title = v.str("title", { required: true, min: 5, max: 140 });
  const channel = v.str("channel", { max: 60 });
  const instructions = v.str("instructions", { required: true, min: 20, max: 3000 });
  const content = v.str("content", { max: 8000 });
  const dueDays = v.int("due_in_days", { min: 1, max: 60, fallback: 3 });
  const withLink = v.bool("with_tracked_link") ?? false;
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const open = await ctx.db.query(`select count(*)::int as n from growth_tasks where app_id = $1::text and status = 'open' and assignee = $2::text`, [app.id, assignee]);
  if (Number(open[0].n) >= OPEN_TASKS_PER_ASSIGNEE) {
    throw new GitdexError(
      "CONFLICT",
      `This app already has ${OPEN_TASKS_PER_ASSIGNEE} open steps waiting for ${assignee === "code" ? "the client that works in the code" : "the owner"}. Do not add more until some are done or skipped.`,
    );
  }
  const link = withLink ? await insertLink(ctx, app, `${channel ?? "task"}: ${title}`.slice(0, 80)) : null;
  const inserted = await ctx.db.query(
    `insert into growth_tasks (app_id, user_id, title, channel, instructions, content, link_id, due_at, assignee)
     values ($1::text, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text, now() + ($8::int || ' days')::interval, $9::text)
     returning id`,
    [app.id, actor.id, title, channel, instructions, content, link?.link_id ?? null, dueDays, assignee],
  );
  const taskId = String(inserted[0].id);
  await notify(ctx.db, [actor.id], "growth_task", null, null, `${app.name}: ${title}`);
  await audit(ctx, "growth.task.created", "growth_app", app.id, `Step for the ${assignee === "code" ? "code" : "owner"}: ${title}`);
  return {
    task_id: taskId,
    status: "open",
    assignee,
    due_in_days: dueDays,
    ...(link ? { tracked_link: link.url, link_note: "Put this link, not the plain store link, in the text the owner posts." } : {}),
    next: assignee === "code"
      ? "GitDex does not start the other client. Tell the owner a code step is waiting, so they can open the client that works in the app's code and say: do the open growth tasks."
      : "Now tell the owner: send them the title, the steps and the exact text (by email if you can send email on their behalf, otherwise in this conversation). GitDex sends no email.",
  };
}

/** Reads steps without counting as a growth run, so the client that works in the code can look as often as it likes. */
export async function listTasks(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  const assignee = v.oneOf("assignee", ASSIGNEES);
  const status = v.oneOf("status", ["open", "done", "skipped"] as const) ?? "open";
  const page = pageOf(v);
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const where = `t.app_id = $1::text and t.status = $2::text and ($3::text is null or t.assignee = $3::text)`;
  const total = await ctx.db.query(`select count(*)::int as n from growth_tasks t where ${where}`, [app.id, status, assignee]);
  const items = await rows(
    ctx.db,
    `select ${TASK_COLUMNS}, (t.status = 'open' and t.due_at < now()) as overdue from growth_tasks t
     where ${where} order by t.created_at, t.id limit $4::int offset $5::int`,
    [app.id, status, assignee, page.limit, page.offset],
  );
  return paged(items, Number(total[0].n), page);
}

export async function completeTask(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const taskId = v.str("task_id", { required: true, max: 80 });
  const status = v.oneOf("status", ["done", "skipped"] as const, { required: true });
  const proof = v.url("proof_url");
  const outcome = v.str("outcome", { max: 600 });
  v.done();
  const updated = await ctx.db.query(
    `update growth_tasks set status = $3::text, proof_url = $4::text, outcome = $5::text, completed_at = now()
     where id = $1::text and user_id = $2::uuid and status = 'open' returning app_id, title`,
    [taskId, actor.id, status, proof?.url ?? null, outcome],
  );
  if (!updated.length) throw new GitdexError("NOT_FOUND", `No open step "${taskId}" on this account.`);
  await audit(ctx, `growth.task.${status}`, "growth_app", String(updated[0].app_id), String(updated[0].title));
  return { task_id: taskId, status };
}

// ---- the run ---------------------------------------------------------------

function scheduleAdvice(app: AppRow, baseUrl: string) {
  return {
    why:
      "GitDex never acts by itself: nothing is measured and no step is followed up unless a client calls growth_get_due. A daily run keeps the work moving.",
    ask_the_owner:
      "Ask the owner whether to create a daily scheduled task in this client. Create it only if they say yes. If this client cannot schedule tasks, tell them to open it every few days and say: continue the growth work.",
    suggested_frequency: "once a day",
    suggested_prompt:
      `Continue the growth work for "${app.name}" on GitDex (${baseUrl}/mcp/grow). Call growth_get_due with app_id ${app.id}. ` +
      `Measure the changes that are due (growth_get_status, then growth_record_measurement), follow up the open steps for the owner, ` +
      `then make at most one new change inside the app's mandate, with its reason. ` +
      `For anything only the owner can do, create a step with growth_create_task and send them the text and the steps. ` +
      `End with a short report to the owner: what was measured, what changed, what is waiting for them.`,
  };
}

export async function getDue(ctx: Ctx, input: unknown) {
  const actor = requireActor(ctx);
  const v = new Validator(input);
  const appId = v.str("app_id", { required: true, max: 80 });
  v.done();
  const app = await loadApp(ctx, actor, appId!);
  const now = today(ctx);

  const dueChanges = await rows(
    ctx.db,
    `select ${CHANGE_COLUMNS} from growth_changes c
     where c.app_id = $1::text and c.measured_at is null and c.status <> 'rolled_back' and c.measure_after <= now()
     order by c.created_at limit 20`,
    [app.id],
  );
  const waiting = await rows(
    ctx.db,
    `select c.id, c.kind, c.summary, c.measure_after from growth_changes c
     where c.app_id = $1::text and c.measured_at is null and c.status <> 'rolled_back' and c.measure_after > now()
     order by c.measure_after limit 20`,
    [app.id],
  );
  const tasks = await rows<{ assignee: string }>(
    ctx.db,
    `select ${TASK_COLUMNS}, (t.due_at < now()) as overdue from growth_tasks t
     where t.app_id = $1::text and t.status = 'open' order by t.created_at limit 40`,
    [app.id],
  );
  const playbook = await rows(
    ctx.db,
    `select p.title, p.body from growth_playbook p where p.stage = $1::int and p.active order by p.position, p.id limit 30`,
    [app.stage],
  );

  const site = await one<{ site_url: string; search_site: string | null; analytics_property: string | null }>(
    ctx.db,
    `select s.site_url, s.search_site, s.analytics_property from growth_sites s where s.app_id = $1::text`,
    [app.id],
  );

  const lastRun = app.last_run_at ? new Date(app.last_run_at) : null;
  const daysSince = lastRun ? Math.floor((now.getTime() - lastRun.getTime()) / 86400000) : null;
  await ctx.db.query(`update growth_apps set last_run_at = now() where id = $1::text`, [app.id]);

  return {
    app: publicApp(app),
    stage: {
      current: app.stage,
      meaning: ["", "find the first paying user", "reach the monthly revenue goal of stage 2 with a channel that repeats", "raise conversion to reach the goal of stage 3"][app.stage],
      moving_on: "When the numbers from growth_get_status show the stage goal is met, call growth_set_stage with the evidence.",
    },
    run: {
      first_run: lastRun === null,
      days_since_last_run: daysSince,
      schedule_looks_stopped: daysSince !== null && daysSince > STALE_RUN_DAYS,
    },
    site: site
      ? { url: site.site_url, search_console: Boolean(site.search_site), analytics: Boolean(site.analytics_property) }
      : { linked: false, note: "No website is linked. If the app has one, growth_list_sites and growth_connect_site add search and visitor numbers to the picture." },
    measure_now: dueChanges,
    waiting_for_measurement: waiting,
    owner_steps_open: tasks.filter((task) => task.assignee === "owner"),
    code_tasks_open: tasks.filter((task) => task.assignee === "code"),
    playbook: {
      note: playbook.length
        ? "Suggestions from the operator for this stage. They are options, not orders: pick what the app's own numbers support."
        : "No suggestions are stored for this stage. Decide from the app's own numbers.",
      entries: playbook,
    },
    one_change_at_a_time:
      "Change one thing, then wait for its measurement before changing the same thing again. Otherwise no result can be attributed.",
    ...(lastRun === null || (daysSince !== null && daysSince > STALE_RUN_DAYS) ? { schedule: scheduleAdvice(app, ctx.baseUrl) } : {}),
  };
}
