import { useEffect, useState } from "react";
import type { Client } from "./client";

export type ThemeMode = "system" | "light" | "dark";

const THEME_KEY = "qbase.theme";

function readTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {}
  return "system";
}

function applyTheme(mode: ThemeMode) {
  const root = document.documentElement;
  if (mode === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
}

export function useTheme(): [ThemeMode, (mode: ThemeMode) => void] {
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const initial = readTheme();
    applyTheme(initial);
    return initial;
  });

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY) {
        const next = readTheme();
        setThemeState(next);
        applyTheme(next);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  function setTheme(mode: ThemeMode) {
    setThemeState(mode);
    applyTheme(mode);
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {}
  }

  return [theme, setTheme];
}

export function useRead<T>(client: Client, path: string, decode: (value: unknown) => T, revision: number) {
  const [state, set] = useState<{ path: string; data?: T; error?: string }>({ path: "" });
  useEffect(() => {
    if (!path || !client.isActive()) return;
    const c = new AbortController();
    client.read(path, decode, c.signal).then(
      (data) => {
        if (!c.signal.aborted) set({ path, data });
      },
      (e) => {
        if (!c.signal.aborted) {
          set((prev) => (prev.path === path && prev.data !== undefined && !client.isActive() ? prev : { path, error: String(e) }));
        }
      },
    );
    return () => c.abort();
  }, [path, revision, client, decode]);
  return state.path === path ? state : { path };
}
