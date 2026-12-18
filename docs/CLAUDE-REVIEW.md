# Manual Claude Independent Audit Review Guide

This workflow lets an operator run an independent Claude review using an existing Claude paid subscription (zero Anthropic API billing) and persist the validated review into the reviewed report and PDF without overwriting the original automated instant baseline or crawler/API evidence.

## Prerequisites

- Local API running against `TEST_DATABASE_URL` (never production Neon).
- `ADMIN_API_KEY` configured in `.env` (`Authorization: Bearer <ADMIN_API_KEY>`).

## 1. Export Review Input

```powershell
$headers = @{ Authorization = "Bearer $env:ADMIN_API_KEY" }
$export = Invoke-RestMethod -Method Get -Uri "http://localhost:4311/api/v1/admin/audits/<AUDIT_ID>/review-input" -Headers $headers
$export.data | ConvertTo-Json -Depth 12 | Set-Content .\review-input.json
```

The exported JSON contains:
- `business` and `automatedBaseline` (no API keys, tokens, or lead contact PII)
- All 45 `checks` with automated status, value, rule, weight, and evidence
- `aiVisibility` and `competitors`
- `promptTemplate` (includes strict untrusted-data and JSON-only rules)

## 2. Run Manual Review in Claude

1. Paste `promptTemplate` followed by the `review-input.json` payload into your Claude session.
2. Save Claude's returned JSON object as `claude-review.json`.

## 3. Submit Validated Claude Review

```powershell
$review = Get-Content .\claude-review.json -Raw | ConvertFrom-Json
$body = @{
  approve = $true
  actor   = "admin:manual-claude"
  review  = $review
} | ConvertTo-Json -Depth 12

$reviewed = Invoke-RestMethod -Method Post `
  -Uri "http://localhost:4311/api/v1/admin/audits/<AUDIT_ID>/reviewed-report" `
  -Headers $headers `
  -ContentType "application/json" `
  -Body $body
```

- All corrections are validated against `checks.json` before any database write.
- Scores are recomputed deterministically via `scoreAudit()` and `computeOverallScore()` (`Not applicable` checks are excluded from denominators).
- `instant_preview` and original `check_results` remain completely untouched.

## 4. Retrieve Reviewed Report & PDF

```powershell
$rt = $reviewed.data.reportToken
Invoke-RestMethod -Method Get -Uri "http://localhost:4311/api/v1/reports/reviewed" -Headers @{ Authorization = "Bearer $rt" }
Invoke-WebRequest -Method Get -Uri "http://localhost:4311/api/v1/reports/pdf" -Headers @{ Authorization = "Bearer $rt" } -OutFile .\reviewed-audit.pdf
```

## Limitations

- Manual Claude review evaluates only the supplied automated evidence and does not perform live website or Google Business Profile requests.
- `check_results.status` in PostgreSQL remains restricted to `Pass | Partial | Fail | Not checked`; `Not applicable` corrections are applied in `reviewed_snapshot` without altering the database schema.
