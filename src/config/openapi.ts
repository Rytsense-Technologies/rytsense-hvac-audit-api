/**
 * OpenAPI 3.0.3 specification for the Rytsense Free HVAC Audit API.
 *
 * Built with swagger-jsdoc from the actual routes, validation schemas, and
 * response contracts in this repository. Never exposes secrets or internal config.
 */
import swaggerJsdoc from 'swagger-jsdoc';

import { AFTER_HOURS, REPLY_SPEED } from '../validators/audit-run.validator';
import { CONSENT_VERSION, LEAD_SOURCE, RUN_CONSENT_VERSION, SUBMITTED_MESSAGE, THANK_YOU } from './content';

type Json = Record<string, unknown>;
const str = (maxLength: number, extra: Json = {}): Json => ({ type: 'string', maxLength, ...extra });
const fail = (description: string): Json => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } });
const body = (properties: Json, required: string[]): Json => ({ required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required, properties } } } });
const ok = (description: string): Json => ({ description, content: { 'application/json': { schema: { type: 'object', properties: { success: { type: 'boolean' }, message: { type: 'string' }, data: { type: 'object' } } } } } });

const placesPath = (summary: string, properties: Json, required: string[]): Json => ({
  post: { tags: ['Audit page'], summary, requestBody: body(properties, required), responses: { 200: ok('Found. See docs/API.md for the fields.'), 400: fail('Validation failed'), 404: fail('Not found on Google'), 429: fail('Too many searches'), 503: fail('Business search is not available') } },
});

/** Business search and audit runs of the /hvac/free-hvac-audit/ page. */
const AUDIT_PAGE_PATHS: Json = {
  '/api/v1/places/suggest': placesPath('Suggest businesses while typing', { q: str(200), session: str(64) }, ['q']),
  '/api/v1/places/search': placesPath('Search businesses', { q: str(200) }, ['q']),
  '/api/v1/places/link': placesPath('Find the business behind a Google Maps link', { url: str(2048) }, ['url']),
  '/api/v1/places/details': placesPath('Read a Google listing', { place_id: str(300), session: str(64) }, ['place_id']),
  '/api/v1/places/area': placesPath('Find an address or town for the map center', { q: str(200) }, ['q']),
  '/api/v1/audit-runs': {
    post: {
      tags: ['Audit page'],
      summary: 'Start an audit before any contact details are given',
      parameters: [{ in: 'header', name: 'Idempotency-Key', required: false, schema: { type: 'string' } }],
      requestBody: body(
        {
          place_id: str(300), gbp_link: str(2048), business_name: str(200), city: str(120), website: str(2048),
          keywords: { type: 'array', minItems: 1, maxItems: 3, items: str(60) },
          center: { type: 'object', additionalProperties: false, required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
          area_miles: { type: 'number', minimum: 1, maximum: 20, multipleOf: 0.5 },
        },
        ['keywords', 'area_miles'],
      ),
      responses: { 201: ok('Started; `data.runToken` reads its progress'), 400: fail('Validation failed'), 404: fail('Business not found'), 409: fail('Idempotency-Key used for another body'), 422: fail('Permanently closed'), 429: fail('Too many audits'), 503: fail('Google could not be read') },
    },
  },
  '/api/v1/audit-runs/current': {
    get: { tags: ['Audit page'], summary: 'Progress of a run (no scores)', security: [{ BearerToken: [] }], responses: { 200: ok('Step states and counts'), 401: fail('Missing run token'), 404: fail('Unknown run token'), 410: fail('Expired') } },
  },
  '/api/v1/audit-runs/unlock': {
    post: {
      tags: ['Audit page'],
      summary: 'Save the contact details and get the report token',
      security: [{ BearerToken: [] }],
      requestBody: body(
        {
          name: str(200), email: str(254), phone: str(40), company: str(200),
          consent: { type: 'boolean', enum: [true] }, consent_version: { type: 'string', enum: [RUN_CONSENT_VERSION] }, consent_at: { type: 'string', format: 'date-time' },
          after_hours: { type: 'string', enum: [...AFTER_HOURS] }, reply_speed: { type: 'string', enum: [...REPLY_SPEED] },
        },
        ['name', 'email', 'phone', 'consent', 'consent_version', 'consent_at'],
      ),
      responses: { 200: ok('`data.reportToken` opens the report'), 400: fail('Validation failed'), 401: fail('Missing run token'), 404: fail('Unknown run token'), 409: fail('Still running, or failed'), 410: fail('Expired') },
    },
  },
};

export function buildOpenApiSpec(): Record<string, unknown> {
  const options: swaggerJsdoc.Options = {
    definition: {
      openapi: '3.0.3',
      info: {
        title: 'Rytsense Free HVAC Audit API',
        version: '0.2.0',
        description: [
          'Backend API for the Rytsense Free HVAC Audit.',
          '',
          '### Response Envelope & Tracing',
          'All responses are JSON. Success responses use `{ success: true, message, data }`.',
          'Error responses use `{ success: false, message, errors?, requestId }`.',
          'Every response includes an `X-Request-Id` header for tracing.',
          '',
          '### CORS',
          'Browser requests are checked against the `FRONTEND_ORIGINS` allowlist. Unlisted browser origins receive `403`.',
          'Non-browser requests without an `Origin` header (such as `curl` or health probes) pass through.',
          '',
          '### Authentication',
          '- `GET /healthz`, `GET /readyz`, and `POST /api/v1/audits` are public.',
          '- `GET /api/v1/audits/{id}/status` and `GET /api/v1/reports/current` require `Authorization: Bearer <token>` using the token returned on audit creation.',
          '',
          '### Rate Limiting',
          'Endpoints under `/api/v1` enforce IP-based rate limits (`RateLimit` and `RateLimit-Policy` headers).',
        ].join('\n'),
      },
      servers: [
        {
          url: '/',
          description: 'Current server (supports Try it out)',
        },
      ],
      tags: [
        { name: 'Health', description: 'Liveness and readiness probes' },
        { name: 'Audits', description: 'Audit submission and public status polling' },
        { name: 'Reports', description: 'Provisional instant report polling' },
        { name: 'Audit page', description: 'Business search and audit runs of /hvac/free-hvac-audit/' },
      ],
      components: {
        securitySchemes: {
          BearerToken: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: '43-character base64url token',
            description: 'Opaque 256-bit token returned by `POST /api/v1/audits` (`statusToken` or `reportToken`).',
          },
        },
        schemas: {
          FieldError: {
            type: 'object',
            required: ['field', 'message'],
            properties: {
              field: { type: 'string', example: 'website' },
              message: { type: 'string', example: 'Please enter a valid website address, like yourcompany.com.' },
            },
          },
          ErrorResponse: {
            type: 'object',
            required: ['success', 'message'],
            properties: {
              success: { type: 'boolean', enum: [false], example: false },
              message: { type: 'string', example: 'Validation failed.' },
              error: {
                type: 'object',
                required: ['code', 'message'],
                properties: {
                  code: { type: 'string', example: 'validation_error' },
                  message: { type: 'string', example: 'Validation failed.' },
                },
              },
              errors: {
                type: 'array',
                items: { $ref: '#/components/schemas/FieldError' },
              },
              requestId: { type: 'string', example: '5f8c2a6b-2c47-4a62-9f4e-8f56a0e98b11' },
            },
          },
          AuditSubmissionRequest: {
            type: 'object',
            additionalProperties: false,
            required: ['website', 'name', 'email', 'phone', 'consent'],
            properties: {
              gbp_link: {
                type: 'string',
                nullable: true,
                maxLength: 2048,
                description:
                  'Google Maps or Google Business Profile share link (`google.<tld>/maps...`, `maps.app.goo.gl/...`, `goo.gl/maps...`, `g.page/...`, `share.google/...`). Required unless `no_gbp` is true; must be empty when `no_gbp` is true.',
                example: 'https://maps.app.goo.gl/Xy12AbCd',
              },
              no_gbp: {
                oneOf: [{ type: 'boolean' }, { type: 'string' }, { type: 'number' }],
                default: false,
                description: 'Checkbox value (`true`, `false`, `"on"`, `"true"`, `"false"`, `"1"`, `"0"`, `1`, `0`).',
                example: false,
              },
              website: {
                type: 'string',
                maxLength: 2048,
                description: 'Public business domain with an alphabetic TLD (scheme optional; IP addresses, localhost, and credentials are rejected).',
                example: 'northsidehvac.com',
              },
              name: {
                type: 'string',
                minLength: 1,
                maxLength: 200,
                description: 'Contact full name (must contain at least one letter).',
                example: 'Jane Owner',
              },
              email: {
                type: 'string',
                format: 'email',
                maxLength: 254,
                example: 'jane@northsidehvac.com',
              },
              phone: {
                type: 'string',
                maxLength: 40,
                description: 'US/NANP phone number (10 digits, or 11 starting with 1; common formatting accepted).',
                example: '(614) 555-0142',
              },
              consent: {
                oneOf: [{ type: 'boolean' }, { type: 'string' }, { type: 'number' }],
                description: 'Must be truthy (`true`, `"true"`, `"on"`, `"1"`, `1`). Covers email and phone calls only.',
                example: true,
              },
              company: {
                type: 'string',
                nullable: true,
                maxLength: 200,
                description: 'Optional visitor-entered company name (stored as `submitted_company`).',
                example: 'Northside Heating & Cooling',
              },
              business_type: {
                type: 'string',
                nullable: true,
                maxLength: 200,
                description: 'Optional qualifier.',
              },
              monthly_calls: {
                type: 'string',
                nullable: true,
                maxLength: 200,
                description: 'Optional qualifier.',
              },
              start_with: {
                type: 'string',
                nullable: true,
                maxLength: 200,
                description: 'Optional qualifier.',
              },
              software: {
                type: 'string',
                nullable: true,
                maxLength: 200,
                description: 'Optional qualifier.',
              },
              consent_version: {
                type: 'string',
                description: `Optional; when sent must equal \`${CONSENT_VERSION}\`.`,
                example: CONSENT_VERSION,
              },
              consent_at: {
                type: 'string',
                format: 'date-time',
                description: 'Optional ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ssZ`) within -2/+1 days of server time.',
              },
              source: {
                type: 'string',
                enum: [LEAD_SOURCE],
                description: `Optional; when sent must equal \`"${LEAD_SOURCE}"\`.`,
                example: LEAD_SOURCE,
              },
            },
          },
          AuditSubmissionData: {
            type: 'object',
            required: ['auditId', 'status', 'duplicate', 'thankYou'],
            properties: {
              auditId: { type: 'string', format: 'uuid', example: '9f4d7f3c-1b2a-4c3d-8e4f-1234567890ab' },
              status: { type: 'string', enum: ['new', 'collecting', 'in_review', 'approved', 'sent'], example: 'new' },
              duplicate: { type: 'boolean', example: false },
              statusToken: {
                type: 'string',
                description: 'Returned on 201 creation and on Idempotency-Key replays (200); omitted on window-based duplicates.',
                example: 'abc123def456_43_char_base64url_status_token',
              },
              reportToken: {
                type: 'string',
                description: 'Returned on 201 creation and on Idempotency-Key replays (200) when report polling is enabled.',
                example: 'xyz789uvw012_43_char_base64url_report_token',
              },
              thankYou: {
                type: 'object',
                required: ['heading', 'message'],
                properties: {
                  heading: { type: 'string', example: THANK_YOU.heading },
                  message: { type: 'string', example: THANK_YOU.message },
                },
              },
            },
          },
        },
      },
      paths: {
        '/healthz': {
          get: {
            tags: ['Health'],
            summary: 'Liveness probe',
            description: 'Returns process health without querying PostgreSQL.',
            responses: {
              '200': {
                description: 'Process is up.',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        success: { type: 'boolean', example: true },
                        message: { type: 'string', example: 'OK' },
                        data: {
                          type: 'object',
                          properties: {
                            status: { type: 'string', example: 'ok' },
                            uptimeSeconds: { type: 'integer', example: 42 },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/readyz': {
          get: {
            tags: ['Health'],
            summary: 'Readiness probe',
            description: 'Verifies PostgreSQL connectivity, applied migrations, and seeded catalogue version (`Cache-Control: no-store`).',
            responses: {
              '200': {
                description: 'Service is ready.',
                content: {
                  'application/json': {
                    example: {
                      success: true,
                      message: 'Ready.',
                      data: { checks: { database: 'ok', migrations: 'ok', catalogue: 'ok' } },
                    },
                  },
                },
              },
              '503': {
                description: 'One or more readiness checks failed.',
                content: {
                  'application/json': {
                    example: {
                      success: false,
                      message: 'Not ready.',
                      data: { checks: { database: 'ok', migrations: 'ok', catalogue: 'failed' } },
                    },
                  },
                },
              },
            },
          },
        },
        ...AUDIT_PAGE_PATHS,
        '/api/v1/audits': {
          post: {
            tags: ['Audits'],
            summary: 'Submit a free HVAC audit request',
            description: [
              'Creates a lead, an audit (`status: "new"`), and a queued `audit.collect` background job in a single transaction.',
              '',
              '### Idempotency & Duplicate Protection',
              '- **With `Idempotency-Key`**: Replaying the same key with the identical payload returns `200` with the original `auditId`, `duplicate: true`, and freshly rotated tokens. Reusing the same key with a different payload returns `409`.',
              '- **Without `Idempotency-Key`**: An identical submission within `DUPLICATE_WINDOW_MINUTES` returns `200` with the original `auditId`, `duplicate: true`, and no tokens.',
            ].join('\n'),
            parameters: [
              {
                in: 'header',
                name: 'Idempotency-Key',
                required: false,
                description: 'Optional 8-200 character key (`[A-Za-z0-9_\\-:.]`). UUIDs recommended.',
                schema: { type: 'string', pattern: '^[A-Za-z0-9_\\-:.]{8,200}$', minLength: 8, maxLength: 200 },
              },
            ],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AuditSubmissionRequest' },
                  example: {
                    gbp_link: 'https://maps.app.goo.gl/Xy12AbCd',
                    no_gbp: false,
                    website: 'northsidehvac.com',
                    name: 'Jane Owner',
                    email: 'jane@northsidehvac.com',
                    phone: '(614) 555-0142',
                    consent: true,
                    source: LEAD_SOURCE,
                  },
                },
              },
            },
            responses: {
              '201': {
                description: 'Audit created.',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        success: { type: 'boolean', example: true },
                        message: { type: 'string', example: SUBMITTED_MESSAGE },
                        data: { $ref: '#/components/schemas/AuditSubmissionData' },
                      },
                    },
                  },
                },
              },
              '200': {
                description: 'Duplicate or idempotent replay.',
                content: {
                  'application/json': {
                    example: {
                      success: true,
                      message: SUBMITTED_MESSAGE,
                      data: {
                        auditId: '9f4d7f3c-1b2a-4c3d-8e4f-1234567890ab',
                        status: 'new',
                        duplicate: true,
                        thankYou: THANK_YOU,
                      },
                    },
                  },
                },
              },
              '400': {
                description: 'Validation failed, malformed JSON, or invalid Idempotency-Key.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '403': {
                description: 'Request `Origin` header is not in `FRONTEND_ORIGINS`.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '409': {
                description: 'Idempotency-Key was reused with a different submission body.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '413': {
                description: 'Request body exceeds 10 KB.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '415': {
                description: 'Content-Type is not `application/json`.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '429': {
                description: 'Rate limit exceeded.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '503': {
                description: 'Catalogue not seeded or database unavailable.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/audits/{id}/status': {
          get: {
            tags: ['Audits'],
            summary: 'Get public audit status',
            description: 'Returns non-sensitive status timestamps for a submitted audit (`Cache-Control: no-store`).',
            security: [{ BearerToken: [] }],
            parameters: [
              {
                in: 'path',
                name: 'id',
                required: true,
                description: 'Audit UUID.',
                schema: { type: 'string', format: 'uuid' },
              },
            ],
            responses: {
              '200': {
                description: 'Audit status.',
                content: {
                  'application/json': {
                    example: {
                      success: true,
                      message: 'Audit status.',
                      data: {
                        auditId: '9f4d7f3c-1b2a-4c3d-8e4f-1234567890ab',
                        status: 'new',
                        submittedAt: '2026-12-17T13:45:00.000Z',
                        statusChangedAt: '2026-12-17T13:45:00.000Z',
                      },
                    },
                  },
                },
              },
              '400': {
                description: 'Invalid audit UUID.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '401': {
                description: 'Missing or malformed Bearer token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '404': {
                description: 'Unknown audit or incorrect token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/reports/current': {
          get: {
            tags: ['Reports'],
            summary: 'Poll provisional instant report',
            description: 'Returns `pending` (with `Retry-After` header), `failed`, or `ready` provisional report (`Cache-Control: no-store`). Includes `scores.overall`, `summary`, `topFixes`, `nextFixes`, `areas`, and `technical` findings. A `ready` answer may also carry `growth`, the HVAC Growth Audit Report: `{ status: "preparing" }` or `{ status: "ready", pdfReady, bookingUrl, report }`. It is absent for audits without one.',
            security: [{ BearerToken: [] }],
            responses: {
              '200': {
                description: 'Report state (`pending`, `failed`, or `ready`).',
                content: {
                  'application/json': {
                    example: {
                      success: true,
                      message: 'Report.',
                      data: { status: 'pending', retryAfterSeconds: 3 },
                    },
                  },
                },
              },
              '401': {
                description: 'Missing or malformed Bearer token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '404': {
                description: 'Unknown report token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '410': {
                description: 'Report expired or purged.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '429': {
                description: 'Report polling rate limit exceeded.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/reports/reviewed': {
          get: {
            tags: ['Reports'],
            summary: 'Retrieve reviewed/final audit report',
            description: 'Returns the reviewed report snapshot including verified GBP business details, overall/found/catch/AI scores, competitor rivals, directory statuses, detailed recommendations, and evidence (`Cache-Control: no-store`).',
            security: [{ BearerToken: [] }],
            responses: {
              '200': {
                description: 'Reviewed report.',
                content: {
                  'application/json': {
                    example: {
                      success: true,
                      message: 'Reviewed report.',
                      data: { status: 'ready', report: { reportType: 'reviewed', reportStatus: 'approved' } },
                    },
                  },
                },
              },
              '401': {
                description: 'Missing or malformed Bearer token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '404': {
                description: 'Unknown reviewed report token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/reports/pdf': {
          get: {
            tags: ['Reports'],
            summary: 'Download the HVAC Growth Audit Report PDF',
            description: 'Returns the stored HVAC Growth Audit Report PDF. While it is being prepared the answer is `409` with code `report_pending`. Audits created before growth reports existed still get the earlier PDF, combining the instant baseline, reviewed assessment (when available), technical findings, Google Business Profile, AI visibility, competitors, recommendations, and diagnostics (`Cache-Control: no-store, private`). Accepts either the instant or reviewed `reportToken`.',
            security: [{ BearerToken: [] }],
            responses: {
              '200': {
                description: 'Downloadable PDF report.',
                headers: {
                  'Content-Disposition': {
                    description: 'Attachment filename for the generated PDF.',
                    schema: { type: 'string', example: 'attachment; filename="rytsense-audit-northside-hvac.pdf"' },
                  },
                },
                content: {
                  'application/pdf': {
                    schema: { type: 'string', format: 'binary' },
                  },
                },
              },
              '401': {
                description: 'Missing or malformed Bearer token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '404': {
                description: 'Unknown report token or report content unavailable.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '409': {
                description: 'Report is still pending generation.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '410': {
                description: 'Instant preview report has expired.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '429': {
                description: 'Report polling rate limit exceeded.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/admin/audits/{id}/review-input': {
          get: {
            tags: ['Reports'],
            summary: 'Export audit evidence for manual Claude review (Admin)',
            description: 'Exports automated check results, GBP details, AI visibility, competitors, and a reusable Claude review prompt template without modifying audit records or exposing secrets.',
            security: [{ BearerToken: [] }],
            parameters: [
              {
                in: 'path',
                name: 'id',
                required: true,
                description: 'Audit UUID.',
                schema: { type: 'string', format: 'uuid' },
              },
            ],
            responses: {
              '200': { description: 'Review input exported.' },
              '401': { description: 'Missing Admin Bearer token.' },
              '403': { description: 'Invalid Admin Bearer token.' },
              '404': { description: 'Audit not found.' },
            },
          },
        },
        '/api/v1/admin/audits/{id}/reviewed-report': {
          post: {
            tags: ['Reports'],
            summary: 'Generate reviewed report (Admin)',
            description: 'Aggregates stored check_results, rivals, ai_answers, directory_status, and preserved instant_preview technical findings into an independent reviewed report snapshot. Request body is optional (empty POST supported). Requires `ADMIN_API_KEY` Bearer authorization.',
            security: [{ BearerToken: [] }],
            parameters: [
              {
                in: 'path',
                name: 'id',
                required: true,
                description: 'Audit UUID.',
                schema: { type: 'string', format: 'uuid' },
              },
            ],
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      approve: { type: 'boolean', default: false },
                      actor: { type: 'string', example: 'reviewer@rytsense' },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'Reviewed report generated with a new `reportToken`.',
              },
              '400': {
                description: 'Invalid audit UUID or malformed JSON body.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '401': {
                description: 'Missing admin Bearer token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '403': {
                description: 'Invalid admin token.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '404': {
                description: 'Audit not found.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '415': {
                description: 'Non-empty body provided without `Content-Type: application/json`.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
              '503': {
                description: 'Admin API is not configured (`ADMIN_API_KEY` unset).',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
              },
            },
          },
        },
        '/api/v1/admin/audits/{id}/growth-report': {
          post: {
            tags: ['Audits'],
            summary: 'Regenerate the growth report (Admin)',
            description: 'Queues a new version of the growth report and PDF from the evidence already stored. Earlier versions are kept.',
            security: [{ BearerToken: [] }],
            parameters: [{ in: 'path', name: 'id', required: true, description: 'Audit UUID.', schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '202': { description: 'Regeneration queued (or already active).' },
              '401': { description: 'Missing admin Bearer token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '403': { description: 'Invalid admin token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '404': { description: 'Audit not found.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '503': { description: 'Admin API is not configured.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
            },
          },
        },
        '/api/v1/admin/audits/{id}/growth-reports': {
          get: {
            tags: ['Audits'],
            summary: 'Growth report version history (Admin)',
            description: 'Versions with generation status, PDF status, attempts, scores and the last error. No report content.',
            security: [{ BearerToken: [] }],
            parameters: [{ in: 'path', name: 'id', required: true, description: 'Audit UUID.', schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': { description: 'Version history.' },
              '401': { description: 'Missing admin Bearer token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '403': { description: 'Invalid admin token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '404': { description: 'Audit not found.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '503': { description: 'Admin API is not configured.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
            },
          },
        },
        '/api/v1/admin/audits/{id}/re-enrich': {
          post: {
            tags: ['Audits'],
            summary: 'Queue safe GBP/AI/rival re-enrichment (Admin)',
            description: 'Enqueues an explicit `audit.collect` re-enrichment job for a `new`, `collecting`, or `in_review` audit. Refuses `approved` or `sent` audits (`409`). Requires `ADMIN_API_KEY` Bearer authorization.',
            security: [{ BearerToken: [] }],
            parameters: [
              {
                in: 'path',
                name: 'id',
                required: true,
                description: 'Audit UUID.',
                schema: { type: 'string', format: 'uuid' },
              },
            ],
            responses: {
              '202': { description: 'Re-enrichment job queued (or already active).' },
              '401': { description: 'Missing admin Bearer token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '403': { description: 'Invalid admin token.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '404': { description: 'Audit not found.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '409': { description: 'Audit is already approved or sent.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '503': { description: 'Admin API is not configured.', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
            },
          },
        },
      },
    },
    apis: [],
  };

  return swaggerJsdoc(options) as Record<string, unknown>;
}
