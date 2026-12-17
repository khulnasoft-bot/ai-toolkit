/**
 * Durable human-intervention request (blueprint `06` §4 approval binding,
 * `07` §7.6). A request snapshots the exact publication target observed when
 * the request was created; a decision must re-validate that binding against
 * the *current* verified manifest — if the candidate changed, the request is
 * stale and cannot be approved.
 *
 * Lifecycle: `pending → approved | rejected | expired | cancelled`. Expiry is
 * lazy — `pending` requests past `expiresAt` transition to `expired` on read
 * or decision, emitting `approval.expired`.
 */
export const APPROVAL_REQUEST_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
] as const;

export type ApprovalRequestStatus = (typeof APPROVAL_REQUEST_STATUSES)[number];

export type ApprovalRequestAction = 'publication';

export interface ApprovalRequest {
  requestId: string;
  taskId: string;
  action: ApprovalRequestAction;
  status: ApprovalRequestStatus;
  /** Snapshot of the verified manifest's publication target at request time. */
  repositoryId?: string;
  baseSha?: string;
  candidateTreeSha?: string;
  targetBranch?: string;
  manifestId?: string;
  requestedBy?: string;
  requestedAt: string;
  /** Deadline for a decision; past this the request lazily expires. */
  expiresAt?: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionReason?: string;
  /** Set when `approved` — links to the granted `PublicationApproval`. */
  approvalId?: string;
}

/** Input for `decideApprovalRequest`. */
export interface ApprovalRequestDecision {
  decision: 'approved' | 'rejected';
  decidedBy: string;
  reason?: string;
  /**
   * Approval validity window granted on approval. The publisher requires a
   * fully bound approval (including `expiresAt`) when approval is mandatory;
   * the service defaults this when omitted.
   */
  expiresAt?: string;
  scope?: string[];
}
