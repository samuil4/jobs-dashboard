import { readFile } from 'node:fs/promises'
import { readProtocolPdfAssets } from '../../supabase/functions/delivery-protocol-pdf/pdf.ts'

const assetsDir = new URL('../../supabase/functions/delivery-protocol-pdf/assets/', import.meta.url)
const readAsset = async (name: string) => new Uint8Array(await readFile(new URL(name, assetsDir)))

export const readFixturePdfAssets = () => readProtocolPdfAssets(readAsset)
