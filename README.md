# Antigravity-SkillGroup（技能组插件）

> 为 **Google Antigravity** 打造的纯原生 **Skill 分组启停与管理插件**——零侵入（不修改 `app.asar`、不开启 CDP 注入），零外部依赖，支持对话顶部工具栏一键弹出快捷切换面板、按会话/工作区/全局精准控制模型可见技能，并内置「同包来源优先 + Hydrogen AI 语义归类」智能分组。

[![Version](https://img.shields.io/badge/version-v1.0.0-6366f1.svg)](https://github.com/LanFeng97/Antigravity-SkillGroup/releases)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-10b981.svg)](#手动安装)
[![Native Sidecar](https://img.shields.io/badge/Antigravity-Native%20Sidecar-4f46e5.svg)](#为什么需要这个插件)

---

## 快速安装

> **前置环境**：已安装 Google Antigravity 桌面端与 **Node.js >= 18**（零 `npm install` 依赖）。  
> **目录约定**：请确保本地安装目录名为 **`skill-groups`**（即 `~/.gemini/config/plugins/skill-groups`），以便顶部按钮、左侧栏及 `/skill-groups` 胶囊链接正确关联。

### 方式一：一句话让 AI 自动安装（推荐）

直接把下面这句话复制发给 **Antigravity**，AI 会自动完成下载、校验与初始化：

> 请帮我安装 GitHub 上的 Antigravity 技能组插件 `https://github.com/LanFeng97/Antigravity-SkillGroup`：将仓库克隆到 `~/.gemini/config/plugins/skill-groups`（如果目录已存在先备份），运行 `node sidecars/panel/selftest.mjs` 和 `agy plugin validate ~/.gemini/config/plugins/skill-groups --strict` 确认无误后，再执行 `node sidecars/panel/cli.mjs init-and-sync`，最后提醒我重启或重载一次 Antigravity 窗口。

---

### 方式二：手动安装

#### A. Git Clone 安装（推荐，方便后续 `git pull` 更新）

**Windows（PowerShell）：**

```powershell
$Target = "$HOME\.gemini\config\plugins\skill-groups"
New-Item -ItemType Directory -Force -Path (Split-Path $Target) | Out-Null
git clone https://github.com/LanFeng97/Antigravity-SkillGroup.git $Target
node "$Target\sidecars\panel\selftest.mjs"
node "$Target\sidecars\panel\cli.mjs" init-and-sync
agy plugin validate $Target --strict
```

**macOS / Linux（Bash / Zsh）：**

```bash
TARGET="$HOME/.gemini/config/plugins/skill-groups"
mkdir -p "$(dirname "$TARGET")"
git clone https://github.com/LanFeng97/Antigravity-SkillGroup.git "$TARGET"
node "$TARGET/sidecars/panel/selftest.mjs"
node "$TARGET/sidecars/panel/cli.mjs" init-and-sync
agy plugin validate "$TARGET" --strict
```

#### B. Releases 压缩包安装

1. 前往 [Releases 页面](https://github.com/LanFeng97/Antigravity-SkillGroup/releases) 下载最新 **`Antigravity-SkillGroup-v1.0.0.zip`**；
2. 解压到 **`~/.gemini/config/plugins/skill-groups/`**，确认最终存在 `~/.gemini/config/plugins/skill-groups/plugin.json`；
3. 运行一次初始化与自检（可选）：
   ```bash
   node ~/.gemini/config/plugins/skill-groups/sidecars/panel/cli.mjs init-and-sync
   ```
4. **重启（或重载）一次 Antigravity 客户端**，即可在对话顶部工具栏看到「技能组」图标按钮（默认快捷键 `Ctrl+Alt+O`），并在左侧导航「插件」栏看到 **「技能组管理」**。

---

## 效果预览

### 1. 对话顶部工具栏快捷按钮 & 右侧辅助栏「快捷选组」

不用离开当前对话窗口，点击对话顶部工具栏图标（或按 `Ctrl+Alt+O` / 在对话中输入 `/skill-groups`）即可在右侧原地拉出 **「技能组」** 快捷面板，按当前会话勾选启停不同领域的 Skill 组，**下一条消息**立即生效：

![对话顶部工具栏快捷按钮与右侧快捷选组面板](docs/images/01-aux-quick-toggle.png)

### 2. 左侧边栏入口

在 Antigravity 左侧「插件」栏直接提供 **「技能组管理」** 完整工作台入口：

![左侧边栏技能组管理入口](docs/images/02-sidebar-entry.png)

### 3. 完整「技能组管理」工作台 & AI 智能分组

支持查看尚未归组的 `Default` 列表、拖拽 Skill 跨组调整、前缀自动收编、按包来源归组，以及 **「AI 智能分组」**（同包优先聚拢 + 模型语义分类预览确认）：

![技能组管理完整工作台与分组卡片](docs/images/03-manage-view.jpg)

---

## 为什么需要这个插件

当你安装的 Skill 越来越多（例如 Godot、UE、Web 调试、文档办公、工程工作流等上百个技能），每次会话系统提示词中的 `<skills>` 目录就会占用大量上下文 Token，甚至超出预算导致部分技能被截断。

**Antigravity-SkillGroup** 通过官方原生 Sidecar 机制与占位屏蔽原理解决该问题：

- **纯原生实现，零客户端篡改**：完全基于 `plugin.json` + `sidecars/panel/sidecar.json`（含官方 `show_in_toolbar: true` 与 `SIDECAR_UI_ENTRYPOINT_SIDEBAR`），不修改 `app.asar`，随 Antigravity 更新不失效。
- **按作用域精准隔离（优先级从高到低）**：
  1. **当前会话定制**：同一项目下不同对话可开启不同的技能组，互不干扰；
  2. **工作区默认**：保存为当前 Git 项目根的配置；
  3. **全局兜底**：无工作区对话时自动回退到全局模式。
- **两阶段「AI 智能分组」（预览确认再落盘）**：
  - **第一阶段（同包优先，零额度消耗）**：自动读取 `.skill-lock.json`、插件 `pluginName`、`skill-sources.json` 与 `SKILL.md` 元数据，先将 2～15 个同包技能（或与已有组同源的新技能）零额度直接聚拢；
  - **第二阶段（Hydrogen 模型语义归类）**：仅把单技能包、无来源散装技能或超过 15 个的超大型合集包交给本机 `ConversationService`（默认 Hydrogen）按用途归类，完成后自动清理临时对话，在前端展示可改名/可勾选的预览面板，点击 **「确认应用」** 才写入配置。
- **黑白双主题自适应**：自动探测宿主计算后背景亮度并实时跟随深色/浅色主题切换。
- **自身防误关保护**：`skill-groups` 自身在自动分组中默认保留在 `Default`，避免误关后找不到 `/skill-groups` 入口。

---

## 屏蔽生效原理（数据位置与安全性）

本插件只在指定占位目录写入带 `disable-model-invocation: true` 与 `user-invocable: false` 的 `_hidden-<skill-name>/SKILL.md` 占位文件来遮蔽未启用组，**不会修改或删除你在 `.agents/skills/` 中的原始技能文件**：

| 作用域 | 启用状态存档 | 屏蔽占位落盘目录 | 全局直装技能保护 |
| --- | --- | --- | --- |
| 工作区模式 | `<projectRoot>/_agents/skill-groups.json`<br>`<projectRoot>/_agents/skill-groups-sessions.json` | `<projectRoot>/_agents/skills/_hidden-*/` | 不触碰 `<projectRoot>/.agents/` 与用户自建同名非水印目录 |
| 全局兜底模式 | `~/.gemini/config/skill-groups/global-state.json` | `~/.gemini/config/skills/_hidden-*/` | 若技能实体本就放在 `~/.gemini/config/skills/<name>/`，隐藏前自动无损暂存至 `~/.gemini/config/skill-groups/stash/<name>/`，重新启用时原样移回 |

> 个人分组配置文件与运行状态全部保存在 `~/.gemini/config/skill-groups/`，插件代码目录本身不包含任何用户数据、Key 或私钥。

---

## 常用命令行（可选）

```bash
CLI="$HOME/.gemini/config/plugins/skill-groups/sidecars/panel/cli.mjs"

node "$CLI" status                 # 查看当前激活状态与估算节省 Token
node "$CLI" enable Godot           # 在当前作用域启用指定分组
node "$CLI" disable Godot          # 隐藏指定分组
node "$CLI" sync                   # 手动对齐屏蔽占位
node "$CLI" smart-group --preview  # 预览两阶段智能分组方案（不改磁盘）
node "$CLI" smart-group            # 执行并应用智能分组
node "$CLI" import-dsh             # （可选）从 $DSH_HOME 或 ~/.dsh 导入分组配置
```

---

## 更新与卸载

- **更新**：若通过 `git clone` 安装，在插件目录执行 `git pull` 后运行 `node sidecars/panel/selftest.mjs` 并重启一次 Antigravity 即可。
- **完全卸载**：
  1. 先把所有已分组打开并执行一次同步清理（或删除 `~/.gemini/config/skills/_hidden-*` 与工作区 `_agents/skills/_hidden-*` 占位目录，若 `~/.gemini/config/skill-groups/stash/` 下有暂存的技能请移回 `~/.gemini/config/skills/`）；
  2. 在 Antigravity 插件设置中停用或删除 `~/.gemini/config/plugins/skill-groups` 目录。

---

## License

[MIT](LICENSE) © 2026 [LanFeng97](https://github.com/LanFeng97)
