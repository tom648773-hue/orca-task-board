import * as z from 'zod'
import { tapdGet } from './tapd/tapd-api'
import { parseTapdTasks, tapdTaskResource } from './tapd/tapd-task-source'
import type { ExternalTask } from './tapd/contracts/external-task-source'
import { tapdTaskIdSchema, type TapdTaskKind } from './tapd/contracts/tapd-task-ref'

/** TAPD 的日期没有时区，统一按北京时间统计。云端带偏移量的时间先换算到同一自然日。 */
export function taskDay(value = new Date().toISOString()) {
  if (/^\d{4}-\d\d-\d\d(?: \d\d:\d\d:\d\d)?$/.test(value)) return value.slice(0, 10)
  const stamp = Date.parse(value)
  return Number.isFinite(stamp) ? new Date(stamp + 8 * 3_600_000).toISOString().slice(0, 10) : ''
}

// 只接受实际存在的日期，避免面板把任意查询条件传到来源。
export const daySchema = z.iso.date().refine(day => day <= taskDay())
export type DailyFlags = { added: boolean; changed: boolean }

/** 纯创建不计处理，创建当日再编辑则两个指标各记一次。没有可靠创建时间时不从编号反推。 */
export function dailyFlags(day: string, created: string, modified: string, history = false): DailyFlags {
  const edited = created.includes('T') ? Date.parse(modified) > Date.parse(created) : modified > created
  return {
    added: taskDay(created) === day,
    changed: history || (taskDay(modified) === day && !!created && edited)
  }
}

// 只认实际的解决流转。复核、再次关闭已解决项、取消与拒绝均不重新归功。
export function resolved(before: unknown, after: unknown) {
  const done = /^(?:resolved|fixed|done|closed|complete[d]?|finished|已解决|已修复|已完成|完成|已关闭|关闭|已解决并关闭|待验证|待回归)$/i
  return done.test(String(after).trim()) && !done.test(String(before).trim())
}

/** 同一任务同日重复解决只归最后一次操作。缺少身份或同一时刻人员冲突时单列，禁止按负责人猜测。 */
export function resolutions(viewer?: string) {
  const records = new Map<string, { time: number; by: 'mine' | 'others' | 'unknown' }>()
  return {
    records,
    add(key: string, stamp: string, actor?: string) {
      const time = Date.parse(stamp.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2+08:00'))
      if (!Number.isFinite(time)) return
      const previous = records.get(key)
      const by = !actor?.trim() || !viewer ? 'unknown' : actor.trim() === viewer.trim() ? 'mine' : 'others'
      if (!previous || previous.time < time) records.set(key, { time, by })
      else if (time === previous.time && previous.by !== by) previous.by = 'unknown'
    }
  }
}

/** 按模块读取独立分页，遇到重复页、异常或上限时保留已核实结果并标出不完整。 */
export async function tapdDay(kind: TapdTaskKind, project: string, token: string, day: string, viewer: string) {
  const solved = resolutions(viewer)
  let historyMissing = false
  const { route } = tapdTaskResource[kind]
  const range = day + ' 00:00:00~' + day + ' 23:59:59'
  const fields = 'id,workspace_id,created,modified'
  const tasks = new Map<string, ExternalTask>()
  const changed = new Set<string>()
  let incomplete = false
  let latestOnly = false
  let available = false

  // 请求路径只能取自固定模块。只在内存中解析状态变更，绝不向面板转发变更内容和人员信息。
  async function pages(path: string, params: Record<string, string>, consume: (rows: unknown[]) => void) {
    const seen = new Set<string>()
    for (let page = 1; page <= 20; page++) {
      const result = await tapdGet(path, new URLSearchParams({ ...params, workspace_id: project,
        page: String(page), limit: '100' }), token)
      if (!result.ok || !Array.isArray(result.value)) throw new Error('统计接口不可用')
      const rows = result.value
      if (rows.length) {
        const first = JSON.stringify(rows[0])
        if (seen.has(first)) throw new Error('分页重复')
        seen.add(first)
        consume(rows)
      }
      if (rows.length < 100) return
    }
    incomplete = true
  }

  // 按项目复查当前仍能读取的工作项，避免已删除或失去访问权的工单计入团队数据。
  async function load(params: Record<string, string>) {
    await pages(route, { fields, ...(kind === 'story' ? { with_v_status: '1' } : {}), ...params }, rows => {
      const items = parseTapdTasks(rows, kind, project)
      if (!items) throw new Error('无效工作项')
      for (const item of items) tasks.set(item.id, item)
    })
    available = true
  }
  const idField = kind + '_id'
  const change = z.object({ workspace_id: z.union([z.string(), z.number()]).transform(String).optional(),
    created: z.string(), change_type: z.string().nullish() }).catchall(z.unknown())
  // 按变更发生日查询，不能因工单第二天又被编辑就从昨天的统计中消失。
  async function history() {
    const key = kind === 'bug' ? 'BugChange' : 'WorkitemChange'
    await pages(kind + '_changes', { created: day,
      fields: ['id', 'workspace_id', idField, 'created', ...(kind === 'bug' ? ['field', 'author', 'old_value', 'new_value'] : ['change_type', 'creator', 'changes'])].join(','),
      ...(kind === 'bug' ? {} : { need_parse_changes: '0' }) }, rows => {
      for (const row of rows) {
        const data = change.parse(z.record(z.string(), z.unknown()).parse(row)[key])
        if ((data.workspace_id && data.workspace_id !== project) || taskDay(data.created) !== day) throw new Error('变更范围不一致')
        if (/^(create|add|new|create_workitem)$/i.test(data.change_type ?? '')) continue
        // 长编号必须按字符串传输，不能将精度已丢失的数字归到另一张工单。
        const value = data[idField]
        if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('无效工作项编号')
        const id = tapdTaskIdSchema.parse(String(value))
        changed.add(id)
        // 缺陷变更按字段返回，需求和任务将多项改动放在同一个 JSON 数组里。
        if (kind === 'bug') {
          if (data.field === 'status' && resolved(data.old_value, data.new_value)) {
            solved.add(id, data.created, typeof data.author === 'string' ? data.author : undefined)
          }
        } else if (data.changes) {
          try {
            const fields = typeof data.changes === 'string' ? JSON.parse(data.changes) : data.changes
            if (!Array.isArray(fields)) throw new Error('未知历史格式')
            if (fields.some(row => row?.field === 'status' && resolved(row.value_before, row.value_after))) {
              solved.add(id, data.created, typeof data.creator === 'string' ? data.creator : undefined)
            }
          } catch { historyMissing = true }
        }
      }
    })
  }
  await Promise.all([
    load({ created: range }).catch(() => { incomplete = true }),
    history().catch(async () => {
      // 今天的最后修改时间仍覆盖当天全部修改。历史日期回退后须明确提示可能漏掉后续又编辑的工单。
      historyMissing = true
      latestOnly = day !== taskDay()
      await load({ modified: range }).catch(() => { incomplete = true })
    })
  ])
  const missing = [...changed].filter(id => !tasks.has(id))
  for (let i = 0; i < missing.length; i += 50) {
    const ids = missing.slice(i, i + 50)
    try {
      await load({ id: ids.join(',') })
      if (ids.some(id => !tasks.has(id))) incomplete = true
    } catch { incomplete = true; break }
  }
  const items = []
  for (const task of tasks.values()) {
    const created = task.details?.created ?? ''
    if (!created) incomplete = true
    const flags = dailyFlags(day, created, task.modified, changed.has(task.id))
    if (flags.added || flags.changed) items.push({ task, ...flags, by: solved.records.get(task.id)?.by })
  }
  return { kind, items, incomplete, latestOnly, available, historyMissing }
}
