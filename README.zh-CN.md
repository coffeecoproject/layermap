<p align="center"><img src="https://raw.githubusercontent.com/coffeecoproject/layermap/main/assets/icon.png" alt="LayerMap" width="120"></p>

# LayerMap

[English](https://github.com/coffeecoproject/layermap/blob/main/README.md) · **中文**

[![npm](https://img.shields.io/npm/v/layermap)](https://www.npmjs.com/package/layermap)
[![GitHub stars](https://img.shields.io/github/stars/coffeecoproject/layermap?style=social)](https://github.com/coffeecoproject/layermap/stargazers)
[![npm downloads](https://img.shields.io/npm/dm/layermap)](https://www.npmjs.com/package/layermap)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/coffeecoproject/layermap/blob/main/LICENSE)

**LayerMap 一次调用就告诉编程 agent：谁调用了这个函数、改它会影响什么，一直追到 HTTP 路由。** 每次最多 15 次请求时，Opus 5.5 上的 Claude Code 用 LayerMap 找到 **99.9%** 的受影响接口，不用只有 76.0%；不限次数时，两者找到的差不多，花费**降低 48%**，去掉收益最大的一道题后降低 27%（[基准测试](https://github.com/coffeecoproject/layermap/blob/main/docs/benchmark.zh-CN.md)）。

**由每种语言自己的编译器或类型检查器解析，而不是 tree-sitter 按名字猜：** 经由接口、基类、模板和装饰器的调用，都按编译器的方式关联，支持 TypeScript、JavaScript、Go、Python、Java 和 Swift。

<p align="center"><img src="https://raw.githubusercontent.com/coffeecoproject/layermap/main/assets/demo.svg" alt="Claude Code 询问改动 Storage.MarkFeedAsRead 会影响哪些 HTTP 接口，一次 LayerMap 调用返回全部 4 个调用方和路由" width="100%"></p>
<p align="center"><sub>在 <a href="https://github.com/miniflux/v2">Miniflux</a> 上的一次真实 Claude Code 会话回放：一次地图调用找全接口，agent 再到源码里逐一确认。</sub></p>

给编程 agent 用的分层代码地图。LayerMap 给 Claude Code、Codex、CodeBuddy Code、Pi、DeepSeek Harness、Antigravity 和其他 MCP 客户端提供几个只读工具，一次调用
就能回答 agent 平时要搜几十次才弄清的问题：

- **谁调用了它，改它会影响什么？** 调用方最多追 8 层，一直追到作为起点的 HTTP 路由、处理函数、定时任务和
  命令。
- **它调用了什么？** 被调用方，往下最多 8 层。
- **这里有什么？** 模块、每个文件的声明，以及某个符号的所有用法。
- **我刚改的影响到哪里？** 未提交的改动经过哪些路由、定时任务和命令，以及相关的已有测试。

支持 **TypeScript、JavaScript、Go、Python、Java 和 Swift**，用每种语言自己的编译器分析。所以经由接口、基类、模板
和装饰器的调用，都和编译器解析得一样，包括文本搜索会漏掉的那些。微信小程序里，还会把每个页面和组件的模板
（`.wxml`）连到它绑定的方法和它用到的组件上，把组件发出的事件连到页面接它的处理方法上，调用链能一直追到页面。

## 示例

在 [Miniflux](https://github.com/miniflux/v2) 里，对 `Storage.MarkFeedAsRead` 调用一次，就找出了请求到达它
的全部 4 种途径，每条都带着路由：

```
DECLARATION internal/storage/entry.go: Storage.MarkFeedAsRead m656-680 exported
  ← called by internal/api/feed.go: handler.markFeedAsRead m140-155 @149
  ← called by internal/fever/handler.go: handler.handleWriteFeeds m492-519 @508
  ← called by internal/googlereader/handler.go: handler.markAllAsReadHandler m1261-1338 @1311
  ← called by internal/ui/feed_mark_as_read.go: handler.markFeedAsRead m14-30 @24
[1] internal/api/feed.go: handler.markFeedAsRead m140-155
  ← used as value by internal/api/api.go: Serve f25-84 @61 "PUT /v1/feeds/{feedID}/mark-all-as-read"
[1] internal/googlereader/handler.go: handler.markAllAsReadHandler m1261-1338
  ← used as value by internal/googlereader/handler.go: Serve f44-64 @62 "POST /reader/api/0/mark-all-as-read"
[1] internal/ui/feed_mark_as_read.go: handler.markFeedAsRead m14-30
  ← used as value by internal/ui/ui.go: Serve f18-180 @77 "POST /feed/{feedID}/mark-all-as-read"
… (the Fever API, then on down to main.go: main)
```

`m`、`f` 表示方法和函数，后面的数字是行号；`@` 后面是调用发生的那一行，引号里是注册的路由：HTTP 方法和
完整路径，包括子路由加上的 `/v1` 前缀。Java、Python 和 TypeScript 的路由直接标在处理函数上，例如
`@GetMapping("/{id}") route "GET /api/tasks/{id}"`。

## 实验结果

我们在公开的 Go、Python、Java 项目上，用"改这里会影响哪些 HTTP 接口"这类问题做了测试。标准答案用各语言自己的
工具链交叉核对，评审是盲评：

| | 用 LayerMap | 不用 |
|---|---|---|
| 找到的接口，每次最多 15 次请求（Opus 5.5 上的 Claude Code，6 道题各 3 次） | **99.9%** | 76.0% |
| 这个上限下的花费 / 用时（Opus 5.5） | +12% / +4% | |
| 找到的接口，不限次数（Opus 5.5，6 道题各 2 次） | 100% | 99.7% |
| 花费 / 用时，不限次数（Opus 5.5，地图预先建好） | **−48% / −33%**；去掉收益最大的一道题为 −27% / −21% | |
| 波及任务：没有碰坏别的功能测试的运行（Opus 5.5，4 道题各 3 次） | 12 次中 12 次 | 12 次中 12 次 |
| 找到的接口，每次最多 15 次请求（`gpt-5.5`，6 道题各 3 次） | **97.9%** | 58.8% |
| Claude Code / Codex 主动使用（装了插件，两轮） | **12 次中 12 次 / 12 次中 12 次** | — |
| 找到的接口，不限次数（Claude Code / Codex，0.1.5） | 100% / 100% | 99.0% / 100% |
| Claude Code 花费，不限次数（0.1.5 复测；第一轮 −32%） | **−33%** | |
| Codex 输入 token，不限次数（当前默认设置） | +14% | |
| 用时，不限次数（`claude-opus-5` 上的 Claude Code / Codex，0.1.5） | +25% / +20% | |
| 改完自检列出的失败测试（Go / Python，让函数失败） | **100% / 94–98%** | — |
| 波及任务：没有碰坏别的功能测试的运行（Codex / Claude Code，4 道题，用地图各 6 次、不用各 3 次） | **24 次中 23 次** / 24 次中 11 次 | 12 次中 3 次 / 12 次中 4 次 |
| 日常任务（不需要影响分析）：做对次数 / 用时（Claude Code 和 Codex，8 道题各 2 次） | 32 次中 32 次 / +12–31% | 32 次中 32 次 |

**怎么理解这些结果：**

- 预算紧时，用地图能找到多得多的受影响代码，代价是多花 12–24% 的费用或 token。
- 不限次数时，两个 agent 有没有地图最终都能找全。Claude Code 用地图花费少三分之一到一半。
- Opus 5.5 上的 Claude Code 用地图还快了三分之一，但这个差距有不少来自一道题，地图也是预先建好的；`claude-opus-5` 上则慢四分之一。
- Codex 现在的默认设置本来就查得很省，地图不再帮它省 token；第一轮用最高推理强度时，它省了 55%。
- Codex 有地图时会查得更广，所以用时更长。
- 在最省事的改法会改坏别的功能的需求上，改完自检帮 Codex 守住了需求范围；Claude Code 看到了自己改了别的功能的测试，但常常有意保留范围更大的改法，所以没有明显差别；Opus 5.5 用不用地图都没有碰坏，自检多花 17%。
- 在局部小改动上，地图没有改变结果，但用时和花费多出约五分之一。

样本量小，题目也由 LayerMap 作者编写。实验条件、公开的题目和局限说明见
[报告](https://github.com/coffeecoproject/layermap/blob/main/docs/benchmark.zh-CN.md)。

## 和同类工具的区别

别的工具各自提供了其中一部分。LayerMap 把"编译器级的准确"和"一次追完整条调用链"合在了一张本地地图里：

| | tree-sitter 代码图（codegraph、GitNexus 等） | 语言服务器与 IDE（Claude Code 的 LSP 工具、Serena、JetBrains） | 向量检索（Claude Context、Augment） | **LayerMap** |
|---|---|---|---|---|
| 调用怎么连起来 | 按名字、导入和框架规则匹配，常附置信度 | 编译器自己的解析 | 不连调用，只检索相似代码 | **由每种语言的编译器或类型检查器解析** |
| 调用方追到路由和处理函数 | 部分工具支持，深度不一 | 每次请求只返回一层（JetBrains 默认 5 层） | 无 | **一次调用最多追 8 层** |
| 是否存成地图 | 是，监听文件变化 | 否，由运行中的服务现场回答 | 存的是代码片段索引 | **是，每次调用时更新到最新** |
| 是否在本机运行 | 是，部分工具发送匿名统计 | 是 | 通常要用云端向量服务 | **是，不发送任何数据** |

以下需求更适合用别的工具：

- 需要更多语言：tree-sitter 代码图支持 30 种以上；
- 需要重命名、重构：用语言服务器；
- 需要按含义搜代码：用向量检索；
- 需要跨大量仓库搜索：用 Sourcegraph。

## 安装

**Claude Code**

```
/plugin marketplace add coffeecoproject/layermap
/plugin install layermap@layermap
```

**Codex**

```
codex plugin marketplace add coffeecoproject/layermap
codex plugin add layermap@layermap
```

**CodeBuddy Code**

```
codebuddy plugin marketplace add coffeecoproject/layermap
codebuddy plugin install layermap@layermap
```

**Pi**

```
pi install npm:layermap
```

**DeepSeek Harness**

```
npx layermap setup dsh
```

这条命令会把 LayerMap 加到 dsh 的所有配置里。每个会话分析的是启动 dsh 时所在的项目。`npx layermap remove dsh`
可以撤销。

**Antigravity**

```
npx layermap setup antigravity
```

Antigravity 的桌面 App 只能从它的插件市场装插件，所以这条命令把 LayerMap 的插件写到 `~/.gemini/config/plugins/layermap`，
Antigravity 会自己加载；`npx layermap remove antigravity` 把它删掉。每个地图工具第一次用时 Antigravity 会问一次，
选"总是允许"即可。Antigravity 不在项目目录里启动地图服务，所以插件带的规则会让 agent 传绝对路径。

不管用哪个 agent，装好后在 Git 仓库里新开会话，照常提问即可。LayerMap 会告诉 agent 什么时候该用地图。在装着多个仓库的总文件夹里开会话，或会话中途换到别的仓库，也能用：每次调用地图工具，都按传入的路径找到对应的仓库。一台机器只跑一个 LayerMap：插件、`layermap setup` 和 `layermap` 命令启动的都是缓存里的同一个版本。
第一个会话用 npm 把最新的 `layermap` 装进 LayerMap 的缓存，之后的会话直接启动它，不经过 npm，断网也能用。会话运行时，LayerMap 每小时问一次 npm 有没有新版本，有就装上，确认能启动后整台机器切到它，各会话在两次工具调用之间换过去，所以 LayerMap 更新不用等插件更新，起不来的版本也不会被切过去。Pi 运行它自己装的包，`npx layermap mcp` 运行 npx 取到的那个。

Claude Code 在每个项目里第一次用到某个地图工具时会问一次，选"不再询问"即可；
也可以运行一次 `npx layermap allow claude`，在所有项目里放行这些只读工具。

**改完自检**：agent 改完代码后，`project_check_changes` 会列出这次改动影响到哪里：经过改动函数的路由、
定时任务和命令，地图看不到、需要人工核对的地方，以及相关的已有测试。如果改动的代码被好几块功能（包或模块）
共用，它会逐一列出每块功能和守护它的测试；改动了原有测试时，它也会点名这些测试，避免只想改一处、却悄悄改动了别的功能。环境变量和配置项只靠名字关联，编译器看不到，所以改动从某个文件里去掉一个环境变量名或配置键时，
它会列出还在读或写这个旧名字的文件。同样，改动碰到接口的处理函数或改了接口路径时，它会列出请求这个地址的代码和模板：前端的 fetch、生成的 API 客户端、跳转和链接。改动在两个模块（地图总览里的模块）之间新加了引用时，它会列出来，并指出两个模块是否因此互相依赖；这个方向是否符合项目的分层，由 agent 判断。改动新写的代码和项目里已有的代码几乎一样时，它会把两处都列出来，方便 agent 改用已有的代码，而不是留一份副本。它不会写测试，也不会运行测试。在
Claude Code 和 CodeBuddy Code 里，agent 改了哪个仓库的代码（用编辑工具改，或用命令行改了命令里写明的文件，都算）、之后还没检查那个仓库，插件就会在它结束前提醒一次，改了几个仓库就让它逐个检查（同一工作目录里其他会话的改动不算）；Pi 扩展在 agent 自己改了代码后也会这样提醒。设置 `LAYERMAP_STOP_CHECK=0`
可以关掉。Codex、DeepSeek Harness 和 Antigravity 通过说明文字提示 agent 去做。

**不用插件**：运行 `npx layermap setup claude` 或 `npx layermap setup codex`，它会：

- 注册地图服务；
- 让这些只读工具不再弹确认；
- 在 agent 的说明文件里加一句带标记的话。

setup 只配置当前这台机器；整个团队要用，请每人各装一次插件。`npx layermap remove …` 撤销。其他 MCP
客户端，在仓库里把 `npx -y layermap mcp` 作为 stdio 服务运行即可。

**运行要求**：

- Node.js 22.22 或更高；
- macOS 或 Linux（x64 或 arm64）；Windows（x64 或 arm64）为实验性支持；
- Git 仓库；
- Java 项目另需 JDK 21 或更高；
- Swift 项目另需 Swift 6.1 或更高的工具链（macOS 上为 Xcode 16.3 或更高）。分析 Swift Package Manager 包和
  Xcode 工程：每个 Xcode target 是一个模块，按它的 Debug 配置、按它的平台用该平台的 SDK（模拟器的）编译，前提是
  Xcode 装了这个 SDK。

## 工作方式

在一个仓库里第一次调用时建地图：小项目几秒，大项目几分钟。之后每次调用只重新分析改动的部分，所以地图总是和
当前工作区一致。

地图存在用户缓存目录里（`~/Library/Caches/layermap`、`~/.cache/layermap` 或 `LAYERMAP_CACHE`），不会放进
仓库。LayerMap 完全在本机运行，不向任何地方发送数据（见
[隐私说明](https://github.com/coffeecoproject/layermap/blob/main/PRIVACY.md)、
[安全说明](https://github.com/coffeecoproject/layermap/blob/main/SECURITY.md)）。

各 agent 启动的 LayerMap 版本也装在同一个用户缓存目录里。`LAYERMAP_CACHE` 只改地图放在哪，不改别的：
程序把自己测试用的地图放到单独的目录时，运行的仍是已经装好的版本。要改版本装在哪，用 `LAYERMAP_HOME`。

MCP 服务会把耗时较长的检查正在做哪一步，以进度通知告诉要求进度的客户端；每次工具调用还会在缓存的
`logs/calls.jsonl` 里记一行：工具、参数、仓库、每一步的耗时和回答的第一行，用来回顾工具怎么被使用、时间花在哪里。

| 工具 | 用法 |
|---|---|
| `project_explore_map` | 查看目录、文件，或一个声明的调用方和被调用方（`direction` 为 INCOMING 或 OUTGOING，`depth` 最多 8）。 |
| `project_search_map` | 按名称、路径或文档里的词查找声明。 |
| `project_find_references` | 一个声明的所有用法，基于当前源码编译得出。 |
| `project_check_changes` | 未提交的改动（或自 `base` 以来的改动）影响到哪里：改动和删除的声明、经过它们的路由、定时任务和命令、共用这段代码的功能、改动去掉但别处还在用的环境变量和配置键、请求受影响接口的代码和模板、模块之间新加的依赖和由此形成的循环、和已有代码几乎一样的新代码、需要人工核对的地方，以及相关测试。传入 `tests` 时，还会列出这些测试文件既没调用、也没通过路由请求到的改动代码，以及它们上面的入口。 |

命令行用法：

```
npx layermap explore src/api/users.ts --name createUser --direction INCOMING --depth 8
npx layermap search "invoice total"
npx layermap refs src/billing/tax.ts calculateTax
npx layermap check --base main
npx layermap check test/billing.test.ts   # 另外列出改动里这个测试没跑到的代码
npx layermap check --json                 # 输出 JSON：按远近排的相关测试、每个改动的声明有哪些相关测试跑到、地图跟不到的部分、文件之间增删的 import 和调用
npx layermap imports --json               # 输出整个项目当前的全部 import（测试文件除外）：所在文件和行、导入的文件，以及没对上项目文件的 import 和原因
```

**`layermap` 命令**：Claude Code 插件会把它放进 Claude 执行命令时的 PATH。Codex 的命令、终端和 Git 钩子里没有，在那里运行的程序要调用 `layermap`（比如用 `layermap check --json` 挑测试）就找不到。运行一次 `npx layermap setup command`：它在 `~/.local/bin` 放一个 `layermap` 命令，运行各 agent 的插件在本机运行的那个版本，本机一个都没有时才用 npm 装；`~/.local/bin` 在 PATH 里排在插件目录前面时，Claude 执行的命令也用它。那里已有同名的别的文件时不覆盖。`npx layermap remove command` 删掉它。只支持 macOS 和 Linux。

## 常见问题

**第一次建地图要多久？** 在较新的 Mac 上：

- Miniflux（400 个 Go 文件）：约 3 秒；
- Polar 服务端（1,900 个 Python 文件）：约 1 分钟；
- Conductor（1,500 个 Java 文件和 1,300 个 TypeScript 文件）：不到 2 分钟。

**有什么看不到？** 编译器无法静态解析的调用，比如依赖注入、它不认识的框架路由、反射和计算出的名字。追踪停在
哪里工具会说明。另外，地图上没有某条关系，不代表它不存在。TypeScript 和 JavaScript 的类型来自项目 `node_modules` 里已安装的包（包本身不进地图）；没有安装时（比如新建的
worktree），这些包提供类型的值就无法继续追踪，工具会点名这些包。

**支持 Windows 吗？** 实验性支持。LayerMap 的测试在 Windows 上都能通过，但还没在真实的 Windows 电脑上配合
Claude Code 或 Codex 试过，请先在自己的项目上测试，遇到问题请[反馈](https://github.com/coffeecoproject/layermap/issues)。
Claude Code 插件的钩子需要 Git for Windows（在 Git Bash 里运行）；没装的话地图工具照常可用，只是开局提示和收尾检查不会运行。

**Claude Code 的无人值守模式（`claude -p`）能用吗？** 截至 Claude Code 2.1，这个模式不会启动已安装插件自带的服务，
所以没有地图工具，但插件的提醒仍会生效。可以自己指定这个服务：

```bash
claude -p "..." --mcp-config '{"mcpServers":{"layermap":{"command":"npx","args":["-y","layermap","mcp"]}}}'
```

**怎么卸载？**

- Claude Code：`/plugin uninstall layermap@layermap`
- Codex：`codex plugin remove layermap@layermap`
- CodeBuddy Code：`codebuddy plugin uninstall layermap@layermap`
- Pi：`pi remove npm:layermap`
- 放过 `layermap` 命令的：`npx layermap remove command`

卸载后再删掉缓存目录即可。

## 开发

需要 pnpm、Go 1.24 和 JDK 21 或更高；缺哪个工具链，对应的语言就不做分析。

先运行 `pnpm install`。第一次安装时 pnpm 会询问允许哪些依赖运行构建脚本；只允许 esbuild，SQLite 包自带预编译
文件：

```
pnpm approve-builds esbuild '!@photostructure/sqlite'
```

之后按需运行：

- `pnpm test`：运行测试；
- `pnpm typecheck`：类型检查；
- `pnpm lint`：代码规范检查；
- `pnpm package`：打出 npm 包。

## 许可证

Apache-2.0。见 [LICENSE](https://github.com/coffeecoproject/layermap/blob/main/LICENSE) 和
[NOTICE](https://github.com/coffeecoproject/layermap/blob/main/NOTICE)。
