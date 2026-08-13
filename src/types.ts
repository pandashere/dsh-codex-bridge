/**
 * Shared wire types for dsh-codex-bridge: the codex session record, the
 * projection value, and the module augmentations that carry them (session
 * event type + projection table key). These types are consumed by both the
 * host half (append / projection unit) and the browser half (projection
 * reader), so they must stay plain JSON and never import Node or React.
 */

/** Lifecycle of one codex session as seen by both the agent and the browser. */
export type CodexSessionStatus = 'queued' | 'running' | 'done' | 'error' | 'aborted'

/** One step of the codex agent loop (bounded sliding window; whole-value in the record). */
export interface AgentLoopStep {
  /** Monotonic step counter within the session. */
  readonly seq: number
  readonly kind: 'turn_start' | 'turn_end' | 'message' | 'tool' | 'reasoning' | 'error'
  /** Unix epoch ms (event timestamp when present, else receive time). */
  readonly time: number
  /** message/reasoning preview text (1KB cap; full message text also lives in transcript). */
  readonly text?: string
  /** Tool name (e.g. command_execution / a kimi function name). */
  readonly tool?: string
  /** Stable provider tool-call id; one tool row is upserted by this id. */
  readonly callId?: string
  readonly status?: 'running' | 'done' | 'failed'
  readonly startedAt?: number
  readonly completedAt?: number
  /** Tool arguments preview (512B cap). */
  readonly argsPreview?: string
  /** Tool output preview (1KB head+tail cap, `truncated` marks the cut). */
  readonly outputPreview?: string
  readonly exitCode?: number | null
  /** Whether any preview field was truncated. */
  readonly truncated?: boolean
  readonly error?: string
}

/** Bounded-window aggregate metadata (what was evicted / omitted). */
export interface AgentLoopMeta {
  readonly droppedSteps: number
  readonly droppedByKind: Readonly<Record<string, number>>
  readonly oversizedOutputs: number
  readonly firstRetainedSeq: number
}

/** Codex sandbox policies surfaced to the caller (mirrors `codex exec -s`). */
export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * One codex session's complete post-change state. Carried whole in both the
 * session event (`codex/session`) and the projection value (`codex/sessions`)
 * per the projection whole-value rule.
 */
export interface CodexSessionView {
  /** Plugin-minted stable id (`codex-<8 hex>`); the key in every map. */
  readonly id: string
  /** The codex CLI's own thread id (from the `thread.started` JSONL event). */
  readonly codexId?: string
  readonly status: CodexSessionStatus
  /** The prompt sent to codex (bounded by maxPromptChars). */
  readonly prompt: string
  /** Working root codex ran in (`-C`). */
  readonly cwd: string
  readonly sandbox: CodexSandbox
  /** Model override (`-m`); absent = codex config default. */
  readonly model?: string
  /** Unix epoch ms of creation (queued). */
  readonly createdAt: number
  /** Unix epoch ms the process actually started. */
  readonly startedAt?: number
  /** Unix epoch ms of the terminal state. */
  readonly finishedAt?: number
  /** Process exit code (present on done; null on signal death). */
  readonly exitCode?: number | null
  /** Short failure reason: spawn-failed | timeout | aborted | non-zero | signal. */
  readonly error?: string
  /** Accumulated agent_message text (bounded by maxTranscriptChars; tail-truncated with a marker). */
  readonly transcript: string
  /** Final answer = the last agent_message text (present on done). */
  readonly answer?: string
  readonly durationMs?: number
  /** Lifetime limit in ms for this session (0 = unlimited). */
  readonly timeoutMs: number
  /** How this record was created: a fresh ask or a steer on a parent thread. */
  readonly kind?: 'ask' | 'steer'
  /** Bounded sliding window of the agent loop (see AgentLoopStep). */
  readonly loop: readonly AgentLoopStep[]
  /** Window aggregate metadata (evictions / oversized omissions). */
  readonly loopMeta?: AgentLoopMeta
  /** Plugin-side id of the parent codex session this record steers (kind='steer'). */
  readonly parent?: string
}

/** Projection value for the `codex/sessions` key: every codex session of one dsh session. */
export interface CodexSessionsProjection {
  readonly sessions: readonly CodexSessionView[]
}

/** The agent-facing result of an call_codex / codex_status / codex_abort call. */
export type CodexToolResult =
  | { readonly status: 'started'; readonly codex_session_id: string; readonly session_id: string; readonly prompt_preview: string; readonly cwd: string; readonly sandbox: CodexSandbox; readonly queued_at: number; readonly parent?: string; readonly kind?: 'ask' | 'steer' }
  | { readonly status: 'completed'; readonly codex_session_id: string; readonly answer: string; readonly exit_code: number | null; readonly duration_ms: number; readonly transcript_preview: string }
  | { readonly status: 'cancelled'; readonly codex_session_id: string; readonly reason: string }
  | { readonly status: 'error'; readonly codex_session_id: string; readonly error: string }
  | { readonly status: 'aborted'; readonly codex_session_id: string }
  | { readonly status: 'not-found'; readonly codex_session_id: string }
  | { readonly status: 'list'; readonly codex_sessions: readonly CodexSessionView[] }

declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    /**
     * One codex session's complete post-change state (whole-value rule).
     * Log-only (never model surface); the projection unit folds it.
     */
    'codex/session': CodexSessionView
    /**
     * Retained-history eviction tombstone: the projection fold must drop
     * these codex session ids (bounded by maxRetained).
     */
    'codex/evict': { ids: readonly string[] }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Every codex session of the dsh session, sorted by creation. */
    'codex/sessions': CodexSessionsProjection
  }
}
