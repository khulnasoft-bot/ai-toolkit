import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresReplayProtection } from './pg-replay-protection';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('postgres replay protection', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query(
      "delete from publication_reservations where publication_id like 'pub_pg_%'",
    );
  });

  afterAll(async () => {
    await pool.query(
      "delete from publication_reservations where publication_id like 'pub_pg_%'",
    );
    await pool.end();
  });

  it('reserves each manifest/approval at most once across instances', async () => {
    const a = createPostgresReplayProtection({ pool });
    const b = createPostgresReplayProtection({ pool });

    expect(await a.reserveManifest('man_1', 'pub_pg_1')).toBe(true);
    expect(await b.reserveManifest('man_1', 'pub_pg_2')).toBe(false);
    expect(await a.reserveApproval('appr_1', 'pub_pg_1')).toBe(true);
    expect(await b.reserveApproval('appr_1', 'pub_pg_2')).toBe(false);
    // Different refs reserve independently.
    expect(await b.reserveManifest('man_2', 'pub_pg_2')).toBe(true);

    await a.releaseReservation('pub_pg_1');
    await a.releaseReservation('pub_pg_2');
    await a.close();
    await b.close();
  });

  it('completed publications keep permanent reservations', async () => {
    const rp = createPostgresReplayProtection({ pool });
    await rp.reserveManifest('man_done', 'pub_pg_done');
    await rp.completePublication('pub_pg_done');
    await rp.releaseReservation('pub_pg_done');

    expect(await rp.reserveManifest('man_done', 'pub_pg_other')).toBe(false);
    await rp.close();
  });
});
