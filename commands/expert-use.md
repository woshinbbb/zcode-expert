---
description: 为当前会话选择或切换专家（每会话只能激活一个）
argument-hint: <专家名称或 ID>
---

【expert-command:use】$ARGUMENTS

用户正在通过 /expert-use 设置当前会话的专家，目标是：$ARGUMENTS。

本轮上下文中如果已经出现「已为当前会话激活专家：xxx」或「未找到专家」的提示，请只复述该结果并简短确认，不要调用任何 Skill / MCP 工具；如果没有看到 hook 提示，请告诉用户：点击输入框底部的「专家」按钮或左侧栏「专家」，在面板里选择；或者确认专家名称后再次执行 /expert-use <专家名称>。
