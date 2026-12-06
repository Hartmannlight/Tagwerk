export type Theme = "light" | "dark" | "system";

export function currentTheme(): Theme {
  return (localStorage.getItem("tw.theme") as Theme | null) ?? "system";
}

export function applyTheme(t: Theme = currentTheme()) {
  const dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function toggleTheme() {
  const dark = document.documentElement.classList.contains("dark");
  const next: Theme = dark ? "light" : "dark";
  localStorage.setItem("tw.theme", next);
  applyTheme(next);
}
