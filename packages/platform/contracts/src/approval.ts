/**
 * Human/system approval bound to an exact candidate (blueprint `07` §7.6).
 * `candidateTreeSha` is required; the repository/base/branch fields bind the
 * approval to a specific publication target. When
 * `task.approvalPolicy.publicationRequiresApproval` is true the publisher
 * requires the approval to be *fully bound*: repositoryId, baseSha,
 * targetBranch, an expiry and a nonce must all be present and match the
 * manifest — a partially bound approval is rejected. Approval ids are
 * single-use — a consumed approval cannot authorize a second publication.
 */
export interface PublicationApproval {
  approvalId: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt?: string;
  /** Must equal manifest.repository.candidateTreeSha. */
  candidateTreeSha: string;
  /** When set, must equal manifest.repository.repositoryId. Required for
   *  publication when approval is mandatory. */
  repositoryId?: string;
  /** When set, must equal manifest.repository.baseSha. Required for
   *  publication when approval is mandatory. */
  baseSha?: string;
  /** When set, must equal manifest.publication.targetBranch. Required for
   *  publication when approval is mandatory. */
  targetBranch?: string;
  /** Single-use nonce; required for publication when approval is mandatory. */
  nonce?: string;
  scope?: string[];
}
