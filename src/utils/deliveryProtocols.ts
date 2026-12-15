import type { DeliveryProtocolItem } from '../types/deliveryProtocol'

export function groupProtocolItems(items: DeliveryProtocolItem[]) {
  const rows = new Map<
    string,
    { key: string; jobName: string; purchaseOrder: string | null; quantity: number }
  >()
  for (const item of items) {
    const key = JSON.stringify([item.job_id, item.job_name, item.purchase_order])
    const existing = rows.get(key)
    if (existing) existing.quantity += item.quantity
    else
      rows.set(key, {
        key,
        jobName: item.job_name,
        purchaseOrder: item.purchase_order,
        quantity: item.quantity,
      })
  }
  return [...rows.values()]
}

export function sofiaDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Sofia',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

export function protocolDateLabel(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'Europe/Sofia' }).format(
    new Date(`${value}T12:00:00+02:00`),
  )
}

const errorKeys: Record<string, string> = {
  delivery_client_required: 'clientRequired',
  delivery_result_unknown: 'deliveryResultUnknown',
  protocol_delivery_locked: 'deliveryLocked',
  protocol_job_locked: 'jobLocked',
  protocol_client_locked: 'clientLocked',
  production_below_delivered: 'productionBelowDelivered',
  delivered_exceeds_produced: 'exceedsProduced',
  invalid_delivery_quantity: 'invalidQuantity',
  protocol_details_required: 'detailsRequired',
  protocol_empty: 'empty',
  protocol_not_found: 'notFound',
  protocol_pdf_missing: 'pdfUnavailable',
  protocol_pdf_failed: 'pdfFailed',
  staff_only: 'staffOnly',
}

export function deliveryProtocolErrorKey(
  error: unknown,
  fallback = 'protocols.errors.generic',
): string {
  const value =
    typeof error === 'object' && error !== null
      ? (error as { message?: string; code?: string })
      : null
  const message = value?.message ?? String(error)
  const matched = Object.keys(errorKeys).find((key) => message.includes(key))
  if (matched) return `protocols.errors.${errorKeys[matched]}`
  if (value?.code && ['PGRST202', 'PGRST205', '42P01'].includes(value.code))
    return 'protocols.errors.setupRequired'
  return fallback
}
