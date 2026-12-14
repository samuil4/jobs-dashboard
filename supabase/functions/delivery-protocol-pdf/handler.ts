import type { SupabaseClient } from '@supabase/supabase-js'
import { generateProtocolPdf, validateProtocolFont, type ProtocolPdfData } from './pdf.ts'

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
  readFont: () => Promise<Uint8Array>
}

export function createProtocolPdfHandler({ admin, createCaller, readFont }: HandlerOptions) {
  let fontBytes: Uint8Array | undefined
  async function getFont() {
    if (!fontBytes) {
      const bytes = await readFont()
      await validateProtocolFont(bytes)
      fontBytes = bytes
    }
    return fontBytes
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
        // Check the deployed font before reserving a number or freezing a draft.
        await getFont()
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
        const font = await getFont()
        let logo: { bytes: Uint8Array; type: 'png' | 'jpeg' } | undefined
        const logoPath = protocol.company_snapshot?.logo_path
        if (logoPath) {
          try {
            const { data: asset, error } = await admin.storage
              .from('delivery-protocol-assets')
              .download(logoPath)
            if (error || !asset) throw error ?? new Error('Logo could not be loaded')
            const bytes = new Uint8Array(await asset.arrayBuffer())
            if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
              logo = { bytes, type: 'png' }
            } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
              logo = { bytes, type: 'jpeg' }
            } else throw new Error('Unsupported logo format')
          } catch (error) {
            console.warn('Protocol logo omitted:', logoPath, error)
          }
        }
        const bytes = await generateProtocolPdf(protocol as ProtocolPdfData, font, logo)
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
