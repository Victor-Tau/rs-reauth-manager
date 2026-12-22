<script setup lang="ts">
import { computed, ref } from 'vue'
import { ZButton } from '@codex-proxy/ui/button'
import { api } from '../api'
import { isActive, progress } from '../format'
import type { EmailChangeRecord, Job } from '../types'
import { requestId } from '../utilities/requestId'
import ImportPhone from './ImportPhone.vue'
import Notice from './Notice.vue'

const props = defineProps<{ record: EmailChangeRecord; jobs: Job[]; enabled: boolean }>()
const emit = defineEmits<{ submitted: [] }>()
const error = ref('')
const busy = ref(false)
const job = computed(() => [...props.jobs].reverse().find(j => j.kind === 'import' &&
  j.changeRequestId === props.record.requestId))
const disabled = computed(() => !props.enabled || busy.value || props.jobs.some(isActive))
async function submit() {
  if (disabled.value) return
  busy.value = true
  error.value = ''
  try {
    await api.importChangedEmail(requestId(), props.record.requestId)
  } catch (e) {
    error.value = (e as Error).message + '，请先核对导入任务再重试'
  } finally {
    busy.value = false
    emit('submitted')
  }
}
</script>
<template>
  <div class="settings-fields">
    <h3>沿用原账号配置导入</h3>
    <Notice v-if="job" :tone="job.status === 'success' ? 'success' : isActive(job) ? 'info' : 'warning'" role="status">
      {{ progress(job) }} · {{ job.message }}
    </Notice>
    <ImportPhone v-if="job && isActive(job) && ['import_phone', 'import_sms_sending', 'import_sms_code'].includes(job.step)"
      :key="job.requestId + job.step + job.phoneAttempt" :job="job" @submitted="emit('submitted')" />
    <template v-if="!job || (['failed', 'cancelled'].includes(job.status) && !job.accountId)">
      <p class="muted">导入时使用新邮箱和原账号备注中的密码、2FA 密钥，并将登录资料写入新账号备注，原账号及其配置保留</p>
      <ZButton type="primary" :disabled="disabled" :loading="busy" @click="submit">确认导入并同步配置</ZButton>
    </template>
    <Notice v-if="error" tone="danger" role="alert">{{ error }}</Notice>
  </div>
</template>
