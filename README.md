# @dougschaefer/nws-alerts

A [swamp](https://github.com/swamp-club/swamp) model for the National Weather
Service API at
[api.weather.gov](https://www.weather.gov/documentation/services-web-api). It
reads the active watches, warnings and advisories for the areas you care about,
and it works out which NWS zones your own sites sit in, so you can tell which
sites are under which alerts.

I built it to flag at-risk restaurants on a disaster-status map, but nothing in
it is specific to that: any list of sites with coordinates works.

The API is free, read-only and needs no key. The NWS does ask every client to
send a User-Agent naming the app and a way to reach you, so that is the one
required setting. This model is not affiliated with the NWS or NOAA.

## Installation

```bash
swamp extension pull @dougschaefer/nws-alerts
```

## Setup

```bash
swamp model create @dougschaefer/nws-alerts nws-alerts \
  --global-arg userAgent='myapp (+https://example.com)'
```

| Global argument | Default                   | Purpose                                              |
| --------------- | ------------------------- | ---------------------------------------------------- |
| `userAgent`     | _(required)_              | App name and contact, as the NWS asks                |
| `baseUrl`       | `https://api.weather.gov` | API base URL                                         |
| `timeoutMs`     | `30000`                   | Per-request timeout                                  |
| `maxRetries`    | `3`                       | Retries on 429, 5xx and network errors, with backoff |
| `concurrency`   | `4`                       | Lookups in flight at once during `locate`            |

## Methods

`active` fetches the live alerts (status Actual) for a list of states or marine
areas (`area`), or for specific zones (`zone`); the API won't take both at once,
and leaving both empty means the whole country. You can narrow it by `event`
name and `severity`. Each alert is stored with its event, severity, urgency and
certainty, its timing, the zone and county codes it covers (`ugc`), its SAME
county codes, VTEC strings, and, for storm-based warnings such as tornado and
severe thunderstorm warnings, the polygon the forecaster drew. Full description
and instruction text is left out unless you set `includeText`, because it makes
a busy day's snapshot several times larger.

```bash
swamp model method run nws-alerts active \
  --input 'area=["GA","FL","AL"]' --input 'severity=["Extreme","Severe"]'
```

`locate` takes a list of points (`id`, `latitude`, `longitude`) and resolves
each to its county code, public forecast zone, fire-weather zone, time zone and
forecast office (the county warning area that issues its alerts). Answers are
kept, so a later run with the same list only looks up points that are new or
have moved, which matters because the API takes one request per point. A lookup
that fails for a passing reason (a timeout, 429, or a 502-504) is tried again on
the next run, and during `refresh` a point that resolved before keeps its
earlier answer if the new lookup fails for any reason. A point the API refuses
(400, 404, or the 500 it gives for offshore points) is kept as unresolved with
the reason and status, and isn't tried again unless you pass `retryUnresolved`.
If every lookup in a run fails for a passing reason, the run fails rather than
record the outage.

```bash
swamp model method run nws-alerts locate \
  --input 'points=[{"id":"hq","latitude":33.749,"longitude":-84.388}]'
```

## Placing a site under an alert

An alert covers a site when the site's point falls inside the alert's polygon,
or, for alerts without a polygon, when the site's `countyZone` or `forecastZone`
appears in the alert's `ugc` list. Prefer the polygon when there is one: a
storm-based warning lists whole counties in `ugc`, but only the drawn area is
actually warned.

## Things worth knowing

- The API answers a point it has no grid for, such as one offshore, with HTTP
  500 rather than 404. `locate` retries that once, then records it as
  unresolved.
- Coordinates with more than four decimal places get a redirect; `locate` rounds
  to four places first.
- Many alerts are zone-based and have no geometry at all, so matching on
  polygons alone silently misses them.

## License

MIT
