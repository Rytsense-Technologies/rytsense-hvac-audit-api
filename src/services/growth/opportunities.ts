/**
 * Confirmed findings -> the top growth opportunities and the action plan.
 *
 * Deterministic templates: a theme appears only when at least one of its findings has the
 * status Needs Improvement or Needs Attention, and "What we found" quotes those findings.
 * Nothing here is written by AI.
 */
import { SERVICE_KEYS, type WebsiteProfile } from '../website-audit/profile';
import type { CompetitorComparison, GrowthAction, GrowthFinding, GrowthOpportunity } from './types';

export interface OpportunityContext {
  city: string | null;
  profile: WebsiteProfile | null;
  comparison: CompetitorComparison;
}
type Ctx = OpportunityContext;

interface Theme {
  key: string;
  findings: string[];
  /** Comparison row quoted as extra evidence when a competitor is ahead in it. */
  compareRow?: string;
  /** How directly this affects winning customers: discovery, calls and bookings rank highest. */
  impact: number;
  /** Only findings recorded by a reviewer or the owner can raise this theme. */
  humanOnly?: boolean;
  title: (c: Ctx, hit: GrowthFinding[]) => string;
  why: (c: Ctx) => string;
  improve: (c: Ctx, hit: GrowthFinding[]) => string[];
  actionImpact: string;
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const inCity = (c: Ctx) => (c.city ? ` in ${c.city}` : ' in your area');
const has = (hit: GrowthFinding[], ...ids: string[]) => hit.some((f) => ids.includes(f.id));
const when = (cond: boolean, ...lines: string[]) => (cond ? lines : []);

/** Services named on the website without a page of their own (known only when all pages were listed). */
function servicesWithoutPage(c: Ctx): string[] {
  if (!c.profile?.readable || !c.profile.inventoryComplete) return [];
  return c.profile.services
    .filter((s) => s.status === 'mentioned')
    .sort((a, b) => SERVICE_KEYS.indexOf(a.key) - SERVICE_KEYS.indexOf(b.key))
    .map((s) => s.label);
}
const areasWithoutPage = (c: Ctx) => (c.profile?.inventoryComplete ? c.profile.serviceAreas.filter((a) => !c.profile!.areasWithPage.includes(a)) : []);

const THEMES: Theme[] = [
  {
    key: 'google_profile_missing', findings: ['F01'], impact: 2.5,
    title: (c) => `Get your business on Google Maps${inCity(c)}`,
    why: () => 'Google Maps is where many homeowners look first when their AC or heating stops working. Without a verified profile, you cannot appear there, collect Google reviews or receive calls from it.',
    improve: () => ["Create or claim your Google Business Profile and complete Google's verification.", 'Choose an HVAC category as the main category.', 'Add your services, service area, hours, phone number and website.'],
    actionImpact: 'Opens a new source of local calls and reviews.',
  },
  {
    // Google's API cannot show a profile's real category, so this theme appears only when a
    // reviewer or the owner has recorded it. Automated data never produces it.
    key: 'google_category', findings: ['F02'], impact: 1.6, humanOnly: true,
    title: () => 'Review the main category on your Google profile',
    why: () => 'Your main category tells Google which searches you fit. The category that best matches your HVAC work helps you appear in local searches for AC repair and heating service.',
    improve: () => ['In your Google Business Profile, choose the main category that best matches your HVAC work.', 'Add related categories only for services you offer.'],
    actionImpact: 'Helps Google match you with homeowners searching for HVAC service.',
  },
  {
    key: 'google_details', findings: ['F03', 'F04', 'F05', 'F06', 'F07'], impact: 1.0,
    title: () => 'Complete your Google Business Profile',
    why: () => 'Homeowners compare profiles side by side. Complete services, photos, hours and booking options give them a reason to call you.',
    improve: (_c, h) => [
      ...when(has(h, 'F03'), 'List every HVAC service with a short description.'),
      ...when(has(h, 'F04'), 'Complete the description, holiday hours and business details.'),
      ...when(has(h, 'F05'), 'Add real job and team photos every month.'),
      ...when(has(h, 'F06'), 'Post an update or seasonal offer every week.'),
      ...when(has(h, 'F07'), 'Turn on the booking link and messaging.'),
    ],
    actionImpact: 'Gives searchers more reasons to choose and call you.',
  },
  {
    key: 'reviews', findings: ['F08', 'F09', 'F10', 'F11', 'F12'], impact: 1.4,
    title: (_c, h) => (has(h, 'F08') ? 'Close the Google review gap with local competitors' : has(h, 'F09') ? 'Raise your Google star rating' : 'Build a steady flow of Google reviews'),
    why: () => 'Reviews are often the first thing a homeowner compares before calling. More recent, positive reviews build trust and can support your visibility on Google Maps.',
    improve: (_c, h) => [
      ...when(has(h, 'F08', 'F10'), 'Ask every customer for a Google review on the day of the job, with a direct link by text.'),
      ...when(has(h, 'F09'), 'Follow up with unhappy customers quickly and fix the issues that come up most often.'),
      ...when(has(h, 'F08', 'F09', 'F11'), 'Reply to every review, good or bad.'),
      ...when(has(h, 'F12'), 'Invite customers to mention the job and their town.'),
    ],
    actionImpact: 'Builds the trust that turns a search into a call.',
  },
  {
    key: 'service_pages', findings: ['F15'], compareRow: 'service_pages', impact: 2.2,
    title: (c) => {
      const missing = servicesWithoutPage(c).slice(0, 2);
      return missing.length ? `Add ${missing.length > 1 ? 'dedicated pages' : 'a dedicated page'} for ${list(missing)}` : 'Give each HVAC service its own page';
    },
    why: (c) => `A homeowner searching for a specific job${inCity(c)} wants a page about that job. A separate page gives Google a clear match and gives the visitor a direct way to call or book.`,
    improve: (c) => {
      const missing = servicesWithoutPage(c);
      return [
        missing.length ? `Create a page for ${missing.length > 1 ? 'each of these services' : 'this service'}: ${list(missing)}.` : 'Create one page for each HVAC service you offer.',
        'On each page, cover common problems, what the visit includes, your service area and proof such as reviews.',
        'Put a call button and a booking or request button at the top of each page.',
      ];
    },
    actionImpact: 'Creates more ways for homeowners to find you and enquire.',
  },
  {
    key: 'location_pages', findings: ['F16'], compareRow: 'location_pages', impact: 1.5,
    title: (c) => {
      const missing = areasWithoutPage(c).slice(0, 2);
      return missing.length ? `Add location pages, starting with ${list(missing)}` : 'Add a page for each area you serve';
    },
    why: () => 'People search with their town name. A useful page for each main area shows Google and homeowners that you work there.',
    improve: (c) => {
      const missing = areasWithoutPage(c);
      return [
        missing.length ? `Create pages for your main areas, such as ${list(missing.slice(0, 5))}.` : 'Create pages for the areas that bring the most work.',
        'Include local jobs, reviews from that town and the services you offer there. Avoid copying the same text.',
      ];
    },
    actionImpact: 'Helps you appear for searches in the towns you already serve.',
  },
  {
    key: 'calls', findings: ['C01', 'C09'], compareRow: 'tap_to_call', impact: 1.5,
    title: (_c, h) => (has(h, 'C01') ? 'Make it easier to call you from a phone' : 'Show call and book buttons on every page'),
    why: () => 'Someone with a broken AC wants to call right away. If the button is hard to find, the next company on the list can get the job.',
    improve: (_c, h) => [...when(has(h, 'C01'), 'Put a tap-to-call button at the top of every page.'), ...when(has(h, 'C09'), 'Show a call button and a book or request button together on every page.'), 'Keep both visible while visitors scroll on a phone.'],
    actionImpact: 'Turns more website visitors into phone calls.',
  },
  {
    key: 'booking', findings: ['C05', 'C06', 'C07'], compareRow: 'booking', impact: 1.2,
    title: (_c, h) => (has(h, 'C05') ? 'Let customers book service online' : has(h, 'C06') ? 'Shorten your service request form' : 'Offer both chat and text messages'),
    why: () => 'Many homeowners look for service in the evening or at work, when calling is hard. A quick online option captures jobs you would otherwise miss.',
    improve: (_c, h) => [...when(has(h, 'C05'), 'Add online scheduling with real time slots.'), ...when(has(h, 'C06'), 'Cut the request form to 3 to 5 fields.'), ...when(has(h, 'C07'), 'Offer both website chat and text messages for quick questions.')],
    actionImpact: 'Captures bookings at any hour.',
  },
  {
    key: 'answering', findings: ['C02', 'C03', 'C04', 'C08', 'C14', 'C15', 'C16'], impact: 1.3,
    title: (_c, h) => (has(h, 'C02', 'C03', 'C04') ? 'Answer every call, including after hours' : 'Respond to every lead faster'),
    why: () => 'A homeowner who reaches voicemail often calls the next company. Fast answers and follow-up turn the enquiries you already get into jobs.',
    improve: (_c, h) => [
      ...when(has(h, 'C02', 'C03', 'C04'), 'Make sure every call reaches a person or an AI receptionist, day and night.'),
      ...when(has(h, 'C08', 'C15'), 'Reply to new web enquiries within five minutes.'),
      ...when(has(h, 'C14'), 'Keep every lead in one system.'),
      ...when(has(h, 'C16'), 'Follow up open quotes two to three times over two weeks.'),
    ],
    actionImpact: 'Wins more of the enquiries you already receive.',
  },
  {
    key: 'trust', findings: ['C10'], compareRow: 'trust', impact: 1.0,
    title: () => 'Show more proof that homeowners can trust you',
    why: () => 'Customers are letting someone into their home. Licences, insurance, reviews and guarantees near your buttons help them choose you.',
    improve: (c) => {
      const t = c.profile?.trust;
      const missing = t ? [...when(!t.licence, 'licence number'), ...when(!t.insurance, 'insurance'), ...when(!t.reviews, 'customer reviews'), ...when(!t.guarantee, 'guarantee or warranty')] : [];
      return [missing.length ? `Add what we did not find, if you have it: ${list(missing)}.` : 'Show your licence, insurance, reviews and guarantee together.', 'Place it close to your call and booking buttons.'];
    },
    actionImpact: 'Gives visitors the confidence to enquire.',
  },
  {
    key: 'emergency', findings: ['C13'], compareRow: 'emergency', impact: 1.1,
    title: () => 'Make your emergency service offer clear',
    why: () => 'Emergency repair searches come from people ready to hire now. A clear message tells them you can help.',
    improve: () => ['If you offer emergency or after-hours service, say so at the top of the homepage and on repair pages.', 'State the hours and put the phone number beside the message.'],
    actionImpact: 'Attracts urgent, high-intent repair calls.',
  },
  {
    key: 'offer_details', findings: ['C11'], impact: 0.8,
    title: () => 'Answer cost and coverage questions up front',
    why: () => 'Homeowners want to know if you serve their area and what their options are before they call.',
    improve: (c) => {
      const missing = [...when(c.profile?.freeEstimate === false, 'free estimates or how pricing works'), ...when(c.profile?.financing === false, 'financing')];
      return [missing.length ? `Add information on ${list(missing)}, if you offer it.` : 'Show your service area, estimate offer and financing together.', 'List the towns you serve in plain text.'];
    },
    actionImpact: 'Removes doubts that stop visitors from enquiring.',
  },
  {
    key: 'mobile_speed', findings: ['F21', 'C12', 'F22'], compareRow: 'secure_mobile', impact: 1.2,
    title: (_c, h) => (has(h, 'F21', 'C12') ? 'Speed up your website on phones' : 'Make your website secure and mobile-ready'),
    why: () => 'Many urgent HVAC searches happen on a phone. A slow or awkward page loses the visitor before they see your number.',
    improve: (_c, h) => [...when(has(h, 'F21', 'C12'), 'Compress large images and remove scripts you do not need.', 'Test the homepage and main service pages again after each change.'), ...when(has(h, 'F22'), 'Serve every page over HTTPS and fix the mobile layout.')],
    actionImpact: 'Keeps more mobile visitors long enough to call.',
  },
  {
    key: 'google_understanding', findings: ['F13', 'F14', 'F23', 'F24', 'F25', 'nap_phone', 'nap_website'], impact: 1.0,
    title: (_c, h) => (has(h, 'F13', 'F14', 'F23', 'F24') ? 'Help Google understand your services and area' : has(h, 'nap_website', 'nap_phone') ? 'Match your details on Google and your website' : 'Fix broken links on your website'),
    why: () => 'Google has to understand what you do and where you work before it can show you to nearby homeowners.',
    improve: (c, h) => [
      ...when(has(h, 'F13', 'F14'), `Name the service and ${c.city ?? 'your city'} in the title, description and main heading of each key page.`),
      ...when(has(h, 'F23'), 'Make sure Google can list every key page, and submit a sitemap in Google Search Console.'),
      ...when(has(h, 'F24'), 'Add business and service details code (schema) for your company.'),
      ...when(has(h, 'nap_website', 'nap_phone'), 'Check that the phone number and website on your Google listing are the ones you want customers to use.'),
      ...when(has(h, 'F25'), 'Fix or remove broken links.'),
    ],
    actionImpact: 'Makes it easier for Google to show you for local HVAC searches.',
  },
  {
    key: 'content', findings: ['F17', 'F28'], impact: 0.8,
    title: () => 'Add helpful detail homeowners look for',
    why: () => 'Clear answers about costs, repair or replace decisions and maintenance bring in visitors early and build trust before they call.',
    improve: (_c, h) => [...when(has(h, 'F17'), 'Expand thin pages with what the service includes, common problems and local proof.'), ...when(has(h, 'F28'), 'Publish short answers to the questions customers ask most.'), 'Link each article to the matching service page.'],
    actionImpact: 'Brings in homeowners who are still deciding.',
  },
  {
    key: 'ai_assistants', findings: ['F29'], impact: 0.5,
    title: () => 'Get recommended by AI assistants',
    why: () => 'Some homeowners now ask AI assistants who to call. These tools repeat what they find on Google, directories and your website.',
    improve: () => ['Use the same name, phone number, service area and hours on Google, directories and your website.', 'Describe your services and towns in plain text on your website.'],
    actionImpact: 'Adds a growing way for customers to discover you.',
  },
  {
    key: 'maps_visibility', findings: ['F18', 'F19', 'F20', 'F26'], impact: 1.5,
    title: (c) => `Improve your visibility on Google Maps and Search${inCity(c)}`,
    why: () => 'Businesses near the top of local results are seen first by homeowners who are ready to hire.',
    improve: () => ['Keep your Google profile active with reviews, photos and updates.', 'Strengthen the service and location pages for the searches you want to win.'],
    actionImpact: 'Puts you in front of more local customers.',
  },
  {
    key: 'search_growth', findings: ['F27'], impact: 0.8,
    title: () => 'Win more visitors from Google',
    why: () => 'Fewer visitors from Google means fewer chances to win calls and bookings.',
    improve: () => ['Review which service pages lost visitors or stopped growing, and update them first.'],
    actionImpact: 'Protects the enquiries you get from search.',
  },
];

/** Weight of a supporting (unscored) observation when ranking themes. It never affects scores. */
const UNSCORED_WEIGHT = 0.5;

export function rankThemes(findings: GrowthFinding[]): { theme: Theme; hit: GrowthFinding[]; rank: number }[] {
  const open = new Map(findings.filter((f) => f.status === 'needs_improvement' || f.status === 'needs_attention').map((f) => [f.id, f]));
  const lostOf = (f: GrowthFinding) => (f.scored ? f.assessed - f.earned : UNSCORED_WEIGHT);
  return THEMES.map((theme) => {
    const hit = theme.findings
      .flatMap((id) => open.get(id) ?? [])
      .filter((f) => !theme.humanOnly || f.source.type === 'reviewer' || f.source.type === 'owner')
      .sort((a, b) => lostOf(b) - lostOf(a));
    // Points lost x customer-acquisition impact, with confirmed failures ahead of partial gaps.
    const rank = hit.reduce((n, f) => n + lostOf(f) * (f.status === 'needs_attention' ? 1.25 : 1), 0) * theme.impact;
    return { theme, hit, rank };
  })
    .filter((r) => r.hit.length > 0)
    .sort((a, b) => b.rank - a.rank);
}

export function buildOpportunities(findings: GrowthFinding[], ctx: Ctx): { opportunities: GrowthOpportunity[]; actionPlan: GrowthAction[] } {
  const ranked = rankThemes(findings);
  const opportunities = ranked.slice(0, 3).map(({ theme, hit }): GrowthOpportunity => {
    const row = ctx.comparison.rows.find((r) => r.key === theme.compareRow && r.outcome === 'behind');
    return {
      theme: theme.key,
      title: theme.title(ctx, hit),
      whatWeFound: [...hit.slice(0, 3).map((f) => f.finding), ...(row?.detail ? [row.detail] : [])].join(' '),
      whyItMatters: theme.why(ctx),
      whatToImprove: theme.improve(ctx, hit),
      relatedFindings: hit.map((f) => f.id),
    };
  });
  const actionPlan = ranked.slice(0, 5).map(({ theme, hit, rank }, i): GrowthAction => ({
    priority: i + 1,
    level: rank >= 8 ? 'High' : rank >= 2.5 ? 'Medium' : 'Low',
    title: theme.title(ctx, hit),
    explanation: theme.improve(ctx, hit)[0]!,
    impact: theme.actionImpact,
    relatedFinding: hit[0]!.title,
    relatedFindings: hit.map((f) => f.id),
  }));
  return { opportunities, actionPlan };
}
