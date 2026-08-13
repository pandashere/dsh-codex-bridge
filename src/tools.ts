/**
 * Tool definitions for dsh-codex-bridge: call_codex (async = parallel,
 * block = wait for the answer), codex_status (list), codex_abort (cancel).
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CodexSandbox, CodexSessionView, CodexToolResult } from './types.js'
import { CodexSessionManager, type AskCodexArgs, type SteerArgs } from './codex-manager.js'

/** Render one tool result to model-facing text. */
function renderResult(value: CodexToolResult): string {
  switch (value.status) {
    case 'started':
      return [
        `Started codex session ${value.codex_session_id} (parallel).`,
        `cwd=${value.cwd}; sandbox=${value.sandbox}; queued_at=${value.queued_at}`,
        `prompt: ${value.prompt_preview}`,
        'Poll with codex_status, or block on it by calling call_codex with mode="block" and the same codex_session_id.',
      ].join('\n')
    case 'completed':
      return [
        `Codex session ${value.codex_session_id} completed (exit ${value.exit_code ?? 'signal'}, ${value.duration_ms}ms).`,
        '',
        value.answer,
      ].join('\n')
    case 'cancelled':
      return `Waiting on codex session ${value.codex_session_id} was cancelled by the caller (${value.reason}); the codex session was stopped.`
    case 'error':
      return `Codex session ${value.codex_session_id} failed: ${value.error}`
    case 'aborted':
      return `Aborted codex session ${value.codex_session_id}.`
    case 'not-found':
      return `No codex session ${value.codex_session_id} in this session.`
    case 'list':
      return value.codex_sessions.length === 0
        ? 'No codex sessions in this session yet.'
        : value.codex_sessions
          .map(s => `${s.status.padEnd(7)} ${s.id}${s.codexId === undefined ? '' : ` (codex ${s.codexId})`} created=${s.createdAt}${s.error === undefined ? '' : ` error=${s.error}`}`)
          .join('\n')
  }
}

/** The shared output schema for call_codex results. */
const resultSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true, enum: ['started', 'completed', 'cancelled', 'error', 'aborted', 'not-found', 'list'] },
    codex_session_id: { type: 'string' },
    session_id: { type: 'string' },
    prompt_preview: { type: 'string' },
    cwd: { type: 'string' },
    sandbox: { type: 'string' },
    queued_at: { type: 'number' },
    answer: { type: 'string' },
    exit_code: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    duration_ms: { type: 'number' },
    transcript_preview: { type: 'string' },
    reason: { type: 'string' },
    error: { type: 'string' },
    parent: { type: 'string' },
    kind: { type: 'string' },
    codex_sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
} as const

/** Map a settled record onto the tool result vocabulary. */
function recordResult(record: CodexSessionView): Extract<CodexToolResult, { status: 'completed' | 'error' | 'aborted' }> {
  switch (record.status) {
    case 'done':
      return {
        status: 'completed',
        codex_session_id: record.id,
        answer: record.answer ?? record.transcript,
        exit_code: record.exitCode ?? null,
        duration_ms: record.durationMs ?? 0,
        transcript_preview: record.transcript.slice(0, 500),
      }
    case 'aborted':
      return { status: 'aborted', codex_session_id: record.id }
    case 'error':
      return { status: 'error', codex_session_id: record.id, error: record.error ?? 'unknown error' }
    default:
      // The wait returned a still-live record (should not happen after settle).
      return { status: 'error', codex_session_id: record.id, error: `session still ${record.status}` }
  }
}

/** The `call_codex` tool: parallel (async) or blocking codex invocation. */
export function defineAskCodexTool(
  manager: CodexSessionManager,
) {
  return defineTool({
    name: 'call_codex',
    description:
      'Call the Codex CLI a question in a codex session. '
      + 'mode="async" (default) starts the session and returns immediately with a codex_session_id — multiple async calls run in parallel; '
      + 'poll with codex_status, block on one with call_codex mode="block" codex_session_id=<id>, or cancel with codex_abort. '
      + 'mode="block" starts a session (or, with codex_session_id, waits on an existing one) and returns only when it finishes, '
      + 'with the final answer. codex runs in the session working directory under its own sandbox (read-only by default; '
      + 'workspace-write may be requested — danger-full-access is never offered by this tool).',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'Question or instructions for Codex.',
      },
      mode: {
        type: 'string',
        enum: ['async', 'block'],
        description: 'async starts and returns immediately (parallel); block waits for the final answer. Default: async.',
      },
      sandbox: {
        type: 'string',
        enum: ['read-only', 'workspace-write'],
        description: 'codex sandbox policy for its shell commands. Default: read-only.',
      },
      model: {
        type: 'string',
        description: 'Optional model override for codex (-m).',
      },
      timeout_ms: {
        type: 'number',
        description: 'Lifetime limit for the session in ms (0 = unlimited). On expiry the session is aborted. Default: configured defaultTimeoutMs.',
      },
      codex_session_id: {
        type: 'string',
        description: 'Only with mode="block": wait on this previously started async session instead of starting a new one.',
      },
    },
    output: {
      schema: resultSchema,
      render: (_args, value) => [{ type: 'text', text: renderResult(value as CodexToolResult) }],
    },
    // async calls return immediately and only touch per-session state with
    // commutative map writes — safe to overlap with sibling tool calls.
    isConcurrencySafe: (args: AskCodexArgs) => args.mode !== 'block',
    async execute(args: AskCodexArgs, exec): Promise<CodexToolResult> {
      const agent = exec.agent
      if (agent === undefined || !manager.allowed(agent)) {
        return { status: 'error', codex_session_id: '', error: 'agent-not-allowed' }
      }
      // Blocking on an existing session: no new session is opened.
      if (args.mode === 'block' && args.codex_session_id !== undefined) {
        return await blockOn(manager, agent, args.codex_session_id, exec.signal)
      }
      let record: CodexSessionView
      try {
        record = manager.ask(agent, args)
      } catch (error) {
        return { status: 'error', codex_session_id: '', error: error instanceof Error ? error.message : String(error) }
      }
      if (args.mode !== 'block') {
        return {
          status: 'started',
          codex_session_id: record.id,
          session_id: String(agent.session.id),
          prompt_preview: record.prompt.slice(0, 200),
          cwd: record.cwd,
          sandbox: record.sandbox as CodexSandbox,
          queued_at: record.createdAt,
          ...(record.parent === undefined ? {} : { parent: record.parent }),
          ...(record.kind === undefined ? {} : { kind: record.kind }),
        }
      }
      // A blocking wait cancelled by the caller stops the codex work too
      // (killOnCancel): stop = stop, not a silently orphaned session.
      const awaited = await manager.waitFor(agent, record.id, exec.signal, { killOnCancel: true })
      if (awaited === 'cancelled') {
        return { status: 'cancelled', codex_session_id: record.id, reason: 'caller-aborted' }
      }
      return recordResult(awaited)
    },
    presentCall: (args: { prompt: string }) => ({
      card: 'generic',
      title: 'Call Codex',
      kind: 'execute',
      rawInput: args.prompt.slice(0, 80),
    }),
  })
}

/** Wait on an existing session by id (block mode with codex_session_id). */
async function blockOn(
  manager: CodexSessionManager,
  agent: Agent,
  codexSessionId: string,
  signal: AbortSignal,
): Promise<CodexToolResult> {
  const record = manager.list(agent).find(s => s.id === codexSessionId)
  if (record === undefined) {
    return { status: 'not-found', codex_session_id: codexSessionId }
  }
  const awaited = await manager.waitFor(agent, codexSessionId, signal, { killOnCancel: true })
  if (awaited === 'cancelled') {
    return { status: 'cancelled', codex_session_id: codexSessionId, reason: 'caller-aborted' }
  }
  return recordResult(awaited)
}

/** The `codex_status` tool: list the current session's codex sessions. */
export function defineCodexStatusTool(manager: CodexSessionManager) {
  return defineTool({
    name: 'codex_status',
    description:
      'List the codex sessions opened by the current session, with status, prompt preview, and progress. '
      + 'Use it to poll sessions started with call_codex mode="async".',
    parameters: {},
    output: {
      schema: resultSchema,
      render: (_args, value) => [{ type: 'text', text: renderResult(value as CodexToolResult) }],
    },
    isConcurrencySafe: () => true, // pure read of per-session state
    execute(_args, exec): CodexToolResult {
      const agent = exec.agent
      if (agent === undefined || !manager.allowed(agent)) return { status: 'list', codex_sessions: [] }
      return { status: 'list', codex_sessions: manager.list(agent) }
    },
  })
}

/** The `codex_abort` tool: cancel one running codex session. */
export function defineCodexAbortTool(manager: CodexSessionManager) {
  return defineTool({
    name: 'codex_abort',
    description:
      'Abort one running codex session of the current session (SIGTERM, then SIGKILL). '
      + 'The session settles as aborted in codex_status and in the Codex tab.',
    parameters: {
      codex_session_id: { type: 'string', required: true, description: 'The codex session id returned by call_codex.' },
    },
    output: {
      schema: resultSchema,
      render: (_args, value) => [{ type: 'text', text: renderResult(value as CodexToolResult) }],
    },
    // Aborting is idempotent-ish (second call → not-found) and only touches
    // per-session state with commutative writes — safe to overlap.
    isConcurrencySafe: () => true,
    execute(args: { codex_session_id: string }, exec): CodexToolResult {
      const agent = exec.agent
      if (agent === undefined || !manager.allowed(agent)) return { status: 'not-found', codex_session_id: args.codex_session_id }
      const outcome = manager.abort(agent, args.codex_session_id)
      if (outcome === 'not-found') {
        return { status: 'not-found', codex_session_id: args.codex_session_id }
      }
      return { status: 'aborted', codex_session_id: args.codex_session_id }
    },
    presentCall: (args: { codex_session_id: string }) => ({
      card: 'generic',
      title: 'Abort codex session',
      kind: 'execute',
      rawInput: args.codex_session_id,
    }),
  })
}


/** The `codex_steer` tool: continue a settled codex session's thread. */
export function defineCodexSteerTool(manager: CodexSessionManager) {
  return defineTool({
    name: 'codex_steer',
    description:
      'Start a follow-up turn on a SETTLED codex session: codex resumes the parent thread with '
      + 'a new message (the model sees the persisted session context, so you can redirect, ask '
      + 'follow-ups, or correct direction). The parent must be finished (codex_status shows '
      + 'done/error/aborted), have a resumable thread id, and be the latest record on its thread. '
      + 'mode="async" returns immediately (parallel); mode="block" waits for the steer result. '
      + 'The new session appears in codex_status and the Codex tab linked to its parent.',
    parameters: {
      codex_session_id: {
        type: 'string',
        required: true,
        description: 'Plugin-side id of the settled parent codex session (from call_codex / codex_status).',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The steering message: what to continue with / change.',
      },
      mode: {
        type: 'string',
        enum: ['async', 'block'],
        description: 'async starts and returns immediately; block waits for the steer result. Default: async.',
      },
      model: {
        type: 'string',
        description: 'Optional model override for this steer (-m).',
      },
      timeout_ms: {
        type: 'number',
        description: 'Lifetime limit for the steer session in ms (0 = unlimited). Default: configured defaultTimeoutMs.',
      },
    },
    output: {
      schema: resultSchema,
      render: (_args, value) => [{ type: 'text', text: renderResult(value as CodexToolResult) }],
    },
    isConcurrencySafe: (args: SteerArgs) => args.mode !== 'block',
    async execute(args: SteerArgs, exec): Promise<CodexToolResult> {
      const agent = exec.agent
      if (agent === undefined || !manager.allowed(agent)) {
        return { status: 'error', codex_session_id: '', error: 'agent-not-allowed' }
      }
      let record: CodexSessionView
      try {
        record = manager.steer(agent, args)
      } catch (error) {
        return { status: 'error', codex_session_id: args.codex_session_id, error: error instanceof Error ? error.message : String(error) }
      }
      if (args.mode !== 'block') {
        return {
          status: 'started',
          codex_session_id: record.id,
          session_id: String(agent.session.id),
          prompt_preview: record.prompt.slice(0, 200),
          cwd: record.cwd,
          sandbox: record.sandbox as CodexSandbox,
          queued_at: record.createdAt,
          parent: record.parent,
          kind: record.kind,
        }
      }
      const awaited = await manager.waitFor(agent, record.id, exec.signal, { killOnCancel: true })
      if (awaited === 'cancelled') {
        return { status: 'cancelled', codex_session_id: record.id, reason: 'caller-aborted' }
      }
      return recordResult(awaited)
    },
    presentCall: (args: { prompt: string; codex_session_id: string }) => ({
      card: 'generic',
      title: 'Steer codex session',
      kind: 'execute',
      rawInput: `${args.codex_session_id}: ${args.prompt.slice(0, 60)}`,
    }),
  })
}
