// A denied or full browser store must still allow a preference or a session
// to change for the lifetime of the current tab.
export function storedValue(key: string, storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = () => window.localStorage) {
  let pending: string | null | undefined;
  function write(value: string | null) {
    try {
      if (value === null) storage().removeItem(key);
      else storage().setItem(key, value);
      pending = undefined;
    } catch { pending = value; }
  }
  return {
    get() {
      if (pending !== undefined) return pending;
      try { return storage().getItem(key); } catch { return null; }
    },
    set: (value: string) => write(value),
    clear: () => write(null)
  };
}
