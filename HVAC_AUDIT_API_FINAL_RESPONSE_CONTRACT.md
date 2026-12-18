# HVAC Audit API — Final Response Contract

**Base URL (Local):** `http://localhost:4311`  
**Swagger UI:** `http://localhost:4311/api-docs/`

---

## 1. Instant Report Endpoint

`GET /api/v1/reports/current`  
**Auth:** `Authorization: Bearer <reportToken>` (returned on `POST /api/v1/audits`)

### Actual Response Shape (Test Fixture Example when `status === "ready"`)
```json
{
  "success": true,
  "message": "Report.",
  "data": {
    "status": "ready",
    "report": {
      "version": 1,
      "kind": "instant_preview",
      "reportType": "instant_preview",
      "reportStatus": "ready",
      "provisional": true,
      "provisionalLabel": "Provisional",
      "generatedAt": "2026-12-17T10:00:00.000Z",
      "expiresAt": "2027-01-16T10:00:00.000Z",
      "business": {
        "website": "https://northside.example/"
      },
      "summary": {
        "overallScore": 91,
        "overallGrade": "Strong",
        "checked": 14,
        "total": 45
      },
      "scores": {
        "overall": { "score": 91, "grade": "Strong", "checked": 14, "total": 45 },
        "found": { "score": 90, "grade": "Strong", "checked": 6, "total": 29 },
        "catch": { "score": 92, "grade": "Strong", "checked": 8, "total": 16 }
      },
      "preliminaryNote": "Provisional score from an automatic check of your public website...",
      "strengths": ["Online booking in place", "Tap-to-call on every page"],
      "topFixes": [
        {
          "name": "Online booking",
          "score": "Catch",
          "status": "Partial",
          "label": "Needs attention",
          "found": "A request form was found, but no self-serve booking calendar.",
          "todo": { "text": "...", "linkPhrase": null, "linkUrl": null },
          "effort": "Medium",
          "impact": "High impact",
          "tested": true,
          "priority": 1,
          "explanation": "A request form was found, but no self-serve booking calendar.",
          "steps": ["..."]
        }
      ],
      "nextFixes": [],
      "areas": [],
      "technical": [
        {
          "tested": true,
          "category": "Crawl and indexing",
          "name": "Homepage loads",
          "status": "Pass",
          "finding": "Your homepage answered with status 200.",
          "impact": "Google and customers can reach your site.",
          "fix": "Nothing to do.",
          "evidence": "https://northside.example/"
        }
      ],
      "aiVisibility": { "status": "not_collected", "score": null, "providers": [] },
      "competitors": { "status": "not_collected", "items": [] },
      "directories": null,
      "evidence": { "testedChecks": 14, "totalChecks": 45, "technicalChecks": 23 },
      "notices": [],
      "attributions": ["Mobile speed score from Google PageSpeed Insights."],
      "footer": "Data checked on 2026-12-17..."
    }
  }
}
```

---

## 2. Reviewed Report Endpoint

- **Generate (Admin):** `POST /api/v1/admin/audits/:id/reviewed-report` (`Authorization: Bearer <ADMIN_API_KEY>`, optional JSON body `{ "approve": true, "actor": "reviewer" }`)
- **Retrieve:** `GET /api/v1/reports/reviewed` (`Authorization: Bearer <reviewedReportToken>`)

### Actual Response Shape (Test Fixture Example)
```json
{
  "success": true,
  "message": "Reviewed report.",
  "data": {
    "status": "ready",
    "report": {
      "version": 1,
      "reportType": "reviewed",
      "reportStatus": "partial",
      "auditStatus": "approved",
      "generatedAt": "2026-12-17T12:00:00.000Z",
      "approvedAt": "2026-12-17T12:00:00.000Z",
      "summary": { "overallScore": 83, "overallGrade": "Strong", "checked": 2, "total": 45 },
      "business": {
        "name": "Acme HVAC",
        "address": "123 Main St, Columbus, OH 43215",
        "phone": "(614) 555-0199",
        "website": "https://acme.example/",
        "rating": 4.8,
        "reviewCount": 140,
        "primaryType": "hvac_contractor",
        "types": ["hvac_contractor"],
        "openingHours": { "openNow": true },
        "location": { "latitude": 39.96, "longitude": -83.0 },
        "placeId": "ChIJAcme123456",
        "city": "Columbus",
        "zip": "43215",
        "neighborhood": "Short North"
      },
      "scores": {
        "overall": { "score": 83, "grade": "Strong", "earned": 2.5, "assessed": 3, "coverage": 0.015, "checked": 2, "total": 45 },
        "found": { "score": 83, "grade": "Strong", "earned": 2.5, "assessed": 3, "coverage": 0.03, "checked": 2, "total": 29 },
        "catch": { "score": null, "grade": null, "earned": 0, "assessed": 0, "coverage": 0, "checked": 0, "total": 16 },
        "ai": { "score": 100, "coverage": 1, "shareOfVoice": 1, "position": 1, "accuracy": 1 }
      },
      "areas": [],
      "technical": [],
      "technicalFindings": [],
      "strengths": ["Secure, phone-friendly website"],
      "aiVisibility": {
        "status": "partial",
        "score": 100,
        "coverage": 1,
        "shareOfVoice": 1,
        "position": 1,
        "accuracy": 1,
        "promptsChecked": 1,
        "answersCollected": 1,
        "providers": [
          { "provider": "openai", "status": "completed", "promptsAttempted": 1, "answersCollected": 1, "mentions": 1 },
          { "provider": "gemini", "status": "failed", "promptsAttempted": 1, "answersCollected": 0, "mentions": 0, "error": "HTTP 503" },
          { "provider": "perplexity", "status": "not_configured", "promptsAttempted": 0, "answersCollected": 0, "mentions": 0 }
        ]
      },
      "competitors": {
        "status": "completed",
        "items": [{ "rank": 1, "name": "Rival HVAC", "placeId": "ChIJRival1", "rating": 4.5, "reviewCount": 90, "mapPosition": 2 }],
        "rivals": [{ "rank": 1, "name": "Rival HVAC", "placeId": "ChIJRival1", "rating": 4.5, "reviewCount": 90, "mapPosition": 2 }],
        "reviewRatio": null
      },
      "topFixes": [
        {
          "checkId": "F25",
          "title": "Broken links on your site",
          "name": "Broken links on your site",
          "score": "Found",
          "status": "Partial",
          "priority": 1,
          "priorityLevel": "high",
          "impact": "Low impact",
          "effort": "Quick",
          "estimatedScoreGain": 17,
          "explanation": "2 broken links",
          "steps": ["..."],
          "evidence": { "note": "2 broken links" }
        }
      ],
      "nextFixes": [],
      "directories": [],
      "evidence": [],
      "notices": []
    }
  }
}
```

---

## 3. Consistent Error Response
```json
{
  "success": false,
  "message": "Content-Type must be application/json.",
  "error": {
    "code": "unsupported_media_type",
    "message": "Content-Type must be application/json."
  },
  "requestId": "5f8c2a6b-2c47-4a62-9f4e-8f56a0e98b11"
}
```

---

## 4. Status Enums & Frontend Integration Notes
- **AI Provider Statuses**: `"completed"` | `"partial"` | `"failed"` | `"not_configured"` | `"not_collected"`
- **Competitor Collection Statuses**: `"completed"` | `"no_results_found"` | `"not_configured"` | `"failed"` | `"not_collected"`
- **Nullable Fields**: All uncollected/unavailable GBP, AI, and score fields are `null` (never fabricated zeros).
