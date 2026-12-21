/** Evidence behind the growth report: crawl facts, coverage checks, competitor relevance, branding. */
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/env';
import { isRelevantRival, siteDomain } from '../../src/services/places.service';
import { listedAreas, usPhoneDigits } from '../../src/services/website-audit/analyze';
import { crawlWebsite } from '../../src/services/website-audit/crawler';
import { buildWebsiteProfile, coverageChecks } from '../../src/services/website-audit/profile';
import { profile } from '../helpers/growth-fixtures';
import { fakeFetcher, healthySiteRoutes, HVAC_PAGE, SITE, type FakeRoute } from '../helpers/website-fixtures';

const crawl = async (routes: Record<string, FakeRoute>) =>
  buildWebsiteProfile(await crawlWebsite(SITE, { fetcher: fakeFetcher(routes).fetcher }), { collectedAt: new Date('2026-12-20T10:00:00Z') });
const xml = (body: string): FakeRoute => ({ body, headers: { 'content-type': 'application/xml' } });
const urlset = (...paths: string[]) => xml(`<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>https://northside.example${p}</loc></url>`).join('')}</urlset>`);

describe('website profile', () => {
  it('reads services, areas, phone, booking and trust from the pages', async () => {
    const p = await crawl({
      ...healthySiteRoutes(),
      'https://northside.example/sitemap.xml': urlset('/', '/ac-repair/', '/contact/', '/service-areas/dublin/'),
      'https://northside.example/ac-repair/': { body: HVAC_PAGE('AC Repair in Columbus') },
    });
    expect(p).toMatchObject({ readable: true, inventoryComplete: true, businessCategory: 'hvac', phones: ['6145550142'], requestForm: true, shortestForm: 4, https: true, mobileReady: true, trust: { licence: true, insurance: true, reviews: true, guarantee: true } });
    expect(p.serviceAreas).toEqual(['Columbus', 'Dublin', 'Westerville']);
    expect(p.areasWithPage).toEqual(['Dublin']);
    expect(p.services.find((s) => s.key === 'ac_repair')).toMatchObject({ status: 'dedicated_page', url: 'https://northside.example/ac-repair/' });
    expect(p.services.find((s) => s.key === 'commercial_hvac')!.status).toBe('not_found');
  });

  it('follows a sitemap index, and does not trust an incomplete one', async () => {
    const index = xml('<?xml version="1.0"?><sitemapindex><sitemap><loc>https://northside.example/page-sitemap.xml</loc></sitemap></sitemapindex>');
    const ok = await crawl({ ...healthySiteRoutes(), 'https://northside.example/sitemap.xml': index, 'https://northside.example/page-sitemap.xml': urlset('/', '/furnace-repair/', '/ac-installation/') });
    expect(ok.inventoryComplete).toBe(true);
    const missing = await crawl({ ...healthySiteRoutes(), 'https://northside.example/sitemap.xml': index });
    expect(missing.inventoryComplete).toBe(false);
  });

  it('a site that cannot be loaded is unreadable, with no invented facts', async () => {
    const p = await crawl({ [SITE]: { error: 'socket hang up' } });
    expect(p).toMatchObject({ readable: false, services: [], serviceAreas: [], requestForm: false });
    expect(p.failure).toBeTruthy();
    expect(coverageChecks(p)).toEqual({ F15: null, F16: null });
  });
});

describe('coverage checks', () => {
  it('measure the share of services and areas with a page', () => {
    const { F15, F16 } = coverageChecks(profile());
    expect(F15!.input).toBeCloseTo(0.4);
    expect(F15!.finding).toMatch(/^2 of 5 .*AC repair, HVAC installation and Emergency HVAC repair\.$/);
    expect(F16!.input).toBeCloseTo(0.25);
  });

  it('claim no missing page unless all pages were listed', () => {
    expect(coverageChecks(profile({ inventoryComplete: false }))).toEqual({ F15: null, F16: null });
  });
});

describe('text helpers', () => {
  it('reads visible service-area lists only', () => {
    expect(listedAreas('Service areas: Columbus, Dublin and Westerville. Free estimates.')).toEqual(['Columbus', 'Dublin', 'Westerville']);
    expect(listedAreas('Proudly serving St. Louis & Ladue since 1990')).toEqual(['St. Louis', 'Ladue']);
    expect(listedAreas('We are serving customers well, and quickly.')).toEqual([]);
  });

  it('normalises US phone numbers', () => {
    expect(['+1 (614) 555-0142', '614.555.0142 ext 9', '12345', null].map(usPhoneDigits)).toEqual(['6145550142', '6145550142', null, null]);
  });
});

describe('competitor relevance', () => {
  const audit = { category: 'HVAC contractor', location: { latitude: 39.96, longitude: -83.0 }, ownWebsite: 'https://www.northside.example/' };
  const place = { name: 'Buckeye Comfort', businessStatus: 'OPERATIONAL', websiteUri: 'https://buckeye.example/', primaryType: 'hvac_contractor', location: { latitude: 40.0, longitude: -83.0 } };

  it('keeps open, nearby HVAC businesses and drops the rest', () => {
    expect(isRelevantRival(place, audit)).toBe(true);
    expect(isRelevantRival({ ...place, name: 'Columbus Heating Co', primaryType: 'plumber' }, audit)).toBe(true);
    expect(isRelevantRival({ ...place, businessStatus: 'CLOSED_PERMANENTLY' }, audit)).toBe(false);
    expect(isRelevantRival({ ...place, primaryType: 'restaurant' }, audit)).toBe(false);
    expect(isRelevantRival({ ...place, location: { latitude: 41.5, longitude: -81.7 } }, audit)).toBe(false);
    expect(isRelevantRival({ ...place, websiteUri: 'https://northside.example/locations/' }, audit)).toBe(false);
  });

  it('shared hosts do not identify a business', () => {
    expect(siteDomain('https://www.facebook.com/northside')).toBeNull();
    expect(siteDomain('https://www.Northside.example/x')).toBe('northside.example');
    expect(siteDomain('not a url')).toBeNull();
  });
});

describe('branding configuration', () => {
  const env = { NODE_ENV: 'test', PORT: '4311', FRONTEND_ORIGINS: 'http://localhost:3000', DATABASE_URL: 'postgres://localhost/test', LOG_LEVEL: 'silent' };
  it('has safe defaults and no invented contact details', () => {
    expect(loadConfig(env).branding).toMatchObject({ contactEmail: null, contactPhone: null, bookingUrl: expect.stringMatching(/^https:\/\//) });
  });
  it('accepts valid values and rejects unsafe ones', () => {
    expect(loadConfig({ ...env, RYTSENSE_BOOKING_URL: 'https://cal.example/x', RYTSENSE_CONTACT_EMAIL: 'a@b.example' }).branding).toMatchObject({ bookingUrl: 'https://cal.example/x', contactEmail: 'a@b.example' });
    for (const bad of [{ RYTSENSE_BOOKING_URL: 'javascript:alert(1)' }, { RYTSENSE_BOOKING_URL: 'http://x.example' }, { RYTSENSE_CONTACT_EMAIL: 'nope' }, { RYTSENSE_CONTACT_PHONE: 'call me' }]) {
      expect(() => loadConfig({ ...env, ...bad })).toThrow();
    }
  });
});
