---
name: skill-groups
description: >-
  打开或配置「技能组 (Skill Groups)」侧边栏面板，按工作区、会话或全局一键启停 Skill 分组、
  导入 DSH 分组或查看当前激活的分组状态。当用户提到“技能组”、“skill 分组”、“启停 skill”、
  “打开技能组面板”或输入 /skill-groups 时使用。
---

# 技能组 (Skill Groups)

本技能提供 Antigravity 原生「技能组」插件的快捷入口与命令行控制。

## 打开可视化面板

当用户希望查看或切换技能组时，直接在回复中输出以下原生侧栏胶囊链接（可点击一键打开）：

- 右侧辅助栏快捷选组面板：[技能组](sidecar://skill-groups/panel/)
- 左侧边栏完整分组管理页：[技能组管理](sidecar://skill-groups/panel/manage)

## 命令行快捷操作（可选）

如果用户要求通过指令直接查看状态、启用/停用某个组或从 DSH 重新导入，可运行：

```powershell
$CLI = "$HOME/.gemini/config/plugins/skill-groups/sidecars/panel/cli.mjs"
node $CLI status
node $CLI enable <组名...>
node $CLI disable <组名...>
node $CLI sync
node $CLI import-dsh
node $CLI smart-group --preview
node $CLI smart-group
```

切换分组后会在工作区 `_agents/skills/`（或无工作区时的 `~/.gemini/config/skills/`）对齐占位文件，**下一条消息**起模型看到的技能目录即生效，无需重启客户端。
