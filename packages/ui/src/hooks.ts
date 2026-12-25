import { useEffect, useState } from "react";

export type ThemeMode = import("@qbase/core/daemon-protocol").ThemePreference;
export type ResolvedTheme = "light" | "dark";

const THEME_KEY = "qbase.theme";

function readTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {}
  return "system";
}

function readSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(mode: ThemeMode) {
  const root = document.documentElement;
  if (mode === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
}

export function useTheme(syncStorage = true): [ThemeMode, (mode: ThemeMode, cache?: boolean) => void] {
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const initial = readTheme();
    applyTheme(initial);
    return initial;
  });

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!syncStorage) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY) {
        const next = readTheme();
        setThemeState(next);
        applyTheme(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [syncStorage]);

  function setTheme(mode: ThemeMode, cache = true) {
    setThemeState(mode);
    applyTheme(mode);
    if (!cache) return;
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {}
  }

  return [theme, setTheme];
}

export function useResolvedTheme(mode: ThemeMode): ResolvedTheme {
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(readSystemTheme);

  useEffect(() => {
    if (mode !== "system") return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemTheme(mq.matches ? "dark" : "light");
    const onChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [mode]);

  return mode === "system" ? systemTheme : mode;
}
