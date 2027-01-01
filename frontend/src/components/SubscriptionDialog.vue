<script setup lang="ts">
import { ref, watch } from 'vue'
import { ZDialog } from '@codex-proxy/ui/dialog'
import { ZButton } from '@codex-proxy/ui/button'
import { subscription, type Subscription } from '../api/modules/monitor'
import { centerInFrame } from '../utilities/centerInFrame'
import { displayTime, planLabel } from '../format'
import type { Account } from '../types'

const account = defineModel<Account | null>({ required: true })
const content = ref<HTMLElement>()
const result = ref<Subscription | null>(null)
const error = ref(''), loading = ref(false)
let revision = 0
let cached: { account: Account; value: Subscription; until: number } | undefined
const yesNo = (value: boolean | null) => value === null ? '未知' : value ? '是' : '否'

async function refresh() {
  const selected = account.value
  if (!selected) return
  const current = ++revision
  loading.value = true
  error.value = ''
  result.value = null
  cached = undefined
  try {
    const value = await subscription(selected.id)
    if (revision !== current) return
    result.value = value
    if (value) cached = { account: selected, value, until: Date.now() + 60000 }
  } catch (e) {
    if (revision === current) error.value = (e as Error).message
  } finally {
    if (revision === current) loading.value = false
  }
}
watch(account, selected => {
  revision++
  if (!selected) return
  if (cached && selected === cached.account && Date.now() < cached.until) {
    loading.value = false
    result.value = cached.value
    error.value = ''
  } else void refresh()
})
watch(content, (node, _, cleanup) => {
  const stop = node && centerInFrame(node)
  if (stop) cleanup(stop)
}, { flush: 'post' })
</script>
<template>
  <ZDialog :model-value="!!account" title="订阅状态" width="28rem" @update:model-value="open => { if (!open) account = null }">
    <div v-if="account" ref="content" class="subscription">
      <strong>{{ account.email || account.name }}</strong>
      <p v-if="loading" role="status">正在向 CPR 查询订阅…</p>
      <p v-else-if="error" class="danger" role="alert">{{ error }}</p>
      <dl v-else-if="result">
        <dt>套餐</dt><dd>{{ planLabel(result.planType || 'unknown') }}</dd>
        <dt>订阅有效</dt><dd>{{ yesNo(result.isActive) }}</dd>
        <dt>到期时间</dt><dd>{{ displayTime(result.expiresAt) }}</dd>
        <dt>付款逾期</dt><dd :class="{ danger: result.isDelinquent }">{{ yesNo(result.isDelinquent) }}</dd>
        <dt>宽限期结束</dt><dd>{{ displayTime(result.graceEndsAt) }}</dd>
        <dt>自动续费</dt><dd>{{ yesNo(result.willRenew) }}</dd>
        <dt>观测时间</dt><dd>{{ displayTime(result.observedAt) }}</dd>
      </dl>
      <p v-else class="muted">未取得订阅信息，无法判断付款状态</p>
      <div><ZButton size="small" :disabled="loading" @click="refresh">重新查询</ZButton></div>
    </div>
  </ZDialog>
</template>
