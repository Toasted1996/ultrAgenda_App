// Prueba la migracion 0013 sobre PGlite (Postgres en WASM): aproxima a Supabase,
// no la reemplaza. Uso: npm i --no-save @electric-sql/pglite && node --test supabase/tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

const DIR = new URL('../migrations/', import.meta.url);
const read = (f) => readFileSync(new URL(f, DIR), 'utf8');

// Prepara el esquema real (0001) con el minimo de Supabase simulado.
async function baseDb() {
  const db = new PGlite({ extensions: { btree_gist } });
  await db.exec(`
    create schema auth;
    create table auth.users (id uuid primary key default gen_random_uuid());
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    do $$ begin
      create role anon; create role authenticated; create role service_role;
    exception when duplicate_object then null; end $$;
  `);
  await db.exec(read('0001_init_schema.sql'));
  await db.exec(`
    insert into businesses (id, name) values ('b0000000-0000-0000-0000-000000000001', 'Barberia');
    insert into staff (id, business_id, full_name) values
      ('a0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Ana'),
      ('a0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'Beto');
    insert into clients (id, business_id, full_name, phone) values
      ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Cli', '+56911111111');
  `);
  return db;
}

const MIGRATION = '0013_no_double_booking.sql';
async function migratedDb() {
  const db = await baseDb();
  assert.ok(existsSync(new URL(MIGRATION, DIR)), `falta ${MIGRATION}`);
  await db.exec(read(MIGRATION));
  return db;
}

const ANA = 'a0000000-0000-0000-0000-000000000001';
const BETO = 'a0000000-0000-0000-0000-000000000002';
const book = (db, staff, startsAt, minutes = 60, status = 'confirmed') =>
  db.query(
    `insert into appointments (business_id, staff_id, client_id, service_name, starts_at, duration_minutes, status)
     values ('b0000000-0000-0000-0000-000000000001', $1, 'c0000000-0000-0000-0000-000000000001', 'Corte', $2, $3, $4)
     returning id`,
    [staff, startsAt, minutes, status],
  );

test('rechaza una segunda cita que se solapa con la primera del mismo staff', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  await assert.rejects(book(db, ANA, '2027-01-10T15:30:00Z', 60), (e) => e.code === '23P01');
});

test('rechaza la misma hora exacta del mismo staff', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 30);
  await assert.rejects(book(db, ANA, '2027-01-10T15:00:00Z', 30), (e) => e.code === '23P01');
});

test('permite citas pegadas: una termina justo cuando empieza la otra', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  await book(db, ANA, '2027-01-10T16:00:00Z', 30);
  await book(db, ANA, '2027-01-10T14:00:00Z', 60);
});

test('permite la misma hora con otro staff', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  await book(db, BETO, '2027-01-10T15:00:00Z', 60);
});

test('una cita cancelada libera el horario', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60, 'cancelled');
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
});

test('no se puede reactivar una cita cancelada si el horario ya fue tomado', async () => {
  const db = await migratedDb();
  const old = await book(db, ANA, '2027-01-10T15:00:00Z', 60, 'cancelled');
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  await assert.rejects(
    db.query(`update appointments set status = 'confirmed' where id = $1`, [old.rows[0].id]),
    (e) => e.code === '23P01',
  );
});

test('mover una cita encima de otra tambien se rechaza', async () => {
  const db = await migratedDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  const second = await book(db, ANA, '2027-01-10T17:00:00Z', 60);
  await assert.rejects(
    db.query(`update appointments set starts_at = '2027-01-10T15:30:00Z' where id = $1`, [second.rows[0].id]),
    (e) => e.code === '23P01',
  );
});

test('dos reservas simultaneas del mismo horario: solo una entra', async () => {
  const db = await migratedDb();
  const results = await Promise.allSettled([
    book(db, ANA, '2027-01-10T15:00:00Z', 60),
    book(db, ANA, '2027-01-10T15:00:00Z', 60),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const { rows } = await db.query(`select count(*)::int as n from appointments`);
  assert.equal(rows[0].n, 1);
});

test('rechaza duraciones cero o negativas', async () => {
  const db = await migratedDb();
  await assert.rejects(book(db, ANA, '2027-01-10T15:00:00Z', 0));
  await assert.rejects(book(db, ANA, '2027-01-10T15:00:00Z', -30));
});

test('si ya hay citas solapadas en la base, la migracion se detiene y las lista', async () => {
  const db = await baseDb();
  await book(db, ANA, '2027-01-10T15:00:00Z', 60);
  await book(db, ANA, '2027-01-10T15:30:00Z', 60);
  await assert.rejects(db.exec(read(MIGRATION)), /solapad/i);
  // no dejo nada a medias: la tabla sigue intacta y sin la restriccion
  const { rows } = await db.query(`select count(*)::int as n from appointments`);
  assert.equal(rows[0].n, 2);
});
