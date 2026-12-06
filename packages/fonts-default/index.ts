// Bundled SIL-OFL fonts (spec 4.7). Registered as font assets on first hub start.
export interface BundledFont {
  file: string;
  family: string;
  weight: number;
  style: "normal" | "italic";
}

export const BUNDLED_FONTS: BundledFont[] = [
  { file: "Inter_400Regular.ttf", family: "Inter", weight: 400, style: "normal" },
  { file: "Inter_500Medium.ttf", family: "Inter", weight: 500, style: "normal" },
  { file: "Inter_600SemiBold.ttf", family: "Inter", weight: 600, style: "normal" },
  { file: "Inter_700Bold.ttf", family: "Inter", weight: 700, style: "normal" },
  { file: "Inter_800ExtraBold.ttf", family: "Inter", weight: 800, style: "normal" },
  { file: "Inter_400Regular_Italic.ttf", family: "Inter", weight: 400, style: "italic" },
  { file: "Inter_700Bold_Italic.ttf", family: "Inter", weight: 700, style: "italic" },
  { file: "JetBrainsMono_400Regular.ttf", family: "JetBrains Mono", weight: 400, style: "normal" },
  { file: "JetBrainsMono_700Bold.ttf", family: "JetBrains Mono", weight: 700, style: "normal" },
  { file: "NotoSans_400Regular.ttf", family: "Noto Sans", weight: 400, style: "normal" },
  { file: "NotoSans_700Bold.ttf", family: "Noto Sans", weight: 700, style: "normal" },
  { file: "NotoSansSymbols2_400Regular.ttf", family: "Noto Sans Symbols 2", weight: 400, style: "normal" },
  { file: "NotoEmoji_400Regular.ttf", family: "Noto Emoji", weight: 400, style: "normal" },
];

export const FALLBACK_FAMILIES = ["Noto Sans", "Noto Sans Symbols 2", "Noto Emoji"] as const;
