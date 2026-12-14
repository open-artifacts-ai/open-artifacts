import type { Env } from "./env.js";

// A stable identity shared by this workspace's env, retry proxy and OAuth
// copies. Never use a request-global "current tenant" (DO RPC loses it).
export const INSTALL_SCOPE = Symbol("install cache scope");

export function installCache<T extends object>(create: () => T) {
  const single = create();
  const shared = new WeakMap<object, T>();
  return (env?: Env & { [INSTALL_SCOPE]?: object }): T => {
    const scope = env?.[INSTALL_SCOPE];
    if (!scope) return single;
    let value = shared.get(scope);
    if (!value) {
      value = create();
      shared.set(scope, value);
    }
    return value;
  };
}
