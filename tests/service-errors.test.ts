import test from 'node:test';
import assert from 'node:assert/strict';
import { neon, neonConfig } from '@neondatabase/serverless';
import { configureDatabaseTransport, createDatabase } from '../src/db.js';
import { networkFailureCode, ServiceUnavailableError } from '../src/service-errors.js';

const config = {
  DATABASE_URL: 'postgresql://user:password@ep-test.eu-central-1.aws.neon.tech/test?sslmode=require',
} as Parameters<typeof createDatabase>[0];
const disconnected = () => Object.assign(new TypeError('fetch failed'), {
  cause: Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }),
});

test('network diagnostics find the underlying Neon error without using its message', () => {
  const error = { sourceError: disconnected() };
  assert.equal(networkFailureCode(error), 'ETIMEDOUT');
  assert.equal(networkFailureCode({ code: '42P01', message: 'table missing' }), undefined);
  assert.equal(networkFailureCode({ cause: new AggregateError([
    { code: 'ENETUNREACH' }, { code: 'ETIMEDOUT' },
  ]) }), 'ENETUNREACH');
  const quotaError = Object.assign(
    new Error('Server error (HTTP status 402): {"message":"Your account or project has exceeded the quota. Upgrade your plan to increase limits."}'),
    { name: 'NeonDbError' },
  );
  assert.equal(networkFailureCode(quotaError), 'NEON_QUOTA_EXCEEDED');
});

test('a designated read recovers from one connection failure', async t => {
  const original = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = original; });
  let attempts = 0;
  neonConfig.fetchFunction = async () => {
    if (++attempts === 1) throw disconnected();
    return Response.json({ fields: [{ name: 'value', dataTypeID: 23 }], rows: [['1']], rowCount: 1, command: 'SELECT' });
  };
  const result = await createDatabase(config).query('SELECT 1 AS value', [], { retryRead: true });
  assert.equal(result.rows[0].value, 1);
  assert.equal(attempts, 2);
});

test('database writes are never replayed and read retries are bounded', async t => {
  const original = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = original; });
  let attempts = 0;
  neonConfig.fetchFunction = async () => { attempts++; throw disconnected(); };
  const db = createDatabase(config);
  await assert.rejects(db.query('UPDATE example SET value = 1'), error => {
    assert.ok(error instanceof ServiceUnavailableError);
    assert.equal(error.code, 'DATABASE_UNAVAILABLE');
    return true;
  });
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(db.query('SELECT 1', [], { retryRead: true }), ServiceUnavailableError);
  assert.equal(attempts, 2);
});

test('development diagnostics retain source locations while removing credentials from errors', async () => {
  const { safeDiagnosticError } = await import('../src/dev-diagnostics.js');
  const raw = new Error('postgresql://user:secret@private-host/db\nsecret-password');
  raw.stack = 'Error: secret-password\n    at findAdmin (/app/src/admin.ts:21:3)';
  const wrapped = new ServiceUnavailableError('DATABASE_UNAVAILABLE', raw);
  const safe = safeDiagnosticError(wrapped);
  assert.ok(safe.cause instanceof Error);
  assert.ok(safe.cause.stack?.includes('/app/src/admin.ts:21:3'));
  assert.ok(!safe.cause.stack?.includes('secret-password'));
  assert.ok(!safe.cause.message.includes('postgresql://'));
});


test('the auth adapter receives a new bounded signal for every SQL request', async t => {
  const original = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = original; });
  neonConfig.fetchFunction = undefined;
  const signals: (AbortSignal | null | undefined)[] = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    signals.push(init?.signal);
    return Response.json({ fields: [{ name: 'value', dataTypeID: 23 }], rows: [['1']], rowCount: 1, command: 'SELECT' });
  });
  configureDatabaseTransport();
  const sql = neon(config.DATABASE_URL);
  await sql.query('SELECT 1'); await sql.query('SELECT 1');
  assert.ok(signals[0] instanceof AbortSignal);
  assert.ok(signals[1] instanceof AbortSignal);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1].aborted, false);
});
