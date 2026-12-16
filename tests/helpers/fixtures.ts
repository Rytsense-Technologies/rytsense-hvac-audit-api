/** A valid landing page submission (exact field names from the reference form). */
export function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gbp_link: 'https://maps.app.goo.gl/Xy12AbCdEf34',
    no_gbp: false,
    website: 'northsideheatingandair.com',
    name: 'Dana Rivera',
    email: 'dana@northsideheating.example',
    phone: '(614) 555-0142',
    consent: true,
    ...overrides,
  };
}

let counter = 0;
/** A valid body that differs from every other call (avoids duplicate-window replays). */
export function uniqueBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  counter += 1;
  return validBody({ email: `owner${counter}.${Date.now()}@hvac.example`, ...overrides });
}
