# zcode-expert（专家）

给 ZCode 每个会话绑定唯一一个专家：专家带人设、规则、Skill 白名单和 MCP 白名单；输入框底部工具栏显示当前专家，点击打开面板选择/管理。

## 安装（本地测试 marketplace）

1. 打开 ZCode：**设置 → 插件管理 → 发现（Discover）→ `+` → 添加插件市场**，粘贴目录：

   `/Users/zhangbokai/Desktop/chaitin/test/问答/plugins`

   （市场名 `dev-workspace-d702581d`，清单 `plugins/marketplace.json`。）
2. 在 **Personal → dev-workspace-d702581d → 专家 → 安装**。
3. 确认插件为启用状态（安装后默认启用）。

> 扩展入口（左侧栏「专家」与输入框底部「专家」按钮）只对用户级启用的插件生效。

## 你会看到什么

- **输入框底部工具栏**：出现「专家：未选择 / 专家：<名称>」按钮（`composer.status` 槽位）。点击后打开右侧「专家」面板。具体落在工具栏的哪个位置由宿主决定。
- **左侧栏**（「插件市场」下方）：出现「专家」入口（`nav.primary` 槽位），打开同一个面板。
- **右侧面板「专家」**：
  - 选择当前会话（默认聚焦会话）并「设为当前」或「关闭专家」；
  - 新建 / 编辑 / 删除用户专家；
  - 绑定 Skill 库文件夹（扫描含 `SKILL.md` 的目录，同时写入 ZCode `skills.roots`）；
  - 勾选或填写绑定的 Skills 与 MCP server。

## 运行时行为

- 激活专家后，`SessionStart`（startup/resume/clear/compact）会注入该专家的人设、规则与绑定清单。
- `UserPromptSubmit` 每轮注入简短提醒；同时识别 `/expert:*` 命令标记，直接修改当前会话的激活状态。
- `PreToolUse` 对 `Skill` 与 `mcp__*` 工具做白名单检查：未绑定的调用会被拒绝（`permissionDecision: deny`）。
- 每个会话的状态存在 `~/.zcode/cli/plugins/data/zcode-expert@<marketplace>/sessions/<session_id>.json`，单值 `expertId` 保证一个会话同一时间只有一个专家。
- 专家数据：内置在插件 `experts/*.json`（只读，可复制另存）；用户专家在插件数据目录 `experts/*.json`。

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
