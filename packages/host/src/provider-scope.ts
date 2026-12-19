import { AsyncLocalStorage } from "node:async_hooks"

const providerScope = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * Returns the provider IDs allowed to load during `ModelRuntime.create`, or
 * `undefined` when the full built-in catalog is requested.
 */
export function activeProviderFilter(): ReadonlySet<string> | undefined {
  return providerScope.getStore()
}

/**
 * Scopes built-in provider instantiation inside `fn` to `providers`. Unbundled
 * test runs ignore this; the production bundle reads it from its lazy provider
 * catalog so commands only load the providers they can actually use.
 */
export function withProviderFilter<T>(
  providers: ReadonlySet<string> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return providers === undefined ? fn() : providerScope.run(providers, fn)
}
