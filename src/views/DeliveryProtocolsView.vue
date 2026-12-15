<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import DeliveryProtocolModal from '../components/delivery/DeliveryProtocolModal.vue'
import { useClientsStore } from '../stores/clients'
import { useDeliveryProtocolsStore } from '../stores/deliveryProtocols'
import type { DeliveryProtocolHistoryRow } from '../types/deliveryProtocol'
import { deliveryProtocolErrorKey, protocolDateLabel } from '../utils/deliveryProtocols'

const { t, locale } = useI18n()
const route = useRoute()
const clients = useClientsStore()
const store = useDeliveryProtocolsStore()
const clientId = ref(typeof route.query.client === 'string' ? route.query.client : '')
const query = ref('')
const from = ref('')
const to = ref('')
const page = ref(1)
const total = ref(0)
const rows = ref<DeliveryProtocolHistoryRow[]>([])
const loading = ref(false)
const errorKey = ref('')
const selectedId = ref<string | null>(null)
let request = 0
let timer: ReturnType<typeof setTimeout> | undefined
let unsubscribe: (() => void) | undefined
const pages = computed(() => Math.max(1, Math.ceil(total.value / 25)))
const groups = computed(() => {
  const grouped = new Map<
    string,
    { id: string; name: string; rows: DeliveryProtocolHistoryRow[] }
  >()
  for (const row of rows.value) {
    const group = grouped.get(row.client_id)
    if (group) group.rows.push(row)
    else grouped.set(row.client_id, { id: row.client_id, name: row.client_name, rows: [row] })
  }
  return [...grouped.values()]
})

async function load() {
  const current = ++request
  errorKey.value = ''
  if (from.value && to.value && from.value > to.value) {
    errorKey.value = 'protocols.errors.dateRange'
    loading.value = false
    return
  }
  loading.value = true
  try {
    const data = await store.listHistory({
      clientId: clientId.value,
      query: query.value,
      from: from.value,
      to: to.value,
      page: page.value,
    })
    if (current !== request) return
    rows.value = data.rows
    total.value = data.total
  } catch (error) {
    if (current === request) errorKey.value = deliveryProtocolErrorKey(error)
  } finally {
    if (current === request) loading.value = false
  }
}
async function download(id: string) {
  try {
    await store.download(id)
    await load()
  } catch (error) {
    toast.error(t(deliveryProtocolErrorKey(error)))
  }
}
function changePage(next: number) {
  page.value = next
  void load()
}
function closePreview() {
  selectedId.value = null
  void load()
}
watch([clientId, query, from, to], () => {
  page.value = 1
  request++
  clearTimeout(timer)
  timer = setTimeout(() => {
    void load()
  }, 300)
})
function refreshFromRealtime() {
  clearTimeout(timer)
  timer = setTimeout(() => {
    void load()
  }, 150)
}
watch(
  () => route.query.client,
  (value) => {
    clientId.value = typeof value === 'string' ? value : ''
  },
)
onMounted(() => {
  unsubscribe = store.subscribe(refreshFromRealtime)
  void clients.fetchClients()
  void load()
})
onUnmounted(() => {
  unsubscribe?.()
  request++
  clearTimeout(timer)
})
</script>

<template>
  <section class="protocols-page" :aria-busy="loading">
    <div class="page-heading">
      <div>
        <h1>{{ t('protocols.heading') }}</h1>
        <p>{{ t('protocols.historyHint') }}</p>
      </div>
      <button class="btn btn-secondary" type="button" :disabled="loading" @click="load">
        {{ t('protocols.refresh') }}
      </button>
    </div>
    <form class="card history-filters" @submit.prevent="load">
      <label
        >{{ t('protocols.client')
        }}<select v-model="clientId">
          <option value="">{{ t('protocols.allClients') }}</option>
          <option v-for="client in clients.clientOptions" :key="client.id" :value="client.id">
            {{ client.label }}
          </option>
        </select></label
      >
      <label class="search-field"
        >{{ t('protocols.search')
        }}<input v-model="query" type="search" :placeholder="t('protocols.searchPlaceholder')"
      /></label>
      <label>{{ t('protocols.fromDate') }}<input v-model="from" type="date" /></label>
      <label>{{ t('protocols.toDate') }}<input v-model="to" type="date" /></label>
    </form>
    <p v-if="errorKey" class="card error" role="alert">{{ t(errorKey) }}</p>
    <p v-if="loading" class="card" role="status">{{ t('common.loading') }}…</p>
    <p v-if="!loading && !errorKey && !rows.length" class="card">
      {{ t('protocols.historyEmpty') }}
    </p>
    <template v-if="rows.length">
      <section v-for="group in groups" :key="group.id" class="card client-history">
        <h2>{{ group.name }}</h2>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ t('protocols.number') }}</th>
                <th>{{ t('protocols.date') }}</th>
                <th>{{ t('protocols.preparedBy') }}</th>
                <th>{{ t('protocols.positions') }}</th>
                <th>{{ t('protocols.quantity') }}</th>
                <th>{{ t('protocols.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in group.rows" :key="row.id">
                <td>
                  {{ row.number
                  }}<span v-if="row.status === 'issuing'" class="pending-badge">{{
                    t('protocols.pending')
                  }}</span>
                </td>
                <td>{{ protocolDateLabel(row.document_date, locale) }}</td>
                <td>{{ row.prepared_by_name }}</td>
                <td>{{ row.item_count }}</td>
                <td>{{ row.total_quantity }}</td>
                <td>
                  <div class="row-actions">
                    <button
                      class="btn btn-secondary btn-compact"
                      type="button"
                      @click="selectedId = row.id"
                    >
                      {{ t('protocols.preview') }}</button
                    ><button
                      class="btn btn-primary btn-compact"
                      type="button"
                      :disabled="store.busyIds.has(row.id)"
                      @click="download(row.id)"
                    >
                      {{
                        store.busyIds.has(row.id)
                          ? t('protocols.generating')
                          : t(
                              row.status === 'issuing'
                                ? 'protocols.retryPdf'
                                : 'protocols.download',
                            )
                      }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <nav class="pagination" :aria-label="t('protocols.pagination')">
        <button
          class="btn btn-secondary"
          type="button"
          :disabled="loading || page <= 1"
          @click="changePage(page - 1)"
        >
          {{ t('protocols.previous') }}
        </button>
        <span
          >{{ t('protocols.page', { page, pages }) }} ·
          {{ t('protocols.protocolCount', total) }}</span
        >
        <button
          class="btn btn-secondary"
          type="button"
          :disabled="loading || page >= pages"
          @click="changePage(page + 1)"
        >
          {{ t('protocols.next') }}
        </button>
      </nav>
    </template>
    <DeliveryProtocolModal v-if="selectedId" :protocol-id="selectedId" @close="closePreview" />
  </section>
</template>

<style scoped>
.protocols-page {
  display: grid;
  gap: 20px;
}
.page-heading {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
h1,
h2 {
  margin: 0;
}
.page-heading p {
  margin: 8px 0 0;
  color: #64748b;
}
.history-filters {
  display: flex;
  gap: 14px;
  align-items: end;
  flex-wrap: wrap;
}
label {
  display: grid;
  gap: 6px;
  flex: 1;
  min-width: 150px;
}
.search-field {
  flex: 2;
  min-width: 220px;
}
input,
select {
  margin: 0;
  width: 100%;
}
.client-history {
  padding: 0;
  overflow: hidden;
}
.client-history h2 {
  padding: 18px 20px;
  font-size: 18px;
  border-bottom: 1px solid #e2e8f0;
}
.table-scroll {
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
}
th,
td {
  padding: 12px 16px;
  text-align: left;
  border-bottom: 1px solid #e2e8f0;
}
th {
  background: #f8fafc;
  font-size: 13px;
}
.row-actions,
.pagination {
  display: flex;
  align-items: center;
  gap: 8px;
}
.row-actions {
  white-space: nowrap;
}
.pagination {
  justify-content: space-between;
  flex-wrap: wrap;
}
.error {
  color: #b91c1c;
}
.pending-badge {
  display: block;
  color: #92400e;
  font-size: 12px;
  margin-top: 4px;
}
@media (max-width: 600px) {
  .page-heading {
    align-items: start;
  }
  h1 {
    font-size: 22px;
  }
}
</style>
