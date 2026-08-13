/**
 * Tool-contract tests for call_codex / codex_status / codex_abort.
 *
 * These import @deepseek-ai/dsh-tools at runtime, which resolves only inside
 * the harness — the runner (scripts/test.mjs) probes and skips this file
 * standalone, so it must also skip itself gracefully when the import fails.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defineAskCodexTool, defineCodexAbortTool, defineCodexStatusTool, defineCodexSteerTool } from '../src/tools.js'
import type { CodexToolResult } from '../src/types.js'
import { CodexSessionManager } from '../src/codex-manager.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

function fakeSession(): Session {
  return {
    id: 'sess-1' as Session['id'],
    events: [],
    seq: 0,
    header: { createdAt: Date.now(), cwd: '/tmp' },
    append: () => ({}),
  } as Session
}

function fakeAgent(): Agent {
  const session = fakeSession()
  return { id: 'agent-1', session, whenIdle: async () => {} } as Agent
}

const agent = fakeAgent()
const ctx = { agents: { roots: () => [agent], list: () => [agent], get: () => undefined } }
const manager = new CodexSessionManager(ctx as never, {
  codexPath: FAKE_CODEX,
  defaultSandbox: 'read-only',
  defaultTimeoutMs: 0,
  maxParallel: 3,
  maxSessionsPerSession: 8,
  maxRetained: 16,
  maxPromptChars: 4096,
  maxTranscriptChars: 64 * 1024,
  maxLoopSteps: 64,
  maxLoopBytes: 16 * 1024,
  allowedAgents: 'roots',
  killGraceMs: 200,
})
const exec = { agent, signal: new AbortController().signal } as never

test('call_codex async returns started immediately', async () => {
  const tool = defineAskCodexTool(manager)
  const result = await tool.execute({ prompt: 'hi', mode: 'async' } as never, exec) as CodexToolResult
  assert.equal(result.status, 'started')
  assert.ok(String(result.codex_session_id).startsWith('codex-'))
})

test('call_codex block waits and returns the final answer', async () => {
  const tool = defineAskCodexTool(manager)
  const result = await tool.execute({ prompt: 'hi', mode: 'block' } as never, exec) as CodexToolResult
  assert.equal(result.status, 'completed')
  assert.equal(result.answer, 'final answer')
})

test('codex_status lists sessions', async () => {
  const tool = defineCodexStatusTool(manager)
  const result = await tool.execute({} as never, exec) as CodexToolResult
  assert.equal(result.status, 'list')
  assert.ok(Array.isArray(result.codex_sessions))
})

test('codex_abort aborts a known session', async () => {
  const ask = defineAskCodexTool(manager)
  const started = await ask.execute({ prompt: 'hi', mode: 'async' } as never, exec) as Extract<CodexToolResult, { status: 'started' }>
  const tool = defineCodexAbortTool(manager)
  const result = await tool.execute({ codex_session_id: started.codex_session_id } as never, exec) as CodexToolResult
  assert.equal(result.status, 'aborted')
})

test('call_codex with unknown codex_session_id returns not-found', async () => {
  const tool = defineAskCodexTool(manager)
  const result = await tool.execute({ prompt: 'hi', mode: 'block', codex_session_id: 'codex-nope' } as never, exec) as CodexToolResult
  assert.equal(result.status, 'not-found')
})

test('codex_abort declares isConcurrencySafe', () => {
  const tool = defineCodexAbortTool(manager)
  assert.equal(tool.isConcurrencySafe?.({ codex_session_id: 'codex-x' } as never), true)
})

test('all three tools enforce the root fence (non-root agent denied)', async () => {
  const subagent = { id: 'agent-sub', session: fakeSession(), whenIdle: async () => {} } as Agent
  const ctxRoot = { agents: { roots: () => [agent], list: () => [agent, subagent], get: () => undefined } }
  const m = new CodexSessionManager(ctxRoot as never, {
    codexPath: FAKE_CODEX,
    defaultSandbox: 'read-only',
    defaultTimeoutMs: 0,
    maxParallel: 3,
    maxSessionsPerSession: 8,
    maxRetained: 16,
    maxPromptChars: 4096,
    maxTranscriptChars: 16 * 1024,
    maxLoopSteps: 64,
  maxLoopBytes: 16 * 1024,
    allowedAgents: 'roots',
    killGraceMs: 200,
  })
  const subExec = { agent: subagent, signal: new AbortController().signal } as never

  const ask = defineAskCodexTool(m)
  const asked = await ask.execute({ prompt: 'hi', mode: 'async' } as never, subExec) as CodexToolResult
  assert.equal(asked.status, 'error')
  assert.equal(asked.error, 'agent-not-allowed')

  const status = defineCodexStatusTool(m)
  const listed = await status.execute({} as never, subExec) as CodexToolResult
  assert.equal(listed.status, 'list')
  assert.deepEqual(listed.codex_sessions, [])

  const abort = defineCodexAbortTool(m)
  const aborted = await abort.execute({ codex_session_id: 'codex-x' } as never, subExec) as CodexToolResult
  assert.equal(aborted.status, 'not-found')
})

test('codex_steer async returns started with parent linkage', async () => {
  const ask = defineAskCodexTool(manager)
  const parent = await ask.execute({ prompt: 'original', mode: 'block' } as never, exec) as CodexToolResult
  assert.equal(parent.status, 'completed')
  const steer = defineCodexSteerTool(manager)
  const result = await steer.execute({ codex_session_id: parent.codex_session_id, prompt: 'redirect', mode: 'async' } as never, exec) as CodexToolResult
  assert.equal(result.status, 'started')
  assert.equal(result.parent, parent.codex_session_id)
  assert.equal(result.kind, 'steer')
})

test('codex_steer block waits for the resumed answer', async () => {
  const ask = defineAskCodexTool(manager)
  const parent = await ask.execute({ prompt: 'original', mode: 'block' } as never, exec) as CodexToolResult
  assert.equal(parent.status, 'completed')
  const steer = defineCodexSteerTool(manager)
  const result = await steer.execute({ codex_session_id: parent.codex_session_id, prompt: 'redirect', mode: 'block' } as never, exec) as CodexToolResult
  assert.equal(result.status, 'completed')
  assert.ok(result.answer.includes('resumed'))
})

test('codex_steer enforces the root fence', async () => {
  const subagent = { id: 'agent-sub', session: fakeSession(), whenIdle: async () => {} } as Agent
  const ctxRoot = { agents: { roots: () => [agent], list: () => [agent, subagent], get: () => undefined } }
  const m = new CodexSessionManager(ctxRoot as never, {
    codexPath: FAKE_CODEX,
    defaultSandbox: 'read-only',
    defaultTimeoutMs: 0,
    maxParallel: 3,
    maxSessionsPerSession: 8,
    maxRetained: 16,
    maxPromptChars: 4096,
    maxTranscriptChars: 16 * 1024,
    maxLoopSteps: 64,
  maxLoopBytes: 16 * 1024,
    allowedAgents: 'roots',
    killGraceMs: 200,
  })
  const subExec = { agent: subagent, signal: new AbortController().signal } as never
  const steer = defineCodexSteerTool(m)
  const result = await steer.execute({ codex_session_id: 'codex-x', prompt: 'go', mode: 'async' } as never, subExec) as CodexToolResult
  assert.equal(result.status, 'error')
  assert.equal(result.error, 'agent-not-allowed')
})
