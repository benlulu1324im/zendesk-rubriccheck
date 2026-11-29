import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { FirestoreRepository } from './db/firestoreRepository.js';
import { SqliteRepository, type Repository } from './db/repository.js';

const config = loadConfig();
const repo: Repository =
  config.dbDriver === 'firestore'
    ? new FirestoreRepository({
        projectId: config.gcpProjectId || undefined,
        databaseId: config.firestoreDatabaseId,
      })
    : new SqliteRepository(config.sqlitePath);

const app = createApp({ config, repo });

serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log(
      `[RubricCheck QA] Backend listening on http://localhost:${info.port} (db=${config.dbDriver}${config.dbDriver === 'firestore' ? `/${config.firestoreDatabaseId}` : ''}, paddle=${config.paddleEnv}, model=${config.geminiDecisionModel}, devMode=${config.zendeskDevMode})`,
    );
  },
);
