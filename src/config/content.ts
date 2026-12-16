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
export const CONSENT_TEXT = 'I agree Rytsense may email and call me about my audit. See our privacy policy.';
export const CONSENT_PRIVACY_URL = 'https://www.rytsensetech.com/privacy-policy/';
/** Identifies this exact wording. Bump when CONSENT_TEXT changes. */
export const CONSENT_VERSION = 'hvac-free-audit-landing-2026-12';
/** Channels this consent covers. Used by future email/call code; SMS is deliberately absent. */
export const CONSENT_CHANNELS = ['email', 'call'] as const;

/** Lead source tag (brief section 1 and the hidden `source` field on the form). */
export const LEAD_SOURCE = 'free audit';

/** Thank-you screen (brief section 5 and the landing page `#done` block). No delivery time. */
export const THANK_YOU = {
  heading: 'Your audit is on its way.',
  message: "We're running 45 checks on your business now. We'll email your report as soon as it's ready.",
} as const;

export const SUBMITTED_MESSAGE = 'Your audit request has been submitted.';
