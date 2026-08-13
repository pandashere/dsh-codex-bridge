/**
 * dsh-codex-bridge — a dual-face (host + browser) DeepSeek Harness plugin.
 *
 * Host half: registers the call_codex / codex_status / codex_abort tools and
 * a `codex/sessions` session projection; every codex session is a spawned
 * `codex -a never exec --json` child process, state changes are appended to
 * the dsh session log as whole-value `codex/session` events and pushed to the
 * browser as projection frames. Telemetry exports redact the prompt and
 * transcript of codex/session records.
 *
 * Browser half (src/client/): a Codex tab in the conversation pane
 * (conversation.view slot) that selects and observes the current session's
 * codex sessions through useProjection('codex/sessions').
 *
 * Design + codex review outcomes: codex-bridge-design.md (task folder).
 * This is a UX channel, not a security boundary — but the model-facing
 * surface is deliberately tight: codex always runs in the session working
 * directory, never with danger-full-access (config may raise the default),
 * and `allowedAgents`/`maxParallel`/`maxSessionsPerSession` bound resource
 * amplification.
 * @module dsh-codex-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import z from 'schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { CodexSessionManager, type CodexManagerConfig } from './codex-manager.js'
import { codexProjectionDefinition } from './projection.js'
import { defineAskCodexTool, defineCodexAbortTool, defineCodexStatusTool, defineCodexSteerTool } from './tools.js'

export const name = 'dsh-codex-bridge'
export const inject = ['tools', 'agents', 'sessionProjections'] as const

/** Plugin configuration (validated by schemastery; defaults live on the schema). */
export interface Config {
  /** codex executable: absolute path or a PATH lookup name. */
  codexPath?: string
  /** Default codex sandbox policy for its shell commands. */
  defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  /** Default lifetime limit for codex sessions in ms (0 = unlimited). */
  defaultTimeoutMs?: number
  /** Global cap on concurrently running codex processes. */
  maxParallel?: number
  /** Cap on live codex sessions per dsh session. */
  maxSessionsPerSession?: number
  /** Cap on retained (settled) records per dsh session. */
  maxRetained?: number
  /** Cap on the prompt text recorded into events/projections (execution gets the full prompt). */
  maxPromptChars?: number
  /** Cap on the transcript text recorded into events/projections. */
  maxTranscriptChars?: number
  /** Bounded agent-loop window (steps kept in the record/projection). */
  maxLoopSteps?: number
  /** Serialized-byte cap for the loop window (UTF-8). */
  maxLoopBytes?: number
  /** Which agents may open codex sessions: top-level only, or any live agent. */
  allowedAgents?: 'roots' | 'all'
  /** SIGTERM → SIGKILL grace (ms) when aborting a codex process group. */
  killGraceMs?: number
}

export const Config: z<Config> = z.object({
  codexPath: z.string().default('codex'),
  defaultSandbox: z.union([
    z.const('read-only'), z.const('workspace-write'), z.const('danger-full-access'),
  ]).default('read-only'),
  defaultTimeoutMs: z.number().step(1).min(0).default(0),
  maxParallel: z.number().step(1).min(1).default(3),
  maxSessionsPerSession: z.number().step(1).min(1).default(8),
  maxRetained: z.number().step(1).min(1).default(16),
  maxPromptChars: z.number().step(1).min(1).default(16 * 1024),
  maxTranscriptChars: z.number().step(1).min(1024).default(16 * 1024),
  maxLoopSteps: z.number().step(1).min(8).default(32),
  maxLoopBytes: z.number().step(1).min(4096).default(16 * 1024),
  allowedAgents: z.union([z.const('roots'), z.const('all')]).default('roots'),
  killGraceMs: z.number().step(1).min(0).default(2000),
})

/** The fully-defaulted config after schemastery validation. */
type ResolvedConfig = Required<Config>

import { redactTelemetryRecord, type TelemetryRecord } from './redact.js'

export function apply(ctx: Context, config: Config = {}): void {
  const resolved = config as ResolvedConfig
  const manager = new CodexSessionManager(ctx, resolved, (session: Session) => {
    const snapshot = ctx.sessionProjections.snapshot(session)
    return snapshot.values['codex/sessions']
  })

  // Tool registrations are effects: HMR unwinds them with this fiber.
  ctx.tools.register(defineAskCodexTool(manager))
  ctx.tools.register(defineCodexStatusTool(manager))
  ctx.tools.register(defineCodexAbortTool(manager))
  ctx.tools.register(defineCodexSteerTool(manager))

  // The projection unit rides the registry's effect lifecycle. `sessionProjections`
  // is in the inject set, so the service is live before apply runs.
  ctx.sessionProjections.register(codexProjectionDefinition)

  // Session disposal: kill every codex session of that session (no orphan trees).
  ctx.on('session/disposed', (session: Session) => {
    manager.disposeSession(String(session.id))
  })

  // Telemetry privacy: exported ledger records never carry codex prompt/output
  // text (the canonical session log keeps the real values).
  ctx.on('telemetry/record', (_record: unknown, next: () => TelemetryRecord) => {
    return redactTelemetryRecord(next())
  })

  // Plugin teardown: kill everything still running.
  ctx.effect(() => () => {
    manager.disposeAll()
  }, 'dsh-codex-bridge: shutdown')
}

export type { CodexManagerConfig, AskCodexArgs, SteerArgs } from './codex-manager.js'
export type { CodexSessionStatus, CodexSandbox, CodexSessionView, CodexSessionsProjection } from './types.js'
export { CodexSessionManager } from './codex-manager.js'
export { codexProjectionDefinition, CODEX_PROJECTION_STATE_VERSION } from './projection.js'
export type { CodexSessionsState } from './projection.js'
export type { Agent }
