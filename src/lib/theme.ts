export const THEME_CHANGED_EVENT = "theme-changed";
export const THEME_STORAGE_KEY = "agent-switcher-theme";
const LEGACY_THEME_STORAGE_KEY = "codex-switcher-theme";

export type ThemeMode = "light" | "dark";

export function readStoredTheme(): ThemeMode {
  if (typeof window === "undefined") return "light";
  try {
    const stored =
      window.localStorage.getItem(THEME_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY);
    return stored === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function applyTheme(theme: ThemeMode): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function syncThemeFromStorage(): void {
  applyTheme(readStoredTheme());
}
