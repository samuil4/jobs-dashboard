import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import {
  generateProtocolPdf,
  type ProtocolPdfData,
} from '../supabase/functions/delivery-protocol-pdf/pdf.ts'
import { readFixturePdfAssets } from './fixtures/delivery-protocol-assets.ts'

const assets = await readFixturePdfAssets()
const protocol: ProtocolPdfData = {
  number: 'PPP-00000001',
  document_date: '2026-12-14',
  client_name: 'Клиент България',
  prepared_by_name: 'Самуил Иванов',
  company_snapshot: {},
  items: [{ job_id: 'a', job_name: 'Алуминиев детайл', purchase_order: 'PO-123', quantity: 10 }],
}
async function extractedText(bytes: Uint8Array, mode = '-layout') {
  const directory = mkdtempSync(join(tmpdir(), 'protocol-pdf-test-'))
  const path = join(directory, 'document.pdf')
  writeFileSync(path, bytes)
  try {
    return (
      await promisify(execFile)('pdftotext', [mode, path, '-'], {
        encoding: 'utf8',
        timeout: 10_000,
      })
    ).stdout
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(
        'PDF content checks require pdftotext (Poppler). Install poppler-utils before running test:protocols.',
        { cause: error },
      )
    throw error
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('PDF embeds Cyrillic, document details, quantities and signature fields without company branding', async () => {
  const bytes = await generateProtocolPdf(protocol, assets.fonts)
  const document = await PDFDocument.load(bytes)
  assert.equal(document.getPageCount(), 1)
  assert.equal(document.getTitle(), 'Приемо-предавателен протокол PPP-00000001')
  const text = await extractedText(bytes)
  {
    for (const value of [
      'Приемо-предавателен',
      'протокол',
      'PPP-00000001',
      '14.12.2026',
      'Алуминиев детайл',
      'Самуил Иванов',
      'Приел:',
      'Общо: 10 бр.',
      'Страница 1 / 1',
    ])
      assert.ok(text.includes(value), value)
  }
})

test('multi-page tables retain the last row, wrap long PO/name values and aggregate repeated deliveries', async () => {
  const items = Array.from({ length: 150 }, (_, i) => ({
    job_id: String(i),
    job_name: `Детайл номер ${i + 1}`,
    purchase_order: `PO-${i}`,
    quantity: 1,
  }))
  items.push({ ...items[0]!, quantity: 2 })
  items.push({
    job_id: 'long',
    job_name: 'ДълъгДетайл'.repeat(500),
    purchase_order: 'P'.repeat(300),
    quantity: 3,
  })
  items.push({
    job_id: 'last',
    job_name: 'Последна позиция',
    purchase_order: 'PO-LAST',
    quantity: 4,
  })
  const bytes = await generateProtocolPdf({ ...protocol, items }, assets.fonts)
  const document = await PDFDocument.load(bytes)
  assert.ok(document.getPageCount() >= 5)
  const text = await extractedText(bytes)
  {
    assert.match(text, /^\s*100\s+PO-99/m)
    assert.match(text, /^\s*150\s+PO-149/m)
    assert.ok(text.includes('Последна позиция'))
    assert.ok(text.includes('Общо: 159 бр.'))
    assert.ok(text.includes(`Страница ${document.getPageCount()} / ${document.getPageCount()}`))
    assert.equal(text.match(/Детайл номер 1\s/g)?.length, 1)
  }
})

test('configured company details and a PNG logo can be embedded', async () => {
  const bytes = await generateProtocolPdf(
    {
      ...protocol,
      company_snapshot: {
        company_name: 'Примерна фирма',
        registration_number: '123456789',
        address: 'гр. София',
      },
    },
    assets.fonts,
    {
      bytes: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Vn4AAAAASUVORK5CYII=',
        'base64',
      ),
      type: 'png',
    },
  )
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1)
  const text = await extractedText(bytes)
  {
    assert.ok(text.includes('Примерна фирма'))
    assert.ok(text.includes('123456789'))
  }
})

test('continuation headers wrap a long client name within the printable page width', async () => {
  const items = Array.from({ length: 60 }, (_, i) => ({
    job_id: String(i),
    job_name: `Детайл ${i}`,
    purchase_order: 'PO',
    quantity: 1,
  }))
  const bytes = await generateProtocolPdf(
    { ...protocol, client_name: 'Дълго име на клиентска фирма '.repeat(20), items },
    assets.fonts,
  )
  assert.ok((await PDFDocument.load(bytes)).getPageCount() > 1)
  const bbox = await extractedText(bytes, '-bbox')
  const rightEdges = [...bbox.matchAll(/<word[^>]*xMax="([0-9.]+)"/g)].map((match) =>
    Number(match[1]),
  )
  assert.ok(rightEdges.length > 100)
  assert.ok(
    rightEdges.every((edge) => edge <= 560),
    `Text exceeds the right margin: ${Math.max(...rightEdges)}`,
  )
})

test('corrupt logo bytes do not prevent creating a delivery document', async (context) => {
  const warning = context.mock.method(console, 'warn', () => undefined)
  const bytes = await generateProtocolPdf(protocol, assets.fonts, {
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    type: 'png',
  })
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1)
  assert.equal(warning.mock.callCount(), 1)
  assert.ok((await extractedText(bytes)).includes('Алуминиев детайл'))
})

test('the Experify protocol prints the supplied issuer, vector logo and engineering symbols', async () => {
  const bytes = await generateProtocolPdf(
    {
      ...protocol,
      company_snapshot: {
        company_name: 'ЕКСПЕРИФАЙ ООД',
        registration_number: '205334739',
        vat_number: 'BG205334739',
        legal_representative: 'Самуил Асенов Господинов',
      },
      items: [{ ...protocol.items[0]!, job_name: 'Пластина ⌖0.1 / ⌭0.05' }],
    },
    assets.fonts,
    { type: 'pdf', bytes: assets.experifyLogo },
  )
  const pdf = await PDFDocument.load(bytes)
  assert.equal(pdf.getPageCount(), 1)
  const objects = pdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
  assert.equal(objects?.keys().length, 1)
  const logo = objects!.lookup(objects!.keys()[0]!, PDFRawStream)
  assert.equal(logo.dict.get(PDFName.of('Subtype')), PDFName.of('Form'))
  const text = await extractedText(bytes)
  for (const value of [
    'ЕКСПЕРИФАЙ ООД',
    'ЕИК: 205334739',
    'ДДС: BG205334739',
    'МОЛ: Самуил Асенов Господинов',
    'Пластина ⌖0.1 / ⌭0.05',
  ])
    assert.ok(text.includes(value), value)
})
