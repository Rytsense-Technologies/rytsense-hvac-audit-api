/**
 * The 45 catalogue checks in customer language, grouped into the report's categories. Weights,
 * rules and scoring stay in the Milestone 1 catalogue; this file holds presentation only.
 */
import type { GrowthCategory } from './types';

/** Why a check has no result, when nothing was measured. */
export type MissingReason = 'profile_access' | 'google_data' | 'competitor_data' | 'ranking_tool' | 'search_console' | 'website' | 'speed_test' | 'owner' | 'ai';

export const MISSING_TEXT: Record<MissingReason, string> = {
  profile_access: 'Only visible to the manager of the Google Business Profile.',
  google_data: 'Google Business Profile data was not available for this audit.',
  competitor_data: 'Not enough local competitor data was available to compare.',
  ranking_tool: 'Needs a location-based ranking tool, which was not part of this audit.',
  search_console: 'Needs access to your Google Search Console or Analytics.',
  website: 'Could not be confirmed from the website pages we checked.',
  speed_test: 'The mobile speed test did not return a result.',
  owner: 'Depends on how your team works. We can review it together on a call.',
  ai: 'AI assistants were not checked in this audit.',
};

interface CheckMeta {
  category: GrowthCategory;
  title: string;
  missing: MissingReason;
}
const L = (title: string, missing: MissingReason): CheckMeta => ({ category: 'local_search', title, missing });
const W = (title: string, missing: MissingReason): CheckMeta => ({ category: 'website_conversion', title, missing });

export const CHECK_MAP: Record<string, CheckMeta> = {
  F01: L('Google Business Profile claimed and verified', 'profile_access'),
  F02: L('Main Google category set to HVAC', 'profile_access'),
  F03: L('HVAC services listed on your Google profile', 'profile_access'),
  F04: L('Google profile description, hours and details', 'profile_access'),
  F05: L('Job and team photos on Google', 'profile_access'),
  F06: L('Regular updates on your Google profile', 'profile_access'),
  F07: L('Booking and messaging on Google', 'profile_access'),
  F08: L('Google review count against local competitors', 'competitor_data'),
  F09: L('Google star rating', 'google_data'),
  F10: L('New Google reviews each month', 'profile_access'),
  F11: L('Replies to Google reviews', 'profile_access'),
  F12: L('Reviews that mention your HVAC services', 'profile_access'),
  F13: L('Page titles and descriptions shown in Google', 'website'),
  F14: L('Homepage heading names your HVAC service', 'website'),
  F15: W('A page for each HVAC service', 'website'),
  F16: L('A page for each area you serve', 'website'),
  F17: W('Helpful detail on key pages', 'website'),
  F18: L('Google Maps position in your city', 'ranking_tool'),
  F19: L('Google Maps visibility across your service area', 'ranking_tool'),
  F20: { category: 'competitors', title: 'Share of Google Maps spots against competitors', missing: 'ranking_tool' },
  F21: W('Mobile page speed', 'speed_test'),
  F22: W('Secure, mobile-ready website', 'website'),
  F23: L('Google can find and list your pages', 'website'),
  F24: L('Business and service details coded for Google', 'website'),
  F25: W('Working links across your website', 'website'),
  F26: L('First-page visibility for HVAC searches', 'ranking_tool'),
  F27: L('Growth in visitors from Google', 'search_console'),
  F28: L('Answers to common homeowner questions', 'website'),
  F29: L('Recommended by AI assistants', 'ai'),
  C01: W('Tap-to-call button', 'website'),
  C02: W('Calls answered during the day', 'owner'),
  C03: W('Calls answered after hours', 'owner'),
  C04: W('Test call result', 'owner'),
  C05: W('Online booking', 'website'),
  C06: W('Short service request form', 'website'),
  C07: W('Chat or text option', 'website'),
  C08: W('Speed of reply to web enquiries', 'owner'),
  C09: W('Call and book buttons on every page', 'website'),
  C10: W('Licences, insurance, reviews and guarantees shown', 'website'),
  C11: W('Service area, pricing and financing information', 'website'),
  C12: W('Easy to use on a phone', 'speed_test'),
  C13: W('Emergency service message', 'website'),
  C14: W('Every lead kept in one place', 'owner'),
  C15: W('First response to new leads', 'owner'),
  C16: W('Follow-up on open quotes', 'owner'),
};
