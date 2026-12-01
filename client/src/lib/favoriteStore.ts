export const LEGACY_FAVORITES_KEY = 'game_pulse_favorites';
const PREFIX = LEGACY_FAVORITES_KEY + ':event:';
export const isFavoriteKey = (key: string | null) => key === null || key === LEGACY_FAVORITES_KEY || key.startsWith(PREFIX);

type StorageAccess = () => Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

function legacyIds(raw: string | null): string[] {
  try {
    const values: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(values) ? [...new Set(values.filter((value): value is string => typeof value === 'string'))] : [];
  } catch { return []; }
}

// Existing bookmarks keep their ordering. New writes affect only the chosen event,
// so different tabs never have to replace one another's lists.
export function createFavoriteStore(storage: StorageAccess) {
  let initial = new Set<string>();
  let persisted = new Map<string, number>();
  const unsaved = new Map<string, number>();

  function entries() {
    try {
      const db = storage();
      const legacy = legacyIds(db.getItem(LEGACY_FAVORITES_KEY));
      const next = new Map(legacy.map((id, index) => [id, index + 1]));
      for (let n = 0; n < db.length; n++) {
        const key = db.key(n);
        if (!key?.startsWith(PREFIX)) continue;
        const rank = Number(db.getItem(key));
        if (Number.isFinite(rank)) next.set(key.slice(PREFIX.length), rank);
      }
      initial = new Set(legacy);
      persisted = next;
    } catch { /* Use the most recent readable snapshot in this tab. */ }
    return new Map([...persisted, ...unsaved]);
  }

  function set(id: string, rank: number, retainInTab = true) {
    const key = PREFIX + id;
    try {
      if (rank === 0 && !initial.has(id)) storage().removeItem(key);
      else storage().setItem(key, String(rank));
      persisted.set(id, rank);
      unsaved.delete(id);
      return true;
    } catch {
      if (retainInTab) unsaved.set(id, rank);
      return false;
    }
  }

  return {
    list() {
      return [...entries()].filter(([, rank]) => rank > 0)
        .sort(([a, x], [b, y]) => x - y || a.localeCompare(b)).map(([id]) => id);
    },
    save(id: string, selected: boolean) {
      const current = entries().get(id);
      if (selected !== Boolean(current)) set(id, selected ? Date.now() : 0);
    },
    resolveAliases(aliases: Map<string, string | null>) {
      const current = entries();
      let changed = false;
      for (const [previous, target] of aliases) {
        const rank = current.get(previous);
        if (!rank || !target || previous === target) continue;
        const earliest = Math.min(rank, current.get(target) || rank);
        // Keep the durable legacy ID if its replacement cannot be persisted.
        if (!set(target, earliest, false)) continue;
        current.set(target, earliest);
        set(previous, 0);
        changed = true;
      }
      return changed;
    }
  };
}
