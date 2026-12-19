import { env, validateProductionSecurityEnv } from './config/env.js';
import { prisma } from './config/db.js';
import { createApp } from './app.js';
import {
  recoverStalledWorkflows,
  runWorkflow,
  startDurableWorkflowWorker,
  stopDurableWorkflowWorker,
} from './services/workflowEngine.js';
import { startSchedulerWorker, stopSchedulerWorker } from './services/schedulerService.js';

// §2.6: Enforce production security env validation at boot (JWT_SECRET + META_TOKEN_ENCRYPTION_KEY)
if (env.nodeEnv === 'production') {
  validateProductionSecurityEnv(env);
}

const app = createApp();

const server = app.listen(env.port, async () => {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'server_started',
      port: env.port,
      node_env: env.nodeEnv,
    })
  );

  try {
    const recovery = await recoverStalledWorkflows();
    if (recovery.recovered > 0) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'workflows_recovered', count: recovery.recovered }));
    }
    startDurableWorkflowWorker();
    startSchedulerWorker({
      intervalMs: 60 * 60 * 1000,
      runWorkflowFn: (wfId) => runWorkflow(wfId, 'scheduler'),
    });
  } catch (err) {
    console.error('Failed to initialize durable workflow worker:', err?.message);
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  stopDurableWorkflowWorker();
  stopSchedulerWorker();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
