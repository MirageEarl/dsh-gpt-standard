# dsh-gpt-standard

A DeepSeek Harness agent preset that adapts **OpenAI / GPT proxy sessions** to
dsh's sandbox-escalation protocol, so commands keep running instead of dead-locking
on a repeated `sandbox escalation ... is not strictly wider ...` error.

This is a community project. It is **not** an official DeepSeek preset and is
not affiliated with or endorsed by DeepSeek.

## The problem it solves

When you proxy a GPT-family model into DeepSeek Harness (e.g. through
`dsh-oai-oauth`) and grant the session full access (`/permission danger-full-access`),
GPT tends to keep attaching the `sandbox_permissions` / `justification` arguments
to `pwsh` / `bash` / `write` / `edit` calls — even though the system prompt says not to.

dsh's sandbox-escalation protocol requires a requested mode to be **strictly wider**
than the call's current effective mode (`read-only` → `workspace-write` → `danger-full-access`).
At `danger-full-access` there is nothing wider left, so **any** call that carries
`sandbox_permissions` fails immediately with:

```
Error: sandbox escalation to "<mode>" is not strictly wider than this call's current "<mode>" mode
```

The model does not decode that message, so it "fixes" the failure by switching the
permission tier and retrying the same command — producing an endless
`danger-full-access` ↔ `workspace-write` retry loop (a real session logged 7 identical
errors in a row before being aborted).

Because the tool schemas are registry-global, the fields cannot be hidden from the
model per session. The robust fix is at execution time.

## What this preset does

`gpt-escalation-guard.mjs` registers a `tools/execute` waterfall listener (the same
extension point the official timeout policy uses). In `auto` mode it mirrors dsh's
strictly-wider escalation table: requests that cannot widen the session's current
permission (same tier, downgrade, unknown target, unpaired fields, missing approval
channel) have `sandbox_permissions`/`justification` stripped so the command runs under
the session's current permission instead of erroring — while genuinely wider,
approval-backed escalations are passed through to dsh's normal single-shot approval
flow (so GPT can still request one-time permission for out-of-workspace writes).

It also registers the `gpt:harness-protocol` system-prompt section that teaches GPT
the scenario-aware rules: never fill the fields on a normal call; on a real
`[sandbox: file access denied ...]` that the task genuinely needs, resend once with
`danger-full-access` + a justification to raise a one-time user approval; on
`not strictly wider` drop the fields and resend; stop after two failed retries.

The rest of the composition is the official `standard` preset untouched, so you keep
the full coding-agent tool set.

**config**

| option | default | meaning |
|---|---|---|
| `strip` | `'auto'` | `true` always strip; `false` never; `'auto'` strips any request that is not a strictly-wider escalation (same tier, downgrade, unknown target, unpaired fields, missing approval channel) and passes legal upgrades through |
| `sectionName` | `'gpt:harness-protocol'` | system-prompt section name |
| `sectionOrder` | `5` | renders right after the persona |

## Install

Clone this repository, then copy the entire `gpt-standard/` directory into dsh's
user preset root under the id `gpt-standard`.

PowerShell:

```powershell
$target = Join-Path $env:USERPROFILE '.dsh\.agent-presets\gpt-standard'
if (Test-Path -LiteralPath $target) { throw "Preset already exists: $target" }
Copy-Item -Recurse -LiteralPath '.\gpt-standard' -Destination $target
```

Linux/macOS:

```sh
dsh_home="${DSH_HOME:-$HOME/.dsh}"
mkdir -p "$dsh_home/.agent-presets"
test ! -e "$dsh_home/.agent-presets/gpt-standard"
cp -R gpt-standard "$dsh_home/.agent-presets/gpt-standard"
```

Fully restart DeepSeek Harness, create a blank session, and select **GPT 适配模式**
(in the preset picker). Then either grant full access (`/permission danger-full-access`)
or keep `workspace-write` — the guard handles both.

> [!note] Multi-home deployments
> If your deployment runs profiles under a second `DSH_HOME` (for example a `D:\MirageData\.dsh`
> web profile), copy the preset there too. Some deployments sync the two roots automatically.

## Verify

Run the module tests:

```sh
npm test
```

The tests drive `gpt-escalation-guard` through a mock host context and assert that
`tools/execute` strips the escalation arguments (and the system prompt section is
registered) across the `true` / `false` / `auto` configurations.

## License & attribution

MIT. This preset embeds an adapted copy of the DeepSeek Harness `standard` agent
preset from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness),
which is itself MIT-licensed (Copyright (c) 2026 DeepSeek). See [NOTICE](./NOTICE) and
[LICENSE](./LICENSE). DeepSeek and DeepSeek Harness are names of their respective
owner.
