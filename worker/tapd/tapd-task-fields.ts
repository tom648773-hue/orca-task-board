import * as z from 'zod'
import type {
  ExternalTask,
  ExternalTaskResult,
  TaskBinding
} from './contracts/external-task-source'
import type { TapdProjectMember, TapdTaskFields } from './contracts/tapd-task-fields'
import { tapdTaskIdSchema, type TapdTaskKind, type TapdTaskRef } from './contracts/tapd-task-ref'
import { tapdGet, tapdPost } from './tapd-api'
import { getTapdTask, parseTapdTasks, tapdTaskResource, tapdTaskUrl } from './tapd-task-source'
import { tapdParagraphHtml } from './tapd-text'

const memberSchema = z.object({
  UserWorkspace: z.object({
    user: z.string().trim().min(1).max(200),
    name: z.string().trim().max(200).nullish()
  })
})
const taskIdentity = z.object({
  id: tapdTaskIdSchema,
  workspace_id: z.union([z.string(), z.number().int().positive()])
})

type Session = { author: string; token: string }

export async function listTapdProjectMembers(
  binding: TaskBinding,
  token: string
): Promise<ExternalTaskResult<TapdProjectMember[]>> {
  const result = await tapdGet(
    'workspaces/users',
    new URLSearchParams({ workspace_id: binding.projectId, fields: 'user,name' }),
    token
  )
  if (!result.ok) {
    return result
  }
  const members = z.array(memberSchema).max(10_000).safeParse(result.value)
  if (!members.success) {
    return { ok: false, code: 'invalid' }
  }
  return {
    ok: true,
    value: Array.from(
      new Map(
        members.data.map(({ UserWorkspace: { user, name } }) => [
          user,
          { nick: user, name: name ?? '' }
        ])
      ).values()
    )
  }
}

type Edit = { id: string; expectedModified: string }

export async function saveTapdTask(
  binding: TaskBinding,
  kind: TapdTaskKind,
  fields: TapdTaskFields,
  { author, token }: Session,
  edit?: Edit
): Promise<ExternalTaskResult<ExternalTask>> {
  const { route, title, owner, creator, wrapper } = tapdTaskResource[kind]
  const params = new URLSearchParams({ workspace_id: binding.projectId })
  let previous: ExternalTask | null = null
  if (edit) {
    const existing = await getTapdTask({ ...binding, kind, sourceId: 'tapd', id: edit.id }, token)
    if (!existing.ok) {
      return existing
    }
    if (!existing.value) {
      return { ok: false, code: 'not-found' }
    }
    if (existing.value.modified !== edit.expectedModified) {
      return { ok: false, code: 'conflict' }
    }
    previous = existing.value
    params.set('id', edit.id)
    params.set('current_user', author)
  } else {
    if (!fields.title) {
      return { ok: false, code: 'invalid' }
    }
    params.set(creator, author)
  }
  const formFields: [string, string | undefined][] = [
    [title, fields.title],
    [
      'description',
      fields.description === undefined ? undefined : tapdParagraphHtml(fields.description)
    ],
    [owner, fields.assignee],
    ['priority_label', fields.priority],
    ['label', fields.labels?.join('|')]
  ]
  for (const [name, value] of formFields) {
    if (value !== undefined) {
      params.set(name, value)
    }
  }
  const result = await tapdPost(route, params, token)
  if (!result.ok) {
    return result
  }
  const saved = z.object({ [wrapper]: taskIdentity }).safeParse(result.value)
  const identity = saved.success ? saved.data[wrapper] : undefined
  if (
    !identity ||
    String(identity.workspace_id) !== binding.projectId ||
    (edit && edit.id !== identity.id)
  ) {
    return { ok: false, code: 'invalid' }
  }
  const items = parseTapdTasks([result.value], kind, binding.projectId)
  const description =
    fields.description === undefined ? previous?.description : tapdParagraphHtml(fields.description)
  // 部分编辑回执只含工单标识。缺少负责人或版本时重新读取，避免把稀疏回执误当成未分配。
  const refreshOwner = edit && fields.assignee !== undefined &&
    (items?.[0]?.assignee !== fields.assignee || !items?.[0]?.modified)
  if (items?.[0] && !refreshOwner) {
    const [item] = items
    if (item.description === undefined && description !== undefined) {
      item.description = description
    }
    if (previous?.details) {
      item.details = { ...previous.details, ...item.details }
    }
    return { ok: true, value: item }
  }
  const ref: TapdTaskRef = { ...binding, sourceId: 'tapd', kind, id: identity.id }
  const refreshed = await getTapdTask(ref, token)
  // 已提交的转交不能用输入值推测成功。回读不一致时让用户核实，禁止自动重试写入。
  if (refreshOwner && (!refreshed.ok || !refreshed.value || refreshed.value.assignee !== fields.assignee)) {
    return { ok: false, code: 'assignee-unconfirmed' }
  }
  if (refreshed.ok && refreshed.value) {
    return { ok: true, value: refreshed.value }
  }
  const priority = fields.priority || previous?.priority
  const labels = fields.labels ?? previous?.labels
  return {
    ok: true,
    value: {
      id: ref.id,
      url: tapdTaskUrl(ref.projectId, kind, ref.id),
      status: previous?.status ?? '',
      modified: previous?.modified ?? '',
      creator: previous?.creator ?? author,
      title: fields.title ?? previous?.title ?? '',
      assignee: fields.assignee ?? previous?.assignee ?? '',
      ...(previous?.statusLabel ? { statusLabel: previous.statusLabel } : {}),
      ...(priority ? { priority } : {}),
      ...(labels ? { labels } : {}),
      ...(previous?.details ? { details: previous.details } : {}),
      ...(description !== undefined ? { description } : {})
    }
  }
}
