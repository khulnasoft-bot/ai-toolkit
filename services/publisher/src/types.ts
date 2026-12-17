import type {
  PublicationApproval,
  RepositoryRef,
  TaskSpec,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';

export type { PublicationApproval };

export const PUBLISHER_SCHEMA_VERSION = '1.0' as const;

/**
 * Atomic replay protection for publications. Implementations must make
 * `reserve*` atomic across processes (e.g. a unique constraint in Postgres):
 * a reservation succeeds at most once per id, `completePublication` marks the
 * reservation permanent, and `releaseReservation` frees it so an interrupted
 * publication can be retried safely.
 */
export interface ReplayProtectionPort {
  /** Reserve a manifest for publication; false if already reserved/completed. */
  reserveManifest(manifestId: string, publicationId: string): Promise<boolean>;
  /** Reserve an approval for publication; false if already consumed. */
  reserveApproval(approvalId: string, publicationId: string): Promise<boolean>;
  /** Mark a publication finished; its reservations become permanent. */
  completePublication(publicationId: string): Promise<void>;
  /** Release a reservation after a failed publication attempt. */
  releaseReservation(publicationId: string): Promise<void>;
}

export interface PublishRequest {
  task: TaskSpec;
  manifest: VerificationManifest;
  /**
   * Local repository checkout/clone used to materialize a clean verification
   * worktree and to push the candidate branch. The publisher never reads the
   * agent-owned workspace — the candidate is the immutable patch artifact.
   */
  repositoryPath: string;
  /**
   * Canonical candidate diff captured when the manifest was issued. Its
   * sha256 must equal manifest.candidate.patchSha256; the publisher applies
   * it to a fresh worktree at the pinned base SHA and recomputes the tree.
   */
  candidatePatch: string;
  /** Required when task.approvalPolicy.publicationRequiresApproval. */
  approval?: PublicationApproval;
}

export interface DraftPr {
  prId: string;
  url?: string;
  number?: number;
  headBranch: string;
  baseBranch: string;
  title: string;
  draft: true;
  createdAt: string;
}

export type PublishRejection =
  | 'manifest_schema_invalid'
  | 'manifest_signature_invalid'
  | 'manifest_replay'
  | 'manifest_expired'
  | 'verification_not_passed'
  | 'candidate_mismatch'
  | 'base_changed'
  | 'approval_missing'
  | 'approval_mismatch'
  | 'approval_replay'
  | 'approval_expired'
  | 'provider_error';

export type PublishResult =
  | { ok: true; pr: DraftPr; auditEventId: string }
  | { ok: false; reason: PublishRejection; detail?: string };

/**
 * Git provider port — the publisher talks to this, never to agent code.
 * `LocalGitProvider` implements it against a local checkout + bare remote
 * (dev/test only — it does not create a real remote PR); a GitHub App
 * adapter implements the same port in production.
 */
export interface GitProviderPort {
  /** Push the candidate as a new branch and open a draft PR. */
  createDraftPr(input: {
    repositoryPath: string;
    headBranch: string;
    baseBranch: string;
    /** Pinned base commit; provider must not substitute a moved branch head. */
    baseSha: string;
    /** When set, provider must verify the staged tree hash before committing. */
    expectedTreeSha?: string;
    title: string;
    body: string;
    /** Unified diff to apply on top of baseSha. */
    patch: string;
    /**
     * Repository coordinates from the task spec. Hosted providers (GitHub)
     * require it to address the remote; the local provider ignores it.
     */
    repository?: RepositoryRef;
  }): Promise<DraftPr>;
}

export interface Publisher {
  publish(request: PublishRequest): Promise<PublishResult>;
}
