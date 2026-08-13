/**
 * CodexSessionManager: per-dsh-session registry of codex sessions, each a
 * spawned `codex -a never exec --json` child process. Owns the process
 * lifecycle (spawn, JSONL streaming, settle, abort, timeout, cleanup), the
 * emit throttle (session event `codex/session`), the concurrency budget,
 * retained-history eviction (tombstone `codex/evict` events), and restart
 * reconciliation (stale queued/running records from a previous host process
 * are marked failed on first touch).
 *
 * Design notes (see codex-bridge-design.md):
 * - One codex session = one fresh `codex -a never exec --json` run (a new
 *   codex thread; no resume). Parallelism = multiple processes.
 * - The real `exec --json` event vocabulary is `thread.started` (thread_id),
 *   `item.completed` (item.type/text), `turn.started`/`turn.completed` —
 *   verified against codex-cli 0.146.0. Everything else is ignored (error and
 *   warning items feed the diagnostic tail).
 * - `settle` is the single terminal-state guard (try/finally: the slot and
 *   the settle promise are released even if the final append throws). A stop
 *   request (abort/timeout) is first-cause-wins and wins over any later exit
 *   code. A late throttled emit can never roll the UI back to a live state.
 * - Events carry the WHOLE post-change record (projection whole-value rule);
 *   durable progress updates are gated to ~1s / 4KiB of new transcript (on
 *   agent-message arrival), while start and terminal are always emitted.
 * - The prompt is capped and REJECTED above maxPromptChars (bounds both the
 *   tool-arg amplification and stdin). codex always runs in the session
 *   working directory; a session without one fails closed.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CodexSandbox, CodexSessionsProjection, CodexSessionView } from './types.js'

/** Resolved plugin config consumed by the manager (see src/index.ts Config). */
export interface CodexManagerConfig {
  readonly codexPath: string
  readonly defaultSandbox: CodexSandbox
  readonly defaultTimeoutMs: number
  readonly maxParallel: number
  readonly maxSessionsPerSession: number
  readonly maxRetained: number
  readonly maxPromptChars: number
  readonly maxTranscriptChars: number
  /** Bounded agent-loop window (steps kept in the record/projection). */
  readonly maxLoopSteps: number
  /** Serialized-byte cap for the loop window (UTF-8). */
  readonly maxLoopBytes: number
  readonly allowedAgents: 'roots' | 'all'
  readonly killGraceMs: number
}

/** call_codex arguments after schema validation (loose; the registry validated enums). */
export interface AskCodexArgs {
  readonly prompt: string
  readonly mode?: 'async' | 'block'
  readonly sandbox?: CodexSandbox
  readonly model?: string
  readonly timeout_ms?: number
  readonly codex_session_id?: string
}

/** codex_steer arguments: continue the parent thread with a new message. */
export interface SteerArgs {
  /** Plugin-side id of the settled parent codex session to resume. */
  readonly codex_session_id: string
  readonly prompt: string
  readonly mode?: 'async' | 'block'
  readonly model?: string
  readonly timeout_ms?: number
}

/** Reads the folded projection for one session (wired to ctx.sessionProjections in apply). */
export type SnapshotReader = (session: Session) => CodexSessionsProjection | undefined

/** One live codex session: the record plus process/settle machinery. */
interface CodexHandle {
  agent: Agent
  record: CodexSessionView
  child: ChildProcess | null
  settled: boolean
  /** Stop reason; first request wins (abort beats a later timeout, and vice versa). */
  abortReason: 'aborted' | 'timeout' | undefined
  /** Session-disposal kill: the terminal settle skips the (dying) session append. */
  silent: boolean
  settlePromise: Promise<CodexSessionView>
  resolveSettle: (record: CodexSessionView) => void
  lastEmitAt: number
  /** transcriptBuf length at the last emit (delta threshold for throttling). */
  lastEmitChars: number
  timeoutTimer: NodeJS.Timeout | undefined
  /** SIGKILL + wedged-fallback timers from a stop request (cleared at settle). */
  stopTimers: NodeJS.Timeout[]
  transcriptBuf: string
  lastAnswer: string
  stderrTail: string[]
  loopBuf: import('./types.js').AgentLoopStep[]
  loopSeq: number
  /** callId → index in loopBuf for tool-row upserts (rebuilt after eviction). */
  toolIndex: Map<string, number>
  droppedSteps: number
  droppedByKind: Record<string, number>
  oversizedOutputs: number
}

/** Marker appended when a bounded field was truncated. */
const TRUNCATED = '\n…[truncated by dsh-codex-bridge]…\n'

/** Durable progress emits: gated to once per second or per 4KiB of new transcript. */
const PROGRESS_EMIT_INTERVAL_MS = 1000
const PROGRESS_EMIT_DELTA_CHARS = 4 * 1024

/** Hard cap on the in-memory transcript accumulator (keeps tail; the record stays bounded). */
const MAX_TRANSCRIPT_BUF_CHARS = 256 * 1024

/** Per-step content caps for the agent loop (whole-value events must stay small). */
const LOOP_TEXT_CAP = 1024
const LOOP_ARGS_CAP = 512
const LOOP_OUTPUT_CAP = 1024

/** Bound a string to at most `max` chars, keeping head and tail with a marker. */
function bounded(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.4)
  const tail = max - head
  return `${text.slice(0, head)}${TRUNCATED}${text.slice(-tail)}`
}

/** Resolve a promise against an AbortSignal, resolving `'cancelled'` on abort. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | 'cancelled'> {
  if (signal.aborted) return Promise.resolve('cancelled' as const)
  return new Promise((resolve) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      resolve('cancelled' as const)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    })
  })
}

/** The session working directory the codex process runs in (locked to the session). */
function sessionCwd(agent: Agent): string | undefined {
  const header = (agent.session as { header?: { cwd?: string } }).header
  return header?.cwd
}

/** One `codex exec --json` stdout event (the fields this plugin reads). */
interface CodexExecEvent {
  readonly type?: string
  readonly thread_id?: string
  readonly item?: { readonly type?: string; readonly text?: string; readonly message?: string }
  [key: string]: unknown
}

export class CodexSessionManager {
  /** dsh session id → codex session id → handle. */
  private readonly byDshSession = new Map<string, Map<string, CodexHandle>>()
  private running = 0

  constructor(
    private readonly ctx: Context,
    private readonly config: CodexManagerConfig,
    private readonly snapshotReader?: SnapshotReader,
  ) {}

  /** Whether this agent may open codex sessions (allowedAgents policy). */
  allowed(agent: Agent | undefined): boolean {
    if (agent === undefined) return false
    if (this.config.allowedAgents === 'all') return true
    return this.ctx.agents.roots().includes(agent)
  }

  /**
   * Open a new codex session. Throws on budget/policy violations (the tool
   * maps the error to a result). Returns the queued record; the process
   * spawns asynchronously.
   */
  ask(agent: Agent, args: AskCodexArgs): CodexSessionView {
    this.validatePrompt('call_codex', args.prompt)
    // Fail closed: codex must never fall back to the host process cwd, which
    // may sit outside the session workspace.
    const cwd = sessionCwd(agent)
    if (cwd === undefined) {
      throw new Error('call_codex: session has no working directory (session-cwd-unavailable)')
    }
    const { bucket, timeoutMs } = this.checkBudget(agent, args.timeout_ms)
    const handle = this.newHandle(agent, {
      prompt: args.prompt,
      model: args.model,
      timeoutMs,
      record: { kind: 'ask' as const, cwd, sandbox: args.sandbox ?? this.config.defaultSandbox },
    })
    bucket.set(handle.record.id, handle)
    this.evictRetained(bucket, agent)
    this.emit(handle)
    this.spawnCodex(handle, args)
    return handle.record
  }

  /**
   * Steer a settled codex session: continue its thread with a new message via
   * `codex exec resume <thread_id>`. The new record inherits the parent's
   * cwd/sandbox/codexId and links back through `parent`.
   */
  steer(agent: Agent, args: SteerArgs): CodexSessionView {
    this.validatePrompt('codex_steer', args.prompt)
    // Parents may be live handles OR folded history (a post-restart record still
    // carries its codexId), so look them up through list() — not just the bucket.
    const all = this.list(agent)
    const parent = all.find(s => s.id === args.codex_session_id)
    if (parent === undefined) {
      throw new Error(`codex_steer: parent-not-found (${args.codex_session_id})`)
    }
    if (parent.status === 'queued' || parent.status === 'running') {
      throw new Error(`codex_steer: parent-running (${args.codex_session_id})`)
    }
    if (parent.codexId === undefined) {
      throw new Error('codex_steer: parent-not-resumable (missing-thread-id)')
    }
    const thread = all.filter(s => s.codexId === parent.codexId)
    // Per-codexId single-flight FIRST: two concurrent resumes on one thread
    // would race on the same rollout file, and a running continuation is the
    // most actionable blocker for the caller.
    for (const record of thread) {
      if (record.status === 'queued' || record.status === 'running') {
        throw new Error(`codex_steer: thread-busy (${record.id})`)
      }
    }
    // A codex thread is LINEAR: resuming an old ancestor would silently skip
    // the records after it, and `parent` must name the direct predecessor, so
    // the requested parent must be the latest record on its thread.
    const head = thread.at(-1)
    if (head === undefined || head.id !== parent.id) {
      throw new Error(`codex_steer: stale-parent (thread head is ${head?.id ?? 'unknown'})`)
    }
    const { bucket, timeoutMs } = this.checkBudget(agent, args.timeout_ms)
    const handle = this.newHandle(agent, {
      prompt: args.prompt,
      model: args.model,
      timeoutMs,
      record: {
        kind: 'steer',
        parent: parent.id,
        codexId: parent.codexId,
        cwd: parent.cwd,
        sandbox: parent.sandbox,
      },
    })
    bucket.set(handle.record.id, handle)
    this.evictRetained(bucket, agent)
    this.emit(handle)
    this.spawnCodexResume(handle, args)
    return handle.record
  }

  /**
   * Block until one session settles. When `opts.killOnCancel` and the caller
   * signal aborts, the session is stopped (SIGTERM → SIGKILL) and the wait
   * resolves with its terminal record (bounded by the same fallback the stop
   * uses); otherwise `'cancelled'`.
   */
  async waitFor(
    agent: Agent,
    codexSessionId: string,
    signal: AbortSignal,
    opts: { killOnCancel?: boolean } = {},
  ): Promise<CodexSessionView | 'cancelled'> {
    const handle = this.find(agent.session.id, codexSessionId)
    if (handle === undefined) return Promise.resolve('cancelled' as const)
    if (handle.settled) return Promise.resolve(handle.record)
    const awaited = await raceSignal(handle.settlePromise, signal)
    if (awaited !== 'cancelled' || opts.killOnCancel !== true) return awaited
    // Caller aborted a blocking wait: stop the codex work, then report its
    // terminal state. The bound covers the stop's own fallback settle.
    this.killGroup(handle, 'aborted')
    return new Promise<CodexSessionView | 'cancelled'>((resolve) => {
      const timer = setTimeout(() => resolve('cancelled' as const), this.config.killGraceMs + 2500)
      handle.settlePromise.then((record) => {
        clearTimeout(timer)
        resolve(record)
      })
    })
  }

  /** Abort one session (SIGTERM → SIGKILL group). Returns the terminal status. */
  abort(agent: Agent, codexSessionId: string): 'aborted' | 'not-found' {
    const handle = this.find(agent.session.id, codexSessionId)
    if (handle === undefined) return 'not-found'
    if (handle.settled) return handle.record.status === 'aborted' ? 'aborted' : 'not-found'
    this.killGroup(handle, 'aborted')
    return 'aborted'
  }

  /** Snapshot of every codex session of one dsh session, oldest first (bucket + folded history). */
  list(agent: Agent): readonly CodexSessionView[] {
    this.reconcile(agent)
    const bucket = this.bucketOf(String(agent.session.id))
    const merged = new Map<string, CodexSessionView>()
    // Live buckets win; folded history (incl. records from before a restart)
    // fills in everything else.
    for (const handle of bucket.values()) merged.set(handle.record.id, handle.record)
    const folded = this.snapshotReader?.(agent.session)
    if (folded !== undefined) {
      for (const record of folded.sessions) {
        if (!merged.has(record.id)) merged.set(record.id, record)
      }
    }
    return [...merged.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  /** Kill every session of one dsh session (session disposal cleanup). Records stay for terminal state. */
  disposeSession(dshSessionId: string): void {
    const bucket = this.byDshSession.get(dshSessionId)
    if (bucket === undefined) return
    for (const handle of bucket.values()) {
      handle.silent = true // the session is going away; skip the dying-session append
      if (!handle.settled) this.killGroup(handle, 'aborted')
    }
  }

  /** Kill everything (plugin teardown). */
  disposeAll(): void {
    for (const dshSessionId of [...this.byDshSession.keys()]) {
      this.disposeSession(dshSessionId)
    }
  }

  // ---- internals ----

  private validatePrompt(tool: string, prompt: string): void {
    if (prompt.trim().length === 0) {
      throw new Error(`${tool}: prompt must not be empty`)
    }
    if (prompt.length > this.config.maxPromptChars) {
      throw new Error(`${tool}: prompt exceeds maxPromptChars (${this.config.maxPromptChars})`)
    }
  }

  /** Shared budget checks: reconcile stale records, then parallel/session caps. */
  private checkBudget(agent: Agent, timeoutMsArg?: number): { bucket: Map<string, CodexHandle>; timeoutMs: number } {
    this.reconcile(agent)
    if (this.running >= this.config.maxParallel) {
      throw new Error('codex: maxParallel reached — codex_abort running sessions or wait for them to finish')
    }
    const bucket = this.bucketOf(String(agent.session.id))
    const live = [...bucket.values()].filter(h => !h.settled).length
    if (live >= this.config.maxSessionsPerSession) {
      throw new Error(`codex: maxSessionsPerSession (${this.config.maxSessionsPerSession}) reached for this session`)
    }
    const timeoutMs = timeoutMsArg !== undefined
      ? Math.max(0, Math.floor(timeoutMsArg))
      : this.config.defaultTimeoutMs
    return { bucket, timeoutMs }
  }

  /** Build a queued handle; `record` overrides seed the record (cwd/sandbox/parent/kind/…). */
  private newHandle(
    agent: Agent,
    opts: {
      prompt: string
      model?: string
      timeoutMs: number
      record: Partial<CodexSessionView> & { cwd: string; sandbox: CodexSandbox }
    },
  ): CodexHandle {
    const id = `codex-${randomBytes(4).toString('hex')}`
    let resolveSettle!: (record: CodexSessionView) => void
    const settlePromise = new Promise<CodexSessionView>((resolve) => { resolveSettle = resolve })
    return {
      agent,
      record: {
        id,
        status: 'queued',
        prompt: opts.prompt, // already within maxPromptChars
        createdAt: Date.now(),
        transcript: '',
        loop: [],
        timeoutMs: opts.timeoutMs,
        ...(opts.model === undefined ? {} : { model: opts.model }),
        ...opts.record,
      },
      child: null,
      settled: false,
      abortReason: undefined,
      silent: false,
      settlePromise,
      resolveSettle,
      lastEmitAt: 0,
      lastEmitChars: 0,
      timeoutTimer: undefined,
      stopTimers: [],
      transcriptBuf: '',
      lastAnswer: '',
      stderrTail: [],
      loopBuf: [],
      loopSeq: 0,
      toolIndex: new Map(),
      droppedSteps: 0,
      droppedByKind: {},
      oversizedOutputs: 0,
    }
  }

  private bucketOf(dshSessionId: string): Map<string, CodexHandle> {
    let bucket = this.byDshSession.get(dshSessionId)
    if (bucket === undefined) {
      bucket = new Map()
      this.byDshSession.set(dshSessionId, bucket)
    }
    return bucket
  }

  private find(dshSessionId: unknown, codexSessionId: string): CodexHandle | undefined {
    return this.bucketOf(String(dshSessionId)).get(codexSessionId)
  }

  /**
   * After a host restart no child process survives, so any folded record still
   * in `queued`/`running` with no live handle is stale: append an error record
   * once (idempotent — the folded state then carries the terminal marker).
   */
  private reconcile(agent: Agent): void {
    if (this.snapshotReader === undefined) return
    const folded = this.snapshotReader(agent.session)
    if (folded === undefined) return
    const bucket = this.bucketOf(String(agent.session.id))
    const now = Date.now()
    for (const record of folded.sessions) {
      if ((record.status === 'queued' || record.status === 'running') && !bucket.has(record.id)) {
        const start = record.startedAt ?? record.createdAt
        agent.session.append('codex/session', {
          ...record,
          status: 'error',
          error: 'host_restarted',
          finishedAt: now,
          durationMs: now - start,
        })
      }
    }
  }

  /**
   * Bound the retained (settled) history per dsh session; never evict live
   * handles. Eviction is durable: a `codex/evict` tombstone event lets the
   * projection fold drop the ids, so the browser/checkpoint/list all agree.
   */
  private evictRetained(bucket: Map<string, CodexHandle>, agent: Agent): void {
    if (bucket.size <= this.config.maxRetained) return
    const settled = [...bucket.values()]
      .filter(h => h.settled && h.record.finishedAt !== undefined)
      .sort((a, b) => (a.record.finishedAt ?? 0) - (b.record.finishedAt ?? 0))
    const evicted: string[] = []
    while (bucket.size > this.config.maxRetained && settled.length > 0) {
      const oldest = settled.shift()
      if (oldest === undefined) break
      bucket.delete(oldest.record.id)
      evicted.push(oldest.record.id)
    }
    if (evicted.length > 0) {
      agent.session.append('codex/evict', { ids: evicted })
    }
  }

  /** Serialized UTF-8 bytes of the loop window + meta (the real budget gate). */
  private loopBytes(handle: CodexHandle): number {
    return Buffer.byteLength(JSON.stringify({ loop: handle.loopBuf, meta: this.loopMeta(handle) }), 'utf8')
  }

  private loopMeta(handle: CodexHandle): import('./types.js').AgentLoopMeta {
    return {
      droppedSteps: handle.droppedSteps,
      droppedByKind: handle.droppedByKind,
      oversizedOutputs: handle.oversizedOutputs,
      firstRetainedSeq: handle.loopBuf[0]?.seq ?? -1,
    }
  }

  /** Physically evict the oldest COMPLETED steps until both caps hold. */
  private evictLoop(handle: CodexHandle): void {
    while (handle.loopBuf.length > this.config.maxLoopSteps || this.loopBytes(handle) > this.config.maxLoopBytes) {
      let index = handle.loopBuf.findIndex(step => step.kind !== 'tool' || step.status !== 'running')
      if (index === -1) index = 0 // all running: evict the oldest anyway
      const [removed] = handle.loopBuf.splice(index, 1)
      if (removed === undefined) break
      handle.droppedSteps += 1
      handle.droppedByKind[removed.kind] = (handle.droppedByKind[removed.kind] ?? 0) + 1
    }
    // Rebuild the upsert index (indices shift on eviction).
    handle.toolIndex.clear()
    handle.loopBuf.forEach((step, i) => {
      if (step.kind === 'tool' && step.callId !== undefined) handle.toolIndex.set(step.callId, i)
    })
  }

  /** Append one step and refresh the record's window. */
  private pushLoop(handle: CodexHandle, step: Omit<import('./types.js').AgentLoopStep, 'seq' | 'time'> & { time?: number }): void {
    handle.loopBuf.push({
      ...step,
      seq: handle.loopSeq++,
      time: step.time ?? Date.now(),
    })
    this.evictLoop(handle)
    handle.record = { ...handle.record, loop: [...handle.loopBuf], loopMeta: this.loopMeta(handle) }
  }

  /** Upsert one tool row by callId (started/updated/completed share one row). */
  private upsertTool(
    handle: CodexHandle,
    callId: string,
    patch: Partial<import('./types.js').AgentLoopStep> & { kind?: 'tool' },
  ): void {
    const existing = handle.toolIndex.get(callId)
    if (existing !== undefined && handle.loopBuf[existing] !== undefined) {
      const current = handle.loopBuf[existing]
      handle.loopBuf[existing] = { ...current, ...patch, seq: current.seq, time: current.time }
    } else {
      handle.loopBuf.push({
        kind: 'tool',
        callId,
        seq: handle.loopSeq++,
        time: Date.now(),
        ...patch,
      } as import('./types.js').AgentLoopStep)
    }
    this.evictLoop(handle)
    handle.record = { ...handle.record, loop: [...handle.loopBuf], loopMeta: this.loopMeta(handle) }
  }

  /** Emit the current whole record as a session event. */
  private emit(handle: CodexHandle): void {
    handle.lastEmitAt = Date.now()
    handle.lastEmitChars = handle.transcriptBuf.length
    handle.agent.session.append('codex/session', { ...handle.record })
  }

  /** Gate progress emits: at most once per second or per 4KiB of new transcript (on agent-message arrival). */
  private maybeEmit(handle: CodexHandle): void {
    const now = Date.now()
    const delta = handle.transcriptBuf.length - handle.lastEmitChars
    if (now - handle.lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS || delta >= PROGRESS_EMIT_DELTA_CHARS) {
      this.emit(handle)
    }
  }

  /** Spawn `codex -a never exec --json`, feed the prompt on stdin, stream stdout JSONL. */
  private spawnCodex(handle: CodexHandle, args: AskCodexArgs): void {
    this.startChild(handle, [
      '-a', 'never',
      'exec', '--json',
      '--skip-git-repo-check',
      '-C', handle.record.cwd,
      '-s', handle.record.sandbox,
      ...(handle.record.model === undefined ? [] : ['-m', handle.record.model]),
      '-',
    ], args.prompt)
  }

  /** Spawn `codex -a never exec resume <thread>`, feeding the steer message on stdin. */
  private spawnCodexResume(handle: CodexHandle, args: SteerArgs): void {
    // resume inherits the original thread's cwd/sandbox; only --json / model / stdin apply.
    this.startChild(handle, [
      '-a', 'never',
      'exec', 'resume', '--json', '--skip-git-repo-check',
      ...(handle.record.model === undefined ? [] : ['-m', handle.record.model]),
      handle.record.codexId ?? '',
      '-',
    ], args.prompt)
  }

  /** Shared child lifecycle: spawn, stream JSONL, settle on close. */
  private startChild(handle: CodexHandle, argv: string[], prompt: string): void {
    let child: ChildProcess
    try {
      child = spawn(this.config.codexPath, argv, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true, // own process group so abort can kill the whole tree
        cwd: handle.record.cwd,
        env: process.env,
      })
    } catch {
      this.settle(handle, { status: 'error', error: 'spawn-failed' })
      return
    }
    handle.child = child
    this.running += 1
    handle.record = { ...handle.record, status: 'running', startedAt: Date.now() }
    this.emit(handle)

    child.on('error', (error) => {
      this.settle(handle, { status: 'error', error: `spawn-failed: ${error.message}` })
    })

    child.stdout?.setEncoding('utf8')
    let stdoutBuf = ''
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk
      let newline = stdoutBuf.indexOf('\n')
      while (newline !== -1) {
        const line = stdoutBuf.slice(0, newline)
        stdoutBuf = stdoutBuf.slice(newline + 1)
        this.consumeLine(handle, line)
        newline = stdoutBuf.indexOf('\n')
      }
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      handle.stderrTail = [...handle.stderrTail, chunk].slice(-8)
    })

    child.on('close', (code, signal) => {
      if (handle.settled) return
      // Drain a final line that never got a trailing newline.
      if (stdoutBuf.length > 0) {
        this.consumeLine(handle, stdoutBuf)
        stdoutBuf = ''
      }
      if (handle.abortReason !== undefined) {
        // A stop request wins over whatever the process did afterwards:
        // the caller asked for a stop, so report the stop.
        this.settle(handle, { status: 'aborted', error: handle.abortReason, exitCode: code })
        return
      }
      if (code === 0) {
        this.settle(handle, {
          status: 'done',
          exitCode: 0,
          answer: bounded(
            handle.lastAnswer.length > 0 ? handle.lastAnswer : handle.transcriptBuf.trim(),
            this.config.maxTranscriptChars,
          ),
        })
      } else {
        const stderr = handle.stderrTail.join('').trim().slice(-400)
        const prefix = handle.record.kind === 'steer' ? 'resume-failed' : 'codex'
        this.settle(handle, {
          status: 'error',
          exitCode: code,
          error: code === null
            ? `${prefix}: killed by signal ${String(signal)}`
            : `${prefix}: non-zero exit (${code})${stderr.length > 0 ? `: ${stderr}` : ''}`,
        })
      }
    })

    // Feed the prompt on stdin, then close it (codex reads instructions from
    // stdin with `-`). EPIPE arrives as an async 'error' event — WITHOUT a
    // listener it would crash the whole host process; with it, the close
    // handler owns the terminal state.
    const stdin = child.stdin
    if (stdin !== null) {
      stdin.on('error', (error) => {
        handle.stderrTail = [...handle.stderrTail, `stdin: ${error.message}`].slice(-8)
      })
      try {
        stdin.end(prompt)
      } catch {
        // stdin already closed; the close handler owns the outcome.
      }
    }

    if (handle.record.timeoutMs > 0) {
      handle.timeoutTimer = setTimeout(() => {
        this.killGroup(handle, 'timeout')
      }, handle.record.timeoutMs)
    }
  }

  /** Fold one JSONL stdout line into the record. */
  private consumeLine(handle: CodexHandle, line: string): void {
    if (handle.settled) return
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let event: CodexExecEvent
    try {
      event = JSON.parse(trimmed) as CodexExecEvent
    } catch {
      handle.stderrTail = [...handle.stderrTail, `non-json stdout: ${trimmed.slice(0, 200)}`].slice(-8)
      return
    }
    switch (event.type) {
      case 'thread.started': {
        const threadId = event.thread_id
        if (typeof threadId === 'string' && threadId.length > 0) {
          if (handle.record.kind === 'steer' && handle.record.codexId !== undefined && threadId !== handle.record.codexId) {
            // The resumed thread is not the one we asked for: fail loudly rather
            // than silently recording a mismatched continuation.
            this.settle(handle, { status: 'error', error: 'thread-mismatch' })
            break
          }
          if (handle.record.codexId === undefined) {
            handle.record = { ...handle.record, codexId: threadId }
            this.emit(handle)
          }
        }
        break
      }
      case 'turn.started':
        this.pushLoop(handle, { kind: 'turn_start' })
        break
      case 'turn.completed':
        this.pushLoop(handle, { kind: 'turn_end' })
        break
      case 'item.started':
      case 'item.completed': {
        const item = event.item as { type?: string; id?: string; text?: string; message?: string; command?: string; aggregated_output?: string; exit_code?: unknown; status?: string } | undefined
        if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.length > 0) {
          handle.transcriptBuf = `${handle.transcriptBuf}${item.text}\n`.slice(-MAX_TRANSCRIPT_BUF_CHARS)
          handle.lastAnswer = item.text
          handle.record = {
            ...handle.record,
            transcript: bounded(handle.transcriptBuf, this.config.maxTranscriptChars),
          }
          this.pushLoop(handle, { kind: 'message', text: item.text.slice(0, LOOP_TEXT_CAP) })
          this.maybeEmit(handle)
        } else if (item?.type === 'command_execution' && typeof item.id === 'string') {
          // One tool row per item.id, upserted across started/completed.
          if (event.type === 'item.started') {
            this.upsertTool(handle, item.id, {
              tool: 'command_execution',
              status: 'running',
              ...(typeof item.command === 'string' ? { argsPreview: item.command.slice(0, LOOP_ARGS_CAP) } : {}),
              startedAt: Date.now(),
            })
          } else {
            const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : ''
            const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null
            const truncated = output.length > LOOP_OUTPUT_CAP
            this.upsertTool(handle, item.id, {
              tool: 'command_execution',
              status: exitCode === 0 ? 'done' : 'failed',
              outputPreview: bounded(output, LOOP_OUTPUT_CAP),
              exitCode,
              truncated,
              completedAt: Date.now(),
            })
          }
          this.maybeEmit(handle)
        } else if (item !== undefined && (item.type === 'error' || item.type === 'warning')) {
          // CLI diagnostics (deprecations, tool errors) feed the tail, not the loop.
          const message = item.message ?? item.text
          if (typeof message === 'string' && message.length > 0) {
            handle.stderrTail = [...handle.stderrTail, `codex ${item.type}: ${message.slice(0, 200)}`].slice(-8)
          }
        }
        break
      }
      default:
        // turn.started / turn.completed / usage / custom tool items — not surfaced in v1.
        break
    }
  }

  /**
   * The single terminal-state guard. `update` is applied to the record, the
   * final event is emitted, the settle promise resolves, and the concurrency
   * slot frees. Idempotent; the slot release and promise resolve are
   * guaranteed even if the final append throws (dying session).
   */
  private settle(handle: CodexHandle, update: Partial<CodexSessionView>): void {
    if (handle.settled) return
    handle.settled = true
    try {
      const finishedAt = Date.now()
      handle.record = {
        ...handle.record,
        ...update,
        status: update.status ?? handle.record.status,
        finishedAt,
        durationMs: finishedAt - handle.record.createdAt,
        transcript: bounded(handle.transcriptBuf, this.config.maxTranscriptChars),
      }
      if (!handle.silent) {
        try {
          this.emit(handle)
        } catch (error) {
          handle.stderrTail = [...handle.stderrTail, `terminal append failed: ${String(error)}`].slice(-8)
        }
      }
    } finally {
      if (handle.timeoutTimer !== undefined) clearTimeout(handle.timeoutTimer)
      for (const timer of handle.stopTimers) clearTimeout(timer)
      handle.stopTimers = []
      this.running = Math.max(0, this.running - 1)
      handle.resolveSettle(handle.record)
    }
  }

  /** Stop a session: SIGTERM the process group, then SIGKILL after the grace period. */
  private killGroup(handle: CodexHandle, reason: 'aborted' | 'timeout'): void {
    if (handle.settled) return
    // First-cause-wins: the first stop request names the terminal status.
    if (handle.abortReason === undefined) handle.abortReason = reason
    const child = handle.child
    const term = (): void => {
      if (child === null || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        try { child.kill('SIGTERM') } catch { /* already gone */ }
      }
    }
    term()
    handle.stopTimers.push(setTimeout(() => {
      if (child === null || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }, this.config.killGraceMs))
    // Bounded fallback: if the child never emits close (wedged), settle anyway.
    handle.stopTimers.push(setTimeout(() => {
      if (!handle.settled) {
        this.settle(handle, { status: 'aborted', error: reason, exitCode: null })
      }
    }, this.config.killGraceMs + 2000))
  }
}
