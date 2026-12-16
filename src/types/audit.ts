/** Audit statuses and allowed transitions (brief section 5). */

export const AUDIT_STATUSES = ['new', 'collecting', 'in_review', 'approved', 'sent'] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

/**
 * Forward-only flow. Mirrors the audit_status_transitions table seeded by migration 0001;
 * a unit test keeps the two in step, and the database trigger enforces the table version.
 */
export const AUDIT_STATUS_TRANSITIONS: Readonly<Record<AuditStatus, readonly AuditStatus[]>> = {
  new: ['collecting'],
  collecting: ['in_review'],
  in_review: ['approved'],
  approved: ['sent'],
  sent: [],
};

export function canTransition(from: AuditStatus, to: AuditStatus): boolean {
  return AUDIT_STATUS_TRANSITIONS[from].includes(to);
}

export const isAuditStatus = (v: unknown): v is AuditStatus => typeof v === 'string' && (AUDIT_STATUSES as readonly string[]).includes(v);
