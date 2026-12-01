import { useState, useCallback, useEffect } from 'react';
import { createFavoriteStore, isFavoriteKey } from '../lib/favoriteStore';

const store = createFavoriteStore(() => window.localStorage);

export function useFavorites() {
  const [favorites, setFavorites] = useState(store.list);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (isFavoriteKey(event.key)) setFavorites(store.list());
    };
    window.addEventListener('storage', sync);
    setFavorites(store.list());
    return () => window.removeEventListener('storage', sync);
  }, []);

  const toggleFavorite = useCallback((id: string) => {
    store.save(id, !favorites.includes(id));
    setFavorites(store.list());
  }, [favorites]);

  const resolveAliases = useCallback((stories: { id: string; legacyIds?: string[] }[]) => {
    const aliases = new Map<string, string | null>();
    for (const story of stories) for (const id of story.legacyIds ?? []) {
      aliases.set(id, !aliases.has(id) || aliases.get(id) === story.id ? story.id : null);
    }
    if (aliases.size && store.resolveAliases(aliases)) setFavorites(store.list());
  }, []);

  const isFavorite = useCallback((id: string) => favorites.includes(id), [favorites]);
  return { favorites, toggleFavorite, isFavorite, resolveAliases };
}
