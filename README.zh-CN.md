# dsh-gpt-standard

一个 DeepSeek Harness 的 agent preset，用于让 **OpenAI / GPT 代理会话**适配 dsh 的
沙箱升级协议——让命令能继续执行，而不是卡死在反复出现的
`sandbox escalation ... is not strictly wider ...` 报错上。

这是社区项目，**并非** DeepSeek 官方 preset，也不代表 DeepSeek 的认可或背书。

## 解决的问题

把 GPT 系列模型代理进 DeepSeek Harness并授予会话满权限
（`/permission danger-full-access`）后，GPT 会持续给 `pwsh` / `bash` / `write` / `edit`
调用带上 `sandbox_permissions` / `justification` 参数——即使系统提示已说明不要设置。

dsh 的沙箱升级协议要求请求模式**严格更宽**于调用当前的生效模式
（`read-only` → `workspace-write` → `danger-full-access`）。在 `danger-full-access`
下已经没有任何更宽模式，因此**任何**携带 `sandbox_permissions` 的调用都会立即失败：

```
Error: sandbox escalation to "<mode>" is not strictly wider than this call's current "<mode>" mode
```

模型无法解读这条报错，于是它通过"切换权限档位重试同一条命令"来"修复"——形成
`danger-full-access` ↔ `workspace-write` 之间的无限重试循环（真实会话里连续报了
7 次相同错误后才被中止）。

由于工具 schema 是 registry-global 的，这些字段无法按会话对模型隐藏，最稳妥的
修复点在执行时。

## 本 preset 做了什么

`gpt-escalation-guard.mjs` 注册了一个 `tools/execute` waterfall 监听器（与官方
timeout policy 用的是同一个扩展点）。`auto` 模式下它复刻 dsh 的严格更宽升级表：
无法扩大会话当前权限的请求（同档、降档、未知目标、字段不配对、审批通道缺失）会
被剥离 `sandbox_permissions`/`justification`，让命令在会话当前权限下执行而不是报错；
而**真正更宽、且审批通道可用的升级会被放行**，走 dsh 正常的单次审批流——所以 GPT
写工作区外文件时仍可发起"单次操作权限"审批，用户批准后执行一次。

它还注册了 `gpt:harness-protocol` 系统提示段，教 GPT 场景化行为：常规调用绝不填
这两个字段；遇到真实的 `[sandbox: file access denied ...]` 且任务确实需要越界时，
**只此一次**重发并带 `sandbox_permissions: "danger-full-access"` + 一句
`justification` 来发起单次用户审批；看到 `not strictly wider` 就丢掉字段重发一次；
同一条命令连续失败两次即停止换做法。

其余部分就是官方 `standard` preset，一字未改，所以完整编码 Agent 工具集都保留。

**配置**

| 选项 | 默认值 | 含义 |
|---|---|---|
| `strip` | `'auto'` | `true` 总是剥离；`false` 从不；`'auto'` 剥离一切非严格更宽的升级请求（同档、降档、未知目标、字段不配对、审批通道缺失），合法升级放行 |
| `sectionName` | `'gpt:harness-protocol'` | 系统提示段名 |
| `sectionOrder` | `5` | 紧跟 persona 之后渲染 |

## 安装

克隆本仓库后，把整个 `gpt-standard/` 目录复制到 dsh 的用户 preset 根目录下，id 为
`gpt-standard`。

PowerShell：

```powershell
$target = Join-Path $env:USERPROFILE '.dsh\.agent-presets\gpt-standard'
if (Test-Path -LiteralPath $target) { throw "Preset already exists: $target" }
Copy-Item -Recurse -LiteralPath '.\gpt-standard' -Destination $target
```

Linux/macOS：

```sh
dsh_home="${DSH_HOME:-$HOME/.dsh}"
mkdir -p "$dsh_home/.agent-presets"
test ! -e "$dsh_home/.agent-presets/gpt-standard"
cp -R gpt-standard "$dsh_home/.agent-presets/gpt-standard"
```

完全重启 DeepSeek Harness，新建空白会话，在模式选择器里选 **GPT 适配模式**。随后
既可以授予满权限（`/permission danger-full-access`），也可以保持 `workspace-write`——
守护插件两种情况都兜底。

> [!note] 多 home 部署
> 如果你的部署在第二个 `DSH_HOME`（例如 `D:\MirageData\.dsh` 的 web profile）下运行
> profile，请把 preset 也复制过去。部分部署会自动同步这两个根。

## 验证

```sh
npm test
```

测试用 mock host 上下文驱动 `gpt-escalation-guard`，断言 `tools/execute` 在
`true` / `false` / `auto` 各种配置下都会剥离升级参数（且系统提示段已注册）。

## 许可证与归属

MIT。本 preset 内嵌了来自
[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 的
DeepSeek Harness `standard` agent preset 的改编副本（MIT 许可，Copyright (c) 2026
DeepSeek）。见 [NOTICE](./NOTICE) 与 [LICENSE](./LICENSE)。DeepSeek 与 DeepSeek
Harness 均为其权利人所有。
