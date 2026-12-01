import { useState, useEffect } from 'react';
import { isTheme, type Theme } from '../constants';
import { storedValue } from '../lib/storedValue';

const preference = storedValue('game_pulse_theme');

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const requestedTheme = new URLSearchParams(window.location.search).get('theme');
    if (isTheme(requestedTheme)) return requestedTheme;

    const storedTheme = preference.get();
    return isTheme(storedTheme) ? storedTheme : 'dark';
  });

  useEffect(() => {
    preference.set(theme);
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === 'light' ? 'light' : 'dark';
  }, [theme]);

  return { theme, setTheme } as const;
}
