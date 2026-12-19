/**
 * `agent-framework/followup` — next-message prediction for a caller's composer.
 *
 * A prediction is one model call outside the loop, so it lives at its own entry
 * point: importing the core does not load it, and it has no dependency beyond
 * the core.
 */

export {
  suggestFollowups,
  type FollowupOptions,
  type FollowupResult,
  type SuggestFollowupsOptions,
} from "./runtime/followup-suggestions.js";
