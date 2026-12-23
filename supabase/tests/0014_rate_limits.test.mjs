// Prueba la migracion 0014 sobre PGlite (aproxima a Supabase, no la reemplaza).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const DIR = new URL('../migrations/', import.meta.url);

async function migratedDb() {
  const db = new PGlite();
  await db.exec(`do $$ begin
    create role anon; create role authenticated; create role service_role;
  exception when duplicate_object then null; end $$;`);
  await db.exec(readFileSync(new URL('0014_rate_limits.sql', DIR), 'utf8'));
  return db;
}

const hit = async (db, bucket, max, now = '2027-01-10T15:00:30Z') =>
  (await db.query(`select rate_limit_hit($1, $2, $3::timestamptz) as ok`, [bucket, max, now])).rows[0].ok;

test('deja pasar hasta el maximo dentro del mismo minuto y rechaza lo que sobra', async () => {
  const db = await migratedDb();
  assert.equal(await hit(db, 'user:1', 2), true);
  assert.equal(await hit(db, 'user:1', 2), true);
  assert.equal(await hit(db, 'user:1', 2), false);
  assert.equal(await hit(db, 'user:1', 2), false);
});

test('cada cubo cuenta por separado', async () => {
  const db = await migratedDb();
  assert.equal(await hit(db, 'user:1', 1), true);
  assert.equal(await hit(db, 'user:1', 1), false);
  assert.equal(await hit(db, 'user:2', 1), true);
  assert.equal(await hit(db, 'negocio:1', 1), true);
});

test('el minuto siguiente empieza de cero', async () => {
  const db = await migratedDb();
  assert.equal(await hit(db, 'user:1', 1, '2027-01-10T15:00:10Z'), true);
  assert.equal(await hit(db, 'user:1', 1, '2027-01-10T15:00:50Z'), false);
  assert.equal(await hit(db, 'user:1', 1, '2027-01-10T15:01:05Z'), true);
});

test('el conteo vive en la tabla: sobrevive a reinicios del servidor', async () => {
  const db = await migratedDb();
  await hit(db, 'user:1', 5);
  await hit(db, 'user:1', 5);
  const { rows } = await db.query(`select hits from rate_limits where bucket = 'user:1'`);
  assert.equal(rows[0].hits, 2);
});

test('borra las ventanas viejas para que la tabla no crezca', async () => {
  const db = await migratedDb();
  await hit(db, 'user:1', 5, '2027-01-10T15:00:00Z');
  await hit(db, 'user:2', 5, '2027-01-10T15:30:00Z');
  const { rows } = await db.query(`select bucket from rate_limits order by bucket`);
  assert.deepEqual(rows.map((r) => r.bucket), ['user:2']);
});

test('anon y authenticated no tienen permisos: solo el servidor (service_role)', async () => {
  // Se consulta el catalogo de privilegios: PGlite corre en modo un-solo-usuario
  // y no aplica permisos al ejecutar, asi que `set role` no sirve para probarlo.
  const db = await migratedDb();
  const FN = 'rate_limit_hit(text, integer, timestamptz)';
  const priv = async (sql) => (await db.query(sql)).rows[0].p;
  for (const role of ['anon', 'authenticated']) {
    for (const op of ['select', 'insert', 'update', 'delete']) {
      assert.equal(await priv(`select has_table_privilege('${role}', 'rate_limits', '${op}') as p`), false, `${role} ${op}`);
    }
    assert.equal(await priv(`select has_function_privilege('${role}', '${FN}', 'execute') as p`), false, `${role} execute`);
  }
  assert.equal(await priv(`select has_function_privilege('service_role', '${FN}', 'execute') as p`), true);
  assert.equal(await priv(`select relrowsecurity as p from pg_class where relname = 'rate_limits'`), true, 'RLS activa');
});
