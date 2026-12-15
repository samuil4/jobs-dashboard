import { createClient } from '@supabase/supabase-js'
import { createProtocolPdfHandler } from './handler.ts'
import { readProtocolPdfAssets } from './pdf.ts'

const url = Deno.env.get('SUPABASE_URL')!
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
})
const readAsset = (name: string) => Deno.readFile(new URL(`./assets/${name}`, import.meta.url))

Deno.serve(
  createProtocolPdfHandler({
    admin,
    createCaller: (authorization) =>
      createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
        auth: { persistSession: false },
        global: { headers: { Authorization: authorization } },
      }),
    readAssets: () => readProtocolPdfAssets(readAsset),
  }),
)
