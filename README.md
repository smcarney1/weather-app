# SnowCast

A personal iPhone weather app that shows:

- **Forecast**: NOAA / National Weather Service conditions, 24-hour strip, 7-day forecast and active alerts for your GPS location. Snow amounts that NWS hides in the long forecast text are pulled out and shown as ❄︎ tags.
- **Snowpack**: your favorite SNOTEL stations, each with air temperature, snow depth, depth change over 24 h / 72 h / 7 days, snow water equivalent (SWE) and a 7-day depth chart.
- **Map**: every active SNOTEL station on an Esri topo or imagery basemap. Tap a station to star it or see its conditions.
- **Station detail**: 7-day depth and temperature charts, plus the NOAA point forecast *at the station's own coordinates*. For high terrain that's often very different from the town forecast.

It's a **Progressive Web App (PWA)**: a website that installs onto your home screen and opens full-screen like a native app. No Mac, no App Store and no developer account needed.

---

## 1. Put it online (about 10 minutes, free)

An iPhone can only install a PWA from an `https://` address. GitHub Pages hosts it for free.

1. Create a free account at <https://github.com>.
2. Click **+ → New repository**. Name it `snowcast`, set it to **Public**, and click **Create repository**.
3. On the new repo page, click **uploading an existing file**. Drag in **everything inside** the `snowcast` folder (`index.html`, `app.js`, `styles.css`, `sw.js`, `manifest.webmanifest`, and the `icons`, `vendor` and `proxy` folders). Click **Commit changes**.
   - `index.html` must be at the top level of the repo, not inside a `snowcast/` subfolder.
4. Go to **Settings → Pages**. Under *Build and deployment*, choose **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**.
5. About a minute later the app is live at `https://<your-username>.github.io/snowcast/`.

## 2. Install it on your iPhone

1. Open that URL in **Safari**. It has to be Safari: other iPhone browsers can't install web apps.
2. Tap **Share** (the square with the up arrow), then **Add to Home Screen**, then **Add**.
3. Open SnowCast from the home screen. When it asks, allow location for the forecast.
   - If you tap "Don't Allow" by mistake, go to iPhone **Settings → Privacy & Security → Location Services → Safari Websites**. You can also type fixed coordinates in the app's **Settings** tab.
4. Go to **Map**, tap the stations you care about, and tap **★ Add**. They'll show up on the **Snow** tab.

To preview without live data, open `https://<your-username>.github.io/snowcast/?demo`.

## 3. If the Snow tab says "connection was blocked"

Browsers only let a web page read data from another site if that site allows it. This rule is called **CORS**. NOAA allows it. I couldn't confirm ahead of time whether the USDA SNOTEL server does. If it doesn't, you'll see that message. The fix is a free relay (a "proxy") that fetches the data for the app:

1. Create a free account at <https://dash.cloudflare.com>.
2. Go to **Workers & Pages → Create → Create Worker**. Name it `snowcast-proxy` and click **Deploy**.
3. Click **Edit code**, replace everything with the contents of `proxy/worker.js`, and click **Deploy**.
4. Copy the worker's URL (something like `https://snowcast-proxy.yourname.workers.dev`).
5. In SnowCast, open **Settings → SNOTEL proxy**, paste the URL, tap **Save**, then go to the Snow tab and tap ⟳.

The app always tries the direct connection first. It only switches to the proxy if the direct connection fails.

---

## How it works (a guide for reading the code)

| File | What it is | Python analogy |
|---|---|---|
| `index.html` | Page skeleton: top bar, four tab sections, bottom tab bar | A Jinja template with empty `<div>`s |
| `styles.css` | Every color, size and layout rule | — |
| `app.js` | All of the logic | Your `main.py` |
| `sw.js` | Service worker: caches the app's files so it opens offline | A tiny local cache server |
| `manifest.webmanifest` | App name, icon and colors for "Add to Home Screen" | `setup.py` metadata |
| `proxy/worker.js` | Optional CORS relay that runs on Cloudflare | A 30-line Flask route |

### Data flow

```
GPS ──► api.weather.gov/points/{lat},{lon}  ──► forecast URL + hourly URL
                                                  │
                                                  ├─► /forecast   (twelve-hour periods, 7 days)
                                                  ├─► /forecast/hourly
                                                  └─► /alerts/active?point=lat,lon

Favorites ──► AWDB /data?stationTriplets=...&elements=TOBS,SNWD,WTEQ&duration=HOURLY
                └─► summarize(): depth now, Δ24h/Δ72h/Δ7d, SWE, temp range, chart series
```

### Key ideas worth learning in `app.js`

- **`async` / `await`**: works like Python's asyncio. `Promise.allSettled([...])` is roughly `asyncio.gather(..., return_exceptions=True)`, so three NOAA requests run at once.
- **`cached(key, ttl, fn)`**: a persistent, time-limited `lru_cache`. Each kind of data has its own lifetime: NWS grid lookups 1 day, forecasts 15 min, SNOTEL readings 20 min, station list 7 days.
- **Last-good data**: after a successful load, the result is saved under `last:forecast` and `last:snow`. If you open the app at a trailhead with no signal, you still see the last data with its age.
- **Template strings**: the `` `...${value}...` `` syntax works like Python f-strings and builds the HTML for each card.
- **`esc()`**: escapes text before putting it in HTML, the same idea as Jinja's autoescape.

### The snow math, and its limits

SNOTEL measures **snow depth** with an ultrasonic sensor and **SWE** with a snow pillow. It does **not** measure snowfall directly. The app estimates new snow as the **change in depth**:

- Each "depth at time X" is the **median** of readings within ±2 hours. That filters out the roughly 1-inch hour-to-hour sensor jitter.
- Fresh snow **settles**, so a depth change slightly *under-counts* what actually fell. A big storm may read 10–20% low after a day or two.
- SWE change (shown as "SWE +0.4″ 24h") is the more trustworthy "did it snow?" signal. As a rough rule, 1 inch of SWE is about 10–15 inches of typical Colorado snow.
- AWDB timestamps are **Pacific Standard Time (UTC−8) all year**, for every station. `awdbTime()` converts them.

---

## Ideas for version 2

- **Avalanche danger** from the regional avalanche center for each favorite.
- **Season-to-date vs. median**: SNOTEL publishes the median SWE for each day of the year, so you could show "% of normal".
- **Hourly snow-level and wind at the station** from the NWS `forecastGridData` endpoint (it includes `snowfallAmount` per hour).
- **A native SwiftUI version** if you ever get a Mac. Widgets and Lock Screen complications need native code. Most of the logic here maps almost line-for-line.

### Updating the app

Edit files in your GitHub repo (the pencil icon works fine, even on a phone). Then bump `VERSION` in `sw.js` (for example `snowcast-v2`) so your phone picks up the new copy. Close and reopen the app; you may need to do this twice.

## Data sources

- NOAA National Weather Service API: <https://www.weather.gov/documentation/services-web-API>
- USDA NRCS Air & Water Database (SNOTEL) REST API: <https://wcc.sc.egov.usda.gov/awdbRestApi/swagger-ui/index.html>
- Basemaps: Esri World Topographic Map and World Imagery
