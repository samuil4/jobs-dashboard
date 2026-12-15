import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { createI18n } from 'vue-i18n'
import en from '../../src/locales/en'
import type { JobWithHistory } from '../../src/types/job'
import DashboardView from '../../src/views/DashboardView.vue'

const api = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), jobDetails: vi.fn() }))
const toast = vi.hoisted(() => ({ warning: vi.fn(), dismiss: vi.fn() }))
vi.mock('../../src/lib/supabase', () => {
  const channel = { on: () => channel, subscribe: () => channel }
  return {
    supabase: { ...api, channel: () => channel, removeChannel: vi.fn() },
  }
})
vi.mock('../../src/stores/auth', () => ({ useAuthStore: () => ({ userId: 'staff-1' }) }))
vi.mock('vue-sonner', () => ({ toast }))
vi.mock('vue-router', () => ({ useRouter: () => ({}) }))

const job: JobWithHistory = {
  id: 'job-1',
  name: 'Test job',
  purchase_order: null,
  invoice: null,
  parts_needed: 20,
  parts_produced: 5,
  parts_overproduced: 0,
  notes: null,
  delivered: 0,
  parts_failed: 0,
  archived: false,
  status: 'active',
  priority: 'normal',
  assignee: 'Samuil',
  created_at: '2026-12-15T08:00:00Z',
  updated_at: '2026-12-15T08:00:00Z',
  client_id: null,
  job_updates: [
    {
      id: 'event-1',
      job_id: 'job-1',
      delta: 5,
      update_type: 'production',
      created_at: '2026-12-15T08:00:00Z',
    },
  ],
}
const refreshFailure = { data: null, error: { message: 'Network failed' } }
let wrapper: ReturnType<typeof mount>

beforeEach(() => {
  api.rpc.mockReset().mockResolvedValue({ data: [], error: null })
  api.jobDetails.mockReset().mockResolvedValue({ data: job, error: null })
  api.from.mockImplementation((table: string) => {
    const result = { data: table === 'jobs' ? [job] : [], error: null }
    return {
      select: () => ({
        ...result,
        order: async () => result,
        eq: () => ({ single: api.jobDetails }),
      }),
    }
  })
  vi.spyOn(window, 'alert').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => wrapper?.unmount())

async function openHistoryModal(action: 'update' | 'delete') {
  wrapper = mount(DashboardView, {
    global: {
      plugins: [createPinia(), createI18n({ legacy: false, locale: 'en', messages: { en } })],
      provide: { openCreateModal: ref(null) },
      stubs: { Teleport: true },
    },
  })
  await flushPromises()
  await wrapper.get('.staff-view-cell button').trigger('click')
  const button = action === 'update' ? 'Edit' : 'Delete'
  await wrapper.get(`.history-actions button[title="${button}"]`).trigger('click')
}

async function submitHistoryChange(action: 'update' | 'delete') {
  if (action === 'update') {
    await wrapper.get('#history-delta').setValue('7')
    await wrapper.get('.overlay form').trigger('submit')
  } else {
    await wrapper.get('.confirm-modal .btn-danger').trigger('click')
  }
  await flushPromises()
}

it.each(['update', 'delete'] as const)(
  'keeps the %s modal open when the mutation is rejected',
  async (action) => {
    await openHistoryModal(action)
    api.rpc.mockResolvedValueOnce({ data: null, error: { message: 'history_not_found' } })

    await submitHistoryChange(action)

    expect(wrapper.find('.overlay').exists()).toBe(true)
    expect(window.alert).toHaveBeenCalledOnce()
    expect(api.jobDetails).not.toHaveBeenCalled()
    expect(api.rpc.mock.calls.map(([name]) => name)).toEqual([
      'get_delivery_protocol_drafts',
      'mutate_job_history',
    ])
    expect(toast.warning).not.toHaveBeenCalled()
  },
)

it.each([
  { action: 'update', failedRead: 'job' },
  { action: 'delete', failedRead: 'drafts' },
] as const)(
  'closes after $action and offers a read-only retry if the $failedRead refresh fails',
  async ({ action, failedRead }) => {
    await openHistoryModal(action)
    let failRefresh!: (result: typeof refreshFailure) => void
    const pendingRead = new Promise<typeof refreshFailure>((resolve) => {
      failRefresh = resolve
    })
    if (failedRead === 'job') {
      api.jobDetails.mockReturnValueOnce(pendingRead)
    } else {
      api.rpc.mockResolvedValueOnce({ data: null, error: null }).mockReturnValueOnce(pendingRead)
    }

    try {
      await submitHistoryChange(action)
      expect(wrapper.find('.overlay').exists()).toBe(false)
    } finally {
      failRefresh(refreshFailure)
      await flushPromises()
    }

    expect(window.alert).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining('saved'),
      expect.objectContaining({ action: expect.objectContaining({ label: 'Refresh' }) }),
    )

    const [, notice] = toast.warning.mock.lastCall!
    const updatedJob = {
      ...job,
      parts_produced: action === 'update' ? 7 : 0,
      job_updates: action === 'update' ? [{ ...job.job_updates[0]!, delta: 7 }] : [],
    }
    api.jobDetails.mockResolvedValueOnce({ data: updatedJob, error: null })
    notice.action.onClick(new MouseEvent('click', { cancelable: true }))
    await flushPromises()

    expect(api.jobDetails).toHaveBeenCalledTimes(2)
    expect(api.rpc.mock.calls.map(([name]) => name)).toEqual([
      'get_delivery_protocol_drafts',
      'mutate_job_history',
      'get_delivery_protocol_drafts',
      'get_delivery_protocol_drafts',
    ])
    expect(wrapper.get('.history').text()).toContain(
      action === 'update' ? '7 added on' : 'No updates yet',
    )
    expect(toast.warning).toHaveBeenCalledOnce()
    expect(toast.dismiss).toHaveBeenCalledWith(notice.id)
  },
)
