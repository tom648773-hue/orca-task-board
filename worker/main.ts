import * as z from 'zod'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'
import { externalTaskQuerySchema } from './tapd/contracts/external-task-source'
import { tapdTaskIdSchema, tapdTaskKindSchema } from './tapd/contracts/tapd-task-ref'
import { tapdCommentBodySchema, tapdCommentPageSchema } from './tapd/contracts/tapd-task-comments'
import { tapdCreateTaskSchema, tapdEditTaskSchema } from './tapd/contracts/tapd-task-fields'
import { tapdStatusUpdateSchema } from './tapd/contracts/tapd-task-status'
import { addTapdComment, listTapdComments } from './tapd/tapd-task-comments'
import { attachmentText, createTapdMediaPreview, listTapdMedia } from './tapd/tapd-media-preview'
import { listTapdProjectMembers, saveTapdTask } from './tapd/tapd-task-fields'
import {
  getTapdTask,
  identifyTapdConnection,
  listTapdProjects,
  listTapdTasks
} from './tapd/tapd-task-source'
import { filterStatuses, listTapdStatusOptions, updateTapdStatus } from './tapd/tapd-task-status'
import { createTapdTodoList, getTapdBoardTodo, tapdTodoListQuerySchema } from './tapd/tapd-todos'
import { registerTaskSources } from './task-sources'
import { dashboardBridge } from './dashboard-entry'
import { registerDashboard } from './dashboard'
import { registerWorkspaceActions } from './workspaces'

const connectionKey = 'tapd-connection'
const tokenSchema = z
  .string()
  .trim()
  .regex(/^[!-~]{1,2048}$/)
const sessionSchema = z.object({
  id: tapdTaskIdSchema,
  author: z.string().min(1).max(200),
  token: tokenSchema
})
type Session = z.infer<typeof sessionSchema>
const project = z.object({ projectId: tapdTaskIdSchema })
const task = project.extend({ kind: tapdTaskKindSchema, id: tapdTaskIdSchema, expectedOwner: tapdTaskIdSchema.optional() })
const invalid = { ok: false, code: 'invalid' } as const

function binding(session: Session, projectId: string) {
  return { connectionId: session.id, projectId }
}

function reference(session: Session, payload: z.infer<typeof task>) {
  return { ...payload, ...binding(session, payload.projectId), sourceId: 'tapd' as const }
}

export default function activate(host: PluginWorkerOrcaApi): void {
  // 独立窗口与侧栏共用同一个 worker，保持连接、派发锁及工作区回执一致。
  const { orca, request, invoke } = dashboardBridge(host)
  const mediaPreview = createTapdMediaPreview()
  const todos = createTapdTodoList()
  async function getSession(): Promise<Session | null> {
    const stored = await orca.secrets.get(connectionKey)
    if (!stored) {
      return null
    }
    const result = sessionSchema.safeParse(JSON.parse(stored))
    return result.success ? result.data : null
  }

  function withSession<Schema extends z.ZodType, Result>(
    name: string,
    schema: Schema,
    execute: (value: z.output<Schema>, session: Session) => Promise<Result>
  ) {
    orca.panels.handle(name, async (payload) => {
      const data = schema.safeParse(payload)
      if (!data.success) {
        return invalid
      }
      const session = await getSession()
      // 已打开的工作台可能来自另一登录身份。即使两个账号能访问同一项目，也要先刷新。
      const expected = (data.data as { expectedOwner?: string }).expectedOwner
      if (expected && expected !== session?.id) return { ok: false, code: 'source-stale' }
      if (!session) return { ok: false, code: 'credentials' }
      const result = await execute(data.data, session)
      if (['status-change', 'edit', 'create'].includes(name) && (result as { ok?: boolean })?.ok) {
        todos.clear()
        // 同一连接下的编辑保留详情，切换账号或项目才撤下窗口里的旧列表。
        dashboardChanged(false)
      }
      return result
    })
  }

  // 文档桥可能提前注入侧栏，只有宿主确认的项目编辑器才能等待首份文档。
  orca.panels.handle('task-board-catalog', (_input, context) =>
    context?.panel?.surface === 'editor' && context.panel.contributionId === 'task-board-catalog')
  orca.panels.handle('connection', async () => {
    const session = await getSession()
    return { account: session ? { id: session.id, name: session.author } : null }
  })
  orca.panels.handle('connect', async (payload) => {
    const input = z.object({ token: tokenSchema }).safeParse(payload)
    if (!input.success) {
      return invalid
    }
    const { token } = input.data
    const identity = await identifyTapdConnection(token)
    if (!identity.ok) {
      return identity
    }
    const account = { id: identity.value.id, name: identity.value.nick }
    await orca.secrets.set(
      connectionKey,
      JSON.stringify({ id: account.id, author: account.name, token })
    )
    mediaPreview.clear()
    todos.clear()
    // 登录身份更换后撤销旧任务快照，避免展示上个账号的任务。
    dashboardChanged()
    return { ok: true, value: account }
  })
  orca.panels.handle('disconnect', async () => {
    await orca.secrets.delete(connectionKey)
    dashboardChanged()
    mediaPreview.clear()
    todos.clear()
    return { ok: true }
  })
  withSession('projects', z.object({}), async (_input, { author, token }) =>
    listTapdProjects(author, token)
  )
  withSession(
    'items',
    externalTaskQuerySchema.omit({ connectionId: true }).extend({
      ...project.shape,
      kind: tapdTaskKindSchema
    }),
    (query, session) =>
      listTapdTasks({ ...query, connectionId: session.id }, session.token, session.author)
  )
  withSession('item', task, (input, session) =>
    getTapdTask(reference(session, input), session.token)
  )
  withSession('todo-list', tapdTodoListQuerySchema, async (query, session) => todos.read(query, session))
  withSession('todo-board-item', project.extend({ id: tapdTaskIdSchema }), ({ projectId, id }, { token }) =>
    getTapdBoardTodo(projectId, id, token)
  )
  withSession(
    'image-preview',
    project.extend({ imagePath: z.string().trim().min(1).max(2048) }),
    (source, session) => mediaPreview.load(source, session)
  )
  // 正文、评论和附件走同一条限流通道。保留旧图片分块接口，使已有面板也能读完图片。
  withSession('attachment-text', task.extend({ attachmentId: tapdTaskIdSchema }),
    (source, session) => attachmentText(source, session.token))
  withSession('media-list', task, ({ projectId, id }, session) => listTapdMedia(projectId, id, session.token))
  // 仅允许从当前工单的视频附件或受信任的视频路径提取封面，面板不能指定下载区间。
  withSession('video-cover', z.union([
    project.extend({ videoPath: z.string().min(1).max(8192) }),
    project.extend({ id: tapdTaskIdSchema, attachmentId: tapdTaskIdSchema, media: z.literal('video') })
  ]), (source, session) => mediaPreview.cover(source, session))
  withSession('video-preview', project.extend({ videoPath: z.string().max(8192) }),
    (source, session) => mediaPreview.load(source, session))
  withSession('attachment-preview', project.extend({
    id: tapdTaskIdSchema, attachmentId: tapdTaskIdSchema, media: z.enum(['image', 'video'])
  }), (source, session) => mediaPreview.load(source, session))
  withSession('image-preview-chunk', z.object({ handle: z.uuid(), index: z.number().int().positive().max(171) }),
    ({ handle, index }, session) => mediaPreview.chunk(session.id, handle, index))
  withSession('media-cancel', z.object({ handle: z.uuid() }),
    async ({ handle }, session) => mediaPreview.cancel(session.id, handle))
  withSession('members', project.extend({ expectedOwner: tapdTaskIdSchema.optional() }), (input, session) =>
    listTapdProjectMembers(binding(session, input.projectId), session.token)
  )
  withSession(
    'create',
    project.extend(tapdCreateTaskSchema.pick({ kind: true, fields: true }).shape),
    ({ projectId, kind, fields }, session) =>
      saveTapdTask(binding(session, projectId), kind, fields, session)
  )
  withSession(
    'edit',
    task.extend(tapdEditTaskSchema.pick({ expectedModified: true, fields: true }).shape),
    ({ projectId, kind, id, expectedModified, fields }, session) =>
      saveTapdTask(binding(session, projectId), kind, fields, session, { id, expectedModified })
  )
  withSession('filter-statuses', project.extend({ kind: tapdTaskKindSchema, typeId: tapdTaskIdSchema.optional() }),
    (input, session) => filterStatuses(input.projectId, input.kind, session.token, input.typeId))
  withSession('status-options', task, (input, session) =>
    listTapdStatusOptions(reference(session, input), session.token)
  )
  withSession(
    'status-change',
    task.extend(tapdStatusUpdateSchema.pick({ expectedStatus: true, status: true }).shape),
    (input, session) =>
      updateTapdStatus(reference(session, input), input.expectedStatus, input.status, session)
  )
  withSession('comments', task.extend({ page: tapdCommentPageSchema }), async (input, session) => {
    const result = await listTapdComments(reference(session, input), input.page, session.token)
    if (result.ok) {
      // The plugin request bridge limits the whole response to 1 MiB.
      for (const item of result.value.items) {
        if (item.body.length > 6000) {
          item.body = `${item.body.slice(0, 6000)}…`
        }
      }
    }
    return result
  })
  withSession('comment', task.extend({ body: tapdCommentBodySchema }), (input, session) =>
    addTapdComment(reference(session, input), input.body, session.author, session.token)
  )
  // 来源连接相互独立。没有登录 TAPD 时也可使用自己的 Jira 和 GitHub 工作区。
  const sources = registerTaskSources(orca, reset => dashboardChanged(reset))
  const dashboardChanged = registerDashboard(orca, getSession, sources, request)
  registerWorkspaceActions(orca, invoke, getSession, async ref => {
    // 本机任务使用独立存储空间，无需读取任何来源凭据。
    if (ref?.kind === 'custom') return 'custom'
    if (ref?.kind === 'github' || ref?.kind === 'jira') return sources.account(ref.kind, ref.projectId)
    const owner = (await getSession())?.id ?? null
    return ref?.expectedOwner && ref.expectedOwner !== owner ? null : owner
  })
}
