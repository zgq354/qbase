import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import { CAPABILITIES, hasDaemonCapability, type UserPreferences, type UserPreferencesPatch } from "@qbase/core/daemon-protocol";
import type { Client } from "../client";
import { qbaseKeys } from "./queries.ts";

export function supportsPreferences(client?: Client) {
  return hasDaemonCapability(client?.initialHealth, CAPABILITIES.HTTP_PREFERENCES_V1);
}
export function supportsPassiveUpdateCheck(client?: Client) {
  return hasDaemonCapability(client?.initialHealth, CAPABILITIES.UPDATE_PASSIVE_CHECK);
}

export function connectPreferences(client: Client, cache: QueryClient, initial: UserPreferences,
  apply: (value: UserPreferences) => void, failed: () => void) {
  if (!supportsPreferences(client)) return;
  const queryKey = qbaseKeys.preferences;
  const observer = new QueryObserver(cache, {
    queryKey,
    queryFn: ({ signal }) => client.preferences(AbortSignal.any([signal, AbortSignal.timeout(5000)])),
  });
  let committed = initial;
  let pending = 0;
  let active = true;
  let queue = Promise.resolve();
  function receive() {
    const data = observer.getCurrentResult().data;
    if (data && !pending && data !== committed) {
      committed = data;
      apply(data);
    }
  }
  const unsubscribe = observer.subscribe(receive);
  receive();
  return {
    close() {
      active = false;
      unsubscribe();
    },
    save(patch: UserPreferencesPatch) {
      if (client.scope !== "read_write" || !client.isActive()) return;
      pending++;
      void cache.cancelQueries({ queryKey });
      // Keep later optimistic edits visible until all earlier replies have settled.
      queue = queue.then(async () => {
        try {
          committed = await client.preferences(AbortSignal.timeout(10000), patch);
        } catch {
          if (active) failed();
        } finally {
          if (pending === 1 && active) {
            // Query 可能复用已有字段并返回新对象。写入缓存期间仍屏蔽同步通知。
            committed = cache.setQueryData<UserPreferences>(queryKey, committed) ?? committed;
          }
          if (--pending === 0 && active) {
            apply(committed);
            void cache.invalidateQueries({ queryKey });
          }
        }
      });
      return queue;
    },
  };
}
