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
  api.rpc.mockReset().mockResolvedValue({ data: null, error: failure, status: 0 })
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

function deliveryStore() {
  const store = useJobsStore()
  store.jobs = [
    {
      id: 'job-1',
      client_id: 'client-1',
      name: 'Test job',
      delivered: 0,
      parts_produced: 20,
      parts_needed: 20,
      job_updates: [],
    } as JobWithHistory,
  ]
  return store
}

it('retries the original delivery after a separate same-quantity delivery succeeds', async () => {
  const store = deliveryStore()
  const recorded = new Map<
    string,
    { id: string; job_id: string; delta: number; update_type: string; created_at: string }
  >()
  api.rpc.mockImplementation(async (_name, args) => {
    let delivery = recorded.get(args.p_request_id)
    if (!delivery) {
      delivery = {
        id: `event-${recorded.size + 1}`,
        job_id: args.p_job_id,
        delta: args.p_delta,
        update_type: 'delivery',
        created_at: '2026-12-15T08:00:00Z',
      }
      recorded.set(args.p_request_id, delivery)
      if (recorded.size === 1) return { data: null, error: { code: 'ETIMEDOUT' }, status: 504 }
    }
    return { data: delivery, error: null, status: 200 }
  })

  await expect(store.addDelivery('job-1', 5, 'staff-1')).rejects.toThrow('delivery_result_unknown')
  const original = store.unconfirmedDeliveries[0]!
  await store.addDelivery('job-1', 5, 'staff-1')
  expect(recorded.size).toBe(2)
  expect(store.unconfirmedDeliveries).toEqual([original])

  await store.retryDelivery(original.requestId, 'staff-1')
  expect(api.rpc).toHaveBeenLastCalledWith('add_delivery', {
    p_job_id: 'job-1',
    p_delta: 5,
    p_updated_by: 'staff-1',
    p_request_id: original.requestId,
  })
  expect(recorded.size).toBe(2)
  expect(store.jobs[0]?.delivered).toBe(10)
  expect(store.unconfirmedDeliveries).toHaveLength(0)
})

it('resolves a deleted delivery retry and refreshes the job without merging the delivery', async () => {
  const store = deliveryStore()
  const job = { ...store.jobs[0]! }
  await expect(store.addDelivery(job.id, 5, 'staff-1')).rejects.toThrow('delivery_result_unknown')
  const request = store.unconfirmedDeliveries[0]!
  store.mergeJobUpdate(job.id, {
    id: 'event-1',
    job_id: job.id,
    delta: 5,
    update_type: 'delivery',
    created_at: '2026-12-15T08:00:00Z',
  })
  const single = vi.fn().mockResolvedValue({ data: job, error: null })
  api.from.mockReturnValue({ select: () => ({ eq: () => ({ single }) }) })
  api.rpc.mockResolvedValueOnce({ data: { deleted: true }, error: null, status: 200 })

  await store.retryDelivery(request.requestId, 'staff-1')

  expect(single).toHaveBeenCalledOnce()
  expect(store.jobs[0]?.delivered).toBe(0)
  expect(store.jobs[0]?.job_updates).toEqual([])
  expect(store.unconfirmedDeliveries).toHaveLength(0)
})

it('retains each uncertain delivery independently while retrying another', async () => {
  const store = deliveryStore()
  await expect(store.addDelivery('job-1', 5, 'staff-1')).rejects.toThrow('delivery_result_unknown')
  await expect(store.addDelivery('job-1', 3, 'staff-1')).rejects.toThrow('delivery_result_unknown')
  const [first, second] = store.unconfirmedDeliveries
  expect(first?.requestId).not.toBe(second?.requestId)

  await expect(store.retryDelivery(first!.requestId, 'staff-1')).rejects.toThrow(
    'delivery_result_unknown',
  )
  expect(store.unconfirmedDeliveries).toEqual([first, second])
  api.rpc.mockResolvedValueOnce({
    data: {
      id: 'event-2',
      job_id: 'job-1',
      delta: 3,
      update_type: 'delivery',
      created_at: '2026-12-15T08:00:00Z',
    },
    error: null,
    status: 200,
  })
  await store.retryDelivery(second!.requestId, 'staff-1')
  expect(store.unconfirmedDeliveries).toEqual([first])
})
