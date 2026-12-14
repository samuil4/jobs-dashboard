<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { useDeliveryProtocolsStore } from '../../stores/deliveryProtocols'
import { deliveryProtocolErrorKey } from '../../utils/deliveryProtocols'
import DeliveryProtocolModal from './DeliveryProtocolModal.vue'

const props = defineProps<{ clientId: string; clientName: string }>()
const store = useDeliveryProtocolsStore()
const { t } = useI18n()
const preview = ref(false)
const selectedProtocolId = ref<string>()
const draft = computed(() => store.byClient.get(props.clientId))
const busy = computed(() => Boolean(draft.value && store.busyIds.has(draft.value.id)))

function openPreview() {
  selectedProtocolId.value = undefined
  preview.value = true
}

async function issue() {
  if (!draft.value || busy.value) return
  const protocolId = draft.value.id
  try {
    await store.download(protocolId, 'issue')
  } catch (error) {
    toast.error(t(deliveryProtocolErrorKey(error)))
    selectedProtocolId.value = protocolId
    preview.value = true
  }
}
</script>

<template>
  <span class="protocol-actions" @click.stop.prevent @keydown.stop>
    <button
      class="btn btn-secondary btn-compact"
      type="button"
      @click="openPreview"
    >
      {{ t('protocols.preview') }}
      <span v-if="draft?.item_count" class="protocol-count">{{ draft.item_count }}</span>
    </button>
    <button
      class="btn btn-primary btn-compact"
      type="button"
      :disabled="!draft?.item_count || busy || Boolean(store.draftsError)"
      :aria-label="t('protocols.issueFor', { client: clientName })"
      @click="issue"
    >
      {{ busy ? t('protocols.generating') : t('protocols.issue') }}
    </button>
  </span>
  <DeliveryProtocolModal
    v-if="preview"
    :protocol-id="selectedProtocolId"
    :client-id="clientId"
    :client-name="clientName"
    @close="preview = false"
  />
</template>

<style scoped>
.protocol-actions {
  display: inline-flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.protocol-count {
  margin-left: 4px;
  background: #dbeafe;
  color: #1e40af;
  border-radius: 12px;
  padding: 1px 6px;
}
.btn-compact {
  padding: 6px 9px;
  font-size: 12px;
  white-space: nowrap;
}
</style>
