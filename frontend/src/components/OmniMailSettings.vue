<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ZButton } from '@codex-proxy/ui/button'
import { ZCard } from '@codex-proxy/ui/card'
import { ZInput } from '@codex-proxy/ui/input'
import { ZSelect } from '@codex-proxy/ui/select'
import Notice from './Notice.vue'
import { api } from '../api'
import { normalizeEmailSuffix, omniMailHost } from '../utilities/emailSuffix'

const address = ref(''), domain = ref(''), seconds = ref('5'), token = ref('')
const ready = ref(false), saved = ref(false), pending = ref<'load' | 'save' | 'test' | 'domains' | ''>('')
const error = ref(''), connection = ref(''), domains = ref<string[] | null>(null)
const disabled = computed(() => !ready.value || !!pending.value)
const options = computed(() => domains.value?.map(value => ({ label: value, value })) || [])
const endpoint = computed(() => {
  try { return omniMailHost(address.value) } catch { return '' }
})

watch(address, () => {
  token.value = ''
  domains.value = null
  connection.value = ''
}, { flush: 'sync' })
watch([address, domain, seconds], () => { saved.value = false; error.value = '' }, { flush: 'sync' })

async function load() {
  pending.value = 'load'
  error.value = ''
  try {
    const settings = await api.emailSettings()
    address.value = settings.omniMailHost ? `https://${settings.omniMailHost}/api` : ''
    domain.value = settings.emailSuffix
    seconds.value = String(settings.omniMailTimeoutSeconds ?? 5)
    ready.value = true
  } catch (e) { error.value = (e as Error).message }
  finally { pending.value = '' }
}

async function execute(action: 'save' | 'test' | 'domains') {
  if (disabled.value) return
  pending.value = action
  error.value = ''
  try {
    const host = omniMailHost(address.value)
    const timeout = Number(seconds.value)
    if (!Number.isInteger(timeout) || timeout < 2 || timeout > 10) throw new Error('超时请填写 2 至 10 之间的整数')
    if (action === 'save') {
      token.value = ''
      const settings = await api.saveEmailSettings(normalizeEmailSuffix(domain.value), host, timeout)
      domain.value = settings.emailSuffix
      saved.value = true
      return
    }
    if (!host) throw new Error('请先填写 OmniMail API 地址')
    if (action === 'test') {
      connection.value = ''
      const interval = await api.checkMailConfig(host, timeout)
      connection.value = `公开接口连接成功 · 网页收件箱${interval ? '每 ' + interval + ' 秒刷新' : '未启用自动刷新'}`
    } else {
      domains.value = null
      const accessToken = token.value.trim()
      token.value = ''
      if (!/^om_at_[A-Za-z0-9_-]{1,1024}$/.test(accessToken)) throw new Error('请填写以 om_at_ 开头的短期 Access Token')
      domains.value = await api.mailDomains(host, timeout, accessToken)
    }
  } catch (e) { error.value = (e as Error).message }
  finally {
    if (action === 'domains') token.value = ''
    pending.value = ''
  }
}
onMounted(load)
</script>

<template>
  <ZCard as="div" class="settings-card" title="OmniMail 邮箱 API">
    <div class="settings-fields">
      <div class="form-grid">
        <label class="field-label">API 地址<ZInput v-model="address" aria-label="OmniMail API 地址" :maxlength="270" placeholder="https://mail.example.com/api" :disabled="disabled" /><small>可填写站点或 /api 地址，仅支持公网 HTTPS 站点。</small></label>
        <label class="field-label">请求超时（秒）<ZInput v-model="seconds" type="number" min="2" max="10" aria-label="OmniMail 请求超时" :disabled="disabled" /><small>2–10 秒，默认 5 秒。</small></label>
      </div>
      <div class="form-actions">
        <ZButton :disabled="disabled" :loading="pending === 'test'" @click="execute('test')">测试连接</ZButton>
        <span class="muted">仅检查公开配置，无需令牌</span>
      </div>
      <Notice v-if="connection" tone="success" role="status">{{ connection }}</Notice>
      <div class="field-block">
        <h3>从 OmniMail 读取收件域名（可选）</h3>
        <label class="field-label">Access Token
          <ZInput v-model="token" type="password" autocomplete="new-password" :maxlength="1030" aria-label="OmniMail Access Token" placeholder="om_at_…" :disabled="disabled || !endpoint" />
          <small>短期令牌仅用于本次查询，提交后清空，不保存。请勿填写邮箱密码或 Refresh Token。</small>
        </label>
        <div class="form-actions">
          <ZButton :loading="pending === 'domains'" :disabled="disabled || !endpoint || !token.trim()" @click="execute('domains')">读取可用域名</ZButton>
          <span v-if="endpoint" class="mono">GET https://{{ endpoint }}/api/domains</span>
        </div>
        <label v-if="options.length" class="field-label">已启用的域名（{{ options.length }}）
          <ZSelect :model-value="domains?.includes(domain) ? domain : ''" :options="options" aria-label="已启用的域名" placeholder="选择后填入收件域名" :disabled="disabled" @update:model-value="value => domain = String(value)" />
        </label>
        <span v-else-if="domains" class="muted" role="status">当前账号没有可用的收件域名</span>
      </div>
      <label class="field-label">收件域名<ZInput v-model="domain" :maxlength="254" aria-label="收件域名" placeholder="example.com" :disabled="disabled" /><small>可手动填写或从上方选择。保存后与换绑后缀同步，验证码仍需手动输入。</small></label>
      <Notice v-if="error" tone="danger" role="alert">{{ error }}</Notice>
      <div class="form-actions">
        <ZButton v-if="ready" type="primary" :disabled="disabled" :loading="pending === 'save'" @click="execute('save')">保存邮箱配置</ZButton>
        <ZButton v-else-if="error" @click="load">重新读取邮箱配置</ZButton>
        <span v-if="saved" class="success" role="status">邮箱配置已保存</span>
      </div>
    </div>
  </ZCard>
</template>

<style scoped>
.field-block .field-label { display: grid; gap: 6px; min-width: 0; }
.field-block { min-width: 0; }
</style>
