import { test } from 'node:test'
import assert from 'node:assert/strict'

import { name as pluginName, apply } from '../gpt-standard/gpt-escalation-guard.mjs'

/**
 * Build a minimal mock dsh host context for the guard plugin.
 *
 * The plugin only touches four things: ctx.on (to register the
 * `tools/execute` waterfall listener), ctx.systemPrompt.section (to register
 * the GPT protocol section), and ctx.get('sandboxPolicy') / ctx.get('approval')
 * (to decide `auto` stripping).
 */
function makeCtx({ sandboxPolicy, approval }) {
  let executeHandler = null
  const sections = []

  const handler = {
    on(name, fn) {
      if (name !== 'tools/execute') throw new Error(`unexpected event: ${name}`)
      executeHandler = fn
      return () => { executeHandler = null }
    },
    systemPrompt: {
      section(def) {
        sections.push(def)
        return () => {}
      },
    },
    get(key) {
      if (key === 'sandboxPolicy') return sandboxPolicy
      if (key === 'approval') return approval
      return undefined
    },
  }

  return {
    ctx: handler,
    async runExecute(exec) {
      if (!executeHandler) throw new Error('tools/execute listener not registered')
      let nextCalled = false
      const next = () => { nextCalled = true; return 'NEXT_OK' }
      await executeHandler(exec, next)
      return { nextCalled }
    },
    sections,
  }
}

/** A `danger-full-access` standing policy: escalation can never widen → auto-strip. */
const fullAccessPolicy = {
  resolve: async () => ({ mode: 'danger-full-access' }),
}

/** A `workspace-write` standing policy. */
const workspacePolicy = {
  resolve: async () => ({ mode: 'workspace-write' }),
}

/** A `read-only` standing policy. */
const readOnlyPolicy = {
  resolve: async () => ({ mode: 'read-only' }),
}

/** A policy whose resolve throws (session resolution failure). */
const throwingPolicy = {
  resolve: async () => { throw new Error('policy resolve failed') },
}

/** A policy with no mode (no confinement). */
const noModePolicy = {
  resolve: async () => ({}),
}

/** An available approval channel. */
const approval = {}

/** No approval channel → auto-strip (escalation cannot be approved). */
const noApproval = undefined

function makeExec(name, args) {
  return { name, agent: { session: {} }, arguments: args }
}

test(`plugin name is 'gpt-escalation-guard'`, () => {
  assert.equal(pluginName, 'gpt-escalation-guard')
})

test('strip:true strips sandbox_permissions and justification', async () => {
  const { ctx, runExecute, sections } = makeCtx({ sandboxPolicy: undefined, approval: undefined })
  apply(ctx, { strip: true })

  const exec = makeExec('pwsh', {
    command: 'Get-Location',
    sandbox_permissions: 'danger-full-access',
    justification: 'some reason',
  })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
  assert.equal(exec.arguments.command, 'Get-Location')
  // A GPT protocol section must be registered for the model to read.
  assert.ok(sections.some((s) => s.name === 'gpt:harness-protocol'))
})

test('strip:true leaves an innocent call untouched', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: undefined, approval: undefined })
  apply(ctx, { strip: true })

  const exec = makeExec('pwsh', { command: 'Get-Location' })
  await runExecute(exec)
  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.command, 'Get-Location')
})

test('strip:false never strips even at full access', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: fullAccessPolicy, approval: undefined })
  apply(ctx, { strip: false })

  const exec = makeExec('write', { file_path: 'a.txt', sandbox_permissions: 'danger-full-access', justification: 'x' })
  await runExecute(exec)

  // false = pass-through, exactly like the standard preset would behave.
  assert.equal(exec.arguments.sandbox_permissions, 'danger-full-access')
  assert.equal(exec.arguments.justification, 'x')
})

// ── auto: 满权限（日志1 回归）──────────────────────────────────────────────

test('strip:auto strips at full access even when requested tier equals current', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: fullAccessPolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'echo hi', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto strips at full access even for a narrower requested tier', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: fullAccessPolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'echo hi', sandbox_permissions: 'workspace-write', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

// ── auto: workspace-write（日志2 回归）────────────────────────────────────

test('strip:auto strips same-tier workspace-write request (regression: log 2)', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', {
    command: 'Get-Location; Get-ChildItem',
    sandbox_permissions: 'workspace-write',
    justification: 'r',
  })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
  assert.equal(exec.arguments.command, 'Get-Location; Get-ChildItem')
})

test('strip:auto strips downgrade to read-only', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('bash', { command: 'ls', sandbox_permissions: 'read-only', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto strips unknown requested tier', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('write', { file_path: 'a.txt', sandbox_permissions: 'some-other-mode', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto keeps a legal upgrade to danger-full-access when approval exists', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  // Legal strictly-wider request with an approval channel: pass through to dsh.
  assert.equal(exec.arguments.sandbox_permissions, 'danger-full-access')
  assert.equal(exec.arguments.justification, 'r')
})

test('strip:auto strips a legal upgrade when no approval channel exists', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval: noApproval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

// ── auto: read-only 起点 ──────────────────────────────────────────────────

test('strip:auto strips same-tier read-only request', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: readOnlyPolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('bash', { command: 'ls', sandbox_permissions: 'read-only', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto keeps legal read-only → workspace-write upgrade with approval', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: readOnlyPolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('bash', { command: 'ls', sandbox_permissions: 'workspace-write', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, 'workspace-write')
  assert.equal(exec.arguments.justification, 'r')
})

// ── auto: 异常与缺省路径 ──────────────────────────────────────────────────

test('strip:auto strips justification-only args (unpaired fields)', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: workspacePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto strips when policy resolve throws (fail-closed)', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: throwingPolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto strips when policy has no mode', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: noModePolicy, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('strip:auto strips when no sandbox policy is composed', async () => {
  const { ctx, runExecute } = makeCtx({ sandboxPolicy: undefined, approval })
  apply(ctx, { strip: 'auto' })

  const exec = makeExec('pwsh', { command: 'ls', sandbox_permissions: 'danger-full-access', justification: 'r' })
  await runExecute(exec)

  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('registers a GPT protocol system-prompt section with configurable name/order', () => {
  const { ctx, sections } = makeCtx({ sandboxPolicy: undefined, approval: undefined })
  apply(ctx, { sectionName: 'custom:proto', sectionOrder: 9 })

  const section = sections.find((s) => s.name === 'custom:proto')
  assert.ok(section)
  assert.equal(section.order, 9)
  assert.match(section.text, /sandbox_permissions/)
})

test('protocol section does NOT forbid single-shot escalation; it teaches when to use it (issue 3)', () => {
  const { ctx, sections } = makeCtx({ sandboxPolicy: undefined, approval: undefined })
  apply(ctx, {})

  const section = sections.find((s) => s.name === 'gpt:harness-protocol')
  assert.ok(section)

  const text = section.text
  // Issue 3 regression: it must not tell the model to never use the fields,
  // nor to ask the user for a global permission upgrade in chat.
  assert.doesNotMatch(text, /永远不要输出这两个字段/)
  assert.doesNotMatch(text, /直接告知用户需要更宽权限/)

  // It must teach the single-shot escalation path: on a real sandbox denial,
  // resend once with danger-full-access + justification to raise a one-time approval.
  assert.match(text, /file access denied/)
  assert.match(text, /单次/)
  assert.match(text, /sandbox_permissions: "danger-full-access"/)
  assert.match(text, /justification/)
  // And it must keep the guard's invariants: same-tier/downgrade targets always fail.
  assert.match(text, /同档/)
  assert.match(text, /降档/)
})
