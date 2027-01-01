import { computed, ref, watch, type ComputedRef } from 'vue'
import { queues, type QueueRow } from './api/modules/monitor'
import type { Account } from './types'
import { displayTime } from './format'

export function queueLabel(row?: QueueRow) {
  if (!row) return '队列未知'
  const { ordinary, reserved } = row
  if (ordinary.inFlight || reserved.inFlight) return '使用中'
  if (ordinary.waiting || reserved.waiting) return '有排队'
  return [ordinary, reserved].every(p => p.waiting === 0 && p.inFlight === 0) ? '空闲' : '队列未知'
}

export function useQueues(visible: ComputedRef<Account[]>, enabled: () => boolean) {
  const snapshot = ref<Awaited<ReturnType<typeof queues>>>()
  const ids = computed(() => enabled() ? visible.value.map(a => a.id) : [])
  watch(ids, (current, _, cleanup) => {
    snapshot.value = undefined
    if (!current.length) return
    let timer: ReturnType<typeof setTimeout>, disposed = false, pending = false
    async function refresh() {
      clearTimeout(timer)
      if (disposed || pending || document.hidden) return
      pending = true
      try {
        const result = await queues(current)
        if (!disposed) snapshot.value = result
      } catch { if (!disposed) snapshot.value = undefined }
      finally {
        pending = false
        if (!disposed && !document.hidden) timer = setTimeout(refresh, 15000)
      }
    }
    function visibility() {
      snapshot.value = undefined
      void refresh()
    }
    timer = setTimeout(refresh, 200)
    document.addEventListener('visibilitychange', visibility)
    cleanup(() => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
    })
  }, { immediate: true })
  function queueHint(id: string) {
    const row = snapshot.value?.rows.get(id)
    if (!row) return '暂时无法确认队列状态'
    const line = (name: string, pool: QueueRow['ordinary']) => name + ' 在途 ' + (pool.inFlight ?? '未知') + ' · 等待 ' + (pool.waiting ?? '未知')
    return [line('普通池', row.ordinary), line('审批池', row.reserved), displayTime(snapshot.value?.observedAt)].join('\n')
  }
  return { queueHint, queueStatus: (id: string) => queueLabel(snapshot.value?.rows.get(id)) }
}
