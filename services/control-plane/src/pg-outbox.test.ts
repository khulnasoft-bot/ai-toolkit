import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { EventEnvelope } from '@ai-toolkit/platform-contracts';
import { createOutboxRelay, type EventTransport } from './outbox-relay';
import { createPostgresOutbox } from './pg-outbox';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('pg outbox (generic producer)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('appends non-task aggregate events and relay delivers them', async () => {
    const outbox = createPostgresOutbox({ connectionString: databaseUrl });
    const event: EventEnvelope = {
      eventId: `evt_outbox_${Date.now()}`,
      eventType: 'verification.completed',
      schemaVersion: '1.0',
      occurredAt: new Date().toISOString(),
      aggregateType: 'verification',
      aggregateId: `ver_${Date.now()}`,
      correlationId: 'corr_1',
      producer: { service: 'verification-service', identity: 'test' },
      payload: { ok: true },
    };

    await outbox.append([event]);
    await outbox.close();

    const received: EventEnvelope[] = [];
    const transport: EventTransport = {
      publish: async e => {
        received.push(e);
      },
    };
    const relay = createOutboxRelay({
      connectionString: databaseUrl,
      transport,
      batchSize: 500,
    });
    try {
      await relay.drain();
      expect(
        received.some(
          e =>
            e.eventId === event.eventId &&
            e.aggregateType === 'verification' &&
            e.eventType === 'verification.completed',
        ),
      ).toBe(true);
      const countBefore = received.length;
      await relay.drain();
      expect(received.length).toBe(countBefore); // published_at prevents redelivery
    } finally {
      await relay.close();
    }
  });
});
