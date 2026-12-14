import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createProtocolPdfHandler } from '../supabase/functions/delivery-protocol-pdf/handler.ts'

const font = new Uint8Array(
  await readFile(
    new URL('../supabase/functions/delivery-protocol-pdf/assets/DejaVuSans.ttf', import.meta.url),
  ),
)
const id = '00000000-0000-4000-8000-000000000030'
function fixture(
  options: {
    readFont?: () => Promise<Uint8Array>
    logoPath?: string
    logo?: Blob
    staff?: boolean
  } = {},
) {
  const protocol = {
    id,
    number: null as string | null,
    status: 'draft',
    document_date: '2026-12-14',
    client_name: 'Клиент',
    prepared_by_name: 'Самуил',
    company_snapshot: { logo_path: options.logoPath },
    items: [{ job_id: 'job-1', job_name: 'Детайл', quantity: 5, purchase_order: 'PO-1' }],
  }
  let file: Blob | undefined
  let numbers = 0
  let uploads = 0
  const calls: string[] = []
  const caller = {
    rpc: async (name: string) => {
      calls.push(name)
      if (name === 'is_staff_user') return { data: options.staff !== false, error: null }
      if (name === 'begin_delivery_protocol_issue' && protocol.status === 'draft') {
        protocol.status = 'issuing'
        protocol.number = `PPP-${++numbers}`
      }
      return { data: structuredClone(protocol), error: null }
    },
  } as unknown as SupabaseClient
  const admin = {
    auth: { getUser: async () => ({ data: { user: { id: 'staff-1' } }, error: null }) },
    rpc: async () => {
      protocol.status = 'issued'
      return { error: null }
    },
    storage: {
      from: (bucket: string) => ({
        download: async () =>
          bucket === 'delivery-protocol-assets'
            ? { data: options.logo, error: options.logo ? null : new Error('Logo not found') }
            : { data: file, error: file ? null : new Error('Not found') },
        upload: async (_path: string, bytes: Uint8Array) => {
          if (file) return { error: { statusCode: '409' } }
          uploads++
          file = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' })
          return { error: null }
        },
      }),
    },
  } as unknown as SupabaseClient
  const handler = createProtocolPdfHandler({
    admin,
    createCaller: () => caller,
    readFont: options.readFont ?? (async () => font),
  })
  const request = () =>
    handler(
      new Request('https://local.test/delivery-protocol-pdf', {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'issue',
          protocol_id: id,
          prepared_by_name: 'Самуил',
          document_date: '2026-12-14',
        }),
      }),
    )
  return { request, protocol, calls, counts: () => ({ numbers, uploads }) }
}

test('a missing packaged font fails before freezing the draft or reserving a protocol number', async (context) => {
  context.mock.method(console, 'error', () => undefined)
  let missing = true
  const setup = fixture({
    readFont: async () => {
      if (missing) throw new Error('Missing static asset')
      return font
    },
  })
  const response = await setup.request()
  assert.equal(response.status, 500)
  assert.equal(setup.protocol.status, 'draft')
  assert.equal(setup.counts().numbers, 0)
  assert.ok(!setup.calls.includes('begin_delivery_protocol_issue'))
  missing = false
  assert.equal((await setup.request()).status, 200)
  assert.equal(setup.counts().numbers, 1)
})

test('an invalid packaged font also fails before a number is assigned', async (context) => {
  context.mock.method(console, 'error', () => undefined)
  const setup = fixture({ readFont: async () => new Uint8Array([1, 2, 3]) })
  assert.equal((await setup.request()).status, 500)
  assert.equal(setup.counts().numbers, 0)
  assert.equal(setup.protocol.status, 'draft')
})

for (const variant of ['missing', 'unsupported', 'corrupt'] as const) {
  test(`a ${variant} logo cannot strand the protocol in issuing`, async (context) => {
    const warning = context.mock.method(console, 'warn', () => undefined)
    const logo =
      variant === 'missing'
        ? undefined
        : new Blob([
            variant === 'unsupported' ? '<svg />' : new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          ])
    const setup = fixture({ logoPath: 'old-logo', logo })
    const response = await setup.request()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'application/pdf')
    assert.equal(setup.protocol.status, 'issued')
    assert.equal(setup.counts().uploads, 1)
    assert.ok(warning.mock.callCount() > 0)
  })
}

test('concurrent issue requests store one immutable PDF and return the same file and protocol number', async () => {
  const setup = fixture()
  const [first, second] = await Promise.all([setup.request(), setup.request()])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(setup.counts().numbers, 1)
  assert.equal(setup.counts().uploads, 1)
  assert.deepEqual(
    new Uint8Array(await first.arrayBuffer()),
    new Uint8Array(await second.arrayBuffer()),
  )
})

test('a client cannot read or freeze a protocol or load its font', async () => {
  let read = false
  const setup = fixture({
    staff: false,
    readFont: async () => {
      read = true
      return font
    },
  })
  assert.equal((await setup.request()).status, 403)
  assert.equal(setup.counts().numbers, 0)
  assert.equal(read, false)
})
