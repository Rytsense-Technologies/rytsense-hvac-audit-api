/** PDF images: logo discovery, format checks, the static map request and drawing with images. */
import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { buildGrowthReport } from '../../src/services/growth/build';
import { renderGrowthPdf } from '../../src/services/growth/pdf';
import { createPdfAssetFetcher, fetchLogo, fetchStaticMap, imageKind, logoCandidates, staticMapUrl } from '../../src/services/growth/pdf-assets';
import type { SafeFetchResult } from '../../src/services/safe-fetch.service';
import { BRANDING, inputs, readPdf } from '../helpers/growth-fixtures';

const AT = new Date('2026-12-20T10:05:00Z');
const KEY = 'AIzaTESTKEY-not-a-real-key-000000000000';

/** A valid 2x2 RGB PNG. */
function png(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.from([0, 39, 72, 201, 39, 72, 201, 0, 39, 72, 201, 39, 72, 201]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const res = (url: string, body: Buffer | string, statusCode = 200): SafeFetchResult => ({ url, statusCode, headers: {}, body: Buffer.isBuffer(body) ? body : Buffer.from(body) });

describe('growth PDF images', () => {
  it('recognises only PNG and JPEG', () => {
    expect(imageKind(png())).toBe('png');
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toBe('jpeg');
    expect(imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(imageKind(Buffer.from('GIF89a......'))).toBeNull();
    expect(imageKind(null)).toBeNull();
  });

  it('prefers touch icons and large PNG icons, skips SVG and ICO', () => {
    const html = `<html><head>
      <link rel="icon" href="/favicon.ico">
      <link rel="icon" type="image/svg+xml" href="/logo.svg">
      <link rel="icon" type="image/png" sizes="32x32" href="/small.png">
      <link rel="icon" type="image/png" sizes="192x192" href="/big.png">
      <link rel="apple-touch-icon" href="https://cdn.example/touch.png">
      <meta property="og:image" content="/share.jpg">
      <link rel="icon" href="javascript:alert(1)">
    </head></html>`;
    const list = logoCandidates(html, 'https://northside.example/');
    expect(list[0]).toBe('https://cdn.example/touch.png');
    expect(list[1]).toBe('https://northside.example/big.png');
    expect(list.join(' ')).not.toMatch(/\.svg|\.ico|small\.png|javascript:/);
    expect(list.length).toBeLessThanOrEqual(4);
  });

  it('fetches the first usable logo and ignores non-images', async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
      calls.push(url);
      if (url === 'https://northside.example/') return res(url, '<link rel="apple-touch-icon" href="/a.png"><link rel="icon" type="image/png" sizes="96x96" href="/b.png">');
      if (url.endsWith('/a.png')) return res(url, '<html>not an image</html>');
      if (url.endsWith('/b.png')) return res(url, png());
      throw new Error('unexpected');
    }) as never;
    expect(imageKind(await fetchLogo('https://northside.example/', fetcher))).toBe('png');
    expect(calls).toEqual(['https://northside.example/', 'https://northside.example/a.png', 'https://northside.example/b.png']);
    expect(await fetchLogo(null, fetcher)).toBeNull();
    expect(await fetchLogo('https://down.example/', (async () => { throw new Error('timeout'); }) as never)).toBeNull();
  });

  it('builds the map from addresses and needs at least two places', () => {
    const report = buildGrowthReport(inputs(), AT);
    const url = staticMapUrl(report, KEY)!;
    expect(url).toMatch(/^https:\/\/maps\.googleapis\.com\/maps\/api\/staticmap\?/);
    const params = new URL(url).searchParams;
    expect(params.getAll('markers')[0]).toMatch(/^color:0x2748C9\|label:Y\|/);
    expect(params.getAll('markers').some((m) => m.startsWith('color:0xE5484D|label:1|'))).toBe(true);
    const lonely = { ...report, business: { ...report.business, address: null }, competitors: { ...report.competitors, competitors: [] } };
    expect(staticMapUrl(lonely, KEY)).toBeNull();
  });

  it('leaves the map out when no key is set or Google refuses', async () => {
    const report = buildGrowthReport(inputs(), AT);
    let called = 0;
    const refuse = (async () => {
      called += 1;
      return new Response('This API is not activated', { status: 403 });
    }) as typeof fetch;
    expect(await fetchStaticMap(report, undefined, refuse)).toBeNull();
    expect(called).toBe(0);
    expect(await fetchStaticMap(report, KEY, refuse)).toBeNull();
    expect(await fetchStaticMap(report, KEY, (async () => new Response(png(), { status: 200 })) as typeof fetch)).not.toBeNull();
  });

  it('draws logos and the map, and never prints the API key', async () => {
    const report = buildGrowthReport(inputs(), AT);
    const assets = await createPdfAssetFetcher({
      staticMapsApiKey: KEY,
      fetcher: (async (url: string) => (url.endsWith('.png') ? res(url, png()) : res(url, '<link rel="apple-touch-icon" href="/logo.png">'))) as never,
      fetchImpl: (async () => new Response(png(), { status: 200 })) as typeof fetch,
    })(report);
    expect(imageKind(assets.selfLogo)).toBe('png');
    expect(assets.competitorLogos.filter(Boolean).length).toBeGreaterThan(0);
    expect(imageKind(assets.map)).toBe('png');
    const buf = await renderGrowthPdf(report, BRANDING, assets);
    const pdf = readPdf(buf);
    const images = (b: Buffer) => (b.toString('latin1').match(/\/Subtype \/Image/g) ?? []).length;
    const withoutMap = await renderGrowthPdf(report, BRANDING, { ...assets, map: null });
    expect(images(buf)).toBeGreaterThan(images(withoutMap));
    expect(pdf.text).toContain('Map: Y is you, numbers match the list.');
    expect(pdf.text).toContain('Top Competitors');
    expect(buf.toString('latin1')).not.toContain(KEY);
    expect(pdf.text).not.toMatch(/AIza|undefined|NaN|\bnull\b/);
  });

  it('falls back to letter tiles when an image is broken', async () => {
    const report = buildGrowthReport(inputs(), AT);
    const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('garbage')]);
    const pdf = readPdf(await renderGrowthPdf(report, BRANDING, { selfLogo: broken, competitorLogos: [broken, broken, broken], map: null }));
    expect(pdf.text).toContain('Top Competitors');
    expect(pdf.text).not.toContain('Map: Y is you');
  });
});
