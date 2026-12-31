// App Store Connect API client: the calls the growth endpoint needs, and
// nothing else. Web Crypto and fetch only, so it runs on Deno, Workers and
// Node; tests pass their own `fetch` and never reach Apple.
//
// Every request is signed with the owner's own team key (ES256 JWT, 20 minute
// lifetime at most, audience "appstoreconnect-v1").

import { GitdexError } from "./errors.ts";
import { fromBase64, toBase64Url } from "./secrets.ts";

export const APP_STORE_API = "https://api.appstoreconnect.apple.com";

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface StoreKey {
  issuerId: string;
  keyId: string;
  /** The .p8 file: PKCS#8 PEM of a P-256 private key. */
  privateKey: string;
  vendorNumber: string | null;
}

// deno-lint-ignore no-explicit-any
type Json = any;

const LIVE_STATES = ["READY_FOR_SALE", "READY_FOR_DISTRIBUTION"];
const EDITABLE_STATES = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY"];

/** Checks that the text is a P-256 PKCS#8 key the server can sign with. */
export async function importSigningKey(pem: string): Promise<CryptoKey> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").trim();
  if (!body || !/^[A-Za-z0-9+/=\s]+$/.test(body)) throw new Error("not a PEM private key");
  return await crypto.subtle.importKey("pkcs8", fromBase64(body), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/** The listing text of one version of the app. Every version has its own copy of every field. */
export interface VersionListing {
  version: string | null;
  state: string | null;
  name: string | null;
  subtitle: string | null;
  keywords: string | null;
  description: string | null;
  promotional_text: string | null;
  /** "What's New in This Version". */
  whats_new: string | null;
  /** Fields the store accepts a change for on this version right now. */
  editable_fields: string[];
}

export interface Listing {
  locale: string;
  /** What visitors of the store page see today. */
  live: VersionListing | null;
  /** The version still being prepared; its text replaces the live text when it is released. */
  editable: VersionListing | null;
}

export type VersionSlot = "live" | "editable";

interface ListingRefs {
  listing: Listing;
  infoLocalizationId: string | null;
  versionLocalizationId: Record<VersionSlot, string | null>;
}

/** The version between preparation and release, and where it stands with App Review. */
export interface VersionInReview {
  version: string | null;
  state: string | null;
  build: { number: string; uploaded_at: string | null; state: string | null; expired: boolean } | null;
  /** MANUAL, AFTER_APPROVAL or SCHEDULED: what happens once Apple approves it. */
  release_type: string | null;
  earliest_release: string | null;
  phased_release: boolean;
  /** Null until it is part of a submission. READY_FOR_REVIEW is a draft that was not sent. */
  submission: { state: string; submitted_at: string | null } | null;
}

interface Submission {
  id: string;
  state: string;
  submittedAt: string | null;
  items: { id: string; versionId: string | null }[];
}

export interface ReviewRefs {
  review: VersionInReview | null;
  versionId: string | null;
  /** "What's New" of the version, by locale. */
  whatsNew: Record<string, string | null>;
  /** The submission this version is part of. */
  own: Submission | null;
  /** A submission that was started but not sent; the store wants new items added to it. */
  draft: Submission | null;
}

export interface SubscriptionInfo {
  id: string;
  name: string;
  product_id: string;
  period: string | null;
  state: string | null;
}

export interface PriceInfo {
  territory: string;
  current: string | null;
  scheduled: { price: string; start_date: string }[];
  /** Every price record the store holds for the storefront, as the store states them. */
  records: { price: string; start_date: string | null; preserved: boolean }[];
}

export interface SalesRow {
  day: string;
  appleId: string;
  parentSku: string;
  sku: string;
  productType: string;
  units: number;
  proceeds: number;
  currency: string;
}

export class AppStore {
  key: StoreKey;
  fetcher: Fetcher;
  now: () => number;
  cached: { token: string; expires: number } | null = null;

  constructor(key: StoreKey, fetcher: Fetcher, now: () => number = Date.now) {
    this.key = key;
    this.fetcher = fetcher;
    this.now = now;
  }

  async token(): Promise<string> {
    const seconds = Math.floor(this.now() / 1000);
    if (this.cached && this.cached.expires - 60 > seconds) return this.cached.token;
    let signingKey: CryptoKey;
    try {
      signingKey = await importSigningKey(this.key.privateKey);
    } catch {
      throw new GitdexError("INVALID_STATE", "The stored App Store Connect key is not a valid .p8 private key. Enter it again on your account page.");
    }
    const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    const expires = seconds + 600;
    const unsigned = `${encode({ alg: "ES256", kid: this.key.keyId, typ: "JWT" })}.${
      encode({ iss: this.key.issuerId, iat: seconds, exp: expires, aud: "appstoreconnect-v1" })
    }`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, new TextEncoder().encode(unsigned));
    const token = `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;
    this.cached = { token, expires };
    return token;
  }

  /** Turns a store refusal into the GitDex error contract, keeping Apple's own explanation. */
  async failure(response: Response): Promise<GitdexError> {
    let detail = "";
    try {
      const body = await response.json();
      // What is missing from a version is listed under associatedErrors, by record.
      const all = (body?.errors ?? []).flatMap((e: Json) => [e, ...Object.values(e?.meta?.associatedErrors ?? {}).flat()]);
      detail = [...new Set(all.map((e: Json) => e?.detail ?? e?.title).filter(Boolean))].join(" ").slice(0, 1500);
    } catch {
      detail = "";
    }
    const store = { store_status: response.status, ...(detail ? { store_message: detail } : {}) };
    if (response.status === 401) {
      return new GitdexError("INVALID_STATE", "App Store Connect rejected the stored key. It may be revoked; enter a new one on your account page.", store);
    }
    if (response.status === 403) {
      return new GitdexError("FORBIDDEN", "The stored App Store Connect key is not allowed to do this. Check the role of the key.", store);
    }
    if (response.status === 404) return new GitdexError("NOT_FOUND", "App Store Connect has no such record for this key.", store);
    if (response.status === 429) return new GitdexError("RATE_LIMITED", "App Store Connect is rate limiting this key.", { ...store, retry_after_seconds: 60 });
    if (response.status >= 500) return new GitdexError("CONFLICT", "App Store Connect is not available right now. Read the current state again before retrying a change.", store);
    return new GitdexError("INVALID_STATE", detail || "App Store Connect refused the request.", store);
  }

  async send(method: string, pathOrUrl: string, body?: unknown, accept = "application/json"): Promise<Response> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${APP_STORE_API}${pathOrUrl}`;
    // Pagination links come from the response body: only ever follow them back to the same host.
    if (!url.startsWith(`${APP_STORE_API}/`)) throw new GitdexError("INVALID_STATE", "Unexpected address in an App Store Connect response.");
    const headers: Record<string, string> = { authorization: `Bearer ${await this.token()}`, accept };
    if (body !== undefined) headers["content-type"] = "application/json";
    return await this.fetcher(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  async json(method: string, path: string, body?: unknown): Promise<Json> {
    const response = await this.send(method, path, body);
    if (!response.ok) throw await this.failure(response);
    return response.status === 204 ? null : await response.json();
  }

  // ---- app -----------------------------------------------------------------

  async getApp(appId: string): Promise<{ id: string; name: string; bundle_id: string | null; sku: string | null; primary_locale: string }> {
    const body = await this.json("GET", `/v1/apps/${encodeURIComponent(appId)}?fields[apps]=name,bundleId,sku,primaryLocale`);
    const a = body?.data?.attributes ?? {};
    return {
      id: String(body?.data?.id ?? appId),
      name: String(a.name ?? ""),
      bundle_id: a.bundleId ?? null,
      sku: a.sku ?? null,
      primary_locale: String(a.primaryLocale ?? "en-US"),
    };
  }

  // ---- listing --------------------------------------------------------------

  // fields[...] also limits relationships: one that is not listed is left out of
  // the answer, and the localizations or price points can no longer be matched.
  async listingRefs(appId: string, locale: string): Promise<ListingRefs> {
    const id = encodeURIComponent(appId);
    const [infos, versions] = await Promise.all([
      this.json(
        "GET",
        `/v1/apps/${id}/appInfos?include=appInfoLocalizations&fields[appInfoLocalizations]=locale,name,subtitle&limit=10&limit[appInfoLocalizations]=50`,
      ),
      this.json(
        "GET",
        `/v1/apps/${id}/appStoreVersions?filter[platform]=IOS&limit=10&include=appStoreVersionLocalizations` +
          `&fields[appStoreVersions]=versionString,appStoreState,appVersionState,createdDate,appStoreVersionLocalizations` +
          `&fields[appStoreVersionLocalizations]=locale,keywords,description,promotionalText,whatsNew&limit[appStoreVersionLocalizations]=50`,
      ),
    ]);
    const included = (body: Json, type: string): Map<string, Json> =>
      new Map((body?.included ?? []).filter((x: Json) => x.type === type).map((x: Json) => [x.id, x]));
    const pick = (body: Json, parent: Json, relation: string, type: string): Json | null => {
      const byId = included(body, type);
      for (const ref of parent?.relationships?.[relation]?.data ?? []) {
        const item = byId.get(ref.id);
        if (item?.attributes?.locale === locale) return item;
      }
      return null;
    };
    const stateOf = (x: Json): string => String(x?.attributes?.appVersionState ?? x?.attributes?.appStoreState ?? x?.attributes?.state ?? "");

    const infoList: Json[] = infos?.data ?? [];
    const liveInfo = infoList.find((x) => LIVE_STATES.includes(stateOf(x))) ?? null;
    const editableInfo = infoList.find((x) => EDITABLE_STATES.includes(stateOf(x))) ?? null;
    const infoText = (info: Json | null) => (info ? pick(infos, info, "appInfoLocalizations", "appInfoLocalizations") : null);
    const liveInfoLoc = infoText(liveInfo);
    const editableInfoLoc = infoText(editableInfo);

    const versionList: Json[] = versions?.data ?? [];
    const live = versionList.find((x) => LIVE_STATES.includes(stateOf(x))) ?? null;
    const editable = versionList.find((x) => EDITABLE_STATES.includes(stateOf(x))) ?? null;
    const versionText = (version: Json | null) => (version ? pick(versions, version, "appStoreVersionLocalizations", "appStoreVersionLocalizations") : null);
    const liveLoc = versionText(live);
    const editableLoc = versionText(editable);

    const texts = (version: Json | null, info: Json | null, loc: Json | null, editableFields: string[]): VersionListing => ({
      version: version?.attributes?.versionString ?? null,
      state: version ? stateOf(version) || null : null,
      name: info?.attributes?.name ?? null,
      subtitle: info?.attributes?.subtitle ?? null,
      keywords: loc?.attributes?.keywords ?? null,
      description: loc?.attributes?.description ?? null,
      promotional_text: loc?.attributes?.promotionalText ?? null,
      whats_new: loc?.attributes?.whatsNew ?? null,
      editable_fields: editableFields,
    });

    return {
      listing: {
        locale,
        live: live || liveInfo ? texts(live, liveInfoLoc, liveLoc, liveLoc ? ["promotional_text"] : []) : null,
        editable: editable || editableInfo
          ? texts(editable, editableInfoLoc ?? liveInfoLoc, editableLoc, [
            ...(editableInfoLoc ? ["name", "subtitle"] : []),
            ...(editableLoc ? ["keywords", "description", "whats_new", "promotional_text"] : []),
          ])
          : null,
      },
      infoLocalizationId: editableInfoLoc?.id ?? null,
      versionLocalizationId: { live: liveLoc?.id ?? null, editable: editableLoc?.id ?? null },
    };
  }

  async getListing(appId: string, locale: string): Promise<Listing> {
    return (await this.listingRefs(appId, locale)).listing;
  }

  async patch(type: string, id: string, attributes: Record<string, string>): Promise<void> {
    await this.json("PATCH", `/v1/${type}/${encodeURIComponent(id)}`, { data: { type, id, attributes } });
  }

  // ---- App Review -----------------------------------------------------------

  async reviewRefs(appId: string): Promise<ReviewRefs> {
    const id = encodeURIComponent(appId);
    const [versions, submissions] = await Promise.all([
      this.json(
        "GET",
        `/v1/apps/${id}/appStoreVersions?filter[platform]=IOS&limit=10&include=build,appStoreVersionPhasedRelease,appStoreVersionLocalizations` +
          `&fields[appStoreVersions]=versionString,appStoreState,appVersionState,releaseType,earliestReleaseDate,build,appStoreVersionPhasedRelease,appStoreVersionLocalizations` +
          `&fields[builds]=version,uploadedDate,processingState,expired&fields[appStoreVersionPhasedReleases]=phasedReleaseState` +
          `&fields[appStoreVersionLocalizations]=locale,whatsNew&limit[appStoreVersionLocalizations]=50`,
      ),
      this.json(
        "GET",
        `/v1/reviewSubmissions?filter[app]=${id}&filter[platform]=IOS&limit=10&fields[reviewSubmissions]=state,submittedDate` +
          `&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING`,
      ),
    ]);
    const stateOf = (x: Json): string | null => x?.attributes?.appVersionState ?? x?.attributes?.appStoreState ?? null;
    const done = [...LIVE_STATES, "REPLACED_WITH_NEW_VERSION", "REMOVED_FROM_SALE", "DEVELOPER_REMOVED_FROM_SALE"];
    const version: Json = (versions?.data ?? []).find((x: Json) => !done.includes(stateOf(x) ?? "")) ?? null;
    const open: Submission[] = await Promise.all((submissions?.data ?? []).map(async (x: Json) => {
      const items = await this.json(
        "GET",
        `/v1/reviewSubmissions/${encodeURIComponent(x.id)}/items?include=appStoreVersion&limit=50` +
          `&fields[reviewSubmissionItems]=state,appStoreVersion&fields[appStoreVersions]=versionString`,
      );
      return {
        id: String(x.id),
        state: String(x.attributes?.state ?? ""),
        submittedAt: x.attributes?.submittedDate ?? null,
        items: (items?.data ?? []).filter((item: Json) => item.attributes?.state !== "REMOVED").map((item: Json) => ({
          id: String(item.id),
          versionId: item.relationships?.appStoreVersion?.data?.id ?? null,
        })),
      };
    }));
    const draft = open.find((x) => x.state === "READY_FOR_REVIEW") ?? null;
    if (!version) return { review: null, versionId: null, whatsNew: {}, own: null, draft };

    const own = open.find((x) => x.items.some((item) => item.versionId === version.id)) ?? null;
    const related = (relation: string): Json[] => {
      const ids = [version.relationships?.[relation]?.data ?? []].flat().map((ref: Json) => `${ref.type}/${ref.id}`);
      return (versions?.included ?? []).filter((x: Json) => ids.includes(`${x.type}/${x.id}`));
    };
    const build = related("build")[0];
    return {
      review: {
        version: version.attributes?.versionString ?? null,
        state: stateOf(version),
        build: build
          ? {
            number: String(build.attributes?.version ?? ""),
            uploaded_at: build.attributes?.uploadedDate ?? null,
            state: build.attributes?.processingState ?? null,
            expired: build.attributes?.expired === true,
          }
          : null,
        release_type: version.attributes?.releaseType ?? null,
        earliest_release: version.attributes?.earliestReleaseDate ?? null,
        phased_release: related("appStoreVersionPhasedRelease").length > 0,
        submission: own ? { state: own.state, submitted_at: own.submittedAt } : null,
      },
      versionId: String(version.id),
      whatsNew: Object.fromEntries(related("appStoreVersionLocalizations").map((x) => [String(x.attributes?.locale), x.attributes?.whatsNew ?? null])),
      own,
      draft,
    };
  }

  /** Puts the version into a submission (the open draft, or a new one) and sends it. */
  async submitVersion(appId: string, versionId: string, draft: Submission | null): Promise<void> {
    const submissionId = draft?.id ?? String(
      (await this.json("POST", "/v1/reviewSubmissions", {
        data: { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: appId } } } },
      }))?.data?.id,
    );
    let added: string | null = null;
    if (!draft?.items.some((item) => item.versionId === versionId)) {
      const item = await this.json("POST", "/v1/reviewSubmissionItems", {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: { data: { type: "reviewSubmissions", id: submissionId } },
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      });
      added = String(item?.data?.id);
    }
    try {
      await this.json("PATCH", `/v1/reviewSubmissions/${encodeURIComponent(submissionId)}`, {
        data: { type: "reviewSubmissions", id: submissionId, attributes: { submitted: true } },
      });
    } catch (err) {
      // A clear refusal: take the version out of the draft again, so its texts stay editable. After an
      // outage it may have been sent, so nothing is touched; the next call reads where it stands.
      if (added && err instanceof GitdexError && (err.code === "INVALID_STATE" || err.code === "FORBIDDEN")) {
        await this.send("DELETE", `/v1/reviewSubmissionItems/${encodeURIComponent(added)}`).catch(() => null);
      }
      throw err;
    }
  }

  async cancelSubmission(submissionId: string): Promise<void> {
    await this.json("PATCH", `/v1/reviewSubmissions/${encodeURIComponent(submissionId)}`, {
      data: { type: "reviewSubmissions", id: submissionId, attributes: { canceled: true } },
    });
  }

  // ---- subscriptions --------------------------------------------------------

  async listSubscriptions(appId: string): Promise<SubscriptionInfo[]> {
    const body = await this.json(
      "GET",
      `/v1/apps/${encodeURIComponent(appId)}/subscriptionGroups?include=subscriptions&limit=50&limit[subscriptions]=50` +
        `&fields[subscriptions]=name,productId,subscriptionPeriod,state`,
    );
    return (body?.included ?? []).filter((x: Json) => x.type === "subscriptions").map((x: Json) => ({
      id: String(x.id),
      name: String(x.attributes?.name ?? ""),
      product_id: String(x.attributes?.productId ?? ""),
      period: x.attributes?.subscriptionPeriod ?? null,
      state: x.attributes?.state ?? null,
    }));
  }

  async getPrice(subscriptionId: string, territory: string, today: string): Promise<PriceInfo> {
    const body = await this.json(
      "GET",
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/prices?filter[territory]=${encodeURIComponent(territory)}` +
        `&include=subscriptionPricePoint&limit=50&fields[subscriptionPrices]=startDate,preserved,subscriptionPricePoint&fields[subscriptionPricePoints]=customerPrice`,
    );
    const points = new Map<string, string>(
      (body?.included ?? []).filter((x: Json) => x.type === "subscriptionPricePoints").map((x: Json) => [x.id, String(x.attributes?.customerPrice ?? "")]),
    );
    type Entry = { start: string; price: string; preserved: boolean };
    const entries: Entry[] = (body?.data ?? [])
      .map((x: Json) => ({
        start: (x.attributes?.startDate ?? "") as string,
        price: points.get(x.relationships?.subscriptionPricePoint?.data?.id) ?? "",
        preserved: x.attributes?.preserved === true,
      }))
      .filter((x: Entry) => x.price)
      .sort((a: Entry, b: Entry) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const inEffect = entries.filter((x) => !x.start || x.start <= today).reverse();
    // A preserved price is what earlier subscribers keep paying. Once a change with that option is scheduled the
    // store marks the price in effect as preserved too, and until the new one starts it is still what is sold.
    const current = inEffect.find((x) => !x.preserved) ?? inEffect[0];
    return {
      territory,
      current: current?.price ?? null,
      scheduled: entries.filter((x) => x.start > today).map((x) => ({ price: x.price, start_date: x.start })),
      records: entries.map((x) => ({ price: x.price, start_date: x.start || null, preserved: x.preserved })),
    };
  }

  /** The store only sells at fixed price points; returns the one that matches exactly, or the nearest ones. */
  async findPricePoint(subscriptionId: string, territory: string, price: number): Promise<{ id: string | null; nearest: string[] }> {
    let url: string | null = `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/pricePoints?filter[territory]=${
      encodeURIComponent(territory)
    }&limit=200&fields[subscriptionPricePoints]=customerPrice`;
    const seen: { id: string; value: number; text: string }[] = [];
    for (let page = 0; url && page < 10; page++) {
      const body: Json = await this.json("GET", url);
      for (const item of body?.data ?? []) {
        const text = String(item.attributes?.customerPrice ?? "");
        const value = Number(text);
        if (!Number.isFinite(value)) continue;
        if (Math.abs(value - price) < 0.0001) return { id: String(item.id), nearest: [] };
        seen.push({ id: String(item.id), value, text });
      }
      url = typeof body?.links?.next === "string" ? body.links.next : null;
    }
    const nearest = seen.sort((a, b) => Math.abs(a.value - price) - Math.abs(b.value - price)).slice(0, 4).map((x) => x.text);
    return { id: null, nearest };
  }

  /**
   * Without a start date the store takes the price as the first one of a subscription, which it accepts only until the
   * subscription is approved. A date it finds too early is refused with the first one it takes: that date is passed on
   * as details.earliest_start_date.
   */
  async createPrice(subscriptionId: string, pricePointId: string, preserveCurrentPrice: boolean, startDate: string | null): Promise<string> {
    const body = await this.json("POST", "/v1/subscriptionPrices", {
      data: {
        type: "subscriptionPrices",
        attributes: { preserveCurrentPrice, ...(startDate ? { startDate } : {}) },
        relationships: {
          subscription: { data: { type: "subscriptions", id: subscriptionId } },
          subscriptionPricePoint: { data: { type: "subscriptionPricePoints", id: pricePointId } },
        },
      },
    }).catch((err) => {
      const earliest = err instanceof GitdexError && /on or after (\d{4}-\d{2}-\d{2})/.exec(String(err.details?.store_message ?? ""));
      if (earliest) err.details = { ...err.details, earliest_start_date: earliest[1] };
      throw err;
    });
    return String(body?.data?.id ?? "");
  }

  // ---- sales ----------------------------------------------------------------

  /** Daily sales summary (report SALES / SUMMARY / DAILY, version 1_0). An empty list means no sales that day. */
  async salesReport(day: string): Promise<SalesRow[]> {
    if (!this.key.vendorNumber) {
      throw new GitdexError("INVALID_STATE", "Sales reports need the vendor number. Add it to the store key on your account page.");
    }
    const query = new URLSearchParams({
      "filter[frequency]": "DAILY",
      "filter[reportType]": "SALES",
      "filter[reportSubType]": "SUMMARY",
      "filter[version]": "1_0",
      "filter[vendorNumber]": this.key.vendorNumber,
      "filter[reportDate]": day,
    });
    const response = await this.send("GET", `/v1/salesReports?${query}`, undefined, "application/a-gzip, application/json");
    // The store answers 404 for a day without sales, and for a day whose report is not out yet.
    if (response.status === 404) return [];
    if (!response.ok) throw await this.failure(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let text: string;
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      text = await new Response(stream).text();
    } else {
      text = new TextDecoder().decode(bytes);
    }
    return parseSalesReport(text, day);
  }
}

/** Tab-separated report with a header line; columns are looked up by name. */
export function parseSalesReport(text: string, day: string): SalesRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const header = lines[0].split("\t").map((name) => name.trim());
  const at = (name: string) => header.indexOf(name);
  const col = {
    sku: at("SKU"),
    type: at("Product Type Identifier"),
    units: at("Units"),
    proceeds: at("Developer Proceeds"),
    currency: at("Currency of Proceeds"),
    appleId: at("Apple Identifier"),
    parent: at("Parent Identifier"),
  };
  if (col.type < 0 || col.units < 0 || col.appleId < 0) return [];
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    const cell = (index: number) => (index >= 0 ? (cells[index] ?? "").trim() : "");
    const units = Number(cell(col.units));
    const each = Number(cell(col.proceeds));
    return {
      day,
      appleId: cell(col.appleId),
      parentSku: cell(col.parent),
      sku: cell(col.sku),
      productType: cell(col.type),
      units: Number.isFinite(units) ? units : 0,
      // "Developer Proceeds" is per unit.
      proceeds: Number.isFinite(units) && Number.isFinite(each) ? units * each : 0,
      currency: cell(col.currency) || "USD",
    };
  });
}

/** Product type identifiers of a first download of the app itself (not an update or a re-download). */
export const DOWNLOAD_TYPES = ["1", "1F", "1T", "F1", "1E", "1EP", "1EU"];
