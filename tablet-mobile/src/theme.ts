/**
 * ============================================================================
 *  theme.ts — BIOBRIDGE design tokens shared across the Work Tablet Station
 * ============================================================================
 */

import type { TextStyle, ViewStyle } from "react-native";

export const COLORS = {
  background: "#0a0a0a",
  panel: "#121218",
  panelDeep: "#0d0d12",
  border: "#2b2b38",
  borderSoft: "rgba(255, 255, 255, 0.08)",
  neon: "#00e676",
  neonSoft: "rgba(0, 230, 118, 0.14)",
  neonBorder: "rgba(0, 230, 118, 0.45)",
  white: "#f4f4f7",
  textMuted: "#b9b3c6",
  textFaint: "#7d748f",
  idle: "#6e6781",
  danger: "#ff5c5c",
  dangerSoft: "rgba(255, 92, 92, 0.14)",
  dangerBorder: "rgba(255, 92, 92, 0.4)",
  amber: "#ffb300",
  amberSoft: "rgba(255, 179, 0, 0.14)",
  amberBorder: "rgba(255, 179, 0, 0.45)",
  cyan: "#38bdf8",
  cyanSoft: "rgba(56, 189, 248, 0.14)",
  cyanBorder: "rgba(56, 189, 248, 0.45)",
  black: "#000000",
} as const;

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const RADIUS = {
  sm: 10,
  md: 14,
  lg: 20,
  xl: 24,
  pill: 999,
} as const;

export const FONT = {
  tiny: 11,
  caption: 12,
  small: 13,
  body: 15,
  title: 18,
  heading: 24,
  display: 30,
} as const;

export const GLOW: ViewStyle = {
  shadowColor: COLORS.neon,
  shadowOpacity: 0.35,
  shadowRadius: 16,
  shadowOffset: { width: 0, height: 0 },
  elevation: 5,
};

export const AMBER_GLOW: ViewStyle = {
  shadowColor: COLORS.amber,
  shadowOpacity: 0.3,
  shadowRadius: 16,
  shadowOffset: { width: 0, height: 0 },
  elevation: 5,
};

export const TEXT = {
  display: { fontSize: FONT.display, fontWeight: "700", color: COLORS.white } as TextStyle,
  heading: { fontSize: FONT.heading, fontWeight: "700", color: COLORS.white } as TextStyle,
  title: { fontSize: FONT.title, fontWeight: "600", color: COLORS.white } as TextStyle,
  body: { fontSize: FONT.body, color: COLORS.textMuted } as TextStyle,
  label: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.4,
    textTransform: "uppercase",
    color: COLORS.textFaint,
  } as TextStyle,
  caption: { fontSize: FONT.caption, color: COLORS.textFaint } as TextStyle,
} as const;
