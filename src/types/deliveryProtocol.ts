export type DeliveryProtocolStatus = 'draft' | 'issuing' | 'issued'

export interface DeliveryProtocolItem {
  id: string
  protocol_id: string
  job_id: string
  job_update_id: string
  job_name: string
  purchase_order: string | null
  quantity: number
  created_at: string
}

export interface DeliveryProtocol {
  id: string
  client_id: string
  client_name: string
  status: DeliveryProtocolStatus
  number: string | null
  document_date: string
  prepared_by_name: string
  pdf_path: string | null
  created_at: string
  updated_at: string
  issued_at: string | null
  items: DeliveryProtocolItem[]
}

export interface DeliveryProtocolSummary {
  id: string
  client_id: string
  client_name: string
  item_count: number
  total_quantity: number
  updated_at?: string
}

export interface DeliveryProtocolHistoryRow extends DeliveryProtocolSummary {
  number: string
  status: 'issuing' | 'issued'
  document_date: string
  prepared_by_name: string
  issued_at: string | null
  created_at: string
}

export interface DeliveryProtocolHistory {
  rows: DeliveryProtocolHistoryRow[]
  total: number
}

export interface ProtocolDetails {
  preparedByName: string
  documentDate: string
}
