<script setup lang="ts">
import { computed, ref } from 'vue'
import { ZButton } from '@codex-proxy/ui/button'
import { ZInput } from '@codex-proxy/ui/input'
import { api } from '../api'
import { isActive, progress } from '../format'
import type { EmailChangeRecord, Job } from '../types'
import { requestId } from '../utilities/requestId'
import ImportPhone from './ImportPhone.vue'
import Notice from './Notice.vue'

const props = defineProps<{ record: EmailChangeRecord; jobs: Job[]; enabled: boolean }>()
const emit = defineEmits<{ submitted: [] }>()
const password = ref(''), secret = ref(''), error = ref('')
const busy = ref(false)
const job = computed(() => [...props.jobs].reverse().find(j => j.kind === 'import' &&
  j.changeRequestId === props.record.requestId))
const disabled = computed(() => !props.enabled || busy.value || props.jobs.some(isActive))
const canSubmit = computed(() => !disabled.value && !!password.value && /^[A-Z2-7]+=*$/i.test(secret.value.trim().replace(/ /g, '')))
async function submit() {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  try {
    await api.importChangedEmail(requestId(), props.record.requestId, password.value, secret.value)
  } catch (e) {
    error.value = (e as Error).message + '，请先核对导入任务再重试'
  } finally {
    password.value = ''
    secret.value = ''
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
      <p class="muted">请重新输入新邮箱的登录资料。导入沿用原工作区、代理、分组、模型权限、配额策略、传输方式、权重、并发和调度开关。原账号保留。</p>
      <p class="muted">普通备注中的原邮箱替换为新邮箱。登录资料格式的备注将保存新邮箱及下方输入的密码和 2FA 密钥。</p>
      <div class="form-grid">
        <label class="field-label">密码<ZInput v-model="password" type="password" autocomplete="new-password" :disabled="disabled" aria-label="换绑后导入密码" /></label>
        <label class="field-label">2FA 密钥<ZInput v-model="secret" type="password" autocomplete="new-password" :disabled="disabled" aria-label="换绑后导入 2FA 密钥" /></label>
      </div>
      <ZButton type="primary" :disabled="!canSubmit" :loading="busy" @click="submit">确认导入并同步配置</ZButton>
    </template>
    <Notice v-if="error" tone="danger" role="alert">{{ error }}</Notice>
  </div>
</template>
