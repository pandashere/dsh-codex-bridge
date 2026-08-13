/**
 * Browser half of dsh-codex-bridge: registers the Codex tab into the
 * conversation view ring (conversation.view slot), on par with Chat and
 * Trajectory. The component observes the current session's codex sessions
 * through the framework's useProjection('codex/sessions') hook — the host
 * pushes whole-value projection frames, so no client→host channel is needed.
 */

import type { Context } from '@deepseek-ai/cordis'
import { CodexView } from './CodexView.js'

/** Required services: the slot system (runtime provides `slots`). */
export const inject = ['slots']

/**
 * Browser plugin body: register the codex view tab. The registration rides
 * the slot service's effect wrapper, so plugin unload removes the tab.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'codex',
    order: 20, // after chat (default 0) and trajectory (10)
    label: 'Codex',
  }, CodexView))
}
