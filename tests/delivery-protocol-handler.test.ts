import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createProtocolPdfHandler } from '../supabase/functions/delivery-protocol-pdf/handler.ts'
import {
  EXPERIFY_LOGO_PATH,
  type ProtocolPdfAssets,
} from '../supabase/functions/delivery-protocol-pdf/pdf.ts'
import { readFixturePdfAssets } from './fixtures/delivery-protocol-assets.ts'

const assets = await readFixturePdfAssets()
const id = '00000000-0000-4000-8000-000000000030'
function fixture(
  options: {
    readAssets?: () => Promise<ProtocolPdfAssets>
    logoPath?: string
    logo?: Blob
    staff?: boolean
    storedPdf?: Blob
  } = {},
) {
  const protocol = {
    id,
    number: options.storedPdf ? 'PPP-00000001' : (null as string | null),
    status: options.storedPdf ? 'issued' : 'draft',
    document_date: '2026-12-14',
    client_name: 'Клиент',
    prepared_by_name: 'Самуил',
    company_snapshot: { logo_path: options.logoPath },
    items: [{ job_id: 'job-1', job_name: 'Детайл', quantity: 5, purchase_order: 'PO-1' }],
  }
  let file = options.storedPdf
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
        download: async () => {
          if (bucket === 'delivery-protocol-assets') {
            calls.push('get_storage_logo')
            return { data: options.logo, error: options.logo ? null : new Error('Logo not found') }
          }
          return { data: file, error: file ? null : new Error('Not found') }
        },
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
    readAssets: options.readAssets ?? (async () => assets),
  })
  const request = (action: 'issue' | 'download' = 'issue') =>
    handler(
      new Request('https://local.test/delivery-protocol-pdf', {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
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
    readAssets: async () => {
      if (missing) throw new Error('Missing static asset')
      return assets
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
  const setup = fixture({
    readAssets: async () => ({
      ...assets,
      fonts: { ...assets.fonts, bold: new Uint8Array([1, 2, 3]) },
    }),
  })
  assert.equal((await setup.request()).status, 500)
  assert.equal(setup.counts().numbers, 0)
  assert.equal(setup.protocol.status, 'draft')
})

test('the bundled Experify logo works without uploading a Storage asset', async () => {
  const setup = fixture({ logoPath: EXPERIFY_LOGO_PATH })
  const response = await setup.request()
  assert.equal(response.status, 200)
  assert.equal(setup.protocol.status, 'issued')
  assert.ok(!setup.calls.includes('get_storage_logo'))
})

test('a PDF issued before the redesign is returned from Storage without rendering again', async () => {
  const storedPdf = new Blob(['%PDF-1.7 old document'], { type: 'application/pdf' })
  const setup = fixture({
    storedPdf,
    readAssets: async () => {
      throw new Error('Already issued PDFs need no rendering assets')
    },
  })
  const response = await setup.request('download')
  assert.equal(response.status, 200)
  assert.deepEqual(await response.arrayBuffer(), await storedPdf.arrayBuffer())
  assert.deepEqual(setup.counts(), { numbers: 0, uploads: 0 })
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
    readAssets: async () => {
      read = true
      return assets
    },
  })
  assert.equal((await setup.request()).status, 403)
  assert.equal(setup.counts().numbers, 0)
  assert.equal(read, false)
})
