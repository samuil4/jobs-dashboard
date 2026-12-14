import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib'

export interface ProtocolPdfData {
  number: string
  document_date: string
  client_name: string
  prepared_by_name: string
  company_snapshot: {
    company_name?: string
    registration_number?: string
    vat_number?: string
    address?: string
    contact?: string
    logo_path?: string | null
  } | null
  items: { job_id: string; job_name: string; purchase_order: string | null; quantity: number }[]
}

export async function validateProtocolFont(bytes: Uint8Array): Promise<void> {
  const document = await PDFDocument.create()
  document.registerFontkit(fontkit)
  await document.embedFont(bytes, { subset: true })
}

function wrapText(text: string, width: number, font: PDFFont, size: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(/\s+/)) {
    if (!word) continue
    if (font.widthOfTextAtSize(line ? `${line} ${word}` : word, size) <= width) {
      line = line ? `${line} ${word}` : word
      continue
    }
    if (line) lines.push(line)
    line = ''
    for (const character of word) {
      if (line && font.widthOfTextAtSize(line + character, size) > width) {
        lines.push(line)
        line = ''
      }
      line += character
    }
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

export async function generateProtocolPdf(
  protocol: ProtocolPdfData,
  fontBytes: Uint8Array,
  logo?: { bytes: Uint8Array; type: 'png' | 'jpeg' },
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(fontBytes, { subset: true })
  const characters = new Set(font.getCharacterSet())
  const clean = (value: string) =>
    [...value.replace(/[\u0000-\u001f\u007f]/g, ' ')]
      .map((character) => (characters.has(character.codePointAt(0)!) ? character : '?'))
      .join('')
  const margin = 36
  const width = 523
  const indexWidth = Math.max(
    36,
    Math.ceil(font.widthOfTextAtSize(String(protocol.items.length), 9.5)) + 12,
  )
  const columns = [indexWidth, 100, width - indexWidth - 195, 95]
  const lineHeight = 14
  let page: PDFPage
  let y = 0
  const draw = (text: string, x: number, atY: number, size = 10) => {
    page.drawText(clean(text), { x, y: atY, size, font, color: rgb(0.08, 0.1, 0.15) })
  }
  const date = protocol.document_date.split('-').reverse().join('.')
  const tableHeader = () => {
    page.drawRectangle({ x: margin, y: y - 25, width, height: 25, color: rgb(0.93, 0.94, 0.96) })
    let x = margin
    for (const [index, label] of ['№', 'PO', 'Поръчка', 'Количество, бр.'].entries()) {
      draw(label, x + 6, y - 16, 9)
      x += columns[index]!
    }
    y -= 25
  }
  const blankPage = () => {
    page = pdf.addPage([595, 842])
    y = 806
  }
  const flowLines = (lines: string[], size: number, spacing: number) => {
    for (const line of lines) {
      if (y < 180) blankPage()
      draw(line, margin, y, size)
      y -= spacing
    }
  }
  const newPage = (continuation: boolean) => {
    blankPage()
    if (continuation) {
      draw(`Протокол № ${protocol.number} / ${date}`, margin, y, 11)
      y -= 22
      flowLines(wrapText(clean(`Клиент: ${protocol.client_name}`), width, font, 10), 10, lineHeight)
      y -= 8
      tableHeader()
    }
  }
  newPage(false)
  let embeddedLogo
  if (logo) {
    try {
      embeddedLogo =
        logo.type === 'png' ? await pdf.embedPng(logo.bytes) : await pdf.embedJpg(logo.bytes)
    } catch (error) {
      console.warn('Invalid protocol logo omitted:', error)
    }
  }
  const company = protocol.company_snapshot ?? {}
  const companyLines = [
    company.company_name
      ? `Доставчик: ${company.company_name}`
      : 'Доставчик: __________________________________',
    company.registration_number ? `ЕИК: ${company.registration_number}` : '',
    company.vat_number ? `ДДС №: ${company.vat_number}` : '',
    company.address ?? '',
    company.contact ?? '',
  ].filter(Boolean)
  const headerTop = y
  for (const text of companyLines) {
    flowLines(
      wrapText(clean(text).slice(0, 1000), embeddedLogo ? 370 : width, font, 10),
      10,
      lineHeight,
    )
  }
  if (embeddedLogo) {
    const embedded = embeddedLogo
    const scale = Math.min(110 / embedded.width, 60 / embedded.height)
    page!.drawImage(embedded, {
      x: 559 - embedded.width * scale,
      y: headerTop - embedded.height * scale + 10,
      width: embedded.width * scale,
      height: embedded.height * scale,
    })
    y = Math.min(y, headerTop - 65)
  }
  if (y < 300) blankPage()
  y -= 24
  draw('ПРИЕМО-ПРЕДАВАТЕЛЕН ПРОТОКОЛ', margin, y, 16)
  y -= 26
  draw(`№ ${protocol.number} / ${date}`, margin, y, 12)
  y -= 30
  flowLines(wrapText(clean(`Клиент: ${protocol.client_name}`), width, font, 11), 11, 16)
  y -= 12
  tableHeader()

  const grouped = new Map<string, { name: string; po: string; quantity: number }>()
  for (const item of protocol.items) {
    const key = JSON.stringify([item.job_id, item.job_name, item.purchase_order])
    const row = grouped.get(key)
    if (row) row.quantity += item.quantity
    else
      grouped.set(key, {
        name: item.job_name,
        po: item.purchase_order ?? '—',
        quantity: item.quantity,
      })
  }
  let index = 0
  let total = 0
  for (const row of grouped.values()) {
    total += row.quantity
    const cells = [String(++index), row.po, row.name, String(row.quantity)].map((value, i) =>
      wrapText(clean(value), columns[i]! - 12, font, 9.5),
    )
    const count = Math.max(...cells.map((cell) => cell.length))
    let offset = 0
    while (offset < count) {
      if (y < 110) newPage(true)
      const visible = Math.min(count - offset, Math.max(1, Math.floor((y - 80 - 12) / lineHeight)))
      const height = visible * lineHeight + 12
      let x = margin
      for (let column = 0; column < columns.length; column++) {
        page!.drawRectangle({
          x,
          y: y - height,
          width: columns[column]!,
          height,
          borderWidth: 0.5,
          borderColor: rgb(0.8, 0.82, 0.85),
        })
        cells[column]!.slice(offset, offset + visible).forEach((line, j) =>
          draw(line, x + 6, y - 16 - j * lineHeight, 9.5),
        )
        x += columns[column]!
      }
      y -= height
      offset += visible
    }
  }
  if (y < 210) newPage(true)
  y -= 28
  draw(`Общо: ${total} бр.`, margin, y, 12)
  y -= 40
  const preparerLines = wrapText(clean(`Изготвил: ${protocol.prepared_by_name}`), 245, font, 10)
  preparerLines.forEach((line, i) => draw(line, margin, y - i * lineHeight))
  draw('Приел: __________________________', 310, y)
  y -= Math.max(preparerLines.length * lineHeight, 16) + 22
  draw('Подпис: ________________________', margin, y)
  draw('Подпис: ________________________', 310, y)
  const pages = pdf.getPages()
  for (const [i, current] of pages.entries()) {
    page = current
    draw(`Страница ${i + 1} / ${pages.length}`, margin, 28, 9)
    draw(protocol.number, 440, 28, 9)
  }
  pdf.setTitle(`Приемо-предавателен протокол ${protocol.number}`)
  pdf.setAuthor(protocol.prepared_by_name)
  pdf.setSubject(`Доставка за ${protocol.client_name}`)
  return pdf.save()
}
