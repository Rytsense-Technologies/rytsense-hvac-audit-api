import { Router, type Request, type RequestHandler, type Response } from 'express';

import type { Lookup, PlacesLookupService, VisitorHints } from '../services/places-lookup.service';
import { AppError, NotFoundError, ServiceUnavailableError, ValidationError } from '../utils/errors';
import type { Logger } from '../utils/logger';
import { parseDetails, parseLink, parseSearch, parseSuggest } from '../validators/audit-run.validator';
import type { ParseResult } from '../validators/audit.validator';

/**
 * Where the visitor is, from the headers Cloudflare adds. Only used to list nearby matches first
 * and to format addresses; never stored or logged.
 */
export function visitorHints(req: Pick<Request, 'get'>): VisitorHints {
  const country = req.get('cf-ipcountry') ?? '';
  const lat = Number.parseFloat(req.get('cf-iplatitude') ?? '');
  const lng = Number.parseFloat(req.get('cf-iplongitude') ?? '');
  const language = (req.get('accept-language') ?? '').split(/[,;]/)[0]!.trim();
  return {
    // XX = unknown, T1 = Tor.
    country: /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null,
    location: Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null,
    language: /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(language) ? language : null,
  };
}

function valid<T>(r: ParseResult<T>): T {
  if (!r.ok) throw new ValidationError(r.errors);
  return r.value;
}

/** Business search and lookup for the audit page (POST, so what a visitor types stays out of URLs and logs). */
export function placesRoutes(places: PlacesLookupService, logger: Logger, limiter: RequestHandler, json: RequestHandler[]): Router {
  const log = logger.child({ component: 'places.routes' });
  const router = Router();

  function unwrap<T>(r: Lookup<T>, route: string, missing: string): T {
    if (r.status === 'ok') return r.value;
    if (r.status === 'not_found') throw new NotFoundError(missing);
    if (r.status === 'unavailable') log.warn('google lookup failed', { route, detail: r.detail });
    throw new ServiceUnavailableError('Business search is not available right now. You can type your details instead.');
  }
  const post = (path: string, message: string, run: (req: Request) => Promise<unknown>) =>
    router.post(path, limiter, ...json, async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!places.configured) throw new AppError(503, 'Business search is not available right now. You can type your details instead.', 'places_not_configured');
      res.json({ success: true, message, data: await run(req) });
    });

  const NO_BUSINESS = 'We could not find this business on Google.';
  post('/places/suggest', 'Matching businesses.', async (req) => {
    const b = valid(parseSuggest(req.body));
    return { items: unwrap(await places.suggest(b.q, b.session ?? null, visitorHints(req)), 'suggest', NO_BUSINESS) };
  });
  post('/places/search', 'Matching businesses.', async (req) => {
    const b = valid(parseSearch(req.body));
    return { items: unwrap(await places.search(b.q, visitorHints(req)), 'search', NO_BUSINESS) };
  });
  post('/places/link', 'Business found.', async (req) => {
    const b = valid(parseLink(req.body));
    return { place: unwrap(await places.link(b.url), 'link', NO_BUSINESS).place };
  });
  post('/places/details', 'Business found.', async (req) => {
    const b = valid(parseDetails(req.body));
    return { place: unwrap(await places.details(b.place_id, b.session ?? null), 'details', NO_BUSINESS).place };
  });
  post('/places/area', 'Place found.', async (req) => {
    const b = valid(parseSearch(req.body));
    return unwrap(await places.area(b.q, visitorHints(req)), 'area', 'We could not find this place on Google.');
  });
  return router;
}
