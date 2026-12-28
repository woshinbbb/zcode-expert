# zcode-expert（专家）

给 ZCode 每个会话绑定唯一一个专家：专家带人设、规则、Skill 白名单和 MCP 白名单；输入框底部工具栏显示当前专家，点击打开面板选择/管理。

## 安装（从 GitHub 仓库）

仓库根目录已带 `marketplace.json`，可以直接把整个仓库当作 ZCode 插件市场：

1. 在终端添加插件市场（需要本机 SSH 私钥已登记到 GitHub 账号）：

   ```bash
   zcode plugins marketplace add git@github.com:woshinbbb/zcode-expert.git
   ```

   或者打开 ZCode：**设置 → 插件管理 → 发现（Discover）→ `+` → 添加插件市场**，粘贴：

   ```
   git@github.com:woshinbbb/zcode-expert.git
   ```

   市场名是 `zcode-expert-marketplace`。
2. 安装插件（二选一）：

   ```bash
   zcode plugins install zcode-expert@zcode-expert-marketplace
   ```

   或在 **Personal → zcode-expert-marketplace → 专家 → 安装**。
3. 确认插件为启用状态（安装后默认启用）。

> 如果 ZCode 的 git 没有读到 `~/.ssh/id_ed25519`，先在终端执行 `ssh-add --apple-use-keychain ~/.ssh/id_ed25519`，或确认 `ssh -T git@github.com` 能返回 `Hi <用户名>!`。

## 安装（本地目录测试）

1. 打开 ZCode：**设置 → 插件管理 → 发现（Discover）→ `+` → 添加插件市场**，粘贴目录：

   `/Users/zhangbokai/Desktop/chaitin/test/问答/plugins/zcode-expert`

   （市场名 `zcode-expert-marketplace`，清单 `marketplace.json`。）
2. 在 **Personal → zcode-expert-marketplace → 专家 → 安装**。
3. 确认插件为启用状态（安装后默认启用）。

> 扩展入口（左侧栏「专家」与输入框底部「专家」按钮）只对用户级启用的插件生效。

## 你会看到什么

- **输入框底部工具栏**：出现「专家：未选择 / 专家：<名称>」按钮（`composer.status` 槽位）。点击后打开右侧「专家」面板。具体落在工具栏的哪个位置由宿主决定。
- **左侧栏**（「插件市场」下方）：出现「专家」入口（`nav.primary` 槽位），打开同一个面板。
- **右侧面板「专家」**：
  - 顶部会话选择器按「项目名/会话标题」显示（例如 `问答/问询 deepseek`），项目名来自 ZCode 项目配置，会话标题来自本地数据库 `session.title`，悬停可看完整 sessionId，支持切换到历史会话；
  - 新建 / 编辑专家时可多选**绑定会话**；绑定表示这些会话的默认专家，在会话启动/恢复时自动生效，专家卡片和当前会话区域都会显示绑定关系（点击会话 chip 可查看对应会话）；
  - 新建 / 编辑专家时可绑定**项目文件夹**（从 ZCode 已知项目中勾选，或手动输入文件夹路径）。绑定后，该目录及其子目录下的**新会话**默认使用此专家（会话启动/恢复时生效）；在某个会话里手动选择/关闭专家会作为显式设置覆盖项目默认；多个专家都匹配同一项目时取路径更具体（如子目录优先）的，路径相同时取最近更新的；
  - 选择当前会话（默认聚焦会话）并「设为当前」或「关闭专家」；
  - 新建 / 编辑 / 删除专家：用户专家直接删除；内置专家删除只是隐藏；
  - 绑定 Skill 库文件夹（扫描含 `SKILL.md` 的目录，同时写入 ZCode `skills.roots`）；Skill 库区域提供「刷新」按钮，往文件夹里新增 Skill 后可重新扫描；
  - 勾选或填写绑定的自定义 Skills 与 MCP server；默认开启「仅限制自定义 Skill / MCP」，系统内置与插件自带的 Skill / MCP 无需逐个绑定即可使用。

## 运行时行为

- 激活专家后，`SessionStart`（startup/resume/clear/compact）会注入该专家的人设、规则与绑定清单。
- `UserPromptSubmit` 每轮注入简短提醒；同时识别 `/expert:*` 命令标记，直接修改当前会话的激活状态。
- `PreToolUse` 对 `Skill` 与 `mcp__*` 工具做检查：默认**只限制用户自定义添加的 Skill / MCP**，系统内置与插件自带的 Skill / MCP 默认放行；自定义项未在专家绑定清单内时会被拒绝（`permissionDecision: deny`）。
  - 自定义 Skill 来源：`skills.roots`（含专家面板绑定的 Skill 库）、`~/.zcode/skills`、`~/.agents/skills`、工作区 `.zcode/skills` / `.agents/skills`；
  - 自定义 MCP 来源：用户 `~/.zcode/cli/config.json`、工作区 `.zcode/config.json`、`.agents/mcp.json`（以及 `~/.agents/mcp.json`）里的 `mcp.servers` / `mcpServers`；
  - 专家编辑面板可关闭「仅限制自定义 Skill / MCP」，此时恢复严格白名单；勾选「允许全部」则完全不限制。
- 每个会话的状态存在 `~/.zcode/cli/plugins/data/zcode-expert@<marketplace>/sessions/<session_id>.json`，单值 `expertId` 保证一个会话同一时间只有一个专家。
- 专家「绑定会话」通过写入这些会话状态实现：同一会话只能有一个专家，绑定新专家会替换该会话原有专家；删除专家或取消绑定会清理对应会话状态。
- 专家「绑定项目文件夹」保存在专家 JSON 的 `projectPaths` 字段；新会话没有显式专家状态时，hook 按 `cwd`（及会话记录的所属项目目录）回退匹配项目的默认专家；路径比较不区分尾斜杠，macOS/Windows 下忽略大小写，并兼容目录的软链接真实路径。
- 会话标题查询是只读的，从 `~/.zcode/cli/db/db.sqlite` 的 `session` 表读取；项目名从 `~/.zcode/v2/tasks-index.sqlite` 的 `projects`/`project_roots` 表读取。数据库不可用时面板自动降级为短 sessionId，不影响选择/绑定功能。
- 专家数据：内置在插件 `experts/*.json`（只读，可复制另存；删除内置专家只在用户 `settings.json` 的 `hiddenBuiltinExperts` 里记录隐藏，不修改插件包）；用户专家在插件数据目录 `experts/*.json`。

## 斜杠命令

| 命令 | 说明 |
|---|---|
| `/expert-list` | 查看当前激活专家与全部专家 |
| `/expert-use <名称或ID>` | 为当前会话激活/切换专家 |
| `/expert-off` | 关闭当前会话专家 |
| `/expert-new` | 打开新建专家指引 |

## 已知待实测项

- `composer.status` / `nav.primary` 槽位为宿主内部能力（无官方示例），装上后需确认两个入口实际出现。
- 扩展视图页面（`ui/experts.html`）走宿主 MCP Apps 沙箱，通过 `window.zcode.callTool` 调用本插件视图工具；若 `window.zcode` 桥不可用，面板会显示错误提示。
- 改 `skills.roots` 后可能需新开会话或重载才能发现新 skill。
- 子代理（Agent 工具）是否沿用父会话 `session_id` 的白名单，需要实测。
