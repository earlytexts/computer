/**
 * Memoised loaders for the serve side's lazily read tables: once per instance
 * (`once`), or per key under a small LRU (`lru`). A failed load is never kept,
 * so a transient read error costs one request, not the rest of the instance's
 * life.
 */

/**
 * A memoised async thunk: the first call starts the work and every call shares
 * it. A failure is not memoised, so a transient read error costs one request,
 * not the rest of the isolate's life.
 */
export const once = <T>(load: () => Promise<T>): () => Promise<T> => {
  let cached: Promise<T> | undefined;
  return () =>
    cached ??= load().catch((error) => {
      cached = undefined;
      throw error;
    });
};

/**
 * A memoised loader under a small LRU: the first call for a key starts the
 * load and later calls share it, most recently used kept. A failed load is
 * dropped, so the next request retries it.
 */
export const lru = <T>(max: number) => {
  const cache = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key); // reinsert as most-recently-used
      cache.set(key, cached);
      return cached;
    }
    const loading = load();
    loading.catch(() => cache.delete(key));
    cache.set(key, loading);
    while (cache.size > max) cache.delete(cache.keys().next().value!);
    return loading;
  };
};
