import type { SupabaseClient } from '@supabase/supabase-js'
import {
  EXPERIFY_LOGO_PATH,
  generateProtocolPdf,
  validateProtocolPdfAssets,
  type ProtocolPdfAssets,
  type ProtocolPdfData,
  type ProtocolPdfLogo,
} from './pdf.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (error: string, status = 400) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
interface HandlerOptions {
  admin: SupabaseClient
  createCaller: (authorization: string) => SupabaseClient
  readAssets: () => Promise<ProtocolPdfAssets>
}

async function getLogo(
  admin: SupabaseClient,
  path: string | null | undefined,
  assets: ProtocolPdfAssets,
): Promise<ProtocolPdfLogo | undefined> {
  if (!path) return
  if (path === EXPERIFY_LOGO_PATH) return { bytes: assets.experifyLogo, type: 'pdf' }
  try {
    const { data: asset, error } = await admin.storage
      .from('delivery-protocol-assets')
      .download(path)
    if (error || !asset) throw error ?? new Error('Logo could not be loaded')
    const bytes = new Uint8Array(await asset.arrayBuffer())
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return { bytes, type: 'png' }
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return { bytes, type: 'jpeg' }
    throw new Error('Unsupported logo format')
  } catch (error) {
    console.warn('Protocol logo omitted:', path, error)
  }
}

export function createProtocolPdfHandler({ admin, createCaller, readAssets }: HandlerOptions) {
  let assetLoad: Promise<ProtocolPdfAssets> | undefined
  function getAssets() {
    assetLoad ??= readAssets()
      .then(async (assets) => {
        await validateProtocolPdfAssets(assets)
        return assets
      })
      .catch((error: unknown) => {
        assetLoad = undefined
        throw error
      })
    return assetLoad
  }
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
    if (req.method !== 'POST') return json('method_not_allowed', 405)
    const authorization = req.headers.get('Authorization') ?? ''
    const token = authorization.replace(/^Bearer\s+/i, '').trim()
    if (!token) return json('staff_only', 401)
    const caller = createCaller(authorization)
    const { data: user, error: authError } = await admin.auth.getUser(token)
    if (authError || !user.user) return json('staff_only', 401)
    const { data: isStaff, error: roleError } = await caller.rpc('is_staff_user')
    if (roleError || !isStaff) return json('staff_only', 403)

    try {
      const body = await req.json()
      if (!uuid.test(body.protocol_id ?? '') || !['issue', 'download'].includes(body.action))
        return json('invalid_request')
      const { data: existing, error: readError } = await caller.rpc('get_delivery_protocol', {
        p_protocol_id: body.protocol_id,
      })
      if (readError) return json(readError.message, 404)
      let protocol = existing
      if (protocol.status === 'draft') {
        if (body.action !== 'issue') return json('protocol_pdf_missing', 409)
        if (
          typeof body.document_date !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(body.document_date) ||
          typeof body.prepared_by_name !== 'string'
        )
          return json('protocol_details_required')
        // Check the bundled fonts and logo before reserving a number.
        await getAssets()
        const { data, error } = await caller.rpc('begin_delivery_protocol_issue', {
          p_protocol_id: protocol.id,
          p_prepared_by_name: body.prepared_by_name,
          p_document_date: body.document_date,
        })
        if (error) return json(error.message, 409)
        protocol = data
      }
      const path = `${protocol.id}.pdf`
      const bucket = admin.storage.from('delivery-protocols')
      let { data: file } = await bucket.download(path)
      if (!file && protocol.status === 'issued') return json('protocol_pdf_missing', 503)
      if (!file) {
        const assets = await getAssets()
        const document = protocol as ProtocolPdfData
        const logo = await getLogo(admin, document.company_snapshot?.logo_path, assets)
        const bytes = await generateProtocolPdf(document, assets.fonts, logo)
        const { error: uploadError } = await bucket.upload(path, bytes, {
          contentType: 'application/pdf',
          upsert: false,
        })
        // Another request may have uploaded the very same immutable document.
        const result = await bucket.download(path)
        if (result.error || !result.data)
          throw uploadError ?? result.error ?? new Error('PDF upload failed')
        file = result.data
      }
      if (protocol.status !== 'issued') {
        const { error } = await admin.rpc('complete_delivery_protocol_issue', {
          p_protocol_id: protocol.id,
        })
        if (error) throw error
      }
      return new Response(file, {
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/pdf',
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `attachment; filename="${protocol.number}.pdf"`,
        },
      })
    } catch (error) {
      console.error('delivery-protocol-pdf:', error)
      return json('protocol_pdf_failed', 500)
    }
  }
}
