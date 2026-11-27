import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createIdentityVerifier } from './identity.js';
import { readConfig } from './config.js';
import { createDatabase } from './db.js';
import { startBreakfastPublishScheduler, startDailyVerseScheduler } from './cron.js';
import { startBreakfastNotificationWorker } from './breakfast-notifications.js';

const config = readConfig();
const pool = createDatabase(config);
const app = createApp({ config, pool, verifyIdentity: createIdentityVerifier(config) });
const dailyVerseScheduler = startDailyVerseScheduler();
const breakfastPublishScheduler = startBreakfastPublishScheduler(pool);
const breakfastNotifications = startBreakfastNotificationWorker(pool, config.EXPO_PUSH_ACCESS_TOKEN);
const server = serve({ fetch: app.fetch, hostname: config.HOST, port: config.PORT }, () => {
  console.log(`API Koinonia prête sur le port ${config.PORT}. Identité : Neon Auth.`);
});
const stop = () => {
  dailyVerseScheduler.stop();
  breakfastPublishScheduler.stop();
  breakfastNotifications.stop();
  server.close(async () => { process.exit(0); });
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
