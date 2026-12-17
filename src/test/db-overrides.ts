// Test helper (not a test file). Wraps a real PrismaClient so a test can
// replace one model method ("participant.findUnique") or a client method
// ("$transaction") for a single call, e.g. to feed an action a stale read.
//
// vi.spyOn on Prisma model delegates is unreliable: the methods are created
// lazily, and mockRestore can leave the property undefined for later tests.
// Clear the overrides in afterEach.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => unknown;
export type DbOverrides = Map<string, Fn>;

export function withOverrides<T extends object>(client: T, overrides: DbOverrides): T {
  return new Proxy(client, {
    get(target, prop) {
      const value = (target as Record<PropertyKey, unknown>)[prop];
      if (typeof prop !== "string") return value;
      const own = overrides.get(prop);
      if (own) return own;
      if (value !== null && typeof value === "object") {
        return new Proxy(value, {
          get(model, method) {
            const override = typeof method === "string" ? overrides.get(`${prop}.${method}`) : undefined;
            return override ?? (model as Record<PropertyKey, unknown>)[method];
          },
        });
      }
      return typeof value === "function" ? (value as Fn).bind(target) : value;
    },
  });
}

/** Replace `key` for its next call only. */
export function overrideOnce(overrides: DbOverrides, key: string, fn: Fn): void {
  overrides.set(key, (...args) => {
    overrides.delete(key);
    return fn(...args);
  });
}
