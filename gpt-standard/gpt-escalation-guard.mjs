/**
 * GPT 适配守护：在工具执行前剥离无效的 `sandbox_permissions` / `justification`。
 *
 * 背景：
 * dsh 的沙箱升级协议要求请求模式"严格更宽"于调用当前的生效模式
 * （WIDER_MODES: read-only -> workspace-write -> danger-full-access）。
 * 不满足该关系的请求（同档、降档、未知目标）会被立即拒绝：
 *   `sandbox escalation to "<mode>" is not strictly wider than this call's current "<mode>" mode`
 * 或（字段不配对时）：
 *   `invalid escalation: sandbox_permissions requires a justification`
 *
 * GPT 系列模型（经 openai 代理接入）即使系统提示已说明不要设置该参数，仍会带上它，
 * 并在报错后反复切换权限档位重试，形成死循环。三个真实会话的教训：
 *   - 满权限下携带任何 sandbox_permissions 的调用必然失败（7 次连续相同报错）；
 *   - workspace-write 下发送同档 workspace-write 目标也必然失败（5 次连续相同报错）；
 *   - 提示段若绝对禁止升级参数，会把 dsh 正常的单次升级审批也堵死——GPT 遇到越界
 *     写作就会退化为"对话里要求用户提全局权限"，而不是发起可撤销的单次审批。
 *
 * 本插件挂接 `tools/execute` waterfall（工具体执行前一刻，可改写 exec），
 * 复现 dsh-sandbox 的严格更宽判定：
 *   - 请求目标严格更宽于当前模式，且审批通道可用 → 放行（交给 dsh 正常的升级/审批流，
 *     这正是"向用户申请单次操作权限、审批后执行"的路径）
 *   - 其余情况（同档、降档、未知目标、字段不配对、审批缺失、无法解析当前模式）→ 剥离
 * 剥离后命令在会话当前权限下直接执行；同时向系统提示注册一段 GPT 协议规则，
 * 明确"何时该发起单次升级、何时不该"，让 GPT 仅在真实越界时发起可撤销的升级审批。
 *
 * config:
 *   strip: true | false | 'auto'（默认 'auto'）
 *     - true  任何模式下都剥离（本 preset 的既定契约：escalation 参数一律无效）
 *     - false 不剥离（等价于标准模式行为）
 *     - auto  仅当请求构成合法升级时放行；否则剥离
 *   sectionName: string（默认 'gpt:harness-protocol'）
 *   sectionOrder: number（默认 5，紧跟 persona 之后）
 */

export const name = 'gpt-escalation-guard'

export const inject = ['tools', 'systemPrompt']

/** dsh-sandbox 的严格更宽表：当前模式 -> 允许升级到的目标。 */
const WIDER_MODES = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
}

export function apply(ctx, config = {}) {
  const strip = config.strip ?? 'auto'
  const sectionName = typeof config.sectionName === 'string' && config.sectionName.length > 0
    ? config.sectionName
    : 'gpt:harness-protocol'
  const sectionOrder = Number.isFinite(config.sectionOrder) ? config.sectionOrder : 5

  ctx.on('tools/execute', async (exec, next) => {
    const args = exec && exec.arguments
    if (args && (args.sandbox_permissions !== undefined || args.justification !== undefined)) {
      let doStrip = strip === true
      if (strip === 'auto') doStrip = await shouldStrip(ctx, exec)
      if (doStrip) {
        const rest = { ...args }
        delete rest.sandbox_permissions
        delete rest.justification
        exec.arguments = rest
      }
    }
    return next()
  })

  ctx.systemPrompt.section({
    name: sectionName,
    order: sectionOrder,
    text: [
      '# dsh 工具协议（GPT 适配）—— 先读这一节',
      '',
      '你运行在 DeepSeek Harness（dsh）的 agent 协议里，其工具语义与通用 OpenAI function calling 不同。请按场景严格遵守：',
      '',
      '1. 【常规调用】不要填写 `sandbox_permissions` 或 `justification`。`pwsh` / `bash` / `write` / `edit` 在会话当前权限足够时，只带正常参数调用；多填这两个字段必然报错。',
      '2. 【需要越界访问时——发起单次升级审批】当工具结果出现 `[sandbox: file access denied under <模式> mode]`、且任务确实需要访问被拒的路径（例如写工作区外的文件）时，**只此一次**重发同一条命令，并额外带上：`sandbox_permissions: "danger-full-access"` 和一句 `justification`（说明这条命令为何需要更广权限）。这会弹出**单次操作审批**让用户决定：批准即执行一次，拒绝则不执行。**不要改会话的全局权限，也不要在对话里要求用户提升全局权限。**',
      '3. 【升级目标必须严格更宽】从 `workspace-write` 只能升到 `danger-full-access`；从 `read-only` 可升到 `workspace-write` 或 `danger-full-access`。请求同档或降档目标永远失败，不要发。',
      '4. 若看到 `sandbox escalation to "<模式>" is not strictly wider ...`：说明你发了非法的升级参数（同档/降档/多填），会话已自动剥离无效字段。去掉这两个字段原样重发一次即可，不要换权限档位反复重试。',
      '5. 若升级审批被用户拒绝、或系统提示显示审批已禁用（Approval prompts are disabled）：立即停止发起升级，改为告知用户、换一种做法，或请用户手动 `/permission danger-full-access`；不要重复尝试同一次升级。',
      '6. 永远不要为了"试探"而调用工具；同一条命令连续失败两次后，停止重试，换一种做法。',
    ].join('\n'),
  })
}

/**
 * auto 模式下的剥离判定：只有"请求目标严格更宽于当前模式 + 审批通道可用"才放行。
 */
async function shouldStrip(ctx, exec) {
  const args = exec && exec.arguments
  const requested = args && args.sandbox_permissions
  // 只带 justification 而没有 sandbox_permissions：字段不配对，必然失败 → 剥离
  if (requested === undefined) return true

  const policy = ctx.get('sandboxPolicy')
  // 没有沙箱执行器：升级参数不可用 → 剥离
  if (!policy || !exec.agent) return true

  let mode
  try {
    const standing = await policy.resolve({ session: exec.agent.session })
    mode = standing && standing.mode
  } catch {
    // 无法解析当前模式：fail-closed → 剥离
    return true
  }
  if (mode === undefined) return true

  // 严格更宽校验（与 dsh-sandbox 的 WIDER_MODES 一致）
  const allowed = WIDER_MODES[mode] ?? []
  if (!allowed.includes(requested)) return true // 同档 / 降档 / 未知目标 → 剥离

  // 合法升级：仍需审批通道，否则升级必然失败 → 剥离
  return ctx.get('approval') === undefined
}
