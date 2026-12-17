import type { EventEnvelope } from '@ai-toolkit/platform-contracts';
import type { EventTransport } from './outbox-relay';

/**
 * Concrete `EventTransport` implementations for the outbox relay
 * (architecture blueprint: outbox → consumers). All transports must throw on
 * failure so the relay leaves the row unpublished for at-least-once retry.
 */

/** Dev transport: acknowledges every event without delivery. */
export function createLoggingTransport(
  log: (event: EventEnvelope) => void = () => undefined,
): EventTransport {
  return {
    async publish(event) {
      log(event);
    },
  };
}

/** Minimal in-process pub/sub for same-process consumers (e.g. SSE push). */
export interface EventSink {
  (event: EventEnvelope): void;
}

/**
 * Delivers events to registered in-process sinks. Sinks that throw are
 * isolated — one bad consumer cannot block delivery to the others, but a
 * throwing sink is reported via `onSinkError` (default: swallow, matching
 * fire-and-forget semantics; the outbox row is still marked published).
 */
export function createEmitterTransport(options?: {
  onSinkError?: (err: unknown, event: EventEnvelope) => void;
}): EventTransport & {
  subscribe(sink: EventSink): () => void;
} {
  const sinks = new Set<EventSink>();
  return {
    subscribe(sink) {
      sinks.add(sink);
      return () => sinks.delete(sink);
    },
    async publish(event) {
      for (const sink of sinks) {
        try {
          sink(event);
        } catch (err) {
          options?.onSinkError?.(err, event);
        }
      }
    },
  };
}

/** Fans an event out to several transports; first failure aborts the rest. */
export function createBroadcastTransport(
  transports: EventTransport[],
): EventTransport {
  return {
    async publish(event) {
      for (const t of transports) await t.publish(event);
    },
  };
}

/**
 * Composite transport for the common outbox pattern: durable fan-out plus an
 * optional in-process emitter (e.g. SSE). Fan-out failures propagate so the
 * relay retries; local sink errors are isolated by the emitter transport.
 */
export function createOutboxTransport(options: {
  durable: EventTransport[];
  local?: EventTransport;
}): EventTransport {
  const durable =
    options.durable.length === 1
      ? options.durable[0]
      : createBroadcastTransport(options.durable);
  if (!options.local) return durable;
  return {
    async publish(event) {
      await durable.publish(event);
      await options.local!.publish(event);
    },
  };
}

export interface WebhookTransportOptions {
  /** Endpoint receiving `POST <url>` with the EventEnvelope as JSON. */
  url: string;
  headers?: Record<string, string>;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetch?: typeof fetch;
}

/**
 * HTTP webhook transport: POSTs each envelope as `application/json`.
 * Non-2xx responses and network errors throw, so the relay retries.
 * Consumers must deduplicate on `eventId` (at-least-once delivery).
 */
export function createWebhookTransport(
  options: WebhookTransportOptions,
): EventTransport {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    async publish(event) {
      const res = await doFetch(options.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`webhook transport: ${options.url} → ${res.status}`);
      }
    },
  };
}
