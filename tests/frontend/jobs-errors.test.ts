import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useJobsStore } from '../../src/stores/jobs'
import type { JobWithHistory } from '../../src/types/job'

const api = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))
vi.mock('../../src/lib/supabase', () => ({ supabase: api }))
vi.mock('../../src/stores/deliveryProtocols', () => ({
  useDeliveryProtocolsStore: () => ({ fetchDrafts: vi.fn() }),
}))
const failure = { message: 'Network failed', code: '' }
beforeEach(() => {
  setActivePinia(createPinia())
  api.rpc.mockResolvedValue({ data: null, error: failure })
})

it('a failed archive preserves the job list and keeps its error separate from load failures', async () => {
  const result = { update: vi.fn(() => result), eq: vi.fn().mockResolvedValue({ error: failure }) }
  api.from.mockReturnValue(result)
  const store = useJobsStore()
  store.jobs = [
    {
      id: 'job-1',
      archived: false,
      status: 'active',
      parts_produced: 5,
      parts_needed: 10,
    } as JobWithHistory,
  ]
  await expect(store.archiveJob('job-1', true)).rejects.toEqual(failure)
  expect(store.error).toBeNull()
  expect(store.jobs[0]?.archived).toBe(false)
  expect(store.jobs).toHaveLength(1)
})

it('a failed production update does not replace the dashboard with a load error', async () => {
  const store = useJobsStore()
  store.jobs = [
    { id: 'job-1', parts_produced: 5, parts_overproduced: 0, parts_needed: 10 } as JobWithHistory,
  ]
  await expect(store.addProduction('job-1', 1)).rejects.toEqual(failure)
  expect(store.error).toBeNull()
  expect(store.jobs[0]?.parts_produced).toBe(5)
})

it('a mutation does not clear an existing load error', async () => {
  const store = useJobsStore()
  store.error = 'Unable to load jobs'
  store.jobs = [
    { id: 'job-1', parts_produced: 5, parts_overproduced: 0, parts_needed: 10 } as JobWithHistory,
  ]
  await expect(store.addProduction('job-1', 1)).rejects.toEqual(failure)
  expect(store.error).toBe('Unable to load jobs')
})
