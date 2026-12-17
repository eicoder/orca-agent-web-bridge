// Cooperative backfill operations: per-workspace operation ids, progress and cancellation requests.
import type {
  BackfillCancelResult,
  BackfillOperationStatusResult,
  BackfillProgress
} from '../protocol.ts'

export interface BackfillControl {
  operationId: string
  isCancelled(): boolean
  reportProgress(current: number, total: number): void
  reportPhase(phase: string): void
}

export interface StartBackfillOperationResult {
  ok: boolean
  code?: 'operation_in_progress' | 'invalid_params'
  message?: string
  activeOperationId?: string
  control?: BackfillControl
}

interface ActiveOperation {
  workspaceId: string
  operationId: string
  cancelRequested: boolean
  state: 'running' | 'cancelling'
  progress: BackfillProgress
  phase: string
  startedAt: number
}

const activeOperations = new Map<string, ActiveOperation>()

function validText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) return ''
  return trimmed
}

export function startBackfillOperation(workspaceId: unknown, operationId: unknown): StartBackfillOperationResult {
  const ws = validText(workspaceId, 1024)
  const op = validText(operationId, 256)
  if (!ws || !op) return { ok: false, code: 'invalid_params', message: 'workspaceId 或 operationId 无效。' }
  const existing = activeOperations.get(ws)
  if (existing) {
    return {
      ok: false,
      code: 'operation_in_progress',
      activeOperationId: existing.operationId,
      message: '当前工作区已有回填操作进行中，请等待完成或取消。'
    }
  }
  const record: ActiveOperation = {
    workspaceId: ws,
    operationId: op,
    cancelRequested: false,
    state: 'running',
    progress: { current: 0, total: 0 },
    phase: 'preparing',
    startedAt: Date.now()
  }
  activeOperations.set(ws, record)
  const control: BackfillControl = {
    operationId: op,
    isCancelled: () => record.cancelRequested,
    reportProgress: (current: number, total: number) => {
      if (!Number.isFinite(current) || !Number.isFinite(total)) return
      const safeTotal = Math.max(0, Math.floor(total))
      const safeCurrent = Math.min(safeTotal, Math.max(0, Math.floor(current)))
      record.progress = { current: safeCurrent, total: safeTotal }
    },
    reportPhase: (phase: string) => {
      if (typeof phase === 'string' && phase) record.phase = phase.slice(0, 64)
    }
  }
  return { ok: true, control }
}

export function cancelBackfillOperation(
  input: { workspaceId?: unknown; operationId?: unknown } | undefined
): BackfillCancelResult {
  const ws = validText(input?.workspaceId, 1024)
  const op = validText(input?.operationId, 256)
  if (!ws || !op) return { ok: false, status: 'invalid_params', message: 'workspaceId 或 operationId 无效。' }
  const active = activeOperations.get(ws)
  if (!active) {
    return { ok: false, status: 'not_found', operationId: op, message: '当前工作区没有进行中的回填操作。' }
  }
  if (active.operationId !== op) {
    return {
      ok: false,
      status: 'operation_id_mismatch',
      operationId: op,
      activeOperationId: active.operationId,
      message: '操作 ID 与当前工作区正在执行的回填操作不一致。'
    }
  }
  active.cancelRequested = true
  active.state = 'cancelling'
  return { ok: true, status: 'cancelling', operationId: active.operationId, message: '已请求取消回填操作。' }
}

export function getBackfillOperationStatus(
  input: { workspaceId?: unknown; operationId?: unknown } | undefined
): BackfillOperationStatusResult {
  const ws = validText(input?.workspaceId, 1024)
  const op = validText(input?.operationId, 256)
  if (!ws || !op) return { status: 'invalid_params', message: 'workspaceId 或 operationId 无效。' }
  const active = activeOperations.get(ws)
  if (!active) return { status: 'not_found', operationId: op }
  if (active.operationId !== op) {
    return { status: 'operation_id_mismatch', operationId: op, activeOperationId: active.operationId }
  }
  return {
    status: active.state,
    operationId: active.operationId,
    progress: { ...active.progress },
    phase: active.phase,
    cancelRequested: active.cancelRequested,
    startedAt: active.startedAt
  }
}

export function finishBackfillOperation(workspaceId: unknown, operationId: unknown): void {
  const ws = validText(workspaceId, 1024)
  const op = validText(operationId, 256)
  if (!ws || !op) return
  const active = activeOperations.get(ws)
  if (active && active.operationId === op) activeOperations.delete(ws)
}

export function resetBackfillOperationsForTest(): void {
  activeOperations.clear()
}
