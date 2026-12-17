export const ARTIFACT_SCHEMA_VERSION = '1.0' as const;

/**
 * Task artifact kinds. `candidate-patch` and `verification-manifest` carry the
 * immutable evidence a publication is bound to; other kinds are extensible.
 */
export type ArtifactKind =
  | 'candidate-patch'
  | 'verification-manifest'
  | 'plan'
  | 'repo-index'
  | 'agent-output'
  | (string & {});

/**
 * Durable artifact record (blueprint `08-data-and-events`). Content is stored
 * inline for small artifacts; large payloads should use `uri` with `sha256`
 * integrity instead.
 */
export interface TaskArtifact {
  schemaVersion: string;
  artifactId: string;
  taskId: string;
  kind: ArtifactKind;
  /** Inline artifact content (e.g. unified diff, manifest JSON). */
  content?: string;
  /** Object-storage reference for large artifacts. */
  uri?: string;
  /** sha256 of the artifact bytes when known. */
  sha256?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
