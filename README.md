# task board

在 Orca 中查看 TAPD、Jira Cloud、GitHub Issues 和本机任务。用总览安排优先级，在看板中拖动卡片，或从工单进入关联工作区。界面为简体中文。

## 安装

建议使用 macOS、Orca 1.4.300 或更高版本，并安装可运行 Swift 的 Xcode Command Line Tools。原生浮窗、Finder 附件操作及本机 Codex Chat 派发依赖 macOS 环境。

在 Orca 的插件设置中查找 **task board**，核对[发布仓库](https://github.com/tom648773-hue/orca-task-board)并查看权限。也可以在终端指定版本安装。

```sh
orca plugin install tom648773-hue/orca-task-board@v0.4.23
```

Orca 会先列出本版本的访问范围。确认信任源码后，按终端提示运行带有本次批准指纹的命令。仓库根目录已包含运行文件，安装时无需 npm。插件 ID 为 `task-board`，与上游插件分开存储。安装后需要自行连接来源。

## 开始使用

1. 点击状态栏的 **task board**，或运行命令 **打开 task board**。先在「全部」中添加本机任务即可试用。自定义任务的附件只记录路径，移除附件不会删除原件。
2. 在来源标签中配置 TAPD 个人令牌、Jira Cloud 站点与项目，或 GitHub 仓库。公开 Issues 支持匿名读取。私有仓库可使用具备相应权限的令牌，或选择已登录的 GitHub CLI。切换 CLI 账号后须重新连接。
3. 在总览或看板按项目、分组、状态、负责人筛选，支持拼音搜索、按日统计和详情预览。TAPD 按项目分页读取，Jira 和 GitHub 展示近期任务。拖动卡片改变本机布局，提交编辑或状态操作才会更新来源。可从新建文件菜单打开 **task board · 项目与待办**（`.orcataskboard`）。
4. 选择任务，核对目标项目、分支、提示词及附件，再派发给 Codex。可新建工作区或关联已有的本机工作区。派发新任务时插件会按来源尝试推进状态。侧栏显示当前工作区关联的任务，支持查看修复进度和历史合并标记。

## 权限与数据

这是运行本机代码的 `trusted-worker` 插件。请在安装前审查源码。宿主权限不能限制所有本机进程行为。

- `secrets:own` 和 `storage:own` 用于连接凭据、任务、偏好和工作区关联。选择 CLI 登录时按需读取 gh 凭据，不持久化该令牌。已连接的服务会在后台定期同步。
- `workspace:read`、`workspace:create` 和 `workspace:write` 用于列出项目、关联、创建、命名和打开工作区。插件还读取本机 Git 历史以判断分支是否曾合入。
- `agent:launch` 用于派发。插件通过本机 Orca CLI 启动会话，也会通过 CLI 查询会话并核实可选的修复回执。派发会把任务内容和参考资料交给 Codex。TAPD 附件可暂存于系统临时目录，请先核实分享范围。
- 浮窗使用 Swift 和 WebKit。选择附件或在 Finder 定位时调用系统工具。外部链接由系统打开。未连接来源时可只用本机任务。

## 可选的项目规则

默认沿用 Orca 的项目初始化策略，自动合并功能默认不可用。需要项目别名或自定义初始化行为时，在主目录下的 `.config/task-board/projects.json` 写入以下格式的数组。用 Orca 项目 ID 替换虚构示例。

```json
[
  {
    "projectId": "sample-project",
    "tapdAlias": "Sample-Alias",
    "skipSetup": true
  }
]
```

别名只用于 TAPD，遇到重名时请手选。文件无效或同一 ID 重复出现时，对应规则不生效。配置只作用于本机项目。

**自动合并需要用户自行提供受信任的本机工具。** 仅在配置中为相应项目添加 `mergeRoot`（工作区父目录的绝对路径），并在主目录的 `.local/bin/task-board-merge` 部署工具后使用。对符合条件的新缺陷工作区，界面初次默认勾选，后续记住设置。开启后会请求 Codex 在验证通过时创建本地修复提交。关联已有工作区不会触发合并。

工具在目标工作区运行，须自行核对仓库、基线、分支、工作树及待合入的修复提交，遇到不匹配应退出失败。请勿推送或清理工作区。

- `--plan-verified` 从 `TASK_BOARD_REPAIR_WORKSPACE` 读取宿主工作区选择器，向标准输出返回 JSON。字段 `parent` 为基线的 40 位提交号，`scope` 为工具绑定仓库与基线的 SHA-256 摘要，`workspace` 为 Orca 会话 `worktreeId` 的 SHA-256 摘要。摘要均为 64 位小写十六进制。
- 插件核对唯一会话、派发编号及验证回执后串行调用 `--merge-verified`。工具从 `TASK_BOARD_REPAIR_PARENT`、`TASK_BOARD_REPAIR_SCOPE` 和 `TASK_BOARD_REPAIR_TIP` 读取预期基线、范围及目标提交。仅成功后输出 `VERIFIED_MERGE <提交号>`。未确认的写入需要人工核实。

## 开发与验证

在[源码分支](https://github.com/tom648773-hue/orca-task-board/tree/main)使用 Node.js 22 或更高版本。版本标签的根目录仅包含安装文件。要重现某次构建，请在独立克隆中执行 `git switch --detach v0.4.23^1`，切换到该发行提交的直接父提交。测试通过模拟来源和临时 Git 仓库运行，无需接入业务账号。

```sh
npm ci
npm run check
npm run build
npm test
npm run package
orca plugin validate dist
orca plugin inspect dist
```

编辑 `worker/`、`panel/` 和 `task-board.swift`。构建会生成 `worker.mjs`、`panel/task-board.mjs` 和 `task-board.html`。用 `git diff --exit-code` 检查生成物是否一致。将 `dist` 内容作为独立发行提交的根目录，运行 `orca plugin release-entry .` 校验后再打版本标签。

## 来源与许可

本项目基于 [tapd-for-orca](https://github.com/Dbraum/tapd-for-orca) 的 MIT 授权代码独立维护，与上游作者、Orca 及各任务平台无官方关联。保留原始[版权及许可](LICENSE)，依赖声明见 [第三方许可](THIRD_PARTY_NOTICES.md)。

0.4.23 将开发文件与运行包分开，移除未使用的 Zod 语言表。侧栏和原生浮窗共用本地脚本、样式及拼音词典。所有运行依赖随包提供。

0.4.22 基于本地 0.4.21 的多来源看板、原生浮窗、工作区派发及 GitHub CLI 登录实现。此发行版调整了插件名称、命令、编辑器扩展名和存储命名空间，把项目特例改为可选配置，并公开了合并工具接口。发行包不含用户配置或项目专用程序。
