import { createHash } from 'node:crypto';
import type { ObjectStore } from './types';

/**
 * Remote execution cache (roadmap Phase 5) backed by an `ObjectStore`.
 *
 * Entries are content-addressed: the storage key is derived from a
 * canonical hash of `{tenantId, namespace, toolchain, inputs}`, so a hit
 * requires *all* relevant inputs — including the toolchain fingerprint —
 * to match exactly. Tenants are segregated both by key hash (tenantId is
 * part of it) and by a hashed key prefix.
 *
 * Integrity: every envelope stores `valueSha256` over the canonical value
 * serialization. `get` recomputes the key hash from the stored key and
 * verifies the value digest — corrupted or tampered entries are rejected
 * as misses (fail closed, never serve bad data).
 *
 * Staleness: callers may set `expiresAt`; expired entries miss. Producer
 * identity (`producer`) is recorded for provenance but fencing is the
 * caller's concern — pair with lease/fencing checks for worker outputs.
 */

export const CACHE_SCHEMA_VERSION = '1.0' as const;

export interface CacheKeyInput {
  /** Logical cache partition, e.g. 'repo-index', 'verification-check'. */
  namespace: string;
  /** Toolchain fingerprint that must match for a hit — e.g.
   *  `{ node: '20.x', pnpm: '9.x', lockfileSha256: '…' }`. */
  toolchain?: Record<string, string>;
  /** Arbitrary JSON inputs the cached value depends on. */
  inputs?: unknown;
}

export interface CacheEntry<T = unknown> {
  value: T;
  keyHash: string;
  createdAt: string;
  producer?: string;
  expiresAt?: string;
}

export interface CacheSetOptions {
  /** ISO timestamp after which the entry misses. */
  expiresAt?: string;
  /** Worker/service identity recorded for provenance. */
  producer?: string;
  /** Clock override (tests). */
  now?: () => Date;
}

export interface RemoteCache {
  get<T = unknown>(key: CacheKeyInput): Promise<CacheEntry<T> | undefined>;
  set<T = unknown>(
    key: CacheKeyInput,
    value: T,
    options?: CacheSetOptions,
  ): Promise<{ keyHash: string }>;
}

interface CacheEnvelope {
  schemaVersion: string;
  keyHash: string;
  key: {
    tenantId: string;
    namespace: string;
    toolchain?: Record<string, string>;
    inputs?: unknown;
  };
  value: unknown;
  valueSha256: string;
  createdAt: string;
  producer?: string;
  expiresAt?: string;
}

/** Deterministic JSON serialization (sorted object keys). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function segment(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'misc';
}

export interface RemoteCacheOptions {
  store: ObjectStore;
  /** Tenant scope — required for isolation; part of every key hash and
   *  the storage prefix. */
  tenantId: string;
  now?: () => Date;
}

export function createRemoteCache(options: RemoteCacheOptions): RemoteCache {
  const { store, tenantId } = options;
  const now = options.now ?? (() => new Date());
  const tenantSegment = sha256(`tenant:${tenantId}`).slice(0, 16);

  function keyHashOf(key: CacheKeyInput): string {
    return sha256(
      canonicalJson({
        tenantId,
        namespace: key.namespace,
        toolchain: key.toolchain ?? {},
        inputs: key.inputs ?? null,
      }),
    );
  }

  function storageKey(key: CacheKeyInput): {
    keyHash: string;
    objectKey: string;
  } {
    const keyHash = keyHashOf(key);
    return {
      keyHash,
      objectKey: `cache/v1/${tenantSegment}/${segment(key.namespace)}/${keyHash}.json`,
    };
  }

  return {
    async get<T>(key: CacheKeyInput): Promise<CacheEntry<T> | undefined> {
      const { keyHash, objectKey } = storageKey(key);
      const object = await store.get(objectKey);
      if (!object) return undefined;
      let envelope: CacheEnvelope;
      try {
        envelope = JSON.parse(
          new TextDecoder().decode(object.body),
        ) as CacheEnvelope;
      } catch {
        return undefined; // corrupt envelope — reject as miss
      }
      if (
        envelope.schemaVersion !== CACHE_SCHEMA_VERSION ||
        envelope.keyHash !== keyHash ||
        // Re-verify the stored key material hashes to the same digest —
        // guards against a swapped/corrupted key section.
        keyHashOf({
          namespace: envelope.key?.namespace ?? '',
          toolchain: envelope.key?.toolchain,
          inputs: envelope.key?.inputs,
        }) !== keyHash ||
        envelope.key?.tenantId !== tenantId
      ) {
        return undefined;
      }
      if (
        typeof envelope.valueSha256 !== 'string' ||
        sha256(canonicalJson(envelope.value)) !== envelope.valueSha256
      ) {
        return undefined; // value tampering — reject as miss
      }
      if (
        envelope.expiresAt &&
        new Date(envelope.expiresAt).getTime() <= now().getTime()
      ) {
        return undefined; // stale — reject as miss
      }
      return {
        value: envelope.value as T,
        keyHash,
        createdAt: envelope.createdAt,
        producer: envelope.producer,
        expiresAt: envelope.expiresAt,
      };
    },

    async set<T>(
      key: CacheKeyInput,
      value: T,
      setOptions: CacheSetOptions = {},
    ): Promise<{ keyHash: string }> {
      const { keyHash, objectKey } = storageKey(key);
      const envelope: CacheEnvelope = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        keyHash,
        key: {
          tenantId,
          namespace: key.namespace,
          toolchain: key.toolchain,
          inputs: key.inputs,
        },
        value,
        valueSha256: sha256(canonicalJson(value)),
        createdAt: now().toISOString(),
        producer: setOptions.producer,
        expiresAt: setOptions.expiresAt,
      };
      await store.put({
        key: objectKey,
        body: JSON.stringify(envelope),
        contentType: 'application/json',
      });
      return { keyHash };
    },
  };
}
