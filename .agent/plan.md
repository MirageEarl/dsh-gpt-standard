# Plan: 修复 GPT 模式沙箱升级的 3 个问题（死循环 + 单次审批被堵）

**设计状态**: 设计完成
**回检状态**: 回检通过

## Goal

修复 `gpt-standard` 的三个关联问题：

1. 满权限（`danger-full-access`）下 GPT 携带任何 `sandbox_permissions` 的调用报 `not strictly wider` 死循环（7 次）。
2. `workspace-write` 下 GPT 发送同档 `workspace-write` 目标同样报错死循环（5 次）。
3. 前两轮修复把提示写成"绝对禁止升级参数"，导致 GPT 遇到越界写不再发起单次升级审批，而是退化为对话里要求用户提全局权限；dsh 本应支持"单次操作审批、批准后执行一次"。

验收标准：`strip: 'auto'` 完整复现 dsh 严格更宽表（同档/降档/未知/字段不配对/无法解析 → 剥离；合法更宽 + 审批可用 → 放行即单次审批路径）；协议提示段教 GPT"何时该发起单次升级、何时不该"，不再绝对禁止；回归测试通过；发布目录、用户 preset 与 web profile 镜像三处一致；不执行 git commit。

## Approach

1. guard 的 `shouldStrip`（auto）复现 `WIDER_MODES`：read-only → [workspace-write, danger-full-access]，workspace-write → [danger-full-access]，danger-full-access → []；仅"更宽 + 审批可用"放行。
2. 协议提示段按场景写动作字典：常规调用不填；真实 sandbox denial 且确需越界 → 单次重发带 `danger-full-access` + justification 发起单次审批；同档/降档永远失败；升级被拒或审批已禁用则停止。
3. 测试覆盖三个问题（含提示段不再绝对禁止升级参数的断言）。
4. 同步发布目录、用户 preset、web profile 镜像三处。

## Steps

1. 更新 guard 头注释与提示段（问题3）。
2. 新增问题3回归测试（提示段语义断言），保留问题1/2 用例。
3. 同步三处，运行 `node --test`，挂载校验，哈希复核。
4. 报告未提交状态。

## Files to Modify

- `gpt-standard/gpt-standard/gpt-escalation-guard.mjs`
- `gpt-standard/test/escalation-guard.test.mjs`
- `gpt-standard/README.md`
- `gpt-standard/README.zh-CN.md`
- `C:\Users\Mirage\.dsh\.agent-presets\gpt-standard\*`
- `D:\MirageData\.dsh\.agent-presets\gpt-standard\*`
- `D:\Repository\Obsidian-KnowledgeHub\Agent技能\工具与技能\dsh-GPT代理-sandbox升级陷阱与适配模式.md`
