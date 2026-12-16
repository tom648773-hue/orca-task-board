import files from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import * as z from 'zod'

// 配置由使用者在主目录单独维护。按宿主项目 ID 匹配，避免同名仓库共享自动合并权限。
const settings = z.array(z.strictObject({
  projectId: z.string().min(1),
  tapdAlias: z.string().trim().min(1).optional(),
  skipSetup: z.boolean().optional(),
  mergeRoot: z.string().refine(isAbsolute).optional()
})).max(500)

/** 每次展示项目或执行合并前重新读取。无配置、格式错误或重复项均不授予对应项目特殊行为。 */
export async function projectSettings() {
  const result = new Map<string, z.infer<typeof settings>[number]>()
  try {
    const file = join(homedir(), '.config', 'task-board', 'projects.json')
    const rows = settings.parse(JSON.parse(await files.readFile(file, 'utf8')))
    const seen = new Set<string>()
    for (const row of rows) {
      // 保留重复标记，第三次出现也不能恢复已撤销的授权。
      if (seen.has(row.projectId)) result.delete(row.projectId)
      else result.set(row.projectId, row)
      seen.add(row.projectId)
    }
  } catch {
    // 文件可能不存在或尚未写完。普通派发仍然可用，不向界面暴露本机路径。
    result.clear()
  }
  return result
}
