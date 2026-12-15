import { readFile } from 'node:fs/promises'
import type { ProtocolPdfAssets } from '../../supabase/functions/delivery-protocol-pdf/pdf.ts'

const assetsDir = new URL('../../supabase/functions/delivery-protocol-pdf/assets/', import.meta.url)
const readAsset = async (name: string) => new Uint8Array(await readFile(new URL(name, assetsDir)))

export async function readProtocolPdfAssets(): Promise<ProtocolPdfAssets> {
  const [regular, bold, experifyLogo, ...symbols] = await Promise.all([
    readAsset('DejaVuSans.ttf'),
    readAsset('DejaVuSans-Bold.ttf'),
    readAsset('experify-purple-v1.pdf'),
    readAsset('NotoSansSymbols-Regular.ttf'),
    readAsset('NotoSansSymbols2-Regular.ttf'),
  ])
  return { fonts: { regular, bold, symbols }, experifyLogo }
}
