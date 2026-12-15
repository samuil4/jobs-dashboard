import { createClient } from '@supabase/supabase-js'
import { createProtocolPdfHandler } from './handler.ts'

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
    readAssets: async () => {
      const [regular, bold, experifyLogo, ...symbols] = await Promise.all([
        readAsset('DejaVuSans.ttf'),
        readAsset('DejaVuSans-Bold.ttf'),
        readAsset('experify-purple-v1.pdf'),
        readAsset('NotoSansSymbols-Regular.ttf'),
        readAsset('NotoSansSymbols2-Regular.ttf'),
      ])
      return { fonts: { regular, bold, symbols }, experifyLogo }
    },
  }),
)
