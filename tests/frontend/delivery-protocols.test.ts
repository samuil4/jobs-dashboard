import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { useAuthStore } from '../../src/stores/auth'
import { useDeliveryProtocolsStore } from '../../src/stores/deliveryProtocols'
import DeliveryProtocolModal from '../../src/components/delivery/DeliveryProtocolModal.vue'
import DeliveryProtocolsView from '../../src/views/DeliveryProtocolsView.vue'
import bg from '../../src/locales/bg'
import en from '../../src/locales/en'
import uk from '../../src/locales/uk'
import { pluralRules } from '../../src/i18n/pluralization'
import { deliveryProtocolErrorKey, sofiaDate } from '../../src/utils/deliveryProtocols'

const api = vi.hoisted(() => ({
  rpc: vi.fn(),
  invoke: vi.fn(),
  channel: vi.fn(),
  removeChannel: vi.fn(),
}))
vi.mock('../../src/lib/supabase', () => ({
  supabase: { ...api, functions: { invoke: api.invoke } },
}))
vi.mock('../../src/stores/clients', () => ({
  useClientsStore: () => ({
    fetchClients: vi.fn().mockResolvedValue(undefined),
    clientOptions: [],
  }),
}))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }))
vi.mock('vue-sonner', () => ({ toast: { error: vi.fn() } }))

const staff = {
  id: 'staff-1',
  aud: 'authenticated',
  app_metadata: {},
  user_metadata: { full_name: 'Самуил' },
  created_at: '',
}
const otherStaff = { ...staff, id: 'staff-2', user_metadata: { full_name: 'Олексій' } }
const draft = {
  id: 'protocol-1',
  client_id: 'client-1',
  client_name: 'Клиент',
  status: 'draft' as const,
  number: null,
  document_date: '2026-12-14',
  prepared_by_name: '',
  pdf_path: null,
  created_at: '',
  updated_at: '',
  issued_at: null,
  items: [
    {
      id: 'item-1',
      protocol_id: 'protocol-1',
      job_id: 'job-1',
      job_update_id: 'event-1',
      job_name: 'Детайл',
      purchase_order: 'PO-1',
      quantity: 5,
      created_at: '',
    },
  ],
}
const draftSummary = {
  id: draft.id,
  client_id: draft.client_id,
  client_name: draft.client_name,
  item_count: 1,
  total_quantity: 5,
  updated_at: draft.updated_at,
}
const issued = {
  ...draft,
  status: 'issued' as const,
  number: 'PPP-00000001',
  prepared_by_name: 'Самуил',
  pdf_path: 'file.pdf',
}
const history = {
  rows: [{ ...issued, status: 'issued' as const, item_count: 1, total_quantity: 5 }],
  total: 1,
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function i18n(locale = 'bg') {
  return createI18n({ legacy: false, locale, messages: { bg, en, uk }, pluralRules })
}
const wrappers: ReturnType<typeof mount>[] = []
function render(
  component: typeof DeliveryProtocolModal | typeof DeliveryProtocolsView,
  props = {},
) {
  const wrapper = mount(component, {
    props,
    attachTo: document.body,
    global: { plugins: [i18n()], stubs: { Teleport: true, RouterLink: true } },
  })
  wrappers.push(wrapper)
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  useAuthStore().user = staff
  api.rpc.mockReset().mockImplementation(async (name: string) => ({
    data: name === 'get_delivery_protocol' ? issued : [],
    error: null,
  }))
  api.invoke
    .mockReset()
    .mockResolvedValue({ data: new Blob(['%PDF'], { type: 'application/pdf' }), error: null })
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:protocol')
      static revokeObjectURL = vi.fn()
    },
  )
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
})
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('protocol edit cache', () => {
  it('discards all unsaved details when switching accounts or signing out', () => {
    const auth = useAuthStore()
    const store = useDeliveryProtocolsStore()
    Object.assign(store.detailsFor(draft.id), {
      preparedByName: 'Custom preparer',
      documentDate: '2000-01-01',
    })
    store.detailsFor('protocol-2').preparedByName = 'Another unsaved name'

    auth.user = otherStaff
    const details = store.detailsFor(draft.id)
    expect(details).toEqual({ preparedByName: 'Олексій', documentDate: sofiaDate() })
    details.preparedByName = 'Second custom preparer'

    auth.user = null
    auth.user = otherStaff
    expect(store.detailsFor(draft.id).preparedByName).toBe('Олексій')
    auth.user = staff
    expect(store.detailsFor('protocol-2').preparedByName).toBe('Самуил')
  })

  it('preserves the same user’s edits when retrying a failed PDF request', async () => {
    vi.useFakeTimers()
    const store = useDeliveryProtocolsStore()
    const details = store.detailsFor(draft.id)
    details.preparedByName = 'Custom preparer'
    details.documentDate = '2026-12-14'
    api.invoke.mockRejectedValueOnce(new Error('Network failed'))

    await expect(store.download(draft.id, 'issue')).rejects.toThrow('Network failed')
    useAuthStore().user = { ...staff }
    expect(store.detailsFor(draft.id)).toBe(details)
    await expect(store.download(draft.id, 'issue')).resolves.toEqual(issued)
    expect(api.invoke).toHaveBeenLastCalledWith('delivery-protocol-pdf', {
      body: {
        action: 'issue',
        protocol_id: draft.id,
        prepared_by_name: 'Custom preparer',
        document_date: '2026-12-14',
      },
    })
    expect(store.detailsFor(draft.id).preparedByName).toBe('Самуил')
  })

  it('preserves the new account’s edits when an earlier download completes', async () => {
    vi.useFakeTimers()
    const pending = deferred<{ data: Blob; error: null }>()
    api.invoke.mockReturnValueOnce(pending.promise)
    const store = useDeliveryProtocolsStore()
    const download = store.download(draft.id, 'issue')

    useAuthStore().user = otherStaff
    const details = store.detailsFor(draft.id)
    details.preparedByName = 'Second custom preparer'
    pending.resolve({ data: new Blob(['%PDF'], { type: 'application/pdf' }), error: null })
    await download

    expect(store.detailsFor(draft.id)).toBe(details)
    expect(store.detailsFor(draft.id).preparedByName).toBe('Second custom preparer')
  })
})

describe('download contract', () => {
  it('concurrent callers await the same actual download instead of reporting an early success', async () => {
    vi.useFakeTimers()
    const pending = deferred<{ data: Blob; error: null }>()
    api.invoke.mockReturnValue(pending.promise)
    const store = useDeliveryProtocolsStore()
    const first = store.download(draft.id, 'issue')
    const second = store.download(draft.id, 'issue')
    let completed = false
    void second.then(() => {
      completed = true
    })
    await Promise.resolve()
    expect(completed).toBe(false)
    expect(store.busyIds.has(draft.id)).toBe(true)
    pending.resolve({ data: new Blob(['%PDF'], { type: 'application/pdf' }), error: null })
    expect(await first).toEqual(issued)
    expect(await second).toEqual(issued)
    expect(api.invoke).toHaveBeenCalledTimes(1)
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1)
    expect(store.busyIds.size).toBe(0)
  })

  it('propagates a real download failure to every concurrent caller', async () => {
    const pending = deferred<never>()
    api.invoke.mockReturnValue(pending.promise)
    const store = useDeliveryProtocolsStore()
    const results = Promise.allSettled([store.download(draft.id), store.download(draft.id)])
    pending.reject(new Error('Network failed'))
    expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled()
    expect(store.busyIds.size).toBe(0)
  })

  it('keeps a completed file download successful if metadata and draft refreshes fail', async () => {
    vi.useFakeTimers()
    api.rpc.mockRejectedValue(new Error('Refresh failed'))
    const store = useDeliveryProtocolsStore()
    await expect(store.download(draft.id)).resolves.toBeNull()
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1)
    expect(store.draftsError).toBeTruthy()
  })
})

describe('draft refresh', () => {
  it.each([false, true])(
    'reports the outcome %s of the latest refresh to stale callers',
    async (success) => {
      const store = useDeliveryProtocolsStore()
      const older = deferred<{ data: (typeof draftSummary)[]; error: null }>()
      const latest = deferred<{ data: (typeof draftSummary)[] | null; error: Error | null }>()
      api.rpc.mockReturnValueOnce(older.promise).mockReturnValueOnce(latest.promise)
      const first = store.fetchDrafts()
      const second = store.fetchDrafts()
      const completed = vi.fn()
      void first.then(completed)

      if (success) older.reject(new Error('Stale refresh failed'))
      else older.resolve({ data: [{ ...draftSummary, id: 'stale' }], error: null })
      await flushPromises()
      expect(completed).not.toHaveBeenCalled()
      expect(store.drafts).toEqual([])
      expect(store.draftsError).toBeNull()
      expect(store.draftsLoaded).toBe(false)

      const data = success ? [draftSummary] : null
      const error = success ? null : new Error('Latest refresh failed')
      latest.resolve({ data, error })
      expect(await Promise.all([first, second])).toEqual([success, success])
      expect(store.drafts).toEqual(data ?? [])
      expect(store.draftsError).toBe(error)
      expect(store.draftsLoaded).toBe(true)
    },
  )
})

describe('protocol preview', () => {
  it.each(['resolves', 'rejects'] as const)(
    'loads the latest client draft once a pending preview request %s',
    async (outcome) => {
      const store = useDeliveryProtocolsStore()
      store.drafts = [draftSummary]
      const pending = deferred<typeof draft | typeof issued>()
      const latest = {
        ...draft,
        id: 'protocol-3',
        updated_at: outcome === 'resolves' ? draft.updated_at : '2026-12-15T08:30:00Z',
        items: [{ ...draft.items[0]!, job_name: 'Latest draft item' }],
      }
      vi.spyOn(store, 'fetchDrafts').mockResolvedValue(true)
      const get = vi
        .spyOn(store, 'getProtocol')
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(latest)
      const wrapper = render(DeliveryProtocolModal, { clientId: draft.client_id })
      await flushPromises()
      expect(get.mock.calls).toEqual([[draft.id]])

      const changed = { ...draftSummary, id: 'protocol-2', updated_at: latest.updated_at }
      store.drafts = [changed]
      await flushPromises()
      store.drafts = [{ ...changed, id: latest.id }]
      await flushPromises()
      expect(get.mock.calls).toEqual([[draft.id]])

      if (outcome === 'resolves') pending.resolve(issued)
      else pending.reject(new Error('Previous draft unavailable'))
      await flushPromises()

      expect(get.mock.calls).toEqual([[draft.id], [latest.id]])
      expect(wrapper.text()).toContain('Latest draft item')
      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    },
  )

  it('keeps an explicit protocol preview pinned when its client gets a newer draft', async () => {
    const store = useDeliveryProtocolsStore()
    store.drafts = [draftSummary]
    const fetchDrafts = vi.spyOn(store, 'fetchDrafts').mockResolvedValue(true)
    const get = vi.spyOn(store, 'getProtocol').mockResolvedValue(draft)
    const wrapper = render(DeliveryProtocolModal, {
      protocolId: draft.id,
      clientId: draft.client_id,
    })
    await flushPromises()

    store.drafts = [{ ...draftSummary, id: 'protocol-2', updated_at: '2026-12-15T08:30:00Z' }]
    await flushPromises()

    expect(get.mock.calls).toEqual([[draft.id]])
    expect(fetchDrafts).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain(draft.items[0]!.job_name)
  })

  it('retries issuance for the attempted protocol after a newer client draft appears', async () => {
    const store = useDeliveryProtocolsStore()
    store.drafts = [draftSummary]
    const newer = { ...draft, id: 'protocol-2' }
    vi.spyOn(store, 'fetchDrafts').mockResolvedValue(true)
    const get = vi
      .spyOn(store, 'getProtocol')
      .mockImplementation(async (id) => (id === draft.id ? draft : newer))
    const download = vi
      .spyOn(store, 'download')
      .mockRejectedValueOnce(new Error('Issue failed'))
      .mockResolvedValueOnce(issued)
    const wrapper = render(DeliveryProtocolModal, { clientId: draft.client_id })
    await flushPromises()
    await wrapper.get('footer button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    store.drafts = [{ ...draftSummary, id: newer.id }]
    await flushPromises()
    await wrapper.get('footer button').trigger('click')
    await flushPromises()

    expect(get.mock.calls).toEqual([[draft.id], [draft.id]])
    expect(download.mock.calls).toEqual([
      [draft.id, 'issue'],
      [draft.id, 'issue'],
    ])
    expect(wrapper.text()).toContain(issued.number)
  })

  it('uses the successful download result without an extra RPC that can show a false error', async () => {
    const store = useDeliveryProtocolsStore()
    const get = vi
      .spyOn(store, 'getProtocol')
      .mockResolvedValueOnce(draft)
      .mockRejectedValue(new Error('Refresh failed'))
    vi.spyOn(store, 'download').mockResolvedValue(issued)
    const wrapper = render(DeliveryProtocolModal, { protocolId: draft.id })
    await flushPromises()
    await wrapper.find('footer button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain(issued.number)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('closes after a completed download when metadata cannot be refreshed, without displaying a PDF failure', async () => {
    const store = useDeliveryProtocolsStore()
    vi.spyOn(store, 'getProtocol')
      .mockResolvedValueOnce(draft)
      .mockRejectedValue(new Error('Refresh failed'))
    vi.spyOn(store, 'download').mockResolvedValue(null)
    const wrapper = render(DeliveryProtocolModal, { protocolId: draft.id })
    await flushPromises()
    await wrapper.find('footer button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})

describe('history refresh', () => {
  it('catches up drafts and history when the realtime channel joins', async () => {
    vi.useFakeTimers()
    const channel = {
      on: vi.fn(() => channel),
      subscribe: vi.fn<(callback?: (status: string) => void) => unknown>(() => channel),
    }
    api.channel.mockReturnValue(channel)
    let visibleHistory: typeof history = { rows: [], total: 0 }
    api.rpc.mockImplementation(async (name: string) => ({
      data: name === 'list_delivery_protocols' ? visibleHistory : [],
      error: null,
    }))
    const store = useDeliveryProtocolsStore()
    store.drafts = [draftSummary]
    const wrapper = render(DeliveryProtocolsView)
    await flushPromises()
    expect(wrapper.text()).not.toContain(issued.number)

    // The draft is issued after the first history query and before the channel joins.
    visibleHistory = history
    const reportStatus = channel.subscribe.mock.lastCall?.[0]
    reportStatus?.('TIMED_OUT')
    await vi.advanceTimersByTimeAsync(300)
    expect(api.rpc).toHaveBeenCalledTimes(1)

    reportStatus?.('SUBSCRIBED')
    await vi.advanceTimersByTimeAsync(300)
    expect(api.rpc.mock.calls.map(([name]) => name)).toEqual([
      'list_delivery_protocols',
      'get_delivery_protocol_drafts',
      'list_delivery_protocols',
    ])
    expect(store.drafts).toEqual([])
    expect(wrapper.text()).toContain(issued.number)
  })

  it('keeps the previous table visible until a refresh completes', async () => {
    const store = useDeliveryProtocolsStore()
    vi.spyOn(store, 'subscribe').mockReturnValue(() => undefined)
    const refresh = deferred<typeof history>()
    vi.spyOn(store, 'listHistory')
      .mockResolvedValueOnce(history)
      .mockReturnValueOnce(refresh.promise)
    const wrapper = render(DeliveryProtocolsView)
    await flushPromises()
    await wrapper.find('.page-heading button').trigger('click')
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.find('[role="status"]').exists()).toBe(true)
    refresh.resolve(history)
    await flushPromises()
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
  })

  it('subscribes to remote changes and releases its subscription when leaving history', async () => {
    vi.useFakeTimers()
    const store = useDeliveryProtocolsStore()
    let changed!: () => void
    const unsubscribe = vi.fn()
    vi.spyOn(store, 'subscribe').mockImplementation((callback) => {
      changed = callback!
      return unsubscribe
    })
    const list = vi.spyOn(store, 'listHistory').mockResolvedValue(history)
    const wrapper = render(DeliveryProtocolsView)
    await flushPromises()
    expect(list).toHaveBeenCalledTimes(1)
    changed()
    await vi.advanceTimersByTimeAsync(150)
    await flushPromises()
    expect(list).toHaveBeenCalledTimes(2)
    wrapper.unmount()
    wrappers.splice(wrappers.indexOf(wrapper), 1)
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('shares one realtime channel and notifies the history listener while other views are subscribed', async () => {
    vi.useFakeTimers()
    let changed!: () => void
    const channel = {
      on: vi.fn((_event, _filter, callback) => {
        changed = callback
        return channel
      }),
      subscribe: vi.fn(() => channel),
    }
    api.channel.mockReturnValue(channel)
    const store = useDeliveryProtocolsStore()
    const listener = vi.fn()
    const stopHistory = store.subscribe(listener)
    const stopDashboard = store.subscribe()
    changed()
    await vi.advanceTimersByTimeAsync(150)
    expect(listener).toHaveBeenCalledOnce()
    expect(api.channel).toHaveBeenCalledTimes(1)
    stopHistory()
    expect(api.removeChannel).not.toHaveBeenCalled()
    stopDashboard()
    expect(api.removeChannel).toHaveBeenCalledWith(channel)
  })
})

it('uses the locale plural rules for one, several and many protocols', () => {
  const translator = i18n()
  expect(translator.global.t('protocols.protocolCount', 1)).toBe('1 протокол')
  expect(translator.global.t('protocols.protocolCount', 2)).toBe('2 протокола')
  translator.global.locale.value = 'uk'
  expect(translator.global.t('protocols.protocolCount', 1)).toBe('1 протокол')
  expect(translator.global.t('protocols.protocolCount', 2)).toBe('2 протоколи')
  expect(translator.global.t('protocols.protocolCount', 5)).toBe('5 протоколів')
  expect(translator.global.t('protocols.protocolCount', 21)).toBe('21 протокол')
})

it('recognizes missing migration/schema errors without treating network errors as migration failures', () => {
  for (const code of ['PGRST202', 'PGRST205', '42P01'])
    expect(deliveryProtocolErrorKey({ code })).toBe('protocols.errors.setupRequired')
  expect(deliveryProtocolErrorKey(new Error('Network failed'))).toBe('protocols.errors.generic')
})
