/**
 * Lead-facing wording the API stores or returns. Each string is copied verbatim from the
 * supplied landing page (reference/rytsense-hvac-free-seo-audit.html) and BUILD-BRIEF.md.
 * Do not reword these here: change the landing page first, then update this file and bump
 * CONSENT_VERSION so every stored lead keeps the exact wording it agreed to.
 */

/**
 * Consent checkbox text, as rendered on the landing page (the link text "privacy policy"
 * points to CONSENT_PRIVACY_URL). Note it covers email and calls, not text messages:
 * nothing may send SMS to a lead on the strength of this consent.
 */
// Dec 2026: the live page's checkbox (rytsensetech.com/hvac/free-seo-audit/), copied verbatim.
// Previous wording (version hvac-free-audit-landing-2026-12): 'I agree Rytsense may email and call me about my audit. See our privacy policy.'
export const CONSENT_TEXT = 'I agree that Rytsense may contact me by email and phone about my free HVAC audit request.';
export const CONSENT_PRIVACY_URL = 'https://www.rytsensetech.com/privacy-policy/';
/** Identifies this exact wording. Bump when CONSENT_TEXT changes. */
export const CONSENT_VERSION = 'hvac-audit-v1-2026-12-17';
/** Channels this consent covers. Used by future email/call code; SMS is deliberately absent. */
export const CONSENT_CHANNELS = ['email', 'call'] as const;

/**
 * Audit runs (/hvac/free-hvac-audit/): the checkbox on the form shown after the audit has run.
 * This wording covers text messages too, so its channels differ from the older form's.
 */
export const RUN_CONSENT_TEXT = 'I agree that Rytsense may email, call or text me about my audit. Message and data rates may apply. Reply STOP to opt out.';
export const RUN_CONSENT_VERSION = 'hvac-audit-v2-2026-12-30';
export const RUN_CONSENT_CHANNELS = ['email', 'call', 'sms'] as const;

/** Lead source tag (brief section 1 and the hidden `source` field on the form). */
export const LEAD_SOURCE = 'free audit';

/** Thank-you screen (brief section 5 and the landing page `#done` block). No delivery time. */
export const THANK_YOU = {
  heading: 'Your audit is on its way.',
  message: "We're running 45 checks on your business now. We'll email your report as soon as it's ready.",
} as const;

export const SUBMITTED_MESSAGE = 'Your audit request has been submitted.';
