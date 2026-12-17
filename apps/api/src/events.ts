import {
  createBroadcastTransport,
  createLoggingTransport,
  createOutboxRelay,
  createWebhookTransport,
  type EventTransport,
} from '@ai-toolkit/control-plane';

/**
 * Outbox relay startup for the API process (P3). Enabled only when
 * `DATABASE_URL` is set; the transport is selected by env:
 *
 * - `AITK_EVENTS_WEBHOOK_URL` — POST each envelope to the endpoint
 *   (at-least-once; consumers dedupe on `eventId`).
 * - `AITK_EVENTS_LOG=1` — dev transport that acknowledges and logs.
 * - unset — no relay is started (events still accumulate in `outbox_events`).
 *
 * Returns the running relay, or `undefined` when disabled. Callers should
 * `close()` it on shutdown.
 */
export function startOutboxFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { stop(): void; close(): Promise<void> } | undefined {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) return undefined;

  const transports: EventTransport[] = [];
  if (env.AITK_EVENTS_WEBHOOK_URL) {
    transports.push(
      createWebhookTransport({
        url: env.AITK_EVENTS_WEBHOOK_URL,
        headers: env.AITK_EVENTS_WEBHOOK_HEADERS
          ? (JSON.parse(env.AITK_EVENTS_WEBHOOK_HEADERS) as Record<
              string,
              string
            >)
          : undefined,
      }),
    );
  }
  if (env.AITK_EVENTS_LOG === '1') {
    transports.push(
      createLoggingTransport(event => {
        // eslint-disable-next-line no-console
        console.log(`[outbox] ${event.eventType} ${event.aggregateId}`);
      }),
    );
  }
  if (transports.length === 0) return undefined;

  const transport =
    transports.length === 1
      ? transports[0]
      : createBroadcastTransport(transports);
  const relay = createOutboxRelay({
    connectionString: databaseUrl,
    transport,
    intervalMs: Number(env.AITK_OUTBOX_INTERVAL_MS ?? 1000),
  });
  relay.start();
  return relay;
}
