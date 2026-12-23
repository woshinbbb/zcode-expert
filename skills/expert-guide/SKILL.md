---
name: expert-guide
description: 当用户询问「专家」插件怎么用、如何选择或切换专家、专家能绑定什么时使用。
---

# 专家插件使用说明

- 每个会话只激活一个专家。专家包含：人设、规则、绑定的 Skills 白名单、绑定的 MCP 白名单，以及可选的绑定会话（作为这些会话的默认专家）。
- 选择入口：
  1. 输入框底部工具栏的「专家」按钮（`composer.status` 槽位）：点击打开右侧「专家」面板。
  2. 左侧栏「专家」入口（`nav.primary`）：打开同一个专家面板。
  3. 斜杠命令：`/expert-list`、`/expert-use <名称>`、`/expert-off`、`/expert-new`。
- 面板顶部的会话选择器显示会话标题（悬停看完整 sessionId）；新建/编辑专家时可多选绑定会话，绑定关系会显示在专家卡片和当前会话区域。
- 专家面板位于 ZCode 右侧栏；扩展 API 不能直接全屏，可点侧栏顶部全屏按钮或按 `Cmd/Ctrl + Shift + F` 铺满窗口。
- 激活专家后：会话启动/恢复时会注入人设和规则；未绑定的 `Skill` 或 `mcp__*` 工具调用会被 hook 拒绝。
- Skill 库：在专家面板绑定一个文件夹，插件会扫描其中含 `SKILL.md` 的目录并列出来供专家勾选；该文件夹也会同步到 ZCode 的 `skills.roots` 配置。
- 专家数据保存在插件数据目录（`~/.zcode/cli/plugins/data/zcode-expert@<marketplace>/experts/`），内置专家只读，可复制后另存为用户专家。
