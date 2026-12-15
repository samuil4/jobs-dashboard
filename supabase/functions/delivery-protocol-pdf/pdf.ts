import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, PageSizes, rgb, type PDFFont, type PDFPage } from 'pdf-lib'

export const EXPERIFY_LOGO_PATH = 'bundled:experify-purple-v1'

export interface ProtocolPdfData {
  number: string
  document_date: string
  client_name: string
  prepared_by_name: string
  company_snapshot: {
    company_name?: string
    registration_number?: string
    vat_number?: string
    legal_representative?: string
    address?: string
    contact?: string
    logo_path?: string | null
  } | null
  items: { job_id: string; job_name: string; purchase_order: string | null; quantity: number }[]
}

export interface ProtocolPdfFonts {
  regular: Uint8Array
  bold: Uint8Array
  symbols: readonly Uint8Array[]
}

export interface ProtocolPdfAssets {
  fonts: ProtocolPdfFonts
  experifyLogo: Uint8Array
}

export interface ProtocolPdfLogo {
  bytes: Uint8Array
  type: 'png' | 'jpeg' | 'pdf'
}

export async function readProtocolPdfAssets(
  readAsset: (name: string) => Promise<Uint8Array>,
): Promise<ProtocolPdfAssets> {
  const [regular, bold, experifyLogo, ...symbols] = await Promise.all([
    readAsset('DejaVuSans.ttf'),
    readAsset('DejaVuSans-Bold.ttf'),
    readAsset('experify-purple-v1.pdf'),
    readAsset('ProtocolSymbols-Regular.ttf'),
    readAsset('ProtocolTechnicalSymbols-Regular.ttf'),
  ])
  return { fonts: { regular, bold, symbols }, experifyLogo }
}

async function embedFonts(document: PDFDocument, sources: ProtocolPdfFonts) {
  document.registerFontkit(fontkit)
  async function embed(source: Uint8Array, subset: boolean) {
    const font = await document.embedFont(source, { subset })
    return { font, glyphs: new Set(font.getCharacterSet()) }
  }
  const [regular, bold, fallbacks] = await Promise.all([
    embed(sources.regular, true),
    embed(sources.bold, true),
    // These fonts are already trimmed. Subsetting again can drop the printed ⌖ glyph.
    Promise.all(sources.symbols.map((source) => embed(source, false))),
  ])
  return { regular, bold, fallbacks }
}

export async function validateProtocolPdfAssets(assets: ProtocolPdfAssets): Promise<void> {
  const document = await PDFDocument.create()
  await embedFonts(document, assets.fonts)
  const [logo] = await document.embedPdf(assets.experifyLogo)
  if (!logo) throw new Error('The Experify logo has no page')
  await logo.embed()
}

function typography(fonts: Awaited<ReturnType<typeof embedFonts>>) {
  function runs(value: string, bold: boolean, size: number) {
    const primary = bold ? fonts.bold : fonts.regular
    const result: { font: PDFFont; value: string }[] = []
    const normalized = value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ')
    for (const character of normalized) {
      const codePoint = character.codePointAt(0)!
      const face = primary.glyphs.has(codePoint)
        ? primary
        : fonts.fallbacks.find(({ glyphs }) => glyphs.has(codePoint))
      const text = face ? character : `[U+${codePoint.toString(16).toUpperCase()}]`
      const font = (face ?? primary).font
      const last = result.at(-1)
      if (last?.font === font) last.value += text
      else result.push({ font, value: text })
    }
    return result.map((run) => ({ ...run, width: run.font.widthOfTextAtSize(run.value, size) }))
  }

  function measure(value: string, size: number, bold = false) {
    return runs(value, bold, size).reduce((sum, run) => sum + run.width, 0)
  }

  function wrap(value: string, width: number, size: number, bold = false): string[] {
    const lines: string[] = []
    let line = ''
    for (const word of value.normalize('NFC').split(/\s+/)) {
      if (!word) continue
      const combined = line ? `${line} ${word}` : word
      if (measure(combined, size, bold) <= width) {
        line = combined
        continue
      }
      if (line) lines.push(line)
      line = word
      if (measure(word, size, bold) <= width) continue
      line = ''
      for (const character of word) {
        if (line && measure(line + character, size, bold) > width) {
          lines.push(line)
          line = ''
        }
        line += character
      }
    }
    if (line) lines.push(line)
    return lines.length ? lines : ['']
  }

  return { runs, measure, wrap }
}

const brand = rgb(0x59 / 255, 0x24 / 255, 0x62 / 255)
const tint = rgb(0.962, 0.94, 0.968)
const ink = rgb(0.11, 0.083, 0.14)
const muted = rgb(0.35, 0.32, 0.39)
const line = rgb(0.87, 0.849, 0.884)
const alternate = rgb(0.981, 0.975, 0.983)
const [pageWidth, pageHeight] = PageSizes.A4
const margin = 40
const right = pageWidth - margin
const width = right - margin
const bottom = pageHeight - 60
const rowPad = 8
const rowLeading = 14
const rowSize = 9.5

function protocolRows(items: ProtocolPdfData['items']) {
  const rows = new Map<string, { po: string; name: string; quantity: number }>()
  for (const item of items) {
    const key = JSON.stringify([item.job_id, item.job_name, item.purchase_order])
    const row = rows.get(key)
    if (row) row.quantity += item.quantity
    else
      rows.set(key, {
        name: item.job_name,
        po: item.purchase_order || '—',
        quantity: item.quantity,
      })
  }
  return [...rows.values()]
}

export async function generateProtocolPdf(
  protocol: ProtocolPdfData,
  fonts: ProtocolPdfFonts,
  logo?: ProtocolPdfLogo,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const text = typography(await embedFonts(pdf, fonts))
  let page: PDFPage
  let top = 0

  function draw(
    value: string,
    x: number,
    baseline: number,
    size: number,
    bold = false,
    color = ink,
  ) {
    for (const run of text.runs(value, bold, size)) {
      page.drawText(run.value, { x, y: pageHeight - baseline, size, font: run.font, color })
      x += run.width
    }
  }

  function drawRight(
    value: string,
    x: number,
    baseline: number,
    size: number,
    bold = false,
    color = ink,
  ) {
    draw(value, x - text.measure(value, size, bold), baseline, size, bold, color)
  }

  function box(
    x: number,
    at: number,
    length: number,
    height: number,
    color: ReturnType<typeof rgb>,
  ) {
    page.drawRectangle({ x, y: pageHeight - at - height, width: length, height, color })
  }

  function rule(x: number, end: number, at: number, color = line) {
    const y = pageHeight - at
    page.drawLine({ start: { x, y }, end: { x: end, y }, thickness: 0.65, color })
  }

  function addPage() {
    page = pdf.addPage(PageSizes.A4)
    box(0, 0, pageWidth, 5, brand)
  }

  const date = protocol.document_date.split('-').reverse().join('.')
  const number = `№ ${protocol.number}`
  const recipient = text.wrap(`Клиент: ${protocol.client_name}`, width, 9.5)
  let recipientContinuation = recipient[1] ?? ''
  if (recipient.length > 2) {
    while (text.measure(`${recipientContinuation}…`, 9.5) > width) {
      recipientContinuation = recipientContinuation.slice(0, -1)
    }
    recipientContinuation += '…'
  }

  function addContinuation() {
    addPage()
    draw(`Приемо-предавателен протокол ${number}`, margin, 49, 12, true, brand)
    drawRight(date, right, 49, 10, false, muted)
    draw(recipient[0]!, margin, 68, 9.5, false, muted)
    if (recipientContinuation) draw(recipientContinuation, margin, 82, 9.5, false, muted)
    top = recipientContinuation ? 96 : 82
  }

  addPage()
  if (logo) {
    try {
      if (logo.type === 'pdf') {
        const [mark] = await pdf.embedPdf(logo.bytes)
        if (!mark) throw new Error('The company logo has no page')
        const scale = 76 / Math.max(mark.width, mark.height)
        page!.drawPage(mark, {
          x: right - mark.width * scale,
          y: pageHeight - 36 - mark.height * scale,
          width: mark.width * scale,
          height: mark.height * scale,
        })
      } else {
        const mark =
          logo.type === 'png' ? await pdf.embedPng(logo.bytes) : await pdf.embedJpg(logo.bytes)
        const scale = Math.min(110 / mark.width, 76 / mark.height)
        page!.drawImage(mark, {
          x: right - mark.width * scale,
          y: pageHeight - 36 - mark.height * scale,
          width: mark.width * scale,
          height: mark.height * scale,
        })
      }
    } catch (error) {
      if (logo.type === 'pdf') throw error
      console.warn('Invalid protocol logo omitted:', error)
    }
  }
  draw('Приемо-предавателен', margin, 59, 27, true)
  draw('протокол', margin, 91, 27, true)
  draw(number, margin, 120, 11, true, brand)
  draw(
    `Дата на съставяне: ${date}`,
    margin + text.measure(number, 11, true) + 22,
    120,
    10,
    false,
    muted,
  )
  rule(margin, right, 138)
  top = 155

  const company = protocol.company_snapshot ?? {}
  const supplierWidth = 294
  const gutter = 12
  const clientWidth = width - supplierWidth - gutter
  const cardPad = 14
  const partyLeading = 16
  const partyHeadingHeight = 32
  const partyGap = 21
  const tableHeaderHeight = 30
  const taxDetails = [
    company.registration_number && `ЕИК: ${company.registration_number}`,
    company.vat_number && `ДДС: ${company.vat_number}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const supplierLines = [
    ...text
      .wrap(company.company_name || '____________________', supplierWidth - 2 * cardPad, 11, true)
      .map((value) => ({ value, bold: true })),
    ...[
      taxDetails,
      company.legal_representative && `МОЛ: ${company.legal_representative}`,
      company.address,
      company.contact,
    ]
      .filter((value): value is string => Boolean(value))
      .flatMap((value) => text.wrap(value, supplierWidth - 2 * cardPad, 9.5))
      .map((value) => ({ value, bold: false })),
  ]
  const clientLines = text
    .wrap(protocol.client_name, clientWidth - 2 * cardPad, 11, true)
    .map((value) => ({ value, bold: true }))

  function drawParty(
    title: string,
    x: number,
    length: number,
    height: number,
    lines: typeof supplierLines,
  ) {
    box(x, top, length, height, alternate)
    draw(title, x + cardPad, top + 20, 8.5, true, brand)
    for (const [i, entry] of lines.entries()) {
      draw(entry.value, x + cardPad, top + 38 + i * partyLeading, entry.bold ? 11 : 9.5, entry.bold)
    }
  }

  const partyLineCount = Math.max(supplierLines.length, clientLines.length)
  for (let offset = 0; offset < partyLineCount; ) {
    const capacity = Math.floor(
      (bottom - top - partyHeadingHeight - partyGap - tableHeaderHeight - 2 * rowPad - rowLeading) /
        partyLeading,
    )
    const count = Math.min(capacity, partyLineCount - offset)
    const height = partyHeadingHeight + count * partyLeading
    drawParty(
      'ДОСТАВЧИК',
      margin,
      supplierWidth,
      height,
      supplierLines.slice(offset, offset + count),
    )
    drawParty(
      'КЛИЕНТ',
      margin + supplierWidth + gutter,
      clientWidth,
      height,
      clientLines.slice(offset, offset + count),
    )
    top += height + partyGap
    offset += count
    if (offset < partyLineCount) addContinuation()
  }

  const rows = protocolRows(protocol.items)
  const indexWidth = Math.max(
    34,
    Math.ceil(text.measure(String(rows.length), rowSize)) + 2 * rowPad,
  )
  const poWidth = 96
  const quantityWidth = 100
  const columns = [indexWidth, poWidth, width - indexWidth - poWidth - quantityWidth, quantityWidth]
  const cellsAt = [
    margin,
    margin + indexWidth,
    margin + indexWidth + poWidth,
    right - quantityWidth,
  ]

  function drawTableHeader() {
    box(margin, top, width, tableHeaderHeight, tint)
    for (const [i, label] of ['№', 'PO', 'Поръчка / детайл'].entries()) {
      draw(label, cellsAt[i]! + rowPad, top + 19, 9, true, brand)
    }
    drawRight('Количество, бр.', right - rowPad, top + 19, 9, true, brand)
    top += tableHeaderHeight
  }

  function addTablePage() {
    addContinuation()
    drawTableHeader()
  }

  const preparer = text.wrap(
    protocol.prepared_by_name || '____________________',
    (width - 30) / 2,
    10,
  )
  const signatureGap = 30
  const signatureWidth = (width - signatureGap) / 2
  const signatureHeight = 108 + preparer.length * rowLeading
  const freshTableTop = (recipientContinuation ? 96 : 82) + tableHeaderHeight
  const freshRowCapacity = Math.floor((bottom - freshTableTop - 2 * rowPad) / rowLeading)

  drawTableHeader()
  let total = 0
  for (const [index, row] of rows.entries()) {
    total += row.quantity
    const cells = [String(index + 1), row.po, row.name, String(row.quantity)].map((value, i) =>
      text.wrap(value, columns[i]! - 2 * rowPad, rowSize),
    )
    const count = Math.max(...cells.map((cell) => cell.length))
    const rowHeight = count * rowLeading + 2 * rowPad
    const lastRow = index === rows.length - 1
    const reserved =
      lastRow && freshTableTop + rowHeight + signatureHeight <= bottom ? signatureHeight : 0
    if (count <= freshRowCapacity && top + rowHeight + reserved > bottom) addTablePage()

    let offset = 0
    while (offset < count) {
      if (top + rowLeading + 2 * rowPad > bottom) addTablePage()
      const capacity = Math.floor((bottom - top - 2 * rowPad) / rowLeading)
      const visible = Math.min(count - offset, capacity)
      const height = visible * rowLeading + 2 * rowPad
      if (index % 2 === 1) box(margin, top, width, height, alternate)
      for (const [i, cell] of cells.entries()) {
        for (const [j, value] of cell.slice(offset, offset + visible).entries()) {
          const baseline = top + rowPad + 10 + j * rowLeading
          if (i === 3) drawRight(value, right - rowPad, baseline, rowSize)
          else draw(value, cellsAt[i]! + rowPad, baseline, rowSize, false, i === 0 ? muted : ink)
        }
      }
      top += height
      rule(margin, right, top)
      offset += visible
    }
  }

  if (top + signatureHeight > bottom) addContinuation()
  top += 11
  box(margin, top, width, 34, tint)
  drawRight(`Общо: ${total} бр.`, right - 16, top + 22, 12, true, brand)
  top += 61
  const collectorX = margin + signatureWidth + signatureGap
  draw('Изготвил:', margin, top, 10, true)
  draw('Приел:', collectorX, top, 10, true)
  for (const [i, value] of preparer.entries()) draw(value, margin, top + 17 + i * rowLeading, 10)
  rule(collectorX, right, top + 20)
  top += 20 + preparer.length * rowLeading + 10
  for (const x of [margin, collectorX]) {
    rule(x, x + signatureWidth, top)
    draw('Подпис:', x, top + 14, 8.5, false, muted)
  }

  const pages = pdf.getPages()
  for (const [i, current] of pages.entries()) {
    page = current
    rule(margin, right, pageHeight - 43)
    draw(number, margin, pageHeight - 28, 8.5, true, brand)
    drawRight(`Страница ${i + 1} / ${pages.length}`, right, pageHeight - 28, 8.5, false, muted)
  }
  pdf.setTitle(`Приемо-предавателен протокол ${protocol.number}`)
  pdf.setAuthor(company.company_name || protocol.prepared_by_name)
  pdf.setSubject(`Доставка за ${protocol.client_name}`)
  return pdf.save()
}
