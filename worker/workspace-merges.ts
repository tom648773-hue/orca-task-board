import processes from 'node:child_process'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import * as z from 'zod'
import type { PluginWorkerOrcaApi } from './plugin-worker-api'

// 只在宿主确认的本机 Git 工作区运行。面板既不能指定路径，也不能提供 Git 参数。
const localWorkspace = z.object({
  id: z.string().min(1), kind: z.literal('worktree'), hostId: z.literal('local'),
  projectId: z.string().min(1), path: z.string().refine(isAbsolute)
})
type Workspace = z.infer<typeof localWorkspace>

/** 只读本机历史，禁用钩子、网络补取和全局配置。错误可能包含路径，调用方一律按无证据处理。 */
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(processes.execFile)('/usr/bin/git', [
    '--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'log.showSignature=false', ...args
  ], {
    cwd, shell: false, timeout: 3000, maxBuffer: 256 * 1024, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' }
  })
  return stdout.trim()
}

/** 一批工单中同一项目只读一次合并历史。限制回溯量，不读取作者、提交正文或补丁。 */
async function mergeHistory(path: string) {
  const [merges, forwards] = await Promise.all([
    git(path, 'log', '--no-patch', '--no-notes', '--merges', '--format=%P', '--max-count=512', '--branches', '--remotes', '--'),
    git(path, 'log', '--no-patch', '--no-notes', '-g', '--format=%H %gD', '--grep-reflog=^merge .*: Fast-forward$',
      '--max-count=512', '--branches', '--')
  ])
  // 第一父提交是接收方原来的位置。只把后续父提交视为实际合进来的代码。
  const parents = new Set(merges.split('\n').flatMap(line => line.split(' ').slice(1)))
  // 快进合并没有双亲提交，需要接收分支的明确 merge 记录，排除自身回退后再快进。
  const fastForwards = forwards.split('\n').map(line => {
    const [hash, target] = line.split(' ')
    return { hash, target: target?.replace(/^refs\/heads\//, '').split('@{')[0] }
  })
  return { parents, fastForwards }
}

/**
 * 为一次批量请求共享宿主快照和项目历史。只确认指定工单分支自己产生的提交曾被合入，
 * 不根据共有祖先、工作区显示名或 Agent 完成状态推断。证据不足时保持原有界面。
 */
export function mergeLookup(orca: PluginWorkerOrcaApi) {
  const histories = new Map<string, ReturnType<typeof mergeHistory>>()
  let catalog: Promise<Map<string, Workspace>> | undefined
  return async (workspaceId: string, slug: string) => {
    catalog ??= orca.host.call('workspace.list').then(raw => {
      const rows = z.object({ workspaces: z.array(z.unknown()) }).parse(raw)
      const entries = new Map<string, Workspace>()
      for (const row of rows.workspaces) {
        const parsed = localWorkspace.safeParse(row)
        if (parsed.success) entries.set(parsed.data.id, parsed.data)
      }
      return entries
    })
    const workspace = (await catalog).get(workspaceId)
    if (!workspace) return false
    const { path, projectId } = workspace
    const ref = await git(path, 'symbolic-ref', '-q', 'HEAD')
    // 允许 Orca 的分支前缀和重建时的数字后缀。切到其他工单或游离提交时不做归因。
    if (!ref.startsWith('refs/heads/') || !new RegExp('^' + slug + '(-[0-9]+)?$').test(ref.split('/').at(-1)!)) {
      return false
    }
    // 分支日志不包含其他分支的切换记录。保留旧提交，以识别合并后又继续修改的工作区。
    const commits = await git(path, 'log', '--no-patch', '--no-notes', '-g', '--format=%H', '--extended-regexp',
      '--grep-reflog=^(commit( \\([^)]*\\))?|cherry-pick):', '--max-count=128', ref, '--')
    if (!commits) return false
    const own = new Set(commits.split('\n'))
    if (!histories.has(projectId)) histories.set(projectId, mergeHistory(path))
    const { parents, fastForwards } = await histories.get(projectId)!
    return [...own].some(hash => parents.has(hash)) ||
      fastForwards.some(({ hash, target }) => target && target !== ref.slice('refs/heads/'.length) && own.has(hash))
  }
}
