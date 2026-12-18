/**
 * The API contract must match the supplied landing page (tests/fixtures is a verbatim copy
 * of reference/rytsense-hvac-free-seo-audit.html): field names, consent wording and the
 * thank-you text.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { CONSENT_PRIVACY_URL, CONSENT_TEXT, LEAD_SOURCE, THANK_YOU } from '../../src/config/content';
import { parseAuditSubmission } from '../../src/validators/audit.validator';

const html = readFileSync(path.resolve(__dirname, '../fixtures/rytsense-hvac-free-seo-audit.html'), 'utf8');
const form = html.slice(html.indexOf('<form id="auditForm"'), html.indexOf('</form>'));
const text = (fragment: string) => fragment.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

describe('landing page contract', () => {
  it('accepts exactly the form field names on the page', () => {
    const names = [...form.matchAll(/\sname="([^"]+)"/g)].map((m) => m[1]).sort();
    expect(names).toEqual(['company', 'consent', 'email', 'gbp_link', 'name', 'no_gbp', 'phone', 'source', 'website']);
    // A body built from those names (as the page would send it) validates.
    const body = { source: 'free audit', gbp_link: 'https://maps.app.goo.gl/abc123', no_gbp: false, website: 'yourcompany.com', name: 'A Owner', email: 'a@b.example', phone: '6145550142', company: '', consent: 'on' };
    expect(Object.keys(body).sort()).toEqual(names);
    expect(parseAuditSubmission(body).ok).toBe(true);
  });

  it('the reference page consent wording is the previous version', () => {
    const label = /<label class="consent"><input type="checkbox" id="consent" name="consent">([\s\S]*?)<\/label>/.exec(form);
    expect(label).not.toBeNull();
    expect(text(label![1]!)).toBe('I agree Rytsense may email and call me about my audit. See our privacy policy.');
    expect(label![1]).toContain(`href="${CONSENT_PRIVACY_URL}"`);
  });

  it('stores the consent wording exactly as shown next to the live page checkbox', () => {
    // rytsense-site-nextjs app/(site)/hvac/free-seo-audit/bodyHtml.js (Dec 2026), label for="audit-consent".
    expect(CONSENT_TEXT).toBe('I agree that Rytsense may contact me by email and phone about my free HVAC audit request.');
  });

  it('uses the page\'s hidden source value and thank-you text', () => {
    expect(form).toContain(`name="source" value="${LEAD_SOURCE}"`);
    expect(form).toContain(`<h2>${THANK_YOU.heading}</h2>`);
    expect(form).toContain(THANK_YOU.message);
  });

  it('the thank-you text promises no delivery time', () => {
    expect(`${THANK_YOU.heading} ${THANK_YOU.message}`).not.toMatch(/\d+\s*(minute|hour|day|business day)|today|tomorrow|within/i);
  });
});
