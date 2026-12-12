<script setup lang="ts">
import { ref } from 'vue'
import { ZInput } from '@codex-proxy/ui/input'
import type { ImportProxy } from '../types'
import { proxyAddress } from '../utilities/proxyAuth'

const props = defineProps<{ proxy: ImportProxy }>()
const username = ref(''), password = ref(''), fullUrl = ref('')
function resolve() { return proxyAddress(props.proxy, username.value, password.value, fullUrl.value) }
function clear() { username.value = ''; password.value = ''; fullUrl.value = '' }
defineExpose({ resolve, clear })
</script>
<template>
  <div class="settings-fields">
    <small v-if="proxy.accountCount === 0">此代理尚未绑定账号。请输入代理用户名和密码，系统会自动使用所选地址。也可直接粘贴完整认证地址。</small>
    <small v-else>留空可复用已关联账号的代理认证。若无法读取，请填写代理用户名和密码或完整认证地址。</small>
    <div class="form-grid">
      <label class="field-label">代理用户名<ZInput v-model="username" autocomplete="off" aria-label="代理用户名" /></label>
      <label class="field-label">代理密码<ZInput v-model="password" type="password" autocomplete="new-password" aria-label="代理密码" /></label>
    </div>
    <label class="field-label">或填写完整认证地址<ZInput v-model="fullUrl" type="password" autocomplete="new-password" placeholder="协议、主机和端口须与所选代理一致" aria-label="登录代理认证地址" /><small>认证信息仅用于本次任务，切换代理后清空。</small></label>
  </div>
</template>
