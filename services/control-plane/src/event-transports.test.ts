import { describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '@ai-toolkit/platform-contracts';
import {
  createBroadcastTransport,
  createEmitterTransport,
  createLoggingTransport,
  createWebhookTransport,
} from './event-transports';

function envelope(eventId = 'evt_1'): EventEnvelope {
  return {
    eventId,
    eventType: 'task.submitted',
    schemaVersion: '1.0',
    occurredAt: new Date().toISOString(),
    aggregateType: 'task',
    aggregateId: 'task_1',
    correlationId: 'corr_1',
    producer: { service: 'test', identity: 't' },
    payload: {},
  };
}

describe('event transports', () => {
  it('logging transport acknowledges events', async () => {
    const seen: string[] = [];
    const t = createLoggingTransport(e => seen.push(e.eventId));
    await t.publish(envelope('evt_a'));
    expect(seen).toEqual(['evt_a']);
  });

  it('emitter transport fans out to subscribers and unsubscribes', async () => {
    const t = createEmitterTransport();
    const a: string[] = [];
    const b: string[] = [];
    const offA = t.subscribe(e => a.push(e.eventId));
    t.subscribe(e => b.push(e.eventId));
    await t.publish(envelope('evt_1'));
    expect(a).toEqual(['evt_1']);
    expect(b).toEqual(['evt_1']);
    offA();
    await t.publish(envelope('evt_2'));
    expect(a).toEqual(['evt_1']);
    expect(b).toEqual(['evt_1', 'evt_2']);
  });

  it('emitter transport isolates throwing sinks', async () => {
    const errors: unknown[] = [];
    const t = createEmitterTransport({ onSinkError: e => errors.push(e) });
    const ok: string[] = [];
    t.subscribe(() => {
      throw new Error('bad sink');
    });
    t.subscribe(e => ok.push(e.eventId));
    await t.publish(envelope('evt_1'));
    expect(ok).toEqual(['evt_1']);
    expect(errors).toHaveLength(1);
  });

  it('broadcast transport publishes to all transports in order', async () => {
    const order: string[] = [];
    const t = createBroadcastTransport([
      { publish: async () => void order.push('a') },
      { publish: async () => void order.push('b') },
    ]);
    await t.publish(envelope());
    expect(order).toEqual(['a', 'b']);
  });

  it('broadcast transport propagates failures', async () => {
    const t = createBroadcastTransport([
      { publish: async () => {} },
      {
        publish: async () => {
          throw new Error('downstream down');
        },
      },
    ]);
    await expect(t.publish(envelope())).rejects.toThrow('downstream down');
  });

  it('webhook transport POSTs the envelope and throws on non-2xx', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const okFetch = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), body: String(init.body) });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const t = createWebhookTransport({
      url: 'https://hooks.example.com/evt',
      fetch: okFetch,
    });
    await t.publish(envelope('evt_wh'));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://hooks.example.com/evt');
    expect(JSON.parse(calls[0].body).eventId).toBe('evt_wh');

    const failFetch = vi.fn(
      async () => new Response('nope', { status: 500 }),
    ) as unknown as typeof fetch;
    const t2 = createWebhookTransport({
      url: 'https://hooks.example.com/evt',
      fetch: failFetch,
    });
    await expect(t2.publish(envelope())).rejects.toThrow('500');
  });
});
