# fish-brain-ui

fish-brain-suite 的「鱼的脑」只读前端模块（前端工作块 8D 正式接入）。

## 入口：两个，一个工作区

| 入口 | 槽位 | id | order | 渲染 |
|---|---|---|---|---|
| 会话顶栏 | `conversation.view` | `fish-brain` | 40 | 唯一的 `FishBrainWorkspace`（iframe → `/api/fish-brain/ui`），即「鱼的脑」主入口 |
| 设置侧边栏 | `settings.section` | `fish-brain` | 18 | 「工具与协作」：只读边界说明 + 工程工具/子 Agent 两个闸门开关；不再重复「鱼的脑」入口按钮 |

两个入口指向同一个 `FishBrainWorkspace`，不复制第二份 Canvas、不维护两套筛选或状态。
设置页按钮走 DSH 自己的 `conversationStore.actions.setView` +
`uiConversation.binding(sessionId).activate`；返回对话走 `conversation.view` 组件注入的
`openView('chat')`。不使用坐标点击、中文文本遍历、新窗口或第二个 iframe。

## 只读接口

| 路由 | 说明 |
|---|---|
| `GET /api/fish-brain/snapshot` | 既有只读投影 v2（字段语义未变） |
| `GET /api/fish-brain/history` | 既有权威审计历史 |
| `GET /api/fish-brain/evidence` | 既有证据摘要 |
| `GET /api/fish-brain/events` | 既有 SSE；保留 `snapshot` 事件兼容旧消费者 |
| `GET /api/fish-brain/events-projection` | **新增**：`fish-brain-events-projection-v1` 统一事件星图投影 |
| `GET /api/fish-brain/ui` 及 css/js | 正式工作区静态资源（星图 + 记忆工作台，含 `memory.css` / `memory.js`） |

全部路由仅 `GET` / `HEAD`，无写入路由。

`events-projection` 每次请求都从权威文件动态构建，不缓存、不复制 Demo 静态投影：

- 人格 → `人格/canonical/core/{worldview,permanent,expression}.json`
- 记忆 → `脑区运行状态/记忆/documents-readonly/documents/index.json`（仅 active 标题，摘要 `null`）
- 心情 → `脑区运行状态/心情/{runtime.json,render-audit.jsonl}`
- 思考 → `脑区运行状态/思考/audit.jsonl`
- 执行 → `脑区运行状态/执行/runtime.json`
- 证据 → `总说明/全脑V1冻结矩阵.json`（哈希实时计算，不写死）

三条硬规则：没有摘要返回 `null`（界面显示「摘要不可用」，不调用模型生成）；
没有可靠时间返回 `null`（1970 占位值一律丢弃）；没有权威关系返回 `[]`（不按文本相似度猜关联）。

不返回完整人格文件、完整记忆正文、Prompt、凭据、Cookie、完整会话正文或未脱敏 Session ID。

## SSE 与幂等

- 首次进入先请求完整 `events-projection`；SSE `onopen` 时重新请求完整快照对账。
- 命名事件：`event-graph.snapshot`（完整快照）、`node.added`、`node.updated`；
  既有 `snapshot` 事件保持不变，旧消费者不受影响。
- 节点按 `id` 幂等合并；重复事件不创建副本；新节点只追加到所属脑区末尾，不整体重排。
- 页面离开 / 隐藏 / 宿主通知时关闭 EventSource、停止 rAF、清理定时器与监听器；
  重新进入恢复，并用 `sessionStorage` 保持上次的视角与筛选。

## 界面

深色 DSH 原生风格；顶部显示「鱼的脑」、只读状态与当前绑定；搜索、脑区筛选、时间筛选、
复位视角、暂停动画、返回对话；五脑区枢纽 + 具体中文事件节点 + 右侧详情面板。
缺摘要 / 时间 / 关系时明确显示「不可用」。支持拖动、缩放、节点选择与键盘基本操作。

顶部恰好两个视图标签「鱼的脑」/「记忆」；「鱼的脑」为原全脑事件星图，「记忆」为只读记忆工作台。
记忆工作台从 `events-projection` 的 `memory` region 读取真实 active 条目（脱敏摘要），左列表 + 右详情；
空间切换、跨空间查找、人物/主题筛选、来源纠错写入、插件后端切换、归档/停止参与/同空间合并/删除
在当前只读契约下均明确标注「未接入」并禁用，不展示演示数据、不做遗忘曲线、不提供一键清空。
正式页面不含 DSH 外壳、Demo 会话内容或 DEMO 标识，只保留工作区本身。

## 内置本地记忆核心（可选，默认关闭）

记忆工作台保留上述只读 `events-projection` 契约不变。另有一套**独立的本地管理 API**，
仅在宿主显式启用时才注册；默认关闭时不会打开任何数据库、也不会加载 `node:sqlite`，
因此在缺少该内置模块的只读安装上照常工作。

| 路由 | 方法 | 说明 |
|---|---|---|
| `GET /api/fish-brain/memory/capabilities` | GET/HEAD | 能力探测；关闭时返回 `enabled:false` |
| `GET /api/fish-brain/memory/spaces` | GET/HEAD | 当前可信调用者可见的空间 |
| `POST /api/fish-brain/memory/spaces/create` | POST | 需可信 admin 上下文 |
| `GET /api/fish-brain/memory/{list,detail,history,source}` | GET/HEAD | 空间内记忆/历史/来源读取 |
| `POST /api/fish-brain/memory/{save,correct}` | POST | 保存与纠错（来源+当前版本+历史同事务） |

- 存储：原生 `node:sqlite`，每空间一个 `memory.sqlite3`，WAL 事务；
  当前仅项目空间，布局 `<dataRoot>/spaces/<spaceKey>/memory.sqlite3`（未实现平台/账号分层目录绑定）。
  数据根由宿主通过 `config.memory.dataRoot` 显式声明，模块路径内不写死任何本机绝对路径。
- 契约：`memory-core-v1`。来源身份 `sourceId` + 内容哈希 `sha256`；同源同内容幂等复用，
  同源不同内容返回 `SOURCE_CONTENT_CONFLICT` 不静默丢弃；纠错用 `expectedRevision`
  乐观并发，追加不可变历史后再更新当前指针，`memoryId` 不随纠错变化、旧版本与来源不消失。
- 信任边界：`spaceId` 只是目标标识。浏览器自报的 `sessionId`/`role`/`userId` **不会提权**。
  默认可信门是 DSH rc.5 宿主 exact route 已强制的 `owner` 准入（适配器在没有自定义
  `config.resolveTrustedCaller` 时信任该门）；`config.resolveTrustedCaller(request)` 是宿主可选的
  收窄钩子，并非声明式启用的必需项，不要求把 JS 函数写进配置。无可信上下文/未绑定空间时数据路由
  返回 `SPACE_UNBOUND`，空结果不扩大范围。本模块不自动给 fish/standard/Worker 注入私人记忆工具；
  当前未适配多 owner 部署或平台账号映射。
- 声明式启用示意（默认关闭，需目标 Node 内置 `node:sqlite`；真实宿主支持仅限已验证的 DSH rc.5 /
  Node v24.21.0 环境）：在插件 config 中给出 `memory: { enabled: true, dataRoot: "<已审核数据根>" }`
  即启用；仅当 `enabled` 非 true 时默认关闭、不加载 `node:sqlite`。启用（`enabled: true`）时必须提供有效
  `dataRoot`：缺失或无效会导致数据请求初始化失败，不回退到任何默认目录。
- 隔离：旧 5 份只读文档与 `fish_memory_search` 保持原来源，不默认混查、不迁移、
  不把空间正文灌进全局投影；页面不新增第三个顶部标签或宿主平级菜单。
- 导出：`fish-brain-ui/memory/{core,provider,service,adapter}`。core/provider 不依赖 DSH/浏览器，
  adapter 负责认证、绑定与 HTTP。

## 测试

```bash
cd <你的工作区>\fish-brain\packages\fish-brain-ui
npm test
```

`test/projection.test.mjs` 覆盖既有只读契约；
`test/integration.test.mjs` 覆盖 8D 第九节的双入口、单按钮无 Canvas、同一工作区、
投影结构、权威来源、只读路由、SSE 幂等、生命周期清理。
`test/memory-core.test.mjs` 覆盖本地核心的稳定键、保留/参与独立、跨重启持久化与空间隔离
（A 不能读改 B）、同源幂等与冲突、纠错历史与版本冲突、`SPACE_UNBOUND`/空结果不扩范围。
`test/memory-core-reopen-probe.mjs` 是独立进程读同库的探针（非 test 文件，需手工运行）。

## 边界

当前只读：不启用记忆写入、删除、遗忘、Auto Capture、Embedding 或鱼的手。
不提供套件或脑区启停按钮；启停由 DSH 原生插件管理入口负责。
不改变五脑区冻结契约与安全开关。
