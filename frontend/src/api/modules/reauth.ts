import type { SchedulingPolicy, EmailCodePolicy, AutomationConfig, ImportRequest, EmailChangeRequest } from '../../types'
import { request, isRecord } from '../request'
import { parseAccounts, parseConfig, parseJobs, parseTick, parseOptions, parseEmailChanges, parseEmailCredentials, parseEmailSettings, parseMailConfig, parseMailDomains } from '../schemas/reauth'

// 每次桥接只传一页，全部校验后一起更新，保留跨页选择、分组和统计
async function accounts() {
  const rows: ReturnType<typeof parseAccounts>['accounts'] = []
  const ids = new Set<string>()
  for (let page = 1; page <= 100; page++) {
    const data = page === 1 ? await request('GET', 'api/accounts') : await request('POST', 'api/account-page', { page })
    const batch = parseAccounts(data)
    for (const account of batch.accounts) {
      if (ids.has(account.id)) throw new Error('读取期间账号列表已变化，请重新刷新')
      ids.add(account.id)
      rows.push(account)
    }
    if (!isRecord(data) || data.hasMore === undefined || data.hasMore === false) return { accounts: rows }
    if (data.hasMore !== true) throw new Error('账号分页格式无效')
  }
  throw new Error('账号超过本次读取上限')
}

export const api = {
  emailSettings: () => request('GET', 'api/email-settings').then(parseEmailSettings),
  saveEmailSettings: (emailSuffix: string, omniMailHost?: string, omniMailTimeoutSeconds?: number) =>
    request('POST', 'api/email-settings', { emailSuffix, omniMailHost, omniMailTimeoutSeconds }).then(parseEmailSettings),
  checkMailConfig: (host: string, timeoutSeconds: number) =>
    request('POST', 'api/omnimail-check', { host, timeoutSeconds }).then(parseMailConfig),
  mailDomains: (host: string, timeoutSeconds: number, accessToken: string) =>
    request('POST', 'api/omnimail-check', { host, timeoutSeconds, accessToken }).then(parseMailDomains),
  mailDomainsWithLogin: (host: string, timeoutSeconds: number, login: { email: string; password: string; deviceName: string; mfaCode?: string }, remember = false) =>
    request('POST', 'api/omnimail-check', { host, timeoutSeconds, login, remember }).then(parseMailDomains),
  mailSite: async () => {
    const data = await request('POST', 'api/omnimail-session', { action: 'status' })
    if (!isRecord(data) || typeof data.site !== 'string') throw new Error('读取 OmniMail 授权失败')
    return data.site
  },
  forgetMail: async () => {
    const data = await request('POST', 'api/omnimail-session', { action: 'forget' })
    return isRecord(data) && data.revoked === true
  },
  mailCode: async (requestId: string) => {
    const data = await request('POST', 'api/omnimail-session', { action: 'code', requestId })
    if (!isRecord(data) || typeof data.code !== 'string' || !/^(?:[0-9]{6})?$/.test(data.code))
      throw new Error('OmniMail 验证码响应无效')
    return data.code
  },
  emailChanges: () => request('GET', 'api/email-changes').then(parseEmailChanges),
  emailBegin: (input: EmailChangeRequest) => request('POST', 'api/email-begin', input).then(parseEmailChanges),
  emailCode: (requestId: string, code: string) => request('POST', 'api/email-code', { requestId, code }).then(parseEmailChanges),
  emailCancel: (requestId: string) => request('POST', 'api/email-cancel', { requestId }).then(parseEmailChanges),
  emailReveal: (requestId: string) => request('POST', 'api/email-reveal', { requestId }).then(parseEmailCredentials),
  emailDelete: (requestId: string) => request('POST', 'api/email-delete', { requestId }).then(parseEmailChanges),
  setConfig: (enabled: boolean, automation?: AutomationConfig, policy?: Partial<SchedulingPolicy> & { emailCodePolicy?: EmailCodePolicy }) => request('POST', 'api/config', { enabled, ...policy, ...(automation ? { automation } : {}) }).then(parseConfig),
  options: () => request('GET', 'api/options').then(parseOptions),
  importAccount: (input: ImportRequest) => request('POST', 'api/import', input).then(parseJobs),
  importChangedEmail: (requestId: string, changeRequestId: string, repairJobId?: string) =>
    request('POST', 'api/import', { requestId, changeRequestId, repairJobId }).then(parseJobs),
  importPhone: (requestId: string, action: 'send' | 'verify', value: string, attempt?: number) => request('POST', 'api/import-phone', { requestId, action, value, attempt }).then(parseTick),
  importEmailCode: (requestId: string, code: string) => request('POST', 'api/import-email-code', { requestId, code }).then(parseTick),
  importBatch: (requestId: string, accounts: ImportRequest[]) => request('POST', 'api/import-batch', { requestId, accounts }).then(parseJobs),
  accounts,
  jobs: () => request('GET', 'api/jobs').then(parseJobs),
  submit: (accountIds: string[], requestId: string) => request('POST', 'api/submit', { accountIds, requestId }).then(parseJobs),
  reauthEmailCode: (requestId: string, code: string) => request('POST', 'api/reauth-email-code', { requestId, code }).then(parseTick),
  logout: (accountIds: string[], requestId: string) => request('POST', 'api/logout', { accountIds, requestId, confirmation: 'logout_all_and_disable' }).then(parseJobs),
  cancel: (requestId: string | null = null) => request('POST', 'api/cancel', { requestId }).then(parseJobs),
  tick: () => request('POST', 'api/tick', {}).then(parseTick),
  detectWorkspaces: (accountId: string, requestId: string) => request('POST', 'api/workspace-detect', { accountIds: [accountId], requestId }).then(parseJobs),
  forceSubmit: (sourceRequestId: string, workspaceId: string, requestId: string, originalWorkspace = false) => request('POST', 'api/force-submit', { sourceRequestId, workspaceId, requestId, confirmation: originalWorkspace ? 'reauth_original_workspace' : 'replace_workspace_and_disable' }).then(parseJobs),
  freeFallback: (sourceRequestId: string, requestId: string) => request('POST', 'api/free-fallback', { sourceRequestId, requestId, confirmation: 'fallback_free_and_disable' }).then(parseJobs),
}
