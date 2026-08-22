# OpenViking Memory Plugin for Claude Code

为 Claude Code 提供长期语义记忆功能，基于 [OpenViking](https://github.com/volcengine/OpenViking) 构建。

提供一键安装的插件市场仓库：[openviking-plugins](https://github.com/Castor6/openviking-plugins)

> 移植自 [OpenClaw context-engine plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)，并适配 Claude Code 的插件架构（MCP + hooks）。

## 架构

```
┌──────────────────────────────────────────────────────────────────┐
│                         Claude Code                              │
└────────┬──────────────────────────────────────┬──────────────────┘
         │                                      │
    UserPromptSubmit                           Stop
    (命令 hook)                            (命令 hook)
         │                                      │
  ┌──────▼──────────┐                  ┌────────▼─────────┐
  │  auto-recall.mjs│                  │ auto-capture.mjs │
  │                 │                  │                  │
  │ stdin:          │                  │ stdin:           │
  │  user_prompt    │                  │  transcript_path │
  │                 │                  │                  │
  │ 1. 解析查询     │                  │ 1. 读取对话记录  │
  │ 2. 搜索 OV      │                  │ 2. 提取对话轮次  │
  │ 3. 排序筛选     │                  │ 3. 捕获检查      │
  │ 4. 读取内容     │                  │ 4. 会话/提取     │
  │                 │                  │                  │
  │ stdout:         │                  │ stdout:          │
  │  systemMessage  │                  │  decision:approve│
  │  (记忆内容)     │                  │  (自动捕获)      │
  └──────┬──────────┘                  └────────┬─────────┘
         │                                      │
         │         ┌──────────────┐             │
         └────────►│   OpenViking │◄────────────┘
                   │   Server     │
    MCP tools ────►│   (Python)   │
                   └──────────────┘

  ┌──────────────────────────────────────┐
  │  MCP Server (memory-server.ts)       │
  │  显式使用的工具:                      │
  │  • memory_recall (手动搜索)          │
  │  • memory_store  (手动存储)          │
  │  • memory_forget (删除记忆)          │
  │  • memory_health (健康检查)          │
  └──────────────────────────────────────┘
```

在 `SessionStart` 时，当 Claude 暴露 `CLAUDE_PLUGIN_DATA` 变量时，插件会将其 Node 运行时引导至 `${CLAUDE_PLUGIN_DATA}/runtime`。否则，它会回退到 `~/.openviking/claude-code-memory-plugin/runtime`。这使得 MCP 适配器可以在 marketplace 安装后自愈，而无需将 `node_modules` 检入插件源码树。

## 工作原理

### 运行时引导（透明，会话启动时）

1. Claude 启动会话 → `SessionStart` hook 触发
2. `bootstrap-runtime.mjs` 计算 `package.json`、`package-lock.json` 和 `servers/memory-server.js` 的哈希值
3. 如果运行时目录缺失或过期，将运行时文件复制到该目录
4. 在该运行时目录中运行 `npm ci --omit=dev`
5. 写入 `install-state.json`，以便后续会话跳过重新安装
6. MCP 启动器也可以在需要时自行引导，如果它在 `SessionStart` 之前启动
7. 若当前目录没有 `.ovproject` 且 `ov.conf` 未设置 `agentId`，会追加一行上下文提示可以使用 `/ov-init`

### 命名空间解析（每次请求，所有入口）

请求使用哪个记忆命名空间由 `scripts/project-marker.mjs`（MCP 服务器内有镜像实现）决定，并通过 `X-OpenViking-Agent` 头发送：`ov.conf` 覆盖项 → 最近的 `.ovproject` → 默认共享的 `claude-code`。召回与捕获刻意共用同一个解析器——一旦不一致，记忆就会被写入召回永远不会搜索的命名空间。详见[项目级记忆隔离](#项目级记忆隔离)。

### 自动召回（透明，每轮对话）

1. 用户提交消息 → `UserPromptSubmit` hook 触发
2. `auto-recall.mjs` 从 stdin 读取 `user_prompt` 与 `cwd`，并依据 `cwd` 解析命名空间
3. 调用 OpenViking `/api/v1/search/find` 搜索 `viking://user/memories` 和 `viking://agent/memories`
4. 使用查询感知评分对结果排序（叶子节点增强、偏好增强、时间增强、词法重叠）
5. 读取排名靠前的叶子记忆的完整内容
6. 通过 `systemMessage` 返回 → Claude 透明地看到 `<relevant-memories>` 上下文

### 自动捕获（透明，停止时）

1. Claude 完成回复 → `Stop` hook 触发
2. `auto-capture.mjs` 从 stdin 读取 `transcript_path` 与 `cwd`，并依据 `cwd` 解析命名空间——与自动召回使用同一个解析器
3. 解析对话记录并提取最近的对话轮次，默认只保留用户轮次
4. 对选定的用户轮次运行捕获决策逻辑（语义模式或关键词触发）
5. 创建 OpenViking 临时会话 → 添加消息 → 提取记忆
6. 记忆自动存储，无需 Claude 工具调用

### MCP 工具（显式，按需）

MCP 服务器提供工具，用于 Claude 或用户需要显式记忆操作时：
- **memory_recall** — 手动语义搜索
- **memory_store** — 手动记忆存储
- **memory_forget** — 按 URI 或查询删除记忆
- **memory_health** — 检查服务器状态

## 与 OpenClaw 插件的区别

| 方面 | OpenClaw 插件 | Claude Code 插件 |
|------|--------------|------------------|
| 自动召回 | `before_prompt_build` hook + `prependContext` | `UserPromptSubmit` 命令 hook + `systemMessage` |
| 自动捕获 | `afterTurn` context-engine 方法 | `Stop` 命令 hook + 对话记录解析 |
| 显式工具 | `api.registerTool()` | MCP 服务器（stdio 传输）|
| 透明性 | 两者完全透明 | 两者完全透明 — 无额外 Claude 工具调用 |
| 进程管理 | 插件管理本地子进程 | 用户单独启动 OpenViking |
| 配置 | 带UI提示的插件配置模式 | 单一 JSON 配置文件 |
| JS 运行时依赖 | 打包在插件进程中 | 首次 `SessionStart` 时安装到 `${CLAUDE_PLUGIN_DATA}` 或 `~/.openviking/claude-code-memory-plugin` |

## 快速开始

### 一条命令版

```bash
curl -fsSL https://openviking.ai/install.sh | sh -s -- --profile claude-code
```

这条命令会：安装 OpenViking；如果没有 Ollama 就装上；根据本机内存自动挑选 embedding 与语言模型并拉取；写入 `ov.conf`；把 OpenViking 注册为开机自启的后台服务。全程不需要你回答任何问题，结束时会打印安装本插件所需的两条 Claude Code 命令。

然后在 Claude Code 中：

```
/plugin marketplace add Castor6/openviking-plugins
/plugin install claude-code-memory-plugin@openviking-plugin
/ov-init                # 在每个需要独立记忆的项目中执行一次
```

已经装好 OpenViking 了？直接执行 `openviking-server init --profile claude-code --yes`。
想自己挑模型？继续看下面的手动步骤。

### 1. 安装 OpenViking

```bash
pip install openviking
```

Mac 用户
```bash
brew install pipx
pipx ensurepath
pipx install openviking
```

### 2. 创建配置

如果还没有 `~/.openviking/ov.conf`（可通过环境变量 `OPENVIKING_CONFIG_FILE` 覆盖默认路径），请创建：

```bash
mkdir -p ~/.openviking
# 编辑 ov.conf：设置你的 embedding API key、model 等
vim ~/.openviking/ov.conf
```

#### `~/.openviking/ov.conf`（本地模式）

```json
{
  "server": { "host": "127.0.0.1", "port": 1933 },
  "storage": {
    "workspace": "/home/yourname/.openviking/data",
    "vectordb": { "backend": "local" },
    "agfs": { "backend": "local" }
  },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "<your-ark-api-key>",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_key": "<your-ark-api-key>",
    "model": "doubao-seed-2-0-pro-260215",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3"
  }
}
```

> `root_api_key`：设置后，所有 HTTP 请求必须携带 `X-API-Key` 头。本地模式默认为 `null`（禁用认证）。  
> windows 系统的 workspace 路径分隔请用 / ，不要用 \ ，如 `D:/.openviking/data`

可选添加 `claude_code` 部分用于插件特定覆盖：

```json
{
  "claude_code": {
    "agentId": "claude-code",
    "recallLimit": 6,
    "captureMode": "semantic",
    "captureTimeoutMs": 30000,
    "captureAssistantTurns": false,
    "logRankingDetails": false
  }
}
```

### 3. 让 OpenViking 在后台常驻

```bash
openviking-server service install
```

把 OpenViking 注册为开机自启、崩溃自动重启的服务——macOS 上是 launchd user agent，Linux 上是 systemd user unit，都**不需要 root**。Windows 上会打印对应的计划任务命令，但不会自动注册。

```bash
openviking-server service status     # 是否已注册？是否在运行？是否可访问？
openviking-server service restart    # 修改 ov.conf 后执行
```

跳过这一步也可以：插件会在会话开始、发现服务器没运行时自行启动它（见[服务器自动启动](#服务器自动启动)）。但那样重启机器后的第一个会话需要等待服务器启动。

### 4. 安装插件

```bash
/plugin marketplace add Castor6/openviking-plugins
/plugin install claude-code-memory-plugin@openviking-plugin
```

### 5. 启动新的 Claude 会话

```bash
claude
```

首次会话会自动准备 MCP 适配器的 Node 运行时。默认使用 `${CLAUDE_PLUGIN_DATA}/runtime`，如果 Claude 未注入 `CLAUDE_PLUGIN_DATA` 则回退到 `~/.openviking/claude-code-memory-plugin/runtime`。marketplace 安装后无需手动 `npm install`。

### 6. 为项目启用独立记忆（可选，推荐）

```
/ov-init
```

不执行这一步时，本机上所有项目共享同一个记忆命名空间——在一个项目里捕获的记忆可能会在另一个项目里被召回。`/ov-init` 会先与你确认项目根目录，然后为该项目分配独立的命名空间。

```
/ov-status     # 当前目录使用哪个命名空间，以及为什么
```

详见下方[项目级记忆隔离](#项目级记忆隔离)。

## 服务器自动启动

插件需要一个正在运行的 OpenViking 服务器。推荐的方式是用
`openviking-server service install` 注册一个全机唯一的后台守护进程——开机自启、崩溃自动重启，供所有项目和所有 Agent 共用。

`SessionStart` 时插件会对该服务器做一次健康检查。正常情况下（服务已在运行）这只是一次 HTTP 请求，插件不会输出任何内容。如果服务器**没有运行**——没装过服务、崩溃次数超过重启上限，或者你在 Windows 上——插件会为本次会话把它启动起来并告知你，同时提示用 `service install` 一劳永逸地解决。

两个机制保证这一过程是安全的：

- **锁文件**（`~/.openviking/server-start.lock`）：同时打开十个会话只会启动一个服务器，而不是十个。抢锁失败的会话会等待赢家启动完成，而不是继续竞争。进程被强杀留下的锁在 2 分钟后失效。
- **detached 启动**：服务器不会随启动它的 hook 一起退出。

自动启动的服务器输出写入 `~/.openviking/logs/server.autostart.log`。

启动失败**永远不会**阻塞会话：插件会说明本次会话记忆功能不可用，然后让会话正常继续。

| ov.conf 配置项 | 默认值 | 说明 |
|---|---|---|
| `claude_code.autoStartServer` | `true` | 设为 `false` 则不再从 hook 启动服务器（自行管理服务器时使用） |
| `claude_code.serverCommand` | `openviking-server` | 自动启动使用的可执行文件名（不在 PATH 中或名称不同时配置） |

## 项目级记忆隔离

插件默认使用全机唯一的记忆命名空间（`claude-code`）。在项目中执行 `/ov-init` 后，该项目切换到独立命名空间，项目之间互相看不到对方的记忆。用户级记忆（你的偏好、个人信息）仍然跟随你，在所有项目中可用。

### 命名空间的解析顺序

所有入口（自动召回、自动捕获、MCP 工具）都使用同一套解析逻辑：

| # | 来源 | 结果 |
|---|------|------|
| 1 | `ov.conf` 中的 `claude_code.agentId` | 该固定标识，全机生效。项目级隔离被关闭——这是「逃生舱」配置 |
| 2 | 从当前目录逐级向上查找到的最近 `.ovproject` | `cc-<slug>-<projectId>` |
| 3 | 未找到 | `claude-code`——即原有的共享命名空间 |

**没有标记文件时行为与升级前完全一致**，现有用户在执行 `/ov-init` 之前不受任何影响。

### `.ovproject` 标记文件

`/ov-init` 只会在项目根目录写入一个很小的文件：

```json
{ "projectId": "a1b2c3d4e5", "name": "my-app", "createdAt": "2026-01-01T00:00:00.000Z" }
```

它只是一张不透明的「身份卡」——不含任何记忆、偏好、向量或配置。所有数据仍然保存在 `~/.openviking`。

- **不会被提交。** 初始化脚本会把它写入 `.git/info/exclude`（该文件本身也不会被提交），因此不会改动团队的 `.gitignore`。重新 clone、换机器或新建 git worktree 时再执行一次 `/ov-init` 即可——记忆是按机器保存的，不会随仓库流转。
- **Monorepo：** 允许嵌套标记，最近的优先。在你希望作为记忆边界的包目录中执行 `/ov-init`。
- **注册表：** 已注册的项目会记录在 `~/.openviking/projects.json` 中，仅作为索引方便查看。

### 不会重新做向量化

`/ov-init` 是 O(1) 操作：写一个文件、加一行 exclude、追加一条注册记录。它**永远不会**扫描、重建索引或重新计算 embedding。

唯一可见的影响是新命名空间从**空**开始：此前在该目录捕获的记忆保存在共享命名空间下，它们依然存在，只是不再出现在这个项目里。没有任何数据被删除。

### 命令

| 命令 | 作用 |
|------|------|
| `/ov-init` | 确认项目根目录后，为项目分配独立的记忆命名空间 |
| `/ov-status` | 显示当前目录解析到的命名空间、原因，以及服务器是否可达 |

两者也可以直接调用，便于脚本化或排查问题：

```bash
node scripts/project-init.mjs --path . --name "My App"   # --force, --json
node scripts/project-status.mjs --path . --json
```

### 生效时机

自动召回与自动捕获在每次调用时解析命名空间，因此下一条消息就会使用新的标记。MCP 工具按 5 秒 TTL 重新检查——执行 `/ov-init` 后**无需重启 Claude Code**。

> **会话边界：** 一个 Claude Code 会话属于一个项目。hook 依据每轮上报的目录解析命名空间，因此会话中途跨项目 `cd` 会改变后续轮次使用的命名空间。

## 配置

使用与 OpenViking 服务器和 OpenClaw 插件相同的 `~/.openviking/ov.conf`。

通过环境变量覆盖路径：
```bash
export OPENVIKING_CONFIG_FILE="~/custom/path/ov.conf"
```

**连接信息**从 ov.conf 的 `server` 部分读取：

| ov.conf 字段 | 用作 | 描述 |
|-------------|------|------|
| `server.host` + `server.port` | `baseUrl` | 派生 `http://{host}:{port}` |
| `server.root_api_key` | `apiKey` | 认证用的 API key |

**插件覆盖**放在可选的 `claude_code` 部分：

| 字段 | 默认值 | 描述 |
|------|-------|------|
| `agentId` | *(未设置)* | 全机记忆命名空间覆盖项。设置后优先于所有 `.ovproject` 标记，并关闭项目级隔离；未设置时由最近的标记决定，找不到则回退到 `claude-code`——参见[项目级记忆隔离](#项目级记忆隔离) |
| `timeoutMs` | `15000` | 召回/通用请求的 HTTP 请求超时（毫秒）|
| `autoRecall` | `true` | 每次用户提示时启用自动召回 |
| `recallLimit` | `6` | 每轮注入的最大记忆数 |
| `scoreThreshold` | `0.01` | 最小相关度分数（0-1）|
| `minQueryLength` | `3` | 跳过非常短查询的召回 |
| `logRankingDetails` | `false` | 为召回输出每个候选的 `ranking_detail` 日志；否则只输出简洁的排序摘要 |
| `autoCapture` | `true` | 停止时启用自动捕获 |
| `captureMode` | `semantic` | `semantic`（始终捕获）或 `keyword`（触发式）|
| `captureMaxLength` | `24000` | 捕获的最大文本长度 |
| `captureTimeoutMs` | `30000` | 自动捕获请求的 HTTP 请求超时（毫秒）|
| `captureAssistantTurns` | `false` | 在自动捕获输入中包含助手轮次；默认只捕获用户 |

## Hook 超时

内置 hooks 有意设计为非对称：

| Hook | 默认超时 | 说明 |
|------|---------|------|
| `SessionStart` | `120s` | 首次会话可能需要时间将运行时依赖安装到 `${CLAUDE_PLUGIN_DATA}` |
| `UserPromptSubmit` | `8s` | 自动召回应保持快速，以免阻塞提示提交 |
| `Stop` | `45s` | 给自动捕获足够时间完成并持久化增量状态 |

保持 `claude_code.captureTimeoutMs` 低于 `Stop` hook 超时，以便脚本可以优雅失败并仍能更新其增量状态。

## 调试日志

当启用 `claude_code.debug` 或 `OPENVIKING_DEBUG=1` 时，hook 日志写入 `~/.openviking/logs/cc-hooks.log`。

- `auto-recall` 现在默认记录关键阶段和简洁的 `ranking_summary`。
- 仅在需要每个候选评分日志时设置 `claude_code.logRankingDetails=true`。
- 对于深度诊断，推荐使用独立脚本 `scripts/debug-recall.mjs` 和 `scripts/debug-capture.mjs`，而不是一直开启详细的 hook 日志。

## 运行时依赖引导

插件将其运行时 npm 依赖保存在专用运行时目录中：

- 优先使用 `${CLAUDE_PLUGIN_DATA}/runtime`，回退到 `~/.openviking/claude-code-memory-plugin/runtime`
- `SessionStart` 使用 `npm ci --omit=dev` 安装或刷新依赖
- `install-state.json` 记录活动清单和服务器哈希
- MCP 启动也可以自行执行相同引导，因此首次运行安装不依赖 hook 顺序
- 如果安装失败，Claude Code 仍可使用；只有显式 MCP 工具在下次成功引导前不可用

## 插件结构

```
claude-code-memory-plugin/
├── .claude-plugin/
│   └── plugin.json              # 插件清单
├── commands/
│   ├── ov-init.md               # /ov-init —— 注册当前项目
│   └── ov-status.md             # /ov-status —— 查看当前命名空间
├── hooks/
│   └── hooks.json               # SessionStart + UserPromptSubmit + Stop hooks
├── scripts/
│   ├── config.mjs               # 共享配置加载器
│   ├── project-marker.mjs       # 共享命名空间解析器（.ovproject）
│   ├── project-init.mjs         # /ov-init 的实现
│   ├── project-status.mjs       # /ov-status 的实现
│   ├── runtime-common.mjs       # 共享运行时路径 + 安装状态助手
│   ├── bootstrap-runtime.mjs    # SessionStart 运行时依赖安装器
│   ├── start-memory-server.mjs  # 从 plugin data runtime 启动 MCP 服务器
│   ├── auto-recall.mjs          # 自动召回 hook 脚本
│   └── auto-capture.mjs         # 自动捕获 hook 脚本
├── servers/
│   └── memory-server.js         # 编译后的 MCP 服务器
├── src/
│   └── memory-server.ts         # MCP 服务器源码
├── __tests__/                   # node:test 测试套件（npm test）
├── .mcp.json                    # MCP 服务器定义
├── package.json
├── tsconfig.json
└── README.md
```

## 开发

```bash
npm install    # 运行时依赖 + TypeScript
npm run build  # src/memory-server.ts → servers/memory-server.js
npm test       # node:test 测试套件
```

测试套件不依赖任何 npm 包，也不需要运行 OpenViking 服务器：它会打桩 HTTP API，并断言各入口实际发出的 `X-OpenViking-Agent` 头——这正是决定记忆命名空间的东西。因此 `npm test` 在全新 clone、尚未 `npm install` 时即可运行。

`servers/memory-server.js` 是**需要提交**的构建产物，因为 marketplace 安装会直接运行它。修改 `src/memory-server.ts` 时请在同一次提交里执行 `npm run build`。

命名空间解析器刻意存在两份——`scripts/project-marker.mjs` 供 hook 使用，`src/memory-server.ts` 内镜像了同样的逻辑（编译后的 MCP 服务器需要独立运行）。两者都很小，请同步修改。

## 与 Claude Code 内置记忆的关系

Claude Code 有使用 `MEMORY.md` 文件的内置自动记忆系统。本插件与该系统**互补**：

| 特性 | 内置记忆 | OpenViking 插件 |
|------|---------|----------------|
| 存储 | 扁平 markdown 文件 | 向量数据库 + 结构化提取 |
| 搜索 | 完全加载到上下文 | 语义相似度搜索 |
| 范围 | 每项目 | 跨项目、跨会话 |
| 容量 | ~200 行（上下文限制）| 无限（服务器端存储）|
| 提取 | 手动规则 | AI 驱动的实体提取 |

## 故障排除

| 症状 | 原因 | 解决方案 |
|------|------|---------|
| 未召回记忆 | 服务器未运行 | 先 `openviking-server service status`，再 `openviking-server service install` |
| 记忆能用，但重启机器后失效 | 从未注册后台服务 | `openviking-server service install` |
| 每次会话都提示服务器是被临时启动的 | 插件每次都在走自动启动兜底 | 注册后台服务，让它一直在运行 |
| 会话启动时卡住约 45 秒 | 自动启动在等一个始终起不来的服务器 | 查看 `~/.openviking/logs/server.autostart.log`，并执行 `openviking-server doctor` |
| 自动捕获提取 0 条 | API key / model 错误 | 检查 `ov.conf` embedding 配置 |
| MCP 工具不可用 | 首次运行时安装失败 | 启动新 Claude 会话重试引导，检查 SessionStart stderr 查看 npm 失败原因 |
| 旧上下文被重复自动捕获 | `Stop` hook 在增量状态保存前超时 | 保持 `captureAssistantTurns=false`，提高 `Stop` hook 超时，并保持 `captureTimeoutMs` 低于该 hook 超时 |
| Hook 超时 | 服务器慢/不可达 | 增加 `hooks/hooks.json` 中的 `Stop` hook 超时，并调整 `ov.conf` 中的 `claude_code.captureTimeoutMs` |
| 日志太详细 | 启用了详细召回排序日志 | 正常使用时保持 `logRankingDetails=false`，使用调试脚本进行一次性检查 |
| 其他项目的记忆不断出现 | 两个项目共用默认命名空间 | 在每个项目中执行 `/ov-init`，用 `/ov-status` 确认 |
| 刚执行完 `/ov-init` 就召回不到记忆 | 符合预期——新命名空间从空开始 | 没有任何数据被删除；此前的记忆仍在共享命名空间下 |
| `/ov-init` 似乎没有生效 | `ov.conf` 中设置了 `claude_code.agentId`，它优先于所有标记 | 执行 `/ov-status`，它会提示标记被覆盖；从 `ov.conf` 中删除 `agentId` |
| 记忆被捕获但从未被召回 | 捕获与召回解析到了不同的命名空间 | 在同一目录执行 `/ov-status`，若与 `/ov-init` 的输出不一致请提 issue——该不变量由 `npm test` 覆盖 |

## 许可证

Apache-2.0 — 与 [OpenViking](https://github.com/volcengine/OpenViking) 相同。
