<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDeliveryProtocolsStore } from '../../stores/deliveryProtocols'
import type { DeliveryProtocol } from '../../types/deliveryProtocol'
import {
  deliveryProtocolErrorKey,
  groupProtocolItems,
  protocolDateLabel,
} from '../../utils/deliveryProtocols'

const props = defineProps<{ clientId?: string; clientName?: string; protocolId?: string }>()
const emit = defineEmits<{ close: [] }>()
const { t, locale } = useI18n()
const store = useDeliveryProtocolsStore()
const protocol = ref<DeliveryProtocol | null>(null)
const loading = ref(true)
const errorKey = ref('')
const panel = ref<HTMLElement>()
const previousFocus = document.activeElement as HTMLElement | null
let request = 0
let refreshPending = false
let attemptedProtocolId: string | undefined
const draft = computed(() => (props.clientId ? store.byClient.get(props.clientId) : undefined))
const busy = computed(() => Boolean(protocol.value && store.busyIds.has(protocol.value.id)))
const rows = computed(() => groupProtocolItems(protocol.value?.items ?? []))
const total = computed(() => rows.value.reduce((sum, row) => sum + row.quantity, 0))
const details = computed(() => (protocol.value ? store.detailsFor(protocol.value.id) : null))
const titleId = `protocol-title-${props.protocolId ?? props.clientId}`

async function load() {
  const current = ++request
  const pinnedId = attemptedProtocolId ?? props.protocolId
  loading.value = true
  errorKey.value = ''
  try {
    if (!pinnedId) await store.fetchDrafts()
    if (current !== request) return
    if (!pinnedId && store.draftsError) throw store.draftsError
    // The detail request uses the latest draft summary available here.
    refreshPending = false
    const protocolId = pinnedId || draft.value?.id
    const data = protocolId ? await store.getProtocol(protocolId) : null
    if (current === request) protocol.value = data
  } catch (error) {
    if (current === request) errorKey.value = deliveryProtocolErrorKey(error)
  } finally {
    if (current === request) {
      const shouldRefresh = refreshPending && !pinnedId && !busy.value
      refreshPending = false
      if (shouldRefresh) void load()
      else loading.value = false
    }
  }
}

async function download() {
  if (!protocol.value || loading.value || busy.value) return
  const protocolId = protocol.value.id
  const action = protocol.value.status === 'draft' ? 'issue' : 'download'
  if (action === 'issue') attemptedProtocolId = protocolId
  errorKey.value = ''
  try {
    const updated = await store.download(protocolId, action)
    if (updated) protocol.value = updated
    else {
      // The file was downloaded successfully. A failed metadata refresh must
      // not turn that success into a PDF error or offer to issue it again.
      protocol.value = await store.getProtocol(protocolId).catch(() => null)
      if (!protocol.value) emit('close')
    }
  } catch (error) {
    errorKey.value = deliveryProtocolErrorKey(error)
    // The server may already have frozen the draft. Keep its identity visible
    // so retrying does not accidentally issue a newer draft for this client.
    protocol.value = await store.getProtocol(protocolId).catch(() => protocol.value)
  }
}

function close() {
  if (!busy.value) emit('close')
}
function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopImmediatePropagation()
    close()
  }
  if (event.key !== 'Tab') return
  const elements = panel.value?.querySelectorAll<HTMLElement>(
    'button:not(:disabled), input:not(:disabled), a[href]',
  )
  if (!elements?.length) {
    event.preventDefault()
    return
  }
  const first = elements[0]!
  const last = elements[elements.length - 1]!
  if (
    event.shiftKey &&
    (document.activeElement === first || document.activeElement === panel.value)
  ) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

watch(
  [() => draft.value?.id, () => draft.value?.updated_at],
  () => {
    if (attemptedProtocolId || props.protocolId || busy.value) return
    if (loading.value) refreshPending = true
    else if (!protocol.value || protocol.value.status === 'draft') void load()
  },
  { flush: 'sync' },
)
onMounted(async () => {
  window.addEventListener('keydown', keydown, true)
  await nextTick()
  panel.value?.focus()
  await load()
})
onUnmounted(() => {
  request++
  window.removeEventListener('keydown', keydown, true)
  previousFocus?.focus()
})
</script>

<template>
  <Teleport to="body">
    <div class="overlay protocol-overlay" @click.self="close">
      <section
        ref="panel"
        class="modal protocol-modal"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        tabindex="-1"
      >
        <header class="modal-header">
          <div>
            <h2 :id="titleId">{{ protocol?.number ?? t('protocols.openProtocol') }}</h2>
            <p class="client-name">{{ protocol?.client_name ?? clientName }}</p>
          </div>
          <button class="btn btn-ghost" type="button" :disabled="busy" @click="close">
            {{ t('common.close') }}
          </button>
        </header>
        <p v-if="errorKey" class="error" role="alert">{{ t(errorKey) }}</p>
        <p v-if="loading" role="status">{{ t('common.loading') }}…</p>
        <template v-else-if="protocol">
          <div v-if="protocol.status === 'draft' && details" class="protocol-fields">
            <label
              >{{ t('protocols.date')
              }}<input v-model="details.documentDate" type="date" :disabled="busy" required
            /></label>
            <label
              >{{ t('protocols.preparedBy')
              }}<input
                v-model="details.preparedByName"
                type="text"
                maxlength="150"
                :disabled="busy"
                required
            /></label>
          </div>
          <p v-else>
            {{ protocolDateLabel(protocol.document_date, locale) }} ·
            {{ t('protocols.preparedBy') }}: {{ protocol.prepared_by_name }}
          </p>
          <p v-if="protocol.status === 'issuing'" class="pending-note">
            {{ t('protocols.pendingHint') }}
          </p>
          <div class="protocol-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>№</th>
                  <th>PO</th>
                  <th>{{ t('protocols.jobName') }}</th>
                  <th class="quantity">{{ t('protocols.quantity') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in rows" :key="row.key">
                  <td>{{ index + 1 }}</td>
                  <td>{{ row.purchaseOrder || '—' }}</td>
                  <td>{{ row.jobName }}</td>
                  <td class="quantity">{{ row.quantity }}</td>
                </tr>
              </tbody>
              <tfoot>
                <tr>
                  <th colspan="3">{{ t('protocols.total') }}</th>
                  <th class="quantity">{{ total }}</th>
                </tr>
              </tfoot>
            </table>
          </div>
          <p v-if="!rows.length">{{ t('protocols.empty') }}</p>
          <p class="receiver">{{ t('protocols.receivedBy') }}: __________________________</p>
        </template>
        <p v-else-if="!errorKey">{{ t('protocols.empty') }}</p>
        <footer class="modal-footer">
          <RouterLink
            v-if="clientId || protocol?.client_id"
            :to="{ name: 'deliveryProtocols', query: { client: clientId ?? protocol?.client_id } }"
            @click="close"
            >{{ t('protocols.clientHistory') }}</RouterLink
          >
          <button
            v-if="errorKey && !protocol"
            class="btn btn-secondary"
            type="button"
            @click="load"
          >
            {{ t('protocols.retry') }}
          </button>
          <button
            v-if="protocol"
            class="btn btn-primary"
            type="button"
            :disabled="
              loading ||
              busy ||
              !rows.length ||
              (protocol.status === 'draft' &&
                (!details?.preparedByName.trim() || !details.documentDate))
            "
            @click="download"
          >
            {{
              busy
                ? t('protocols.generating')
                : t(
                    protocol.status === 'draft'
                      ? 'protocols.issue'
                      : protocol.status === 'issuing'
                        ? 'protocols.retryPdf'
                        : 'protocols.download',
                  )
            }}
          </button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.protocol-overlay {
  z-index: 1200;
  padding: 20px;
}
.protocol-modal {
  width: min(850px, 100%);
  max-width: 850px;
  max-height: 90dvh;
  overflow-y: auto;
}
.client-name {
  margin: 6px 0 0;
  color: #64748b;
}
.protocol-fields {
  display: grid;
  grid-template-columns: 1fr 2fr;
  gap: 16px;
}
.protocol-fields label {
  display: grid;
  gap: 6px;
}
.protocol-fields input {
  width: 100%;
}
.protocol-table-wrap {
  overflow-x: auto;
}
table {
  border-collapse: collapse;
  width: 100%;
  min-width: 400px;
}
td,
th {
  text-align: left;
  padding: 10px 12px;
  border-bottom: 1px solid #e2e8f0;
  overflow-wrap: anywhere;
}
thead,
tfoot {
  background: #f8fafc;
}
.quantity {
  text-align: right;
  white-space: nowrap;
}
.receiver {
  margin-top: 24px;
}
.pending-note {
  padding: 12px;
  background: #fffbeb;
  color: #92400e;
  border-radius: 8px;
}
.error {
  color: #b91c1c;
}
.modal-footer {
  align-items: center;
  flex-wrap: wrap;
}
.modal-footer a {
  margin-right: auto;
}
@media (max-width: 600px) {
  .protocol-fields {
    grid-template-columns: 1fr;
  }
  .protocol-overlay {
    padding: 8px;
  }
}
</style>
