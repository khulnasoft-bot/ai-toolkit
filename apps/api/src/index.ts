import {
  createControlPlane,
  createInMemoryTaskStore,
  createPostgresTaskStore,
} from '@ai-toolkit/control-plane';
import { createApiServer } from './server';
import { createPublisherFromEnv } from './publisher';
import { startOutboxFromEnv } from './events';

const port = Number(process.env.AITK_API_PORT ?? process.env.PORT ?? 8787);
const token = process.env.AITK_API_TOKEN;
const databaseUrl = process.env.DATABASE_URL;

async function main(): Promise<void> {
  // Durable store when DATABASE_URL is set (requires infra/database migrations);
  // in-memory otherwise — development only.
  const store = databaseUrl
    ? createPostgresTaskStore({ connectionString: databaseUrl })
    : createInMemoryTaskStore();

  // Authorized publication is opt-in: configured via AITK_VERIFICATION_PUBLIC_KEY*
  // + AITK_GIT_PROVIDER (+ GitHub credentials). Unconfigured → publish returns
  // publication_unavailable (503).
  const publication = await createPublisherFromEnv();

  // Transactional outbox relay: delivers domain events to configured
  // transport(s) when DATABASE_URL + AITK_EVENTS_* are set.
  const outbox = startOutboxFromEnv();

  const controlPlane = createControlPlane({
    store,
    producer: { service: 'api', identity: `api-${process.pid}` },
    publisher: publication?.publisher,
    repositoryPathFor: publication?.repositoryPathFor,
  });

  const server = createApiServer({ controlPlane, token });

  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(
      `aitk api listening on http://localhost:${port}` +
        (publication ? ' (publication enabled)' : '') +
        (outbox ? ' (outbox relay running)' : ''),
    );
  });
}

void main();
