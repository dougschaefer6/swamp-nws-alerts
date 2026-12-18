# @dougschaefer/nws-alerts

A [swamp](https://github.com/swamp-club/swamp) model for the National Weather
Service API at
[api.weather.gov](https://www.weather.gov/documentation/services-web-api) that
reads the active watches, warnings and advisories for the areas you care about
and works out which NWS zones your own sites sit in, so you can answer the
question that actually matters during severe weather: which of my sites are
under which alerts right now.

I built it to flag at-risk restaurants on a disaster-status map, but nothing in
it is specific to that use, and any list of sites with coordinates works. The
API is free, read-only and needs no key, although the NWS asks every client to
send a User-Agent that names the app and gives a way to reach its operator, so
that is the one required setting. This model is not affiliated with the NWS or
NOAA.

## Installation

The extension installs from the swamp registry like any other package.

```bash
swamp extension pull @dougschaefer/nws-alerts
```

## Setup

Creating a model instance takes only the User-Agent, and the remaining global
arguments have defaults that suit most deployments.

```bash
swamp model create @dougschaefer/nws-alerts nws-alerts \
  --global-arg userAgent='myapp (+https://example.com)'
```

The full set of global arguments, with their defaults, is below.

| Global argument | Default                   | Purpose                                              |
| --------------- | ------------------------- | ---------------------------------------------------- |
| `userAgent`     | _(required)_              | App name and contact, as the NWS asks                |
| `baseUrl`       | `https://api.weather.gov` | API base URL                                         |
| `timeoutMs`     | `30000`                   | Per-request timeout                                  |
| `maxRetries`    | `3`                       | Retries on 429, 5xx and network errors, with backoff |
| `concurrency`   | `4`                       | Lookups in flight at once during `locate`            |

## Methods

The model has two methods: `active` reads the alerts, and `locate` places your
sites in the zones those alerts are written against.

### active

`active` fetches the live alerts (status Actual) for a list of states or marine
areas (`area`) or for specific zones (`zone`), and because the API won't take
both at once, leaving both empty means the whole country. You can narrow the
result by `event` name and `severity`. Each alert is stored with its event,
severity, urgency and certainty, its timing, the zone and county codes it covers
(`ugc`), its SAME county codes and VTEC strings, and, for storm-based warnings
such as tornado and severe thunderstorm warnings, the polygon the forecaster
drew. The full description and instruction text is left out unless you set
`includeText`, because on a busy day it makes the snapshot several times larger.

```bash
swamp model method run nws-alerts active \
  --input 'area=["GA","FL","AL"]' --input 'severity=["Extreme","Severe"]'
```

### locate

`locate` takes a list of points (`id`, `latitude`, `longitude`) and resolves
each one to its county code, public forecast zone, fire-weather zone, time zone
and forecast office (the county warning area that issues its alerts). The API
answers one point per request, so the model keeps every answer and a later run
with the same list only looks up points that are new or have moved.

Failures are handled according to whether they are likely to clear on their own.
A lookup that fails for a passing reason (a timeout, a 429, or a 502 to 504) is
tried again on the next run, and during `refresh` a point that resolved before
keeps its earlier answer if the new lookup fails for any reason, so an API
outage never erases good data. A point the API refuses outright (a 400, a 404,
or the 500 it returns for offshore points) is kept as unresolved with the reason
and status, and it isn't tried again unless you pass `retryUnresolved`. If every
lookup in a run fails for a passing reason, the run fails rather than record the
outage as the answer.

```bash
swamp model method run nws-alerts locate \
  --input 'points=[{"id":"hq","latitude":33.749,"longitude":-84.388}]'
```

## Placing a site under an alert

An alert covers a site when the site's point falls inside the alert's polygon,
or, for alerts without a polygon, when the site's `countyZone` or `forecastZone`
appears in the alert's `ugc` list. Use the polygon whenever there is one: a
storm-based warning lists whole counties in `ugc`, but only the drawn area is
actually under the warning, and matching on the county list would flag sites the
forecaster deliberately left out.

## API behavior to plan around

The NWS API has a few behaviors that are easy to get wrong, and the model
handles each of them for you. A point the API has no forecast grid for, such as
one offshore, comes back as an HTTP 500 rather than a 404, so `locate` retries
it once and then records it as unresolved instead of treating it as an outage.
Coordinates with more than four decimal places are answered with a redirect, so
`locate` rounds to four places before asking. Many alerts are zone-based and
carry no geometry at all, which means a matcher that relies on polygons alone
will silently miss them, and the zone fallback described above is what catches
those.

## License

Released under the MIT License.
