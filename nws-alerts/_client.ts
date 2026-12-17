/**
 * Transport and pure parsing for the National Weather Service API
 * (api.weather.gov). Parsing functions do no I/O so they can be tested
 * against captured responses.
 */

/** Settings the transport needs from the model's global arguments. */
export interface ClientSettings {
  baseUrl: string;
  userAgent: string;
  timeoutMs: number;
  maxRetries: number;
}

/** A request that failed after its retries, with the HTTP status if any. */
export class NwsRequestError extends Error {
  /** HTTP status of the last attempt, or null for a network error or timeout. */
  status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = "NwsRequestError";
    this.status = status;
  }
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Milliseconds to wait before retry `attempt` (0-based), honouring Retry-After. */
export function backoffMs(attempt: number, retryAfter: string | null): number {
  const s = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(s) && s >= 0) return Math.min(s, 60) * 1000;
  return Math.min(1000 * 2 ** attempt, 15_000);
}

/**
 * GET a JSON document from the API. Retries 429 and 5xx answers and network
 * errors with exponential backoff, then throws {@link NwsRequestError}.
 */
export async function getJson(
  s: ClientSettings,
  path: string,
  params: Record<string, string | undefined> = {},
  opts: { max500Retries?: number } = {},
): Promise<unknown> {
  const url = new URL(
    path,
    s.baseUrl.endsWith("/") ? s.baseUrl : `${s.baseUrl}/`,
  );
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, v);
  }
  let lastStatus: number | null = null;
  let lastDetail = "";
  let tries500 = 0;
  for (let attempt = 0; attempt <= s.maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          "user-agent": s.userAgent,
          accept: "application/geo+json",
        },
        signal: AbortSignal.timeout(s.timeoutMs),
      });
    } catch (e) {
      lastStatus = null;
      lastDetail = e instanceof Error ? e.message : String(e);
      if (attempt < s.maxRetries) await sleep(backoffMs(attempt, null));
      continue;
    }
    if (res.ok) return await res.json();
    lastStatus = res.status;
    const body = await res.text();
    lastDetail = problemDetail(body) ?? body.slice(0, 200);
    if (!RETRYABLE.has(res.status)) break;
    if (
      res.status === 500 && ++tries500 > (opts.max500Retries ?? s.maxRetries)
    ) break;
    if (attempt < s.maxRetries) {
      await sleep(backoffMs(attempt, res.headers.get("retry-after")));
    }
  }
  throw new NwsRequestError(
    `GET ${url.pathname}${url.search} -> ${
      lastStatus ?? "network error"
    }: ${lastDetail}`,
    lastStatus,
  );
}

/**
 * The `detail` or `title` of an RFC 7807 problem body, plus any
 * `parameterErrors` (where a 400's real cause is), if it is one.
 */
export function problemDetail(body: string): string | null {
  try {
    const p = JSON.parse(body) as {
      detail?: unknown;
      title?: unknown;
      parameterErrors?: Array<{ parameter?: unknown; message?: unknown }>;
    };
    const d = typeof p.detail === "string" ? p.detail : p.title;
    const params = (p.parameterErrors ?? [])
      .map((e) => `${String(e.parameter ?? "?")}: ${String(e.message ?? "")}`)
      .join("; ");
    if (typeof d !== "string") return params || null;
    return params ? `${d} (${params})` : d;
  } catch {
    return null;
  }
}

/**
 * Whether a failed lookup is worth retrying on a later run: network errors,
 * timeouts, 429 and gateway errors are; 400, 404 and 500 (the API's answer
 * for a point it has no grid for) are not.
 */
export function isTransient(status: number | null): boolean {
  return status === null || status === 429 || status === 502 ||
    status === 503 || status === 504;
}

/** Run `fn` over `items` with at most `limit` calls in flight, keeping order. */
export async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker),
  );
  return out;
}

/** A polygon area an alert covers, as GeoJSON. */
export interface AlertGeometry {
  type: "Polygon" | "MultiPolygon";
  coordinates: unknown[];
}

/** One alert, flattened from the API's GeoJSON feature. */
export interface Alert {
  id: string;
  event: string;
  severity: string;
  urgency: string;
  certainty: string;
  status: string;
  messageType: string;
  category: string;
  headline: string | null;
  nwsHeadline: string | null;
  areaDesc: string;
  ugc: string[];
  same: string[];
  sent: string | null;
  effective: string | null;
  onset: string | null;
  expires: string | null;
  ends: string | null;
  senderName: string | null;
  response: string | null;
  vtec: string[];
  geometry: AlertGeometry | null;
  description?: string | null;
  instruction?: string | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function strList(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

/** Keep Polygon and MultiPolygon geometry; anything else becomes null. */
export function polygonOrNull(g: unknown): AlertGeometry | null {
  const t = (g as { type?: unknown })?.type;
  const c = (g as { coordinates?: unknown })?.coordinates;
  if ((t === "Polygon" || t === "MultiPolygon") && Array.isArray(c)) {
    return { type: t, coordinates: c };
  }
  return null;
}

/** Flatten an alerts FeatureCollection into {@link Alert} records. */
export function parseAlerts(
  body: unknown,
  opts: { includeText: boolean; includeGeometry: boolean },
): Alert[] {
  const features = (body as { features?: unknown })?.features;
  if (!Array.isArray(features)) {
    throw new Error("Alerts response has no features array");
  }
  return features.map((f) => {
    const p = ((f as { properties?: unknown }).properties ?? {}) as Record<
      string,
      unknown
    >;
    const geocode = (p.geocode ?? {}) as Record<string, unknown>;
    const params = (p.parameters ?? {}) as Record<string, unknown>;
    const a: Alert = {
      id: str(p.id) ?? str((f as { id?: unknown }).id) ?? "",
      event: str(p.event) ?? "Unknown",
      severity: str(p.severity) ?? "Unknown",
      urgency: str(p.urgency) ?? "Unknown",
      certainty: str(p.certainty) ?? "Unknown",
      status: str(p.status) ?? "Unknown",
      messageType: str(p.messageType) ?? "Unknown",
      category: str(p.category) ?? "Unknown",
      headline: str(p.headline),
      nwsHeadline: strList(params.NWSheadline)[0] ?? null,
      areaDesc: str(p.areaDesc) ?? "",
      ugc: strList(geocode.UGC),
      same: strList(geocode.SAME),
      sent: str(p.sent),
      effective: str(p.effective),
      onset: str(p.onset),
      expires: str(p.expires),
      ends: str(p.ends),
      senderName: str(p.senderName),
      response: str(p.response),
      vtec: strList(params.VTEC),
      geometry: opts.includeGeometry
        ? polygonOrNull((f as { geometry?: unknown }).geometry)
        : null,
    };
    if (opts.includeText) {
      a.description = str(p.description);
      a.instruction = str(p.instruction);
    }
    return a;
  });
}

/** Severity order used for counts and sorting, most severe first. */
export const SEVERITIES = [
  "Extreme",
  "Severe",
  "Moderate",
  "Minor",
  "Unknown",
] as const;

/** Count alerts by severity. */
export function countBySeverity(alerts: Alert[]): Record<string, number> {
  const c: Record<string, number> = Object.fromEntries(
    SEVERITIES.map((s) => [s, 0]),
  );
  for (const a of alerts) c[a.severity] = (c[a.severity] ?? 0) + 1;
  return c;
}

/** Zone codes and context the API returns for one coordinate. */
export interface PointZones {
  countyZone: string | null;
  forecastZone: string | null;
  fireWeatherZone: string | null;
  state: string | null;
  timeZone: string | null;
  office: string | null;
}

/** The trailing code of a zone URL, e.g. `.../zones/county/GAC299` -> `GAC299`. */
export function zoneCode(url: unknown): string | null {
  const s = str(url);
  if (!s) return null;
  const m = s.match(/\/([A-Z]{2}[CZ]\d{3})$/);
  return m ? m[1] : null;
}

/** Parse a `/points/{lat},{lon}` answer. */
export function parsePoint(body: unknown): PointZones {
  const p = ((body as { properties?: unknown })?.properties ?? {}) as Record<
    string,
    unknown
  >;
  const rel = ((p.relativeLocation as { properties?: unknown })?.properties ??
    {}) as Record<string, unknown>;
  return {
    countyZone: zoneCode(p.county),
    forecastZone: zoneCode(p.forecastZone),
    fireWeatherZone: zoneCode(p.fireWeatherZone),
    state: str(rel.state),
    timeZone: str(p.timeZone),
    office: str(p.cwa) ?? str(p.gridId),
  };
}

/** The API redirects coordinates with more than four decimals; round first. */
export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
