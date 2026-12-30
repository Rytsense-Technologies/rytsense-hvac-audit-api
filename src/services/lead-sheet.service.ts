/**
 * Mirrors a free-audit lead into the existing Rytsense Google Sheet through the shared
 * Google Apps Script web app (LEAD_SHEET_WEBHOOK_URL).
 *
 * The field names are exactly the ones the website already sends from the browser
 * (app/(site)/hvac/_solution/startSolutionPage.js), so existing sheet columns line up, plus
 * `auditId`. Unlike the browser's no-cors post, this server-to-server call can read the
 * Apps Script response, so a failure is recorded and retried, never reported as success.
 *
 * Retries are safe only with the Apps Script dedupe (docs/apps-script/hvacAuditDedupe.gs):
 * it answers {"result":"duplicate"} when a row with this auditId already exists, which
 * counts as synced. Without that script change, a retry after a lost response can add a
 * second row for the same lead.
 */
export const SHEET_SOURCE = 'hvac-seo-audit';
export const SHEET_PAGE = 'Free HVAC Lead Audit - /hvac/free-seo-audit/';

export const SHEET_RUN_PAGE = 'Free HVAC Audit - /hvac/free-hvac-audit/';

export interface SheetLead {
  /** 'run' = the audit page where the form comes last. */
  flow?: 'form' | 'run';
  auditId: string;
  name: string;
  email: string;
  phone: string;
  company: string | null;
  website: string | null;
  gbpLink: string | null;
  qualifiers: { businessType?: string; monthlyCalls?: string; startWith?: string; software?: string; keywords?: string; area?: string; afterHours?: string; replySpeed?: string };
  consentVersion: string;
  consentText: string;
  consentAt: Date;
  createdAt: Date;
}

export type SheetSyncResult = { ok: true; duplicate: boolean } | { ok: false; retryable: boolean; reason: string };

export interface LeadSheetService {
  readonly configured: boolean;
  push(lead: SheetLead): Promise<SheetSyncResult>;
}

const given = (v: string | null | undefined) => (v && v.trim()) || 'Not given';

/**
 * A sheet cell that starts with = + - @ (or tab / carriage return) can be run as a formula.
 * Prefix such user-supplied values with a single quote so the sheet stores them as text.
 */
export function sheetCell(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

export function sheetParams(lead: SheetLead): URLSearchParams {
  const [first, ...rest] = lead.name.trim().split(/\s+/);
  const consentLine = `${lead.consentVersion}: ${lead.consentText}`;
  const q = lead.qualifiers;
  const p = new URLSearchParams();
  p.append('name', sheetCell(lead.name));
  p.append('firstName', sheetCell(first ?? ''));
  p.append('lastName', sheetCell(rest.join(' ')));
  p.append('email', sheetCell(lead.email));
  p.append('company', sheetCell(lead.company ?? ''));
  p.append('contactnumber', sheetCell(lead.phone));
  p.append(
    'messages',
    (lead.flow === 'run'
      ? `Searches: ${given(q.keywords)} | Area: ${given(q.area)} | After hours: ${given(q.afterHours)} | Reply speed: ${given(q.replySpeed)}`
      : `Business type: ${given(q.businessType)} | Monthly calls: ${given(q.monthlyCalls)} | Start with: ${given(q.startWith)} | Software: ${given(q.software)}`) +
      ` | GMB: ${given(lead.gbpLink)} | Website: ${given(lead.website)} | Consent: yes (${consentLine}) at ${lead.consentAt.toISOString()} | Audit ID: ${lead.auditId}`,
  );
  p.append('Source', SHEET_SOURCE);
  p.append('Page', lead.flow === 'run' ? SHEET_RUN_PAGE : SHEET_PAGE);
  p.append('Date', lead.createdAt.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  p.append('consent', 'true');
  p.append('consentAt', lead.consentAt.toISOString());
  p.append('consentText', sheetCell(consentLine));
  p.append('auditId', lead.auditId);
  return p;
}

/** The Apps Script dedupe found this auditId already in the sheet: the lead is there. */
const DUPLICATE_BODY = /"result"\s*:\s*"duplicate"/i;

/** Apps Script answers 200 even for script errors; these bodies mean the row was not written. */
const FAILURE_BODY = /"result"\s*:\s*"(?:rejected|error)"|<title>\s*Error|Exception:|Script function not found|consent required|invalid consent data/i;

export function createLeadSheetService(opts: { url?: string; timeoutMs?: number; fetchImpl?: typeof fetch }): LeadSheetService {
  const f = opts.fetchImpl ?? fetch;
  const url = opts.url;
  return {
    configured: !!url,
    async push(lead) {
      if (!url) return { ok: false, retryable: false, reason: 'not_configured' };
      let res: Response;
      try {
        res = await f(url, {
          method: 'POST',
          body: sheetParams(lead),
          redirect: 'follow',
          signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
        });
      } catch (err) {
        return { ok: false, retryable: true, reason: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network_error' };
      }
      const body = (await res.text().catch(() => '')).slice(0, 2000);
      if (res.status >= 500 || res.status === 429) return { ok: false, retryable: true, reason: `http_${res.status}` };
      if (!res.ok) return { ok: false, retryable: false, reason: `http_${res.status}` };
      if (DUPLICATE_BODY.test(body)) return { ok: true, duplicate: true };
      if (FAILURE_BODY.test(body)) return { ok: false, retryable: false, reason: 'script_rejected' };
      return { ok: true, duplicate: false };
    },
  };
}
