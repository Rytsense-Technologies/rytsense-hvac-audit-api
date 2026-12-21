# HVAC Audit API — PDF Implementation Report

**Date:** 2026-12-17  
**Repository:** `rytsense-hvac-audit-api-1`

## 1. PDF Library Selected
- **`pdfkit` (`^0.18.0` / latest compatible) + `@types/pdfkit`**: Server-side, pure-Node.js PDF generation with multi-page layout, `bufferPages: true` for headers/footers/page numbering, and zero browser/Chromium runtime overhead.

## 2. Files Created & Modified
- **Created**:
  - [src/services/pdf-report.service.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/services/pdf-report.service.ts) — `renderAuditPdfBuffer()`, `createPdfReportService()`, `sanitizePdfFilename()`.
  - [src/controllers/report-pdf.controller.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/controllers/report-pdf.controller.ts) — `createReportPdfController()` streaming the PDF with `Content-Type: application/pdf`, `Content-Disposition: attachment`, and `Cache-Control: no-store, private`.
  - [tests/unit/pdf-report.test.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/tests/unit/pdf-report.test.ts) — 10 unit & endpoint tests covering instant-only, combined instant+reviewed, missing AI/rivals/technical data, long multi-page reports, MIME/disposition headers, auth, 404, 500 JSON error, and OpenAPI spec.
- **Modified**:
  - [package.json](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/package.json) & [package-lock.json](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/package-lock.json) — Added `pdfkit` and `@types/pdfkit`.
  - [src/repositories/report.repository.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/repositories/report.repository.ts) — Added `findReportsForPdfByTokenHash()` to resolve both `instant_preview` and `reviewed` rows from either `reportToken`.
  - [src/routes/report.routes.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/routes/report.routes.ts) — Registered `GET /reports/pdf`.
  - [src/app.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/app.ts) — Wired `pdfReportService` into `createApp()`.
  - [src/config/openapi.ts](file:///c:/Users/user/Desktop/Ryt/rytsense-hvac-audit-api-1/src/config/openapi.ts) — Documented `GET /api/v1/reports/pdf` with `application/pdf` binary response and JSON error responses.

## 3. Endpoint & Architecture
- **Endpoint**: `GET /api/v1/reports/pdf` (`Authorization: Bearer <reportToken>`).
- **Unified Report Logic**:
  - Resolves `audit_id` from either the instant or reviewed `reportToken`.
  - Combines all 10 required sections (Cover page, Executive summary with initial vs reviewed comparison, Instant audit baseline, Reviewed audit assessment, Website technical audit, Google Business Profile, AI visibility, Competitor analysis, Prioritized recommendations, Evidence & diagnostics).
  - Labels reports `PROVISIONAL` when no reviewed report exists and uses reviewed data as authoritative when available.
  - Sanitizes filenames and control characters; never exposes internal database IDs, tokens, or secrets.
