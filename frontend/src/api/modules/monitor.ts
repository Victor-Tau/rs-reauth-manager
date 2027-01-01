import { isRecord, request } from '../request'

interface Pool { waiting: number | null; inFlight: number | null }
export interface QueueRow { accountId: string; ordinary: Pool; reserved: Pool }
export interface Subscription {
  planType: string | null
  isActive: boolean | null
  isDelinquent: boolean | null
  expiresAt: string | null
  graceEndsAt: string | null
  willRenew: boolean | null
  observedAt: string
}

function count(value: unknown) {
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function pool(value: unknown): value is Pool {
  return isRecord(value) && count(value.waiting) && count(value.inFlight)
}

export async function queues(accountIds: string[]) {
  const data = await request('POST', 'api/queues', { accountIds })
  if (!isRecord(data) || !Array.isArray(data.accounts) || typeof data.observedAt !== 'number'
    || !Number.isSafeInteger(data.observedAt) || data.accounts.length !== accountIds.length)
    throw new Error('队列响应无效')
  const rows = new Map<string, QueueRow>()
  for (const [i, value] of data.accounts.entries()) {
    if (!isRecord(value) || value.accountId !== accountIds[i] || !pool(value.ordinary) || !pool(value.reserved))
      throw new Error('队列数据无效')
    rows.set(accountIds[i], { accountId: accountIds[i], ordinary: value.ordinary, reserved: value.reserved })
  }
  return { rows, observedAt: data.observedAt }
}

export async function subscription(accountId: string): Promise<Subscription | null> {
  const data = await request('POST', 'api/subscription', { accountId })
  const value = isRecord(data) ? data.subscription : undefined
  if (value === null) return null
  if (!isRecord(value) || typeof value.observedAt !== 'string' || !Number.isFinite(Date.parse(value.observedAt))
    || !(value.planType === null || typeof value.planType === 'string')
    || ![value.expiresAt, value.graceEndsAt].every(v => v === null || typeof v === 'string' && Number.isFinite(Date.parse(v)))
    || ![value.isActive, value.isDelinquent, value.willRenew].every(v => v === null || typeof v === 'boolean'))
    throw new Error('订阅数据无效')
  return value as unknown as Subscription
}
