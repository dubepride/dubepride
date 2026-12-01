import React from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { AMBER_GLOW, COLORS, FONT, GLOW, RADIUS, SPACING } from "@/theme";

export type ButtonVariant = "neon" | "amber" | "cyan" | "soft" | "ghost" | "danger";

export interface PrimaryButtonProps {
  label: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  variant?: ButtonVariant;
  style?: StyleProp<ViewStyle>;
}

export function PrimaryButton({
  label,
  onPress,
  loading = false,
  disabled = false,
  variant = "neon",
  style,
}: PrimaryButtonProps): React.ReactElement {
  const inert = disabled || loading;
  const solid = variant === "neon" || variant === "amber" || variant === "cyan";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: inert, busy: loading }}
      onPress={onPress}
      disabled={inert}
      style={({ pressed }) => [
        styles.base,
        variant === "neon" && styles.neon,
        variant === "neon" && !inert && GLOW,
        variant === "amber" && styles.amber,
        variant === "amber" && !inert && AMBER_GLOW,
        variant === "cyan" && styles.cyan,
        variant === "soft" && styles.soft,
        variant === "ghost" && styles.ghost,
        variant === "danger" && styles.danger,
        inert && styles.disabled,
        pressed && !inert && styles.pressed,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator
          color={solid ? COLORS.background : COLORS.neon}
          size="small"
        />
      ) : (
        <Text
          style={[
            styles.label,
            solid ? styles.labelDark : styles.labelLight,
            variant === "soft" && styles.labelNeon,
            variant === "danger" && styles.labelDanger,
          ]}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: 54,
    borderRadius: RADIUS.md,
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.md,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "transparent",
  },
  neon: {
    backgroundColor: COLORS.neon,
    borderColor: COLORS.neonBorder,
  },
  amber: {
    backgroundColor: COLORS.amber,
    borderColor: COLORS.amberBorder,
  },
  cyan: {
    backgroundColor: COLORS.cyan,
    borderColor: COLORS.cyanBorder,
  },
  soft: {
    backgroundColor: COLORS.neonSoft,
    borderColor: COLORS.neonBorder,
  },
  ghost: {
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    borderColor: COLORS.border,
  },
  danger: {
    backgroundColor: COLORS.dangerSoft,
    borderColor: COLORS.dangerBorder,
  },
  disabled: {
    opacity: 0.42,
  },
  pressed: {
    transform: [{ scale: 0.985 }],
    opacity: 0.92,
  },
  label: {
    fontSize: FONT.body,
    fontWeight: "800",
    letterSpacing: 1.4,
    textTransform: "uppercase",
    textAlign: "center",
  },
  labelDark: {
    color: COLORS.black,
  },
  labelLight: {
    color: COLORS.white,
  },
  labelNeon: {
    color: COLORS.neon,
  },
  labelDanger: {
    color: COLORS.danger,
  },
});
