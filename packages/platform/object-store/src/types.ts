/**
 * Immutable object storage port for platform artifacts (repository indexes,
 * snapshots, patches). Objects are content-addressed by callers; `put`
 * always reports the sha256 of the stored bytes so callers can verify
 * integrity without re-reading.
 */
export interface PutObjectInput {
  /** Store-relative key, e.g. `indexes/repo_1/<sha>/<hash>.json`. */
  key: string;
  body: Uint8Array | string;
  contentType?: string;
}

export interface StoredObject {
  /** Opaque locator, e.g. `s3://bucket/key` or `file:///abs/path`. */
  uri: string;
  key: string;
  sha256: string;
  sizeBytes: number;
  contentType?: string;
}

export interface ObjectStore {
  put(input: PutObjectInput): Promise<StoredObject>;
  /** Returns undefined when the key does not exist. */
  get(
    key: string,
  ): Promise<{ body: Uint8Array; contentType?: string } | undefined>;
  exists(key: string): Promise<boolean>;
}
