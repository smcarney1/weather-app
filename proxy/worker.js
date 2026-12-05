/* SnowCast CORS proxy — a Cloudflare Worker (free tier is plenty).

   WHY: Browsers block a web page from reading another site's data unless
   that site opts in with an "Access-Control-Allow-Origin" header (CORS).
   If the USDA SNOTEL server doesn't send that header, this tiny worker
   fetches the data server-to-server (where CORS doesn't apply) and hands
   it back to your app with the header added.

   SAFETY: It only forwards to the two government hosts below, so nobody
   can use your worker as a general-purpose open proxy.

   Usage from the app:  https://<your-worker>.workers.dev/?url=<encoded AWDB URL>
*/

const ALLOWED_HOSTS = ['wcc.sc.egov.usda.gov', 'api.weather.gov'];

export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const target = new URL(request.url).searchParams.get('url');
    let url;
    try { url = new URL(target); } catch { return new Response('Missing or bad ?url=', { status: 400, headers: cors }); }
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.includes(url.hostname)) {
      return new Response('Host not allowed', { status: 403, headers: cors });
    }

    const upstream = await fetch(url.toString(), {
      // Server-side we CAN set a User-Agent, which NOAA asks for.
      headers: { 'User-Agent': 'SnowCast personal app (proxy)', Accept: 'application/json' },
      cf: { cacheTtl: 600, cacheEverything: true }, // cache 10 min at Cloudflare's edge
    });

    const headers = new Headers(cors);
    headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
    headers.set('Cache-Control', 'public, max-age=600');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
