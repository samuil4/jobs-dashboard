import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { supabase } from '../lib/supabase'
import type {
  DeliveryProtocol,
  DeliveryProtocolHistory,
  DeliveryProtocolSummary,
  ProtocolDetails,
} from '../types/deliveryProtocol'
import { sofiaDate } from '../utils/deliveryProtocols'
import { useAuthStore } from './auth'

export const useDeliveryProtocolsStore = defineStore('deliveryProtocols', () => {
  const auth = useAuthStore()
  const drafts = ref<DeliveryProtocolSummary[]>([])
  const draftsError = ref<unknown>(null)
  const draftsLoaded = ref(false)
  const busyIds = ref(new Set<string>())
  const edits = ref<Record<string, { userId: string; details: ProtocolDetails }>>({})
  const byClient = computed(() => new Map(drafts.value.map((draft) => [draft.client_id, draft])))
  let subscriptionUsers = 0
  let channel: ReturnType<typeof supabase.channel> | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let draftRequest = 0
  let latestDraftRefresh: Promise<boolean>
  const changeListeners = new Set<() => void>()
  const downloads = new Map<string, Promise<DeliveryProtocol | null>>()

  watch(
    () => auth.userId,
    () => {
      edits.value = {}
    },
    { flush: 'sync' },
  )

  function fetchDrafts(): Promise<boolean> {
    const request = ++draftRequest
    const refresh = loadDrafts(request).then((success) =>
      request === draftRequest ? success : latestDraftRefresh,
    )
    if (request === draftRequest) latestDraftRefresh = refresh
    return refresh
  }

  async function loadDrafts(request: number): Promise<boolean> {
    try {
      const { data, error } = await supabase.rpc('get_delivery_protocol_drafts')
      if (request === draftRequest) {
        draftsError.value = error
        if (!error) drafts.value = (data ?? []) as DeliveryProtocolSummary[]
      }
      return !error
    } catch (error) {
      if (request === draftRequest) draftsError.value = error
      return false
    } finally {
      if (request === draftRequest) draftsLoaded.value = true
    }
  }

  function subscribe(onChange?: () => void) {
    subscriptionUsers++
    if (onChange) changeListeners.add(onChange)
    if (!channel) {
      const refresh = () => {
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = setTimeout(() => {
          void fetchDrafts()
          for (const listener of changeListeners) listener()
        }, 150)
      }
      channel = supabase
        .channel('staff-delivery-protocols')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'delivery_protocols' },
          refresh,
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'delivery_protocol_items' },
          refresh,
        )
        .subscribe((status) => {
          // Catch up on changes committed while the channel was joining.
          if (status === 'SUBSCRIBED') refresh()
        })
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      if (onChange) changeListeners.delete(onChange)
      if (--subscriptionUsers === 0 && channel) {
        void supabase.removeChannel(channel)
        channel = null
        if (refreshTimer) clearTimeout(refreshTimer)
      }
    }
  }

  function detailsFor(protocolId: string): ProtocolDetails {
    const { user, userId } = auth
    const cached = edits.value[protocolId]
    if (cached && cached.userId === userId) return cached.details

    const name =
      user?.user_metadata?.full_name ||
      user?.user_metadata?.username ||
      user?.email?.split('@')[0] ||
      ''
    const details = { preparedByName: String(name), documentDate: sofiaDate() }
    if (!userId) return details

    edits.value[protocolId] = { userId, details }
    return edits.value[protocolId]!.details
  }

  async function getProtocol(id: string): Promise<DeliveryProtocol> {
    const { data, error } = await supabase.rpc('get_delivery_protocol', { p_protocol_id: id })
    if (error) throw error
    return data as DeliveryProtocol
  }

  async function listHistory(filters: {
    clientId?: string
    query?: string
    from?: string
    to?: string
    page: number
  }): Promise<DeliveryProtocolHistory> {
    const { data, error } = await supabase.rpc('list_delivery_protocols', {
      p_client_id: filters.clientId || null,
      p_query: filters.query ?? '',
      p_from: filters.from || null,
      p_to: filters.to || null,
      p_limit: 25,
      p_offset: (filters.page - 1) * 25,
    })
    if (error) throw error
    return data as DeliveryProtocolHistory
  }

  async function performDownload(id: string, action: 'issue' | 'download') {
    try {
      const details = detailsFor(id)
      const { data, error } = await supabase.functions.invoke<Blob>('delivery-protocol-pdf', {
        body: {
          action,
          protocol_id: id,
          prepared_by_name: details.preparedByName,
          document_date: details.documentDate,
        },
      })
      if (error) {
        if ('context' in error && error.context instanceof Response) {
          const body = (await error.context.json().catch(() => null)) as { error?: string } | null
          if (body?.error) throw new Error(body.error)
        }
        throw error
      }
      if (!(data instanceof Blob) || !data.size || data.type !== 'application/pdf')
        throw new Error('protocol_pdf_failed')
      const protocol = await getProtocol(id).catch(() => null)
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url
      link.download = `${protocol?.number ?? id}.pdf`
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      // The account may have changed while the PDF was being generated.
      if (edits.value[id]?.details === details) delete edits.value[id]
      return protocol
    } finally {
      await fetchDrafts()
    }
  }

  function download(
    id: string,
    action: 'issue' | 'download' = 'download',
  ): Promise<DeliveryProtocol | null> {
    const existing = downloads.get(id)
    if (existing) return existing
    busyIds.value.add(id)
    const request = performDownload(id, action).finally(() => {
      downloads.delete(id)
      busyIds.value.delete(id)
    })
    downloads.set(id, request)
    return request
  }

  return {
    drafts,
    draftsError,
    draftsLoaded,
    byClient,
    busyIds,
    fetchDrafts,
    subscribe,
    detailsFor,
    getProtocol,
    listHistory,
    download,
  }
})
