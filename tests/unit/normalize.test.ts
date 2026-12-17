import { describe, expect, it } from 'vitest';

import { isDomainName, normalizeGbpLink, normalizeUsPhone, normalizeWebsite } from '../../src/validators/normalize';

describe('normalizeWebsite', () => {
  it.each([
    ['yourcompany.com', 'https://yourcompany.com/'],
    ['  www.YourCompany.com/services?x=1#top ', 'https://www.yourcompany.com/services?x=1'],
    ['http://northside-hvac.co.uk', 'http://northside-hvac.co.uk/'],
    ['https://bücher-hvac.de', 'https://xn--bcher-hvac-9db.de/'],
  ])('%s -> %s', (input, expected) => expect(normalizeWebsite(input)).toBe(expected));

  it.each(['', 'yourcompany', 'your company.com', 'ftp://x.com', 'javascript:alert(1)', 'mailto:a@b.com', 'http://localhost:3000', 'http://127.0.0.1', 'http://[::1]/', 'https://user:pass@site.com', 'https://-bad-.com', `https://${'a'.repeat(2050)}.com`])(
    'rejects %j',
    (input) => expect(normalizeWebsite(input)).toBeNull(),
  );
});

describe('normalizeGbpLink (same hosts as the landing page regex)', () => {
  it.each([
    'https://maps.app.goo.gl/Xy12AbCd',
    'maps.app.goo.gl/Xy12AbCd',
    'https://www.google.com/maps/place/Northside+Heating/@39.9,-83.0,15z',
    'https://www.google.com/maps/place/Northside+HVAC%2C+LLC/',
    'https://google.com/maps?cid=123',
    'https://www.google.co.uk/maps/place/x',
    'https://maps.google.com/maps?cid=123',
    'https://goo.gl/maps/abc123',
    'https://g.page/northside-hvac',
    'https://share.google/AbCdEf',
    'https://www.google.com:443/maps/place/x',
  ])('accepts %s', (input) => expect(normalizeGbpLink(input)).not.toBeNull());

  it.each([
    'https://evil.example/?q=google.com/maps',
    'https://evil.example/google.com/maps',
    'https://google.com.evil.example/maps',
    'https://www.google.com/search?q=hvac',
    'https://maps.google.com/?cid=123',
    'https://maps.app.goo.gl/',
    'https://goo.gl/abc',
    'not a link',
    'ftp://maps.app.goo.gl/x',
    'https://www.google.com:8443/maps/place/x',
    'https://maps.app.goo.gl:8080/Xy12AbCd',
    'https://www.google.com./maps/place/x',
    'https://g.page./northside-hvac',
    'https://user:pass@www.google.com/maps/place/x',
    'https://www.google.com/maps/%2e%2e/search?q=hvac',
    'https://maps.app.goo.gl/%2e%2e',
    'https://www.google.com\\@evil.com/maps',
  ])('rejects %s', (input) => expect(normalizeGbpLink(input)).toBeNull());
});

describe('normalizeUsPhone', () => {
  it.each([
    ['(614) 555-0142', '+16145550142'],
    ['614.555.0142', '+16145550142'],
    ['+1 614 555 0142', '+16145550142'],
    ['16145550142', '+16145550142'],
  ])('%s -> %s', (input, expected) => expect(normalizeUsPhone(input)).toBe(expected));

  it.each(['', '555-0142', '614-555-014', '+44 20 7946 0958', '014-555-0142', '614-055-0142', '614-555-0142 ext 2', 'call me', '26145550142'])('rejects %j', (input) =>
    expect(normalizeUsPhone(input)).toBeNull(),
  );
});

it('isDomainName', () => {
  expect(isDomainName('a.co')).toBe(true);
  expect(isDomainName('1.2.3.4')).toBe(false);
  expect(isDomainName('com')).toBe(false);
});
