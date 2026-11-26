# 更新记录

## Unreleased（feat/memory-ui-v1，测试 prerelease，未发布）

### fish-brain-ui：鱼的脑 / 记忆 两视图

- 工作区顶部改为恰好两个视图标签「鱼的脑」与「记忆」；「鱼的脑」保留原全脑事件星图（DOM ID 与只读路由不变），「记忆」为新增只读记忆工作台。
- 记忆工作台复用 `events-projection` 的 `memory` region 真实 active 条目（脱敏摘要），左列表 + 右详情；不内置演示数据、不读取记忆正文原文。
- 空间切换、跨空间查找、人物/主题筛选、来源纠错写入、候选插件后端切换、归档/停止参与/同空间合并/删除在当前只读契约下明确标注「未接入」并禁用；不做遗忘曲线、不提供一键清空。
- 设置侧栏入口改为「工具与协作」闸门开关，不再重复「鱼的脑」主入口；会话顶栏仍是唯一鱼的脑入口。
- 新增只读资源 `css/memory.css`、`js/memory.js`，配色在 `.mem` 作用域内独立，不覆盖星图变量。
- 说明：以上仅前端只读展示，未新增数据库、后端、写入或整脑客户端；公开包与本机私有 suite 接线的兼容在首版安装前另行核对。

## Unreleased（feat/memory-core-v1，本地候选，未发布）

### fish-brain-ui：内置本地记忆核心（可选，默认关闭）

- 新增 `lib/memory/{core,provider,service,adapter}.js`：原生 `node:sqlite` 每空间独立库，来源 / 当前版本 / 修订历史同事务；`memory-core-v1` 契约，同源同内容幂等、同源不同内容冲突不静默丢弃、纠错 `expectedRevision` 乐观并发并保留不可变历史，`memoryId` 不随纠错变化。
- 记忆工作台新增本地数据源：仅在宿主启用 `capabilities` 时才探测并注册；用户经空间浮层明确选择本地项目空间后，列表/详情/来源/历史/保存/纠错走新 memory API。默认仍为只读 `events-projection`，两套数据不混查。
- 信任边界：`spaceId` 仅为目标标识，浏览器自报 `sessionId`/`role` 不提权；唯一可信入口是宿主 `resolveTrustedCaller`，无映射返回 `SPACE_UNBOUND`，空结果不扩范围；不自动给 fish/standard/Worker 注入私人记忆工具。
- 默认关闭时不打开数据库、不加载 `node:sqlite`，缺少该内置模块的只读安装照常工作；旧 `events-projection` readOnly/schema、星图与 `fish_memory_search` 契约不变。
- 新增导出 `fish-brain-ui/memory/{core,provider,service,adapter}`；新增 `test/memory-core.test.mjs` 覆盖持久化/隔离/幂等/冲突/纠错历史/空间边界（6/6 通过）。
- 本阶段为本地候选：未推远端、未安装或重启 fish-main、未改真实绑定数据、未开启自动采集或模型提炼。

## 0.0.3 — 2026-11-16

### 独立绑定与运行

- 数据根改由 fish-brain-data.json 独立维护；兼容旧共享位置，冲突不猜测，不随身体切根。
- 将结构初始化和脑状态检查分为可覆写方法，使本机既有布局可复用绑定选择而不先生成公共模板；默认布局及冲突规则不变。
- 保留已修复 Suite 的实例所有权；已取消的控制器启动回调不再访问卸载上下文。
- 核对包内心情、思考及执行依赖闭包，保持 standard Worker 身份隔离。
- 根包显式包含三个子组件声明的原生 bundle patch，保持 GitHub 安装与 npm 打包的资源闭包一致。

### Suite 生命周期

- Suite 分离声明配置与原生 Group 的可变运行选项，重载不再把子项卸载状态写回下一代声明。
- Suite 按实际 Group、Entry、Fiber 管理释放；同 ID 后继等待旧代完成，活跃冲突和释放失败明确报错。
- 保留必需子项停用、导入、启动和卸载失败的诊断，不以重试或跳过启动检查获得成功。

### 交付与兼容

- 根包版本、锁文件和显示版本同步；独立子包版本不统一改号。GitHub 固定来源为 `github:2233heorbrin/fish-brain#v0.0.3`，不创建 GitHub Release 或发布 registry。
- 公开根包的隔离安装/更新与私有 Suite 的日常用户试用分别记录。完整运行仍需独立维护的 rc.5 `releaseExact` 扩展；配套补丁尚无公开下载发行物，安装本包不会自动获得它们，见 README 的交付限制。
- 首次升级在来源冲突时等待明确选择；切根只改自身绑定，不搬迁、覆盖或删除数据。旧版降级不自动同步独立绑定。

## 0.0.2 — 2026-11-13

- 提供根级可安装 bundle，内置脑区与执行内核，自动准备程序依赖。
- 按 Profile 保存数据根目录，支持首次工作区初始化、空人格与空白记忆。
- 人格、记忆、心情和思考限定作用于 fish，保持原生 standard 和 Worker 隔离。
- 接入配套宿主的精确释放能力；官方 rc.5 缺少接口时准确显示受阻。
- 补齐 mnemon 所需的 protocol、React 与 React DOM 依赖。

0.0.2 阶段的完整启停依赖配套实验宿主扩展；当时 Windows 原生目录选择器与 Explorer 点击尚未验收。后续日常私有适配的用户确认范围见 0.0.3，不追溯扩大该阶段结论。
