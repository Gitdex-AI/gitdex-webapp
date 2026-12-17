// Google APIs the growth endpoint reads: Search Console and Google Analytics,
// with the owner's own read-only grant. fetch only; tests pass a stand-in.
//
// Scopes asked for are the two read-only ones and nothing else. Only the
// refresh token is stored (encrypted); an access token lives for one request.

import { GitdexError } from "./errors.ts";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
] as const;

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SEARCH_API = "https://www.googleapis.com/webmasters/v3";
const ANALYTICS_DATA_API = "https://analyticsdata.googleapis.com/v1beta";
const ANALYTICS_ADMIN_API = "https://analyticsadmin.googleapis.com/v1beta";

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

// deno-lint-ignore no-explicit-any
type Json = any;

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

export function googleAuthUrl(client: GoogleClient, redirectUri: string, state: string): string {
  const query = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    // A refresh token is only issued with offline access and an explicit consent screen.
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${AUTH_URL}?${query}`;
}

async function failure(response: Response, what: string): Promise<GitdexError> {
  let detail = "";
  let code = "";
  try {
    const body = await response.json();
    // The token endpoint answers {error, error_description}; the data APIs answer {error: {message}}.
    code = typeof body?.error === "string" ? body.error : "";
    detail = String(body?.error?.message ?? body?.error_description ?? code).slice(0, 400);
  } catch {
    detail = "";
  }
  const extra = { google_status: response.status, ...(detail ? { google_message: detail } : {}) };
  if (response.status === 401 || code === "invalid_grant") {
    return new GitdexError("INVALID_STATE", "Google no longer accepts the stored grant. The owner connects Google again on the account page.", extra);
  }
  if (response.status === 403) {
    return new GitdexError("FORBIDDEN", `Google refused ${what}. The connected Google account may not have access to this property, or the API is not enabled for this deployment.`, extra);
  }
  if (response.status === 404) return new GitdexError("NOT_FOUND", `Google has no such property for ${what}.`, extra);
  if (response.status === 429) return new GitdexError("RATE_LIMITED", "Google is rate limiting these requests.", { ...extra, retry_after_seconds: 60 });
  if (response.status >= 500) return new GitdexError("CONFLICT", "Google is not available right now.", extra);
  return new GitdexError("INVALID_STATE", detail || `Google refused ${what}.`, extra);
}

async function tokenRequest(client: GoogleClient, fetcher: Fetcher, fields: Record<string, string>): Promise<Json> {
  const response = await fetcher(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...fields }).toString(),
  });
  if (!response.ok) throw await failure(response, "the sign-in");
  return await response.json();
}

/** Exchanges the code from the consent screen. Returns the refresh token and the scopes actually granted. */
export async function exchangeCode(client: GoogleClient, fetcher: Fetcher, code: string, redirectUri: string): Promise<{ refreshToken: string; scopes: string[] }> {
  const body = await tokenRequest(client, fetcher, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
  if (typeof body.refresh_token !== "string" || !body.refresh_token) {
    throw new GitdexError("INVALID_STATE", "Google returned no long-lived grant. Remove GitDex under your Google account's third-party access, then connect again.");
  }
  return { refreshToken: body.refresh_token, scopes: String(body.scope ?? "").split(/\s+/).filter(Boolean) };
}

export async function accessToken(client: GoogleClient, fetcher: Fetcher, refreshToken: string): Promise<string> {
  const body = await tokenRequest(client, fetcher, { grant_type: "refresh_token", refresh_token: refreshToken });
  return String(body.access_token ?? "");
}

/** Best effort: tells Google the grant is no longer wanted. */
export async function revokeToken(fetcher: Fetcher, refreshToken: string): Promise<void> {
  try {
    await fetcher(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken }).toString(),
    });
  } catch {
    // The stored grant is deleted either way.
  }
}

async function call(fetcher: Fetcher, token: string, method: string, url: string, body: unknown, what: string): Promise<Json> {
  const response = await fetcher(url, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw await failure(response, what);
  return await response.json();
}

export async function listSearchSites(fetcher: Fetcher, token: string): Promise<{ site: string; permission: string }[]> {
  const body = await call(fetcher, token, "GET", `${SEARCH_API}/sites`, undefined, "the Search Console property list");
  return (body?.siteEntry ?? []).map((entry: Json) => ({ site: String(entry.siteUrl), permission: String(entry.permissionLevel ?? "") }))
    // An unverified property returns no data.
    .filter((entry: { permission: string }) => entry.permission !== "siteUnverifiedUser");
}

export async function listAnalyticsProperties(fetcher: Fetcher, token: string): Promise<{ property: string; name: string; account: string }[]> {
  const out: { property: string; name: string; account: string }[] = [];
  let pageToken = "";
  for (let page = 0; page < 5; page++) {
    const body: Json = await call(
      fetcher,
      token,
      "GET",
      `${ANALYTICS_ADMIN_API}/accountSummaries?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
      undefined,
      "the Analytics property list",
    );
    for (const account of body?.accountSummaries ?? []) {
      for (const property of account.propertySummaries ?? []) {
        out.push({ property: String(property.property), name: String(property.displayName ?? ""), account: String(account.displayName ?? "") });
      }
    }
    pageToken = typeof body?.nextPageToken === "string" ? body.nextPageToken : "";
    if (!pageToken) break;
  }
  return out;
}

export interface SearchRow {
  key: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export async function searchAnalytics(
  fetcher: Fetcher,
  token: string,
  site: string,
  request: { startDate: string; endDate: string; dimension: "query" | "page" | null; filters: { dimension: "query" | "page"; expression: string }[]; rowLimit: number },
): Promise<SearchRow[]> {
  const body = await call(
    fetcher,
    token,
    "POST",
    `${SEARCH_API}/sites/${encodeURIComponent(site)}/searchAnalytics/query`,
    {
      startDate: request.startDate,
      endDate: request.endDate,
      ...(request.dimension ? { dimensions: [request.dimension] } : {}),
      ...(request.filters.length
        ? { dimensionFilterGroups: [{ groupType: "and", filters: request.filters.map((f) => ({ dimension: f.dimension, operator: "contains", expression: f.expression })) }] }
        : {}),
      rowLimit: request.rowLimit,
      type: "web",
    },
    "the Search Console data",
  );
  return (body?.rows ?? []).map((row: Json) => ({
    key: String(row.keys?.[0] ?? ""),
    clicks: Number(row.clicks ?? 0),
    impressions: Number(row.impressions ?? 0),
    ctr: Math.round(Number(row.ctr ?? 0) * 10000) / 10000,
    position: Math.round(Number(row.position ?? 0) * 10) / 10,
  }));
}

/** One Analytics report with a single dimension and a single metric, largest first. */
export async function analyticsReport(
  fetcher: Fetcher,
  token: string,
  property: string,
  request: { startDate: string; endDate: string; dimension: string; metric: string; limit: number; where?: { field: string; match: "EXACT" | "CONTAINS"; value: string }[] },
): Promise<{ key: string; value: number }[]> {
  const body = await call(
    fetcher,
    token,
    "POST",
    `${ANALYTICS_DATA_API}/${property}:runReport`,
    {
      dateRanges: [{ startDate: request.startDate, endDate: request.endDate }],
      dimensions: [{ name: request.dimension }],
      metrics: [{ name: request.metric }],
      ...(request.where?.length
        ? {
          dimensionFilter: {
            andGroup: { expressions: request.where.map((w) => ({ filter: { fieldName: w.field, stringFilter: { matchType: w.match, value: w.value } } })) },
          },
        }
        : {}),
      orderBys: [{ metric: { metricName: request.metric }, desc: true }],
      limit: String(request.limit),
    },
    "the Analytics data",
  );
  return (body?.rows ?? []).map((row: Json) => ({ key: String(row.dimensionValues?.[0]?.value ?? ""), value: Number(row.metricValues?.[0]?.value ?? 0) }));
}
