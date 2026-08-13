#!/usr/bin/env node
/**
 * Stand-in for `codex -a never exec --json` used by the manager tests.
 *
 * Emits the REAL codex-cli 0.146.0 exec --json event vocabulary (verified
 * against a live run). Uses process.exitCode + natural exit so stdout/stderr
 * fully drain before the process ends (process.exit() would truncate pending
 * async writes and make the tests flaky).
 *
 * Reads the prompt from stdin (the manager pipes it with `-`). Env control:
 *   FAKE_CODEX_FAIL=1          — write to stderr and exit 3
 *   FAKE_CODEX_EXIT_EARLY=1    — exit 1 immediately without reading stdin
 *   FAKE_CODEX_DELAY_MS=<n>    — delay between messages (default 50)
 */

let prompt = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { prompt += chunk })
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_EXIT_EARLY === '1') {
    process.exitCode = 1
    return // natural exit; stdin never consumed → EPIPE on the writer side
  }
  const fail = process.env.FAKE_CODEX_FAIL === '1'
  const resumed = process.argv.includes('resume')
  const mismatch = process.env.FAKE_CODEX_THREAD_MISMATCH === '1'
  const delay = Number(process.env.FAKE_CODEX_DELAY_MS ?? '50')
  const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
  emit({ type: 'thread.started', thread_id: mismatch ? '019f-OTHER-THREAD' : '019fe4aa-4adf-71a3-9ee8-9b28fbd87043' })
  if (fail) {
    process.stderr.write('boom from fake codex\n')
    setTimeout(() => { process.exitCode = 3 }, delay)
    return
  }
  emit({ type: 'turn.started' })
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: resumed ? 'resumed: first message' : 'first message' } })
  emit({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'echo hi' } })
  emit({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi\n', exit_code: 0, status: 'success' } })
  setTimeout(() => {
    emit({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: resumed ? 'final answer (resumed)' : 'final answer' } })
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4 } })
    process.exitCode = 0
  }, delay)
})
