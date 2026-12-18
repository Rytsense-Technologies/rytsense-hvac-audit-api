import type { SafeFetchOptions, SafeFetchResult } from '../../src/services/safe-fetch.service';

/** A small, realistic HVAC homepage (static HTML). */
export const HVAC_HOME = `<!doctype html><html lang="en"><head>
<title>Northside Heating &amp; Air | AC Repair in Columbus, OH</title>
<meta name="description" content="24/7 AC repair, furnace repair and installation in Columbus. Licensed and insured. Free estimates and financing.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="https://northside.example/">
<link rel="icon" href="/favicon.ico">
<meta property="og:title" content="Northside Heating & Air"><meta property="og:image" content="https://northside.example/og.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"HVACBusiness","name":"Northside","makesOffer":{"@type":"Offer","itemOffered":{"@type":"Service","name":"AC repair"}}}</script>
<script src="https://connect.podium.com/widget.js"></script>
</head><body>
<header><nav><a href="tel:+16145550142">(614) 555-0142</a><a href="/book/">Book online</a></nav></header>
<main><h1>Heating and Air Conditioning Repair in Columbus</h1>
<h2>Our services</h2><p>We are licensed and insured. Read our 500 reviews. 100% satisfaction guarantee.
Service areas: Columbus, Dublin and Westerville. Free estimates on every install. Ask about financing.
Emergency service 24/7, nights and weekends.</p>
<img src="/a.jpg" alt="Technician"><img src="/b.jpg">
<a href="/services/">Services</a><a href="/contact/">Contact</a><a href="/missing-page/">Old page</a>
<form><input name="name"><input type="email" name="email"><input type="tel" name="phone"><textarea name="msg"></textarea><input type="hidden" name="src"><button>Send</button></form>
</main><footer><a href="tel:+16145550142">Call</a></footer></body></html>`;

export const HVAC_PAGE = (title: string) => `<!doctype html><html lang="en"><head><title>${title}</title>
<meta name="description" content="${title} description for Google.">
<meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
<header><a href="tel:+16145550142">Call</a><a href="/book/">Schedule service</a></header>
<main><h1>${title}</h1><p>${'Northside Heating and Air serves Columbus homeowners with honest HVAC work. '.repeat(5)}</p>
<a href="/">Home</a></main></body></html>`;

export type FakeRoute = { status?: number; body?: string; headers?: Record<string, string>; error?: string; finalUrl?: string };

/** Fetcher stub keyed by URL. Unknown URLs answer 404. Records every requested URL. */
export function fakeFetcher(routes: Record<string, FakeRoute>) {
  const calls: string[] = [];
  const fetcher = async (url: string, _o: SafeFetchOptions): Promise<SafeFetchResult> => {
    calls.push(url);
    const r = routes[url] ?? { status: 404, body: 'not found', headers: { 'content-type': 'text/html' } };
    if (r.error) throw new Error(r.error);
    return {
      url: r.finalUrl ?? url,
      statusCode: r.status ?? 200,
      headers: { 'content-type': 'text/html; charset=utf-8', ...(r.headers ?? {}) },
      body: Buffer.from(r.body ?? ''),
    };
  };
  return { fetcher, calls };
}

export const SITE = 'https://northside.example/';

export function healthySiteRoutes(): Record<string, FakeRoute> {
  return {
    [SITE]: { body: HVAC_HOME, headers: { 'cache-control': 'max-age=600', 'strict-transport-security': 'max-age=31536000' } },
    'https://northside.example/services/': { body: HVAC_PAGE('HVAC Services in Columbus') },
    'https://northside.example/contact/': { body: HVAC_PAGE('Contact Northside Heating') },
    'https://northside.example/book/': { body: HVAC_PAGE('Book HVAC Service') },
    'https://northside.example/missing-page/': { status: 404, body: 'gone' },
    'https://northside.example/robots.txt': { body: 'User-agent: *\nSitemap: https://northside.example/sitemap.xml', headers: { 'content-type': 'text/plain' } },
    'https://northside.example/sitemap.xml': { body: '<?xml version="1.0"?><urlset></urlset>', headers: { 'content-type': 'application/xml' } },
  };
}
