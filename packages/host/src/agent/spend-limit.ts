/**
 * What providers send when the account behind an API key has no credits left
 * or has reached a spending limit. A plain rate limit matches none of them.
 * The most specific come first, since the first match is the one logged.
 */
const MARKERS = [
  // OpenAI
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
  // Anthropic
  "enforced_spend_limit_reached",
  "reached your specified api usage limits",
  "credit balance is too low",
  "billing_error",
  // OpenRouter
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
  "openrouter_key_limit",
] as const

/** HTTP 402 at the start of an SDK error, not a number in its body. */
const PAYMENT_REQUIRED = /^(?:[^(]{1,80} API error \()?402\b/

/** OpenRouter's 402 while other requests hold the budget. It clears itself. */
const IN_FLIGHT = "openrouter_in_flight_budget"

/**
 * Names the spent credits or spending limit behind a model error, or
 * undefined for any other error. The name is one of this file's own strings,
 * so it is safe to log where the provider's message is not.
 */
export function spendLimitOf(error: string): string | undefined {
  const text = error.toLowerCase()
  if (text.includes(IN_FLIGHT)) return undefined
  return (
    MARKERS.find((marker) => text.includes(marker)) ??
    (PAYMENT_REQUIRED.test(error) ? "payment_required" : undefined)
  )
}
