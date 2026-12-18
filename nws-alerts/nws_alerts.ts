import { z } from "npm:zod@4.3.6";
import {
  type Alert,
  countBySeverity,
  getJson,
  isTransient,
  mapPool,
  NwsRequestError,
  parseAlerts,
  parsePoint,
  round4,
  SEVERITIES,
} from "./_client.ts";

/** Global arguments: where the API is and how to call it politely. */
const GlobalArgsSchema = z.object({
  userAgent: z.string().min(5).describe(
    "User-Agent sent on every request. The NWS asks for an app name and a contact, e.g. 'myapp (+https://example.com)' or 'myapp (you@example.com)'",
  ),
  baseUrl: z.string().url().default("https://api.weather.gov").describe(
    "API base URL",
  ),
  timeoutMs: z.number().int().positive().default(30_000).describe(
    "Per-request timeout",
  ),
  maxRetries: z.number().int().min(0).max(8).default(3).describe(
    "Retries on 429, 5xx and network errors, with exponential backoff",
  ),
  concurrency: z.number().int().min(1).max(16).default(4).describe(
    "Requests in flight at once when locate resolves many points",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const SeverityEnum = z.enum(SEVERITIES);

/** One alert as stored. */
const AlertSchema = z.object({
  id: z.string(),
  event: z.string().describe("e.g. Hurricane Warning, Ice Storm Warning"),
  severity: z.string().describe("Extreme, Severe, Moderate, Minor or Unknown"),
  urgency: z.string(),
  certainty: z.string(),
  status: z.string(),
  messageType: z.string().describe("Alert, Update or Cancel"),
  category: z.string(),
  headline: z.string().nullable(),
  nwsHeadline: z.string().nullable(),
  areaDesc: z.string(),
  ugc: z.array(z.string()).describe(
    "NWS zone and county codes covered, e.g. GAZ250, GAC299",
  ),
  same: z.array(z.string()).describe(
    "SAME codes: 0 plus the five-digit county FIPS",
  ),
  sent: z.string().nullable(),
  effective: z.string().nullable(),
  onset: z.string().nullable(),
  expires: z.string().nullable(),
  ends: z.string().nullable(),
  senderName: z.string().nullable(),
  response: z.string().nullable(),
  vtec: z.array(z.string()),
  geometry: z.object({
    type: z.enum(["Polygon", "MultiPolygon"]),
    coordinates: z.array(z.any()),
  }).nullable().describe(
    "The drawn polygon for storm-based warnings; null for zone-based alerts, which are located by ugc",
  ),
  description: z.string().nullable().optional(),
  instruction: z.string().nullable().optional(),
});

const AlertsSnapshotSchema = z.object({
  fetchedAt: z.iso.datetime(),
  query: z.object({
    area: z.array(z.string()),
    zone: z.array(z.string()),
    event: z.array(z.string()),
    severity: z.array(z.string()),
  }),
  updated: z.string().nullable().describe("The feed's own updated time"),
  count: z.number(),
  bySeverity: z.record(z.string(), z.number()),
  alerts: z.array(AlertSchema),
});

const PointSchema = z.object({
  id: z.string(),
  latitude: z.number(),
  longitude: z.number(),
  resolved: z.boolean(),
  countyZone: z.string().nullable().describe("County code, e.g. GAC299"),
  forecastZone: z.string().nullable().describe(
    "Public forecast zone, e.g. GAZ250",
  ),
  fireWeatherZone: z.string().nullable(),
  state: z.string().nullable(),
  timeZone: z.string().nullable(),
  office: z.string().nullable().describe("Forecast office, e.g. JAX"),
  error: z.string().nullable().describe(
    "Why the point did not resolve (offshore and out-of-coverage points fail this way)",
  ),
  errorStatus: z.number().nullable().describe(
    "HTTP status of the failed lookup (null for a network error or timeout). Transient failures (null, 429, 502-504) are retried on the next run; 400, 404 and 500 are kept until retryUnresolved",
  ),
  resolvedAt: z.iso.datetime().nullable(),
});
type Point = z.infer<typeof PointSchema>;

const PointsSchema = z.object({
  updatedAt: z.iso.datetime(),
  count: z.number(),
  resolved: z.number(),
  unresolved: z.number(),
  points: z.array(PointSchema),
});

interface Ctx {
  globalArgs: GlobalArgs;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (instance: string) => Promise<Record<string, unknown> | null>;
}

function list(v: string[] | undefined): string[] {
  return (v ?? []).map((s) => s.trim()).filter(Boolean);
}

/**
 * `@dougschaefer/nws-alerts` model — reads active watches, warnings and
 * advisories from the National Weather Service API (api.weather.gov), and
 * resolves coordinates to the NWS zone codes those alerts are issued against.
 *
 * The API is free and needs no key, only a User-Agent that names the app and a
 * contact. `active` fetches every live alert for the states, marine areas or
 * zones you ask for, optionally filtered by event and severity, and stores
 * each with its zone codes and, for storm-based warnings, the drawn polygon.
 * Zone-based alerts carry no polygon, so placing a site under an alert needs
 * the site's county and forecast zone: `locate` looks those up for a list of
 * points and keeps the answers, so later runs only look up points that are new
 * or have moved. A point the API cannot place, such as one offshore (which the
 * API answers with HTTP 500, not 404), is stored as unresolved with the reason
 * instead of failing the run.
 */
export const model = {
  type: "@dougschaefer/nws-alerts",
  version: "2026.12.17.2",
  globalArguments: GlobalArgsSchema,
  resources: {
    alerts: {
      description: "Active NWS alerts for one query, as of one fetch",
      schema: AlertsSnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 200,
    },
    points: {
      description:
        "Points resolved to NWS county, forecast and fire-weather zones",
      schema: PointsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    active: {
      description:
        "Fetch active alerts (status Actual) for the given states or marine areas, or for specific zones, optionally filtered by event name and severity, and store them with their zone codes and storm polygons",
      arguments: z.object({
        area: z.array(z.string().regex(/^[A-Za-z]{2}$/)).optional().describe(
          "State or marine area codes, e.g. [GA, FL]. Leave both area and zone empty for the whole country",
        ),
        zone: z.array(z.string().regex(/^[A-Za-z]{2}[CZcz]\d{3}$/)).optional()
          .describe(
            "Zone or county codes, e.g. [GAZ250, GAC299]. Cannot be combined with area",
          ),
        event: z.array(z.string().regex(/^[A-Za-z0-9 ]+$/)).optional().describe(
          "Only these event names, e.g. [Hurricane Warning]",
        ),
        severity: z.array(SeverityEnum).optional().describe(
          "Only these severities",
        ),
        includeText: z.boolean().default(false).describe(
          "Also store each alert's full description and instructions",
        ),
        includeGeometry: z.boolean().default(true).describe(
          "Store storm-based warning polygons",
        ),
        name: z.string().default("active").describe(
          "Data instance name, so different queries can be kept side by side",
        ),
      }),
      execute: async (
        args: {
          area?: string[];
          zone?: string[];
          event?: string[];
          severity?: string[];
          includeText: boolean;
          includeGeometry: boolean;
          name: string;
        },
        context: Ctx,
      ) => {
        context.logger.info("NWS active alerts: querying {scope}", {
          scope: args.zone?.length
            ? `zones ${args.zone.join(",")}`
            : args.area?.length
            ? `areas ${args.area.join(",")}`
            : "the whole country",
        });
        const area = list(args.area).map((s) => s.toUpperCase());
        const zone = list(args.zone).map((s) => s.toUpperCase());
        const event = list(args.event);
        const severity = list(args.severity);
        if (area.length && zone.length) {
          throw new Error(
            "Pass area or zone, not both: the API rejects the combination",
          );
        }
        const body = await getJson(context.globalArgs, "alerts/active", {
          status: "actual",
          area: area.join(",") || undefined,
          zone: zone.join(",") || undefined,
          event: event.join(",") || undefined,
          severity: severity.join(",") || undefined,
        });
        const alerts = parseAlerts(body, {
          includeText: args.includeText,
          includeGeometry: args.includeGeometry,
        }).sort((a: Alert, b: Alert) =>
          SEVERITIES.indexOf(a.severity as typeof SEVERITIES[number]) -
            SEVERITIES.indexOf(b.severity as typeof SEVERITIES[number]) ||
          a.event.localeCompare(b.event) || a.id.localeCompare(b.id)
        );
        const bySeverity = countBySeverity(alerts);
        const handle = await context.writeResource("alerts", args.name, {
          fetchedAt: new Date().toISOString(),
          query: { area, zone, event, severity },
          updated: typeof (body as { updated?: unknown }).updated === "string"
            ? (body as { updated: string }).updated
            : null,
          count: alerts.length,
          bySeverity,
          alerts,
        });
        context.logger.info(
          "NWS active alerts: {count} ({Extreme} extreme, {Severe} severe, {Moderate} moderate, {Minor} minor), {polygons} with storm polygons",
          {
            count: alerts.length,
            ...bySeverity,
            polygons: alerts.filter((a) => a.geometry).length,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    locate: {
      description:
        "Resolve a list of points to their NWS county, forecast and fire-weather zones, time zone and forecast office. Reuses earlier answers for points that have not moved, so only new points cost a request; lookups that failed transiently are retried on the next run",
      arguments: z.object({
        points: z.array(z.object({
          id: z.string().describe("Your identifier for the point"),
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
        })).describe("Points to resolve; ids must be unique"),
        name: z.string().default("points").describe(
          "Data instance name. Keep it different from the names used for active",
        ),
        refresh: z.boolean().default(false).describe(
          "Look every point up again. A point that fails transiently keeps its earlier answer",
        ),
        retryUnresolved: z.boolean().default(false).describe(
          "Also look up again points the API refused (400, 404, 500); off by default, since offshore points fail every time",
        ),
      }),
      execute: async (
        args: {
          points: Array<{ id: string; latitude: number; longitude: number }>;
          name: string;
          refresh: boolean;
          retryUnresolved: boolean;
        },
        context: Ctx,
      ) => {
        const g = context.globalArgs;
        const seen = new Set<string>();
        for (const p of args.points) {
          if (seen.has(p.id)) throw new Error(`Duplicate point id ${p.id}`);
          seen.add(p.id);
        }
        const previous = context.readResource
          ? await context.readResource(args.name) as { points?: Point[] } | null
          : null;
        const prior = new Map((previous?.points ?? []).map((p) => [p.id, p]));
        context.logger.info(
          "NWS locate: {count} points, {known} known from earlier runs",
          { count: args.points.length, known: prior.size },
        );

        const reuse = (
          p: { id: string; latitude: number; longitude: number },
        ): Point | null => {
          const old = prior.get(p.id);
          if (!old || args.refresh) return null;
          if (
            old.latitude !== round4(p.latitude) ||
            old.longitude !== round4(p.longitude)
          ) return null;
          if (!old.resolved) {
            // Older records have no errorStatus: treat them as transient.
            if (isTransient(old.errorStatus ?? null)) return null;
            if (args.retryUnresolved) return null;
          }
          return old;
        };

        let looked = 0;
        // One entry per failed lookup; with `looked`, this tells an outage (every
        // lookup failed transiently) from a few points the API can't place.
        const failures: Array<
          { id: string; status: number | null; message: string }
        > = [];
        const points = await mapPool(args.points, g.concurrency, async (p) => {
          const kept = reuse(p);
          if (kept) return kept;
          looked++;
          const lat = round4(p.latitude);
          const lon = round4(p.longitude);
          try {
            const z = parsePoint(
              await getJson(g, `points/${lat},${lon}`, {}, {
                max500Retries: 1,
              }),
            );
            return {
              id: p.id,
              latitude: lat,
              longitude: lon,
              resolved: z.countyZone !== null || z.forecastZone !== null,
              ...z,
              error: null,
              errorStatus: null,
              resolvedAt: new Date().toISOString(),
            } satisfies Point;
          } catch (e) {
            if (!(e instanceof NwsRequestError)) throw e;
            failures.push({ id: p.id, status: e.status, message: e.message });
            // A point that resolved before at the same coordinates keeps that
            // answer on any failure: the API's 500 also means a server fault,
            // and a placed point doesn't become offshore.
            const old = prior.get(p.id);
            if (
              old?.resolved && old.latitude === lat && old.longitude === lon
            ) return old;
            return {
              id: p.id,
              latitude: lat,
              longitude: lon,
              resolved: false,
              countyZone: null,
              forecastZone: null,
              fireWeatherZone: null,
              state: null,
              timeZone: null,
              office: null,
              error: e.message,
              errorStatus: e.status,
              resolvedAt: null,
            } satisfies Point;
          }
        });

        // Refuse to write only when every lookup failed transiently: that
        // looks like an outage, and writing would just record the outage.
        if (
          looked > 0 && failures.length === looked &&
          failures.every((f) => isTransient(f.status))
        ) {
          throw new Error(
            `All ${looked} lookups failed transiently; the API may be down. First error: ${
              failures[0]?.message
            }`,
          );
        }
        const resolved = points.filter((p) => p.resolved).length;
        const handle = await context.writeResource("points", args.name, {
          updatedAt: new Date().toISOString(),
          count: points.length,
          resolved,
          unresolved: points.length - resolved,
          points,
        });
        context.logger.info(
          "NWS locate: {looked} looked up, {reused} reused, {unresolved} unresolved{detail}",
          {
            looked,
            reused: points.length - looked,
            unresolved: points.length - resolved,
            detail: failures.length
              ? `; failed: ${
                failures.slice(0, 20).map((f) =>
                  `${f.id} (${f.status ?? "network"})`
                ).join(", ")
              }${failures.length > 20 ? ", ..." : ""}`
              : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
