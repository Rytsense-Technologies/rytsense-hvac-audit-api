import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { silentLogger } from '../../src/utils/logger';

function createTestApp() {
  const stubPool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool;

  return createApp({
    config: {
      nodeEnv: 'test',
      frontendOrigins: ['http://localhost:3000', 'https://rytsensetech.com'],
      trustProxy: 0,
      rateLimit: { windowMinutes: 15, apiMax: 100, submitMax: 5 },
      duplicateWindowMinutes: 10,
    },
    pool: stubPool,
    logger: silentLogger,
    migrationFiles: [],
  });
}

describe('OpenAPI and Swagger UI routes', () => {
  it('serves the generated OpenAPI 3.0.3 JSON spec at GET /api-docs.json', async () => {
    const app = createTestApp();
    const res = await request(app).get('/api-docs.json');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.openapi).toBe('3.0.3');
    expect(res.body.info).toMatchObject({ title: 'Rytsense Free HVAC Audit API', version: '0.2.0' });

    const paths = Object.keys(res.body.paths ?? {});
    expect(paths).toEqual(
      expect.arrayContaining(['/healthz', '/readyz', '/api/v1/audits', '/api/v1/audits/{id}/status', '/api/v1/reports/current']),
    );

    const auditPost = res.body.paths['/api/v1/audits'].post;
    expect(auditPost.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ in: 'header', name: 'Idempotency-Key', required: false })]),
    );
    expect(res.body.components.schemas.AuditSubmissionRequest.required).toEqual(['website', 'name', 'email', 'phone', 'consent']);
    expect(res.body.components.securitySchemes.BearerToken).toMatchObject({ type: 'http', scheme: 'bearer' });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toMatch(/postgres:\/\/|postgresql:\/\/|GOOGLE_PLACES_API_KEY/i);
  });

  it('serves Swagger UI at GET /api-docs/ and redirects GET /api-docs', async () => {
    const app = createTestApp();

    const redirectRes = await request(app).get('/api-docs');
    expect([200, 301]).toContain(redirectRes.status);

    const uiRes = await request(app).get('/api-docs/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers['content-type']).toMatch(/text\/html/);
    expect(uiRes.text).toContain('Rytsense HVAC Audit API Docs');
    expect(uiRes.text).toContain('swagger-ui');

    const initJs = await request(app).get('/api-docs/swagger-ui-init.js');
    expect(initJs.status).toBe(200);
    expect(initJs.text).toContain('/api-docs.json');
  });

  it('keeps CORS protection active on documentation routes', async () => {
    const app = createTestApp();
    const res = await request(app).get('/api-docs.json').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });
});
