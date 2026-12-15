import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, beforeEach, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { groupProtocolItems, sofiaDate } from '../src/utils/deliveryProtocols.ts'

const db = new PGlite()
const staff = '00000000-0000-4000-8000-000000000001'
const clientUser = '00000000-0000-4000-8000-000000000002'
const otherClientUser = '00000000-0000-4000-8000-000000000003'
const client = '00000000-0000-4000-8000-000000000010'
const otherClient = '00000000-0000-4000-8000-000000000011'
const job = '00000000-0000-4000-8000-000000000020'
const otherJob = '00000000-0000-4000-8000-000000000021'
const unassigned = '00000000-0000-4000-8000-000000000022'
const sqlFile = (name: string) => readFile(new URL(name, import.meta.url), 'utf8')
let seededCompanyName: string
async function auth(user = staff, role = 'authenticated') {
  await db.query(
    "SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', $2, false)",
    [user, role],
  )
}
async function deliver(quantity: number, jobId = job, requestId: string | null = null) {
  const { rows } = await db.query<{ event: { id: string } }>(
    'SELECT public.add_delivery($1, $2, NULL, now(), $3) AS event',
    [jobId, quantity, requestId],
  )
  return rows[0]!.event
}
async function draft() {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM delivery_protocols WHERE status = 'draft' ORDER BY created_at",
  )
  return rows[0]!.id
}
async function freeze(id: string) {
  const { rows } = await db.query<{
    protocol: {
      number: string
      prepared_by_name: string
      status: string
      items: { quantity: number; job_name: string }[]
      company_snapshot: {
        company_name: string
        registration_number: string
        vat_number: string
        legal_representative: string
        logo_path: string
        address: string
        contact: string
      }
    }
  }>("SELECT public.begin_delivery_protocol_issue($1, 'Самуил', '2026-12-14') AS protocol", [id])
  return rows[0]!.protocol
}
async function delivered() {
  const { rows } = await db.query<{ delivered: number }>(
    'SELECT delivered FROM jobs WHERE id = $1',
    [job],
  )
  return rows[0]!.delivered
}

before(async () => {
  await db.exec(await sqlFile('./fixtures/delivery-protocols-base.sql'))
  await db.exec(await sqlFile('../supabase/migrations/0013_delivery_protocols.sql'))
  await db.exec(await sqlFile('../supabase/migrations/0014_delivery_protocol_fixes.sql'))
  await db.exec(await sqlFile('../supabase/migrations/0015_experify_protocol_branding.sql'))
  await db.exec(await sqlFile('../supabase/migrations/0016_delivery_requests.sql'))
  const { rows } = await db.query<{ company_name: string }>(
    'SELECT company_name FROM company_settings',
  )
  seededCompanyName = rows[0]!.company_name
})
beforeEach(async () => {
  await db.exec(
    'RESET ROLE; TRUNCATE delivery_protocol_items, delivery_protocols, delivery_requests, job_updates, jobs, clients, auth.users, storage.objects CASCADE;',
  )
  await db.query('INSERT INTO auth.users (id) VALUES ($1), ($2), ($3)', [
    staff,
    clientUser,
    otherClientUser,
  ])
  await db.query(
    "INSERT INTO clients VALUES ($1, $2, 'client', 'Клиент А'), ($3, $4, 'other', 'Клиент Б')",
    [client, clientUser, otherClient, otherClientUser],
  )
  await db.query(
    "INSERT INTO jobs (id, client_id, name, purchase_order) VALUES ($1, $2, 'Детайл А', 'PO-1'), ($3, $2, 'Детайл Б', 'PO-2'), ($4, NULL, 'Без клиент', NULL)",
    [job, client, otherJob, unassigned],
  )
  await db.exec('INSERT INTO job_updates (job_id, delta) SELECT id, 100 FROM jobs;')
  await db.query('UPDATE company_settings SET company_name = $1', [seededCompanyName])
  await auth()
})
after(async () => {
  await db.close()
})

test('Deliver creates one draft per client and aggregates partial deliveries without issuing twice', async () => {
  await deliver(10)
  await deliver(5)
  await deliver(8, otherJob)
  const { rows } = await db.query<{ result: { item_count: number; total_quantity: number }[] }>(
    'SELECT get_delivery_protocol_drafts() AS result',
  )
  assert.equal(rows[0]!.result.length, 1)
  assert.equal(rows[0]!.result[0]!.item_count, 2)
  assert.equal(rows[0]!.result[0]!.total_quantity, 23)
  assert.equal(await delivered(), 15)
  const id = await draft()
  await freeze(id)
  assert.equal(await delivered(), 15)
})

test('idempotency key cannot record or attach the same delivery twice', async () => {
  const key = '00000000-0000-4000-8000-000000000099'
  const first = await deliver(10, job, key)
  assert.equal((await deliver(10, job, key)).id, first.id)
  assert.equal(await delivered(), 10)
  await assert.rejects(deliver(11, job, key), /delivery_request_conflict/)
  assert.equal((await db.query('SELECT * FROM delivery_protocol_items')).rows.length, 1)
})

test('retrying a deleted delivery keeps its history, quantity and draft removed', async () => {
  const key = '00000000-0000-4000-8000-000000000098'
  const event = await deliver(10, job, key)
  await db.query("SELECT mutate_job_history($1, $2, 'update', 7)", [job, event.id])
  await db.query("SELECT mutate_job_history($1, $2, 'delete')", [job, event.id])

  const { rows } = await db.query('SELECT public.add_delivery($1, 10, NULL, now(), $2) AS event', [
    job,
    key,
  ])
  assert.deepEqual(rows[0]!.event, { deleted: true })
  assert.equal(await delivered(), 0)
  assert.equal(
    (await db.query("SELECT id FROM job_updates WHERE update_type = 'delivery'")).rows.length,
    0,
  )
  assert.equal((await db.query('SELECT id FROM delivery_protocols')).rows.length, 0)
  await assert.rejects(deliver(11, job, key), /delivery_request_conflict/)
})

test('invalid or unassigned deliveries roll back the event, totals and draft', async () => {
  await assert.rejects(deliver(101), /delivered_exceeds_produced/)
  await assert.rejects(deliver(0), /invalid_delivery_quantity/)
  await assert.rejects(deliver(1, unassigned), /delivery_client_required/)
  assert.equal(await delivered(), 0)
  assert.equal((await db.query('SELECT * FROM delivery_protocols')).rows.length, 0)
})

test('draft history corrections update delivered quantities and protocol items atomically', async () => {
  const event = await deliver(10)
  await db.query("SELECT mutate_job_history($1, $2, 'update', 7)", [job, event.id])
  assert.equal(await delivered(), 7)
  assert.equal(
    (await db.query<{ quantity: number }>('SELECT quantity FROM delivery_protocol_items')).rows[0]!
      .quantity,
    7,
  )
  await assert.rejects(
    db.query("SELECT mutate_job_history($1, $2, 'update', 101)", [job, event.id]),
    /delivered_exceeds_produced/,
  )
  assert.equal(await delivered(), 7)
  await db.query("SELECT mutate_job_history($1, $2, 'delete')", [job, event.id])
  assert.equal(await delivered(), 0)
  assert.equal((await db.query('SELECT * FROM delivery_protocol_items')).rows.length, 0)
  assert.equal((await db.query('SELECT * FROM delivery_protocols')).rows.length, 0)
})

test('deleting the last draft delivery releases the client and its Auth account', async () => {
  const event = await deliver(5)
  await db.query("SELECT mutate_job_history($1, $2, 'delete')", [job, event.id])
  assert.equal((await db.query('SELECT * FROM delivery_protocols')).rows.length, 0)
  await db.query('DELETE FROM auth.users WHERE id = $1', [clientUser])
  assert.equal((await db.query('SELECT * FROM clients WHERE id = $1', [client])).rows.length, 0)
})

test('deleting a draft delivery retains a nonempty protocol for another job', async () => {
  const event = await deliver(5)
  await deliver(7, otherJob)
  const id = await draft()
  await db.query("SELECT mutate_job_history($1, $2, 'delete')", [job, event.id])
  assert.equal(await draft(), id)
  assert.equal((await db.query('SELECT * FROM delivery_protocol_items')).rows.length, 1)
  await assert.rejects(
    db.query('DELETE FROM clients WHERE id = $1', [client]),
    /protocol_client_locked/,
  )
})

test('legacy quantity discrepancies allow metadata edits and incremental repairs without worsening the deficit', async () => {
  await db.exec('ALTER TABLE jobs DISABLE TRIGGER USER')
  await db.query('UPDATE jobs SET delivered = 110 WHERE id = $1', [job])
  await db.exec('ALTER TABLE jobs ENABLE TRIGGER USER')
  await db.query("UPDATE jobs SET notes = 'Проверка', archived = true WHERE id = $1", [job])
  await db.query('UPDATE jobs SET parts_overproduced = 5 WHERE id = $1', [job])
  await db.query('UPDATE jobs SET delivered = 108 WHERE id = $1', [job])
  await assert.rejects(
    db.query('UPDATE jobs SET parts_overproduced = 4 WHERE id = $1', [job]),
    /production_below_delivered/,
  )
  await assert.rejects(
    db.query('UPDATE jobs SET delivered = 109 WHERE id = $1', [job]),
    /production_below_delivered/,
  )
  await db.query('UPDATE jobs SET parts_overproduced = 8 WHERE id = $1', [job])
})

test('freezing is idempotent and subsequent Deliver starts the next draft', async () => {
  await deliver(10)
  const id = await draft()
  const first = await freeze(id)
  await deliver(5)
  assert.notEqual(await draft(), id)
  const retry = await freeze(id)
  assert.equal(retry.number, first.number)
  assert.equal(retry.items.length, 1)
  assert.equal(retry.items[0]!.quantity, 10)
  assert.equal(await delivered(), 15)
})

test('frozen deliveries are protected even through direct history writes', async () => {
  const event = await deliver(10)
  await freeze(await draft())
  await assert.rejects(
    db.query("SELECT mutate_job_history($1, $2, 'delete')", [job, event.id]),
    /protocol_delivery_locked/,
  )
  await assert.rejects(
    db.query('UPDATE job_updates SET delta = 9 WHERE id = $1', [event.id]),
    /protocol_delivery_locked/,
  )
  await assert.rejects(
    db.query('DELETE FROM job_updates WHERE id = $1', [event.id]),
    /protocol_delivery_locked/,
  )
  assert.equal(await delivered(), 10)
  await assert.rejects(
    db.query('UPDATE jobs SET delivered = 0 WHERE id = $1', [job]),
    /protocol_delivery_locked/,
  )
})

test('production corrections cannot silently remove already delivered parts', async () => {
  await deliver(10)
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM job_updates WHERE job_id = $1 AND update_type = 'production'",
    [job],
  )
  await assert.rejects(
    db.query("SELECT mutate_job_history($1, $2, 'update', 5)", [job, rows[0]!.id]),
    /production_below_delivered/,
  )
  assert.equal(
    (
      await db.query<{ delta: number }>('SELECT delta FROM job_updates WHERE id = $1', [
        rows[0]!.id,
      ])
    ).rows[0]!.delta,
    100,
  )
  await assert.rejects(
    db.query('UPDATE jobs SET parts_produced = 5 WHERE id = $1', [job]),
    /production_below_delivered/,
  )
  await assert.rejects(
    db.query('UPDATE jobs SET parts_produced = 5, delivered = 5 WHERE id = $1', [job]),
    /production_below_delivered/,
  )
})

test('names and company details are frozen while future drafts use current labels', async () => {
  await db.exec("UPDATE company_settings SET company_name = 'Първа фирма'")
  await deliver(10)
  await db.query("UPDATE jobs SET name = 'Обновено име' WHERE id = $1", [job])
  const id = await draft()
  const frozen = await freeze(id)
  assert.equal(frozen.items[0]!.job_name, 'Обновено име')
  await db.exec("UPDATE company_settings SET company_name = 'Нова фирма'")
  await db.query("UPDATE jobs SET name = 'Друго име' WHERE id = $1", [job])
  const retry = await freeze(id)
  assert.equal(retry.items[0]!.job_name, 'Обновено име')
  assert.equal(retry.company_snapshot.company_name, 'Първа фирма')
})

test('new protocols capture Experify issuer details and the versioned bundled logo', async () => {
  await deliver(2)
  const frozen = await freeze(await draft())
  assert.deepEqual(frozen.company_snapshot, {
    company_name: 'ЕКСПЕРИФАЙ ООД',
    registration_number: '205334739',
    vat_number: 'BG205334739',
    legal_representative: 'Самуил Асенов Господинов',
    logo_path: 'bundled:experify-purple-v1',
    address: '',
    contact: '',
  })
  assert.equal(frozen.prepared_by_name, 'Самуил')
})

test('protocol references prevent deleting clients/jobs or moving documented jobs to another client', async () => {
  await deliver(1)
  await assert.rejects(db.query('DELETE FROM jobs WHERE id = $1', [job]), /protocol_job_locked/)
  await assert.rejects(
    db.query('UPDATE jobs SET client_id = $1 WHERE id = $2', [otherClient, job]),
    /protocol_job_locked/,
  )
  await assert.rejects(
    db.query('DELETE FROM clients WHERE id = $1', [client]),
    /protocol_client_locked/,
  )
  await assert.rejects(
    db.query('DELETE FROM auth.users WHERE id = $1', [clientUser]),
    /protocol_client_locked/,
  )
  await db.query("UPDATE jobs SET archived = true, status = 'archived' WHERE id = $1", [job])
})

test('legacy deliveries are not backfilled when corrected', async () => {
  await db.exec('ALTER TABLE job_updates DISABLE TRIGGER USER')
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO job_updates (job_id, delta, update_type) VALUES ($1, 5, 'delivery') RETURNING id",
    [job],
  )
  await db.query('UPDATE jobs SET delivered = 5 WHERE id = $1', [job])
  await db.exec('ALTER TABLE job_updates ENABLE TRIGGER USER')
  await db.query("SELECT mutate_job_history($1, $2, 'update', 7)", [job, rows[0]!.id])
  assert.equal(await delivered(), 7)
  assert.equal((await db.query('SELECT * FROM delivery_protocols')).rows.length, 0)
})

test('finalization requires a stored PDF and service-role access', async () => {
  await deliver(10)
  const id = await draft()
  await freeze(id)
  await assert.rejects(db.query('SELECT complete_delivery_protocol_issue($1)', [id]), /staff_only/)
  await auth(staff, 'service_role')
  await assert.rejects(
    db.query('SELECT complete_delivery_protocol_issue($1)', [id]),
    /protocol_pdf_missing/,
  )
  await db.query(
    "INSERT INTO storage.objects (bucket_id, name) VALUES ('delivery-protocols', $1)",
    [`${id}.pdf`],
  )
  await db.query('SELECT complete_delivery_protocol_issue($1)', [id])
  assert.equal(
    (
      await db.query<{ status: string }>('SELECT status FROM delivery_protocols WHERE id = $1', [
        id,
      ])
    ).rows[0]!.status,
    'issued',
  )
  assert.equal(await delivered(), 10)
})

test('history search, client/date filtering and pagination use the stored contents', async () => {
  await deliver(10)
  await freeze(await draft())
  await deliver(5, otherJob)
  await freeze(await draft())
  const search = await db.query<{ result: { total: number; rows: { total_quantity: number }[] } }>(
    "SELECT list_delivery_protocols($1, 'PO-2', '2026-12-14', '2026-12-14', 1, 0) AS result",
    [client],
  )
  assert.equal(search.rows[0]!.result.total, 1)
  assert.equal(search.rows[0]!.result.rows[0]!.total_quantity, 5)
  const page = await db.query<{ result: { total: number; rows: unknown[] } }>(
    "SELECT list_delivery_protocols(NULL, '', NULL, NULL, 1, 1) AS result",
  )
  assert.equal(page.rows[0]!.result.total, 2)
  assert.equal(page.rows[0]!.result.rows.length, 1)
})

test('client users cannot read protocols, call staff RPCs or issue documents', async () => {
  await deliver(1)
  const id = await draft()
  await auth(clientUser)
  await db.exec('SET ROLE authenticated')
  assert.equal((await db.query('SELECT * FROM delivery_protocols')).rows.length, 0)
  assert.equal((await db.query('SELECT * FROM delivery_protocol_items')).rows.length, 0)
  await assert.rejects(db.query('SELECT get_delivery_protocol($1)', [id]), /staff_only/)
  await assert.rejects(deliver(1), /staff_only/)
  await assert.rejects(freeze(id), /staff_only/)
  await assert.rejects(
    db.query("UPDATE delivery_protocols SET status = 'issued' WHERE id = $1", [id]),
    /permission denied/,
  )
})

test('UI grouping preserves distinct jobs with identical names and uses Sofia dates', () => {
  const base = {
    protocol_id: '',
    job_update_id: '',
    created_at: '',
    purchase_order: 'PO',
    job_name: 'Детайл',
  }
  const rows = groupProtocolItems([
    { ...base, id: '1', job_id: job, quantity: 3 },
    { ...base, id: '2', job_id: job, quantity: 2 },
    { ...base, id: '3', job_id: otherJob, quantity: 4 },
  ])
  assert.deepEqual(
    rows.map((row) => row.quantity),
    [5, 4],
  )
  assert.equal(sofiaDate(new Date('2026-12-14T23:30:00Z')), '2026-12-15')
})
