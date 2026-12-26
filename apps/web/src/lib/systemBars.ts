import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { useEffect } from 'react';
import { createStore } from './store';
import { useResolvedTheme } from './theme';

/** How many things that are dark in both themes fill the screen now. */
const darkScreens = createStore(0);

/** While `active`, the bars' icons are light, for something dark behind them in both themes. */
export function useDarkSystemBars(active: boolean) {
  useEffect(() => {
    if (!active) return;
    darkScreens.set(darkScreens.get() + 1);
    return () => darkScreens.set(darkScreens.get() - 1);
  }, [active]);
}

/**
 * Status and navigation bar icons follow the app's theme rather than the OS theme,
 * which differ when the user picks one in Settings.
 */
export function useSystemBarsStyle() {
  const theme = useResolvedTheme();
  const isDark = darkScreens.use() > 0 || theme === 'dark';
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    void SystemBars.setStyle({
      style: isDark ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
    }).catch(() => {});
  }, [isDark]);
}
