/** The generated PDF: sections, personalisation, links, page numbers, partial data and long values. */
import { describe, expect, it } from 'vitest';

import { toBranding } from '../../src/config/env';
import { buildGrowthReport } from '../../src/services/growth/build';
import { renderGrowthPdf } from '../../src/services/growth/pdf';
import { BRANDING, googleRows, inputs, NO_GOOGLE, profile, readPdf, rival, websiteRows } from '../helpers/growth-fixtures';

const AT = new Date('2026-12-20T10:05:00Z');
type Over = NonNullable<Parameters<typeof inputs>[0]>;
const make = async (over: Over = {}, branding: Parameters<typeof renderGrowthPdf>[1] = BRANDING) => readPdf(await renderGrowthPdf(buildGrowthReport(inputs(over), AT), branding));

function expectPages(pdf: { pages: string[] }) {
  expect(pdf.pages.length).toBeGreaterThan(3);
  pdf.pages.forEach((p, i) => {
    expect(p.length, `page ${i + 1} is nearly blank`).toBeGreaterThan(60);
    if (i > 0) expect(p).toMatch(new RegExp(`Page ${i + 1} of ${pdf.pages.length}\\b`));
  });
}

describe('growth report PDF', () => {
  it('has every section, personalised, with correct page numbers', async () => {
    const pdf = await make();
    expectPages(pdf);
    for (const s of ['Northside Heating & Cooling', 'Columbus', 'northside.example', 'Overall Growth Score', 'Capital City Heating & Cooling', 'What We Found', 'Why It Matters', 'What to Improve', 'Recommended Action Plan', 'Turn More HVAC Searches Into Booked Jobs', 'Your next customers are searching online for HVAC services.', 'Book Your Free Growth Consultation']) {
      expect(pdf.text.toLowerCase(), s).toContain(s.toLowerCase());
    }
    expect(pdf.text).toMatch(/18 of 45/);
  });

  it('links the booking page, website, email and phone', async () => {
    const { links } = await make();
    expect(links).toContain(BRANDING.bookingUrl);
    expect(links.some((l) => l.startsWith(BRANDING.websiteUrl))).toBe(true);
    expect(links).toContain(`mailto:${BRANDING.contactEmail}`);
    expect(links.some((l) => /^tel:\+?15550100199$/.test(l))).toBe(true);
    for (const l of links) expect(l).toMatch(/^(https:\/\/|mailto:|tel:)/);
  });

  it('leaves out contact details that are not configured', async () => {
    const { links, text } = await make({}, toBranding());
    expect(links.some((l) => /^(mailto|tel):/.test(l))).toBe(false);
    expect(text).not.toMatch(/undefined|\bnull\b/);
    expect(links).toContain(toBranding().bookingUrl);
  });

  const partial: [string, Over][] = [
    ['B no Google', { audit: NO_GOOGLE, rows: websiteRows(), rivals: [] }],
    ['C no competitors', { audit: { rivalsStatus: 'failed' }, rivals: [] }],
    ['D crawler failed', { profile: profile({ readable: false, failure: 'blocked', services: [], phones: [] }), rows: googleRows() }],
    ['E one competitor', { rivals: [rival()] }],
    ['nothing collected', { audit: NO_GOOGLE, profile: null, rows: [], rivals: [] }],
  ];
  it.each(partial)('%s still gives a complete PDF with the CTA', async (_name, over) => {
    const pdf = await make(over);
    expectPages(pdf);
    expect(pdf.text).toContain('Not Checked');
    expect(pdf.text).toContain('Book Your Free Growth Consultation');
    expect(pdf.text).not.toMatch(/undefined|NaN|\bnull\b|\[object/);
  });

  it('contains no check IDs, technical errors or provider internals', async () => {
    const { text } = await make({ profile: profile({ readable: false, failure: 'blocked' }), rows: googleRows() });
    expect(text).not.toMatch(/\b[FC]\d{2}\b|HTTP \d|ECONN|\bstack\b|API key|ChIJ|raw_value/i);
  });

  it('survives very long names and URLs and unsupported characters', async () => {
    const long = 'Anderson Brothers Residential and Commercial Heating Cooling Ventilation Refrigeration and Indoor Air Quality Specialists';
    const pdf = await make({
      audit: { businessName: long, website: `https://${'a'.repeat(60)}.example/${'path-'.repeat(60)}` },
      rivals: [rival({ name: long }), rival({ name: 'Überkühl 空調 🔥 HVAC' }), rival({ name: 'x'.repeat(120) })],
    });
    expectPages(pdf);
    expect(pdf.pages.length).toBeLessThan(16);
  });
});
