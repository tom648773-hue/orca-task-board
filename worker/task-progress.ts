import * as z from 'zod'
import type { dashboardBridge } from './dashboard-entry'

// 只持久化处理结论。重开详情可核实异常，不能把网络超时解释为已经更新。
export const progressResult = z.enum(['pending', 'updated', 'local', 'unchanged', 'blocked', 'unknown'])
type Outcome = z.infer<typeof progressResult>
type Task = {
  kind: string; id: string; projectId: string; sourceStatus?: string; sourceVersion?: string; customVersion?: number
}
const options = z.array(z.object({
  id: z.string(), label: z.string(), target: z.string().optional(), requiresFields: z.boolean()
}))
const active = /^(in[ _-]?progress|progressing|processing|working|developing|进行中|处理中|开发中|修复中|解决中|执行中)$/i
const pending = /^(new|open|todo|to do|to_do|reopened|unconfirmed|pending|backlog|not_started|新建|新|待处理|未开始|未处理|待修复|未解决|重新打开|已打开|已分配|已确认|待开发|开放)$/i

/** 只在收到新工作区回执后调用。流转必须唯一、无额外必填项且来源未变，禁止回退已完成或待验证的任务。 */
export async function advanceTask(invoke: ReturnType<typeof dashboardBridge>['invoke'], task: Task, user: string): Promise<Outcome> {
  const { id, projectId, kind, sourceStatus, sourceVersion } = task
  if (!sourceStatus || active.test(sourceStatus)) return 'unchanged'
  if (!pending.test(sourceStatus)) return 'blocked'
  // GitHub Issue 仅开放和关闭两种原生状态，保留开放，仅由 task board 标注本机进度。
  if (kind === 'github') return 'local'
  try {
    if (kind === 'custom') {
      const result = await invoke('custom-tasks', { action: 'progress', id, version: task.customVersion })
      return z.object({ ok: z.literal(true) }).safeParse(result).success ? 'updated' : 'blocked'
    }
    if (kind === 'board') return 'blocked'
    const jira = kind === 'jira'
    const ref = jira ? { provider: kind, id, projectId } : { kind, id, projectId, expectedOwner: user }
    const result = await invoke(jira ? 'source-status-options' : 'status-options', ref)
    const data = z.object({ ok: z.literal(true), value: z.unknown() }).safeParse(result)
    if (!data.success) return 'blocked'
    const menu = jira ? { current: sourceVersion, options: options.parse(data.data.value) }
      : z.object({ current: z.string(), options }).parse(data.data.value)
    // Jira 操作标签可包含“动作 → 目标”，只看目标；TAPD 优先依据机器状态值匹配。
    if (!menu.current || (!jira && menu.current !== sourceStatus)) return 'blocked'
    const matches = menu.options.filter(item => !item.requiresFields &&
      ((!jira && active.test(item.id)) || active.test(item.label.split(' → ').at(-1)!.trim())))
    if (matches.length !== 1) return 'blocked'
    const status = matches[0].id
    const response = jira
      ? await invoke('source-update', { ...ref, field: 'status', value: status, expected: sourceVersion })
      : await invoke('status-change', { ...ref, status, expectedStatus: menu.current })
    // 两个已有写入入口都会回读目标状态，回执不确定时仅提示核实，不重试写入。
    const receipt = z.object({ ok: z.boolean(), code: z.string().optional() }).parse(response)
    return receipt.ok ? 'updated' : receipt.code?.endsWith('unconfirmed') ? 'unknown' : 'blocked'
  } catch { return 'unknown' }
}
