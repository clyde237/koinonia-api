import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readConfig } from './config.js';
import { createDatabase } from './db.js';
import { createAdminAuth } from './admin-auth.js';
import { temporaryPassword } from './admin.js';
import { z } from 'zod';
import { networkFailureCode } from './service-errors.js';

async function bootstrap() {
const config = readConfig();
const pool = createDatabase(config);
const auth = createAdminAuth(config);
const email = z.email().parse(process.argv[2]).toLowerCase();
const path = join(config.DATA_DIR, 'first-admin-independent.json');
const exists = await pool.query("SELECT id, email FROM koinonia_admin_auth_users WHERE role = 'owner'", [], { retryRead: true });
if (exists.rowCount) {
  console.log('Le responsable administratif indépendant est déjà configuré.');
} else {
  const previous = await readFile(path, 'utf8').then(raw => JSON.parse(raw)).catch(() => null);
  const password = previous?.email === email && typeof previous.password === 'string' ? previous.password : temporaryPassword();
  await mkdir(config.DATA_DIR, { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ email, password }, null, 2) + '\n', { mode: 0o600 });
  const result = await auth.api.createUser({ body: { email, password, name: 'Administrateur Koinonia', role: 'owner', data: { emailVerified: true } } });
  await writeFile(path, JSON.stringify({ email, password, userId: result.user.id, independentAccount: true }, null, 2) + '\n', { mode: 0o600 });
  console.log('Responsable administratif indépendant créé. Le compte mobile est conservé.');
  console.log('Identifiants temporaires enregistrés dans ' + path);
}

}
bootstrap().catch(error => {
  console.error('Initialisation administrateur impossible.', { type: error instanceof Error ? error.name : 'Error', networkCode: networkFailureCode(error) });
  process.exitCode = 1;
});
