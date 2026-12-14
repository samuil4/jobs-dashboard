import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { useDeliveryProtocolsStore } from '../../src/stores/deliveryProtocols'
import DeliveryProtocolModal from '../../src/components/delivery/DeliveryProtocolModal.vue'
import DeliveryProtocolsView from '../../src/views/DeliveryProtocolsView.vue'
import bg from '../../src/locales/bg'
import en from '../../src/locales/en'
import uk from '../../src/locales/uk'
import { pluralRules } from '../../src/i18n/pluralization'
import { deliveryProtocolErrorKey } from '../../src/utils/deliveryProtocols'

const api = vi.hoisted(() => ({
  rpc: vi.fn(),
  invoke: vi.fn(),
  channel: vi.fn(),
  removeChannel: vi.fn(),
}))
vi.mock('../../src/lib/supabase', () => ({
  supabase: { ...api, functions: { invoke: api.invoke } },
}))
vi.mock('../../src/stores/auth', () => ({
  useAuthStore: () => ({ user: { user_metadata: { full_name: 'Самуил' } } }),
}))
vi.mock('../../src/stores/clients', () => ({
  useClientsStore: () => ({
    fetchClients: vi.fn().mockResolvedValue(undefined),
    clientOptions: [],
  }),
}))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }))
vi.mock('vue-sonner', () => ({ toast: { error: vi.fn() } }))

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

describe('protocol preview', () => {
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
