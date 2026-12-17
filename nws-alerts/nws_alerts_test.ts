import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261217.93";
import { model } from "./nws_alerts.ts";
import {
  backoffMs,
  countBySeverity,
  getJson,
  isTransient,
  mapPool,
  NwsRequestError,
  parseAlerts,
  parsePoint,
  polygonOrNull,
  problemDetail,
  round4,
  zoneCode,
} from "./_client.ts";

// Trimmed from a live api.weather.gov answer, 2026-12-17.
const zoneAlert = {
  id: "https://api.weather.gov/alerts/urn:oid:2.49.0.1.840.0.1f29.001.1",
  type: "Feature",
  geometry: null,
  properties: {
    id: "urn:oid:2.49.0.1.840.0.1f29.001.1",
    areaDesc: "Coastal Palm Beach County",
    geocode: { SAME: ["012099"], UGC: ["FLZ168"] },
    sent: "2026-12-17T17:18:00-05:00",
    effective: "2026-12-17T17:18:00-05:00",
    onset: "2026-12-17T17:18:00-05:00",
    expires: "2026-12-18T04:30:00-05:00",
    ends: "2026-12-18T19:00:00-05:00",
    status: "Actual",
    messageType: "Alert",
    category: "Met",
    severity: "Moderate",
    certainty: "Likely",
    urgency: "Expected",
    event: "Rip Current Statement",
    senderName: "NWS Miami FL",
    headline: "Rip Current Statement issued December 17",
    description: "Dangerous rip currents.",
    instruction: "Swim near a lifeguard.",
    response: "Avoid",
    parameters: {
      NWSheadline: ["HIGH RIP CURRENT RISK REMAINS IN EFFECT"],
      VTEC: ["/O.CON.KMFL.RP.S.0038.000000T0000Z-261219T0000Z/"],
    },
  },
};
const square = [[[-83, 31], [-82, 31], [-82, 32], [-83, 32], [-83, 31]]];
const stormAlert = {
  ...zoneAlert,
  geometry: { type: "Polygon", coordinates: square },
  properties: {
    ...zoneAlert.properties,
    id: "urn:b",
    event: "Tornado Warning",
    severity: "Extreme",
    geocode: { SAME: ["013299"], UGC: ["GAC299"] },
  },
};

Deno.test("parseAlerts flattens features and keeps polygons", () => {
  const [a, b] = parseAlerts({ features: [zoneAlert, stormAlert] }, {
    includeText: false,
    includeGeometry: true,
  });
  assertEquals(a.ugc, ["FLZ168"]);
  assertEquals(a.same, ["012099"]);
  assertEquals(a.nwsHeadline, "HIGH RIP CURRENT RISK REMAINS IN EFFECT");
  assertEquals(a.geometry, null);
  assertEquals("description" in a, false);
  assertEquals(b.geometry?.type, "Polygon");
});

Deno.test("parseAlerts includes text only when asked, and can drop geometry", () => {
  const [a] = parseAlerts({ features: [stormAlert] }, {
    includeText: true,
    includeGeometry: false,
  });
  assertEquals(a.description, "Dangerous rip currents.");
  assertEquals(a.instruction, "Swim near a lifeguard.");
  assertEquals(a.geometry, null);
});

Deno.test("parseAlerts rejects a body without features", () => {
  assertThrows(() =>
    parseAlerts({}, { includeText: false, includeGeometry: true })
  );
});

Deno.test("polygonOrNull keeps only polygon types", () => {
  assertEquals(polygonOrNull({ type: "Point", coordinates: [1, 2] }), null);
  assertEquals(polygonOrNull(null), null);
  assertEquals(
    polygonOrNull({ type: "MultiPolygon", coordinates: [square] })?.type,
    "MultiPolygon",
  );
});

Deno.test("countBySeverity covers every level", () => {
  const alerts = parseAlerts({ features: [zoneAlert, stormAlert] }, {
    includeText: false,
    includeGeometry: false,
  });
  assertEquals(countBySeverity(alerts), {
    Extreme: 1,
    Severe: 0,
    Moderate: 1,
    Minor: 0,
    Unknown: 0,
  });
});

Deno.test("parsePoint reads zone codes from URLs", () => {
  const z = parsePoint({
    properties: {
      county: "https://api.weather.gov/zones/county/GAC299",
      forecastZone: "https://api.weather.gov/zones/forecast/GAZ250",
      fireWeatherZone: "https://api.weather.gov/zones/fire/GAZ250",
      timeZone: "America/New_York",
      gridId: "JAX",
      relativeLocation: { properties: { state: "GA" } },
    },
  });
  assertEquals(z, {
    countyZone: "GAC299",
    forecastZone: "GAZ250",
    fireWeatherZone: "GAZ250",
    state: "GA",
    timeZone: "America/New_York",
    office: "JAX",
  });
  assertEquals(zoneCode("https://x/zones/county/bad"), null);
});

Deno.test("round4, backoff and problem details", () => {
  assertEquals(round4(31.208681), 31.2087);
  assertEquals(backoffMs(0, null), 1000);
  assertEquals(backoffMs(10, null), 15_000);
  assertEquals(backoffMs(0, "3"), 3000);
  assertEquals(
    problemDetail('{"title":"Unexpected Problem","detail":"oops"}'),
    "oops",
  );
  assertEquals(problemDetail("not json"), null);
});

Deno.test("mapPool keeps order under a concurrency limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapPool([5, 1, 3, 2, 4], 2, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight--;
    return n * 10;
  });
  assertEquals(out, [50, 10, 30, 20, 40]);
  assertEquals(peak, 2);
});

Deno.test("getJson retries a 500 and then reports it", async () => {
  let calls = 0;
  const server = Deno.serve({ port: 0, onListen() {} }, () => {
    calls++;
    return new Response('{"detail":"Unexpected"}', {
      status: 500,
      headers: { "retry-after": "0" },
    });
  });
  try {
    const err = await assertRejects(
      () =>
        getJson({
          baseUrl: `http://localhost:${server.addr.port}`,
          userAgent: "test (+https://example.com)",
          timeoutMs: 5000,
          maxRetries: 2,
        }, "points/0,0"),
      NwsRequestError,
    );
    assertEquals(err.status, 500);
    assertEquals(calls, 3);
  } finally {
    await server.shutdown();
  }
});

Deno.test("getJson does not retry a 400", async () => {
  let calls = 0;
  const server = Deno.serve({ port: 0, onListen() {} }, () => {
    calls++;
    return new Response('{"detail":"bad area"}', { status: 400 });
  });
  try {
    await assertRejects(() =>
      getJson(
        {
          baseUrl: `http://localhost:${server.addr.port}`,
          userAgent: "test (+https://example.com)",
          timeoutMs: 5000,
          maxRetries: 3,
        },
        "alerts/active",
        { area: "ZZ" },
      )
    );
    assertEquals(calls, 1);
  } finally {
    await server.shutdown();
  }
});

Deno.test("problemDetail includes parameterErrors", () => {
  assertEquals(
    problemDetail(
      '{"title":"Bad Request","detail":"Bad Request","parameterErrors":[{"parameter":"query.severity[0]","message":"Does not have a value in the enumeration"}]}',
    ),
    "Bad Request (query.severity[0]: Does not have a value in the enumeration)",
  );
});

Deno.test("isTransient separates outages from refusals", () => {
  for (const s of [null, 429, 502, 503, 504]) {
    assertEquals(isTransient(s), true);
  }
  for (const s of [400, 404, 500]) assertEquals(isTransient(s), false);
});

/** A fake api.weather.gov on a local port. */
async function withApi(
  handler: (url: URL) => Response,
  fn: (baseUrl: string, calls: URL[]) => Promise<void>,
) {
  const calls: URL[] = [];
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    const url = new URL(req.url);
    calls.push(url);
    return handler(url);
  });
  try {
    await fn(`http://localhost:${server.addr.port}`, calls);
  } finally {
    await server.shutdown();
  }
}

const globals = (baseUrl: string) => ({
  userAgent: "test (+https://example.com)",
  baseUrl,
  timeoutMs: 5000,
  maxRetries: 1,
  concurrency: 2,
});

const pointBody = (county: string) => ({
  properties: {
    county: `https://api.weather.gov/zones/county/${county}`,
    forecastZone: "https://api.weather.gov/zones/forecast/GAZ044",
    fireWeatherZone: "https://api.weather.gov/zones/fire/GAZ044",
    timeZone: "America/New_York",
    cwa: "FFC",
    gridId: "FFC",
    relativeLocation: { properties: { state: "GA" } },
  },
});

Deno.test("active writes a sorted snapshot with counts", async () => {
  await withApi(
    () =>
      Response.json({
        updated: "2026-12-17T20:00:00Z",
        features: [zoneAlert, stormAlert],
      }),
    async (base, calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
      });
      await model.methods.active.execute(
        {
          area: ["ga", "fl"],
          includeText: false,
          includeGeometry: true,
          name: "active",
        },
        context as never,
      );
      assertEquals(calls[0].searchParams.get("area"), "GA,FL");
      assertEquals(calls[0].searchParams.get("status"), "actual");
      const w = getWrittenResources()[0];
      assertEquals(w.name, "active");
      assertEquals(w.data.count, 2);
      assertEquals(
        (w.data.alerts as Array<{ severity: string }>)[0].severity,
        "Extreme",
      );
      assertEquals(w.data.updated, "2026-12-17T20:00:00Z");
    },
  );
});

Deno.test("active rejects area with zone before calling the API", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: globals("http://127.0.0.1:9"),
  });
  await assertRejects(
    () =>
      model.methods.active.execute(
        {
          area: ["GA"],
          zone: ["GAZ044"],
          includeText: false,
          includeGeometry: true,
          name: "active",
        },
        context as never,
      ),
    Error,
    "not both",
  );
  assertEquals(getWrittenResources(), []);
});

const old = (over: Record<string, unknown>) => ({
  id: "x",
  latitude: 33.749,
  longitude: -84.388,
  resolved: true,
  countyZone: "GAC121",
  forecastZone: "GAZ044",
  fireWeatherZone: "GAZ044",
  state: "GA",
  timeZone: "America/New_York",
  office: "FFC",
  error: null,
  errorStatus: null,
  resolvedAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

Deno.test("locate reuses known points and retries only transient failures", async () => {
  await withApi((url) => {
    if (url.pathname.includes("25,-70")) {
      return Response.json({ title: "Unexpected Problem" }, { status: 500 });
    }
    return Response.json(pointBody("GAC089"));
  }, async (base, calls) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: globals(base),
      storedResources: {
        points: {
          points: [
            old({ id: "same" }),
            old({ id: "moved", latitude: 30, longitude: -80 }),
            old({
              id: "flaky",
              resolved: false,
              countyZone: null,
              errorStatus: 503,
            }),
            old({
              id: "sea",
              latitude: 25,
              longitude: -70,
              resolved: false,
              countyZone: null,
              forecastZone: null,
              errorStatus: 500,
            }),
          ],
        },
      },
    });
    await model.methods.locate.execute(
      {
        points: [
          { id: "same", latitude: 33.749, longitude: -84.388 },
          { id: "moved", latitude: 33.7, longitude: -84.3 },
          { id: "flaky", latitude: 33.749, longitude: -84.388 },
          { id: "sea", latitude: 25, longitude: -70 },
          { id: "new", latitude: 34.0000049, longitude: -84.1 },
        ],
        name: "points",
        refresh: false,
        retryUnresolved: false,
      },
      context as never,
    );
    // same and sea are reused; moved, flaky and new are looked up.
    assertEquals(calls.length, 3);
    assertEquals(calls.some((u) => u.pathname === "/points/34,-84.1"), true);
    const w = getWrittenResources()[0].data as {
      points: Array<
        { id: string; countyZone: string | null; resolved: boolean }
      >;
      unresolved: number;
    };
    const by = Object.fromEntries(w.points.map((p) => [p.id, p]));
    assertEquals(by.same.countyZone, "GAC121");
    assertEquals(by.moved.countyZone, "GAC089");
    assertEquals(by.flaky.resolved, true);
    assertEquals(by.sea.resolved, false);
    assertEquals(w.unresolved, 1);
  });
});

Deno.test("locate stores an all-offshore list instead of failing", async () => {
  await withApi(
    () => Response.json({ title: "Unexpected Problem" }, { status: 500 }),
    async (base, calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
      });
      await model.methods.locate.execute(
        {
          points: [{ id: "sea", latitude: 25, longitude: -70 }],
          name: "points",
          refresh: false,
          retryUnresolved: false,
        },
        context as never,
      );
      // One retry for a 500 on a point, then it is recorded.
      assertEquals(calls.length, 2);
      const p = (getWrittenResources()[0].data as {
        points: Array<{ errorStatus: number }>;
      }).points[0];
      assertEquals(p.errorStatus, 500);
    },
  );
});

Deno.test("locate refuses to write when every lookup failed transiently", async () => {
  await withApi(
    () =>
      Response.json({ title: "busy" }, {
        status: 503,
        headers: { "retry-after": "0" },
      }),
    async (base) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
      });
      await assertRejects(
        () =>
          model.methods.locate.execute(
            {
              points: [{ id: "a", latitude: 33, longitude: -84 }],
              name: "points",
              refresh: false,
              retryUnresolved: false,
            },
            context as never,
          ),
        Error,
        "failed transiently",
      );
      assertEquals(getWrittenResources(), []);
    },
  );
});

Deno.test("a refresh that fails transiently keeps the earlier answer", async () => {
  await withApi(
    () =>
      Response.json({ title: "busy" }, {
        status: 503,
        headers: { "retry-after": "0" },
      }),
    async (base) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
        storedResources: {
          points: { points: [old({ id: "a" }), old({ id: "b" })] },
        },
      });
      // Both fail transiently, so this run refuses to write at all.
      await assertRejects(() =>
        model.methods.locate.execute(
          {
            points: [
              { id: "a", latitude: 33.749, longitude: -84.388 },
              { id: "b", latitude: 33.749, longitude: -84.388 },
            ],
            name: "points",
            refresh: true,
            retryUnresolved: false,
          },
          context as never,
        )
      );
      assertEquals(getWrittenResources(), []);
    },
  );
});

Deno.test("a refresh hitting 500s keeps points that resolved before", async () => {
  await withApi(
    (url) =>
      url.pathname.startsWith("/points/33.749")
        ? Response.json({ title: "Unexpected Problem" }, { status: 500 })
        : Response.json(pointBody("GAC089")),
    async (base) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: globals(base),
        storedResources: { points: { points: [old({ id: "a" })] } },
      });
      await model.methods.locate.execute(
        {
          points: [
            { id: "a", latitude: 33.749, longitude: -84.388 },
            { id: "b", latitude: 34.1, longitude: -84.2 },
          ],
          name: "points",
          refresh: true,
          retryUnresolved: false,
        },
        context as never,
      );
      const w = getWrittenResources()[0].data as {
        points: Array<{ id: string; resolved: boolean; countyZone: string }>;
      };
      assertEquals(w.points.map((p) => [p.id, p.resolved, p.countyZone]), [[
        "a",
        true,
        "GAC121",
      ], ["b", true, "GAC089"]]);
    },
  );
});
