/**
 * robots.txt rules for the instant audit crawler (RFC 9309 subset, no I/O).
 *
 * The group for our product token wins over the "*" group. Within a group the longest
 * matching rule decides; on a tie Allow wins. "*" matches any run of characters and a
 * trailing "$" anchors the end of the path. Lines we do not understand are ignored.
 */
export const ROBOTS_PRODUCT_TOKEN = 'rytsense-hvac-audit';

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface RobotsPolicy {
  /** 'parsed': rules from a readable file; 'allow_all': no usable file (4xx, unreadable);
   *  'disallow_all': the file could not be fetched (5xx, 429, timeout), per RFC 9309. */
  mode: 'parsed' | 'allow_all' | 'disallow_all';
  rules: RobotsRule[];
  sitemaps: string[];
}

export const ALLOW_ALL: RobotsPolicy = { mode: 'allow_all', rules: [], sitemaps: [] };
export const DISALLOW_ALL: RobotsPolicy = { mode: 'disallow_all', rules: [], sitemaps: [] };

export function parseRobots(txt: string, token = ROBOTS_PRODUCT_TOKEN): RobotsPolicy {
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  const sitemaps: string[] = [];
  let current: { agents: string[]; rules: RobotsRule[] } | null = null;
  let lastWasAgent = false;

  for (const raw of txt.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === 'sitemap') {
      if (value && sitemaps.length < 5) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if ((key === 'allow' || key === 'disallow') && current) {
      // An empty Disallow means "allow everything" and adds no rule.
      if (value) current.rules.push({ allow: key === 'allow', pattern: value });
    }
  }

  const own = groups.filter((g) => g.agents.some((a) => a !== '*' && token.toLowerCase().includes(a)));
  const chosen = own.length ? own : groups.filter((g) => g.agents.includes('*'));
  return { mode: 'parsed', rules: chosen.flatMap((g) => g.rules), sitemaps };
}

function patternToRegExp(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** Is this URL (path + query) allowed for our crawler? */
export function isAllowed(policy: RobotsPolicy, url: string): boolean {
  if (policy.mode === 'allow_all') return true;
  if (policy.mode === 'disallow_all') return false;
  let target: string;
  try {
    const u = new URL(url);
    target = `${u.pathname}${u.search}`;
  } catch {
    return false;
  }
  if (target === '/robots.txt') return true;
  let best: RobotsRule | null = null;
  for (const rule of policy.rules) {
    if (!patternToRegExp(rule.pattern).test(target)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}
