/**
 * ============================================================================
 *  StationLogin.tsx — One-Time Work Tablet Station Provisioning Screen
 * ============================================================================
 */

import React, { useEffect, useState } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PrimaryButton } from "@/components/PrimaryButton";
import { useTabletAuth } from "@/lib/session";
import { COLORS, FONT, RADIUS, SPACING, TEXT } from "@/theme";

import LOGO from "../../assets/icon.png";

export function StationLogin(): React.ReactElement {
  const { signIn, initialApiUrl, deviceId, deviceName } = useTabletAuth();
  const insets = useSafeAreaInsets();

  const [email, setEmail] = useState("tablet@biobridge.com");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [apiUrl, setApiUrl] = useState(initialApiUrl);
  const [showServer, setShowServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialApiUrl) setApiUrl(initialApiUrl);
  }, [initialApiUrl]);

  const submit = async (): Promise<void> => {
    if (busy) return;
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError("Please enter a Work Email (e.g. tablet@biobridge.com).");
      return;
    }

    setBusy(true);
    const outcome = await signIn({
      email: trimmedEmail,
      password,
      apiUrl,
    });
    setBusy(false);

    if (!outcome.ok) {
      setError(outcome.error ?? "Unable to activate this Work Tablet Station.");
    }
  };

  return (
    <KeyboardAvoidingView
      style={[
        styles.flex,
        {
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          {
            paddingLeft: insets.left + SPACING.xl,
            paddingRight: insets.right + SPACING.xl,
          },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.container}>
          <View style={styles.brandBlock}>
            <View style={styles.logoWrap}>
              <Image source={LOGO} style={styles.logo} resizeMode="cover" />
            </View>
            <Text style={styles.brandMark}>BIOBRIDGE</Text>
            <Text style={styles.brandSub}>WORK TABLET STATION</Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Activate Station</Text>
            <Text style={styles.cardSubtitle}>
              Sign in once with a Work Tablet or Administrator account. This station
              stays unlocked and queues punches offline until signed out.
            </Text>

            <Text style={styles.label}>Work Email</Text>
            <TextInput
              value={email}
              onChangeText={(val) => {
                setEmail(val);
                if (error) setError(null);
              }}
              placeholder="tablet@biobridge.com"
              placeholderTextColor={COLORS.textFaint}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              returnKeyType="next"
              editable={!busy}
              style={styles.input}
            />

            <Text style={[styles.label, styles.labelGap]}>Password</Text>
            <View style={styles.passwordRow}>
              <TextInput
                value={password}
                onChangeText={(val) => {
                  setPassword(val);
                  if (error) setError(null);
                }}
                placeholder="Enter station password"
                placeholderTextColor={COLORS.textFaint}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="go"
                editable={!busy}
                onSubmitEditing={() => void submit()}
                style={[styles.input, styles.passwordInput]}
              />
              <Pressable
                onPress={() => setShowPassword((prev) => !prev)}
                style={styles.eyeButton}
                hitSlop={8}
              >
                <Text style={styles.eyeLabel}>{showPassword ? "HIDE" : "SHOW"}</Text>
              </Pressable>
            </View>

            {error ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorTitle}>Activation failed</Text>
                <Text style={styles.errorText}>{error}</Text>
              </View>
            ) : null}

            <PrimaryButton
              label="ACTIVATE TABLET STATION"
              variant="neon"
              onPress={() => void submit()}
              loading={busy}
              style={styles.submit}
            />

            <Pressable onPress={() => setShowServer((open) => !open)} hitSlop={8}>
              <Text style={styles.disclosure}>
                {showServer ? "Hide bridge server address" : "Change bridge server address"}
              </Text>
            </Pressable>

            {showServer ? (
              <View style={styles.serverBox}>
                <Text style={styles.label}>Bridge URL</Text>
                <TextInput
                  value={apiUrl}
                  onChangeText={setApiUrl}
                  placeholder="https://biobridge-attendance.vercel.app"
                  placeholderTextColor={COLORS.textFaint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  editable={!busy}
                  style={[styles.input, styles.urlInput]}
                />
                <Text style={styles.hint}>
                  Default points to your live cloud bridge. For a local network demo,
                  enter your host LAN address (e.g. http://192.168.1.50:3000).
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.deviceRow}>
            <View style={styles.deviceDot} />
            <Text style={styles.deviceText}>
              Kiosk Hardware{deviceName ? ` · ${deviceName}` : ""}
            </Text>
          </View>
          <Text style={styles.deviceId}>
            Station ID: {deviceId ?? "initialising…"}
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: "center",
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.lg,
  },
  container: {
    width: "100%",
    maxWidth: 460,
    alignSelf: "center",
  },
  brandBlock: {
    alignItems: "center",
    marginBottom: SPACING.lg,
  },
  logoWrap: {
    width: 70,
    height: 70,
    borderRadius: 18,
    marginBottom: SPACING.sm + 2,
    backgroundColor: COLORS.panel,
    shadowColor: COLORS.neon,
    shadowOpacity: 0.35,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 0 },
    elevation: 8,
  },
  logo: {
    width: 70,
    height: 70,
    borderRadius: 18,
  },
  brandMark: {
    fontSize: 24,
    fontWeight: "800",
    letterSpacing: 6,
    color: COLORS.white,
    textAlign: "center",
  },
  brandSub: {
    marginTop: SPACING.xs,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 2.6,
    color: COLORS.neon,
    textAlign: "center",
  },
  card: {
    backgroundColor: COLORS.panel,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SPACING.xl,
  },
  cardTitle: {
    ...TEXT.title,
    fontSize: 19,
  },
  cardSubtitle: {
    ...TEXT.caption,
    lineHeight: 18,
    marginTop: 6,
    marginBottom: SPACING.lg,
  },
  label: {
    ...TEXT.label,
    marginBottom: SPACING.sm,
  },
  labelGap: {
    marginTop: SPACING.md,
  },
  input: {
    backgroundColor: COLORS.panelDeep,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: 14,
    fontSize: FONT.body,
    color: COLORS.white,
  },
  urlInput: {
    fontSize: 13,
    paddingHorizontal: SPACING.md,
  },
  passwordRow: {
    position: "relative",
    justifyContent: "center",
  },
  passwordInput: {
    paddingRight: 72,
  },
  eyeButton: {
    position: "absolute",
    right: 12,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: RADIUS.sm,
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  eyeLabel: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 1,
    color: COLORS.textMuted,
  },
  submit: {
    marginTop: SPACING.lg,
  },
  disclosure: {
    marginTop: SPACING.lg,
    fontSize: FONT.tiny,
    fontWeight: "600",
    color: COLORS.textMuted,
    textDecorationLine: "underline",
    textAlign: "center",
  },
  serverBox: {
    marginTop: SPACING.lg,
    paddingTop: SPACING.lg,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  hint: {
    ...TEXT.caption,
    marginTop: SPACING.sm,
    lineHeight: 17,
  },
  errorBox: {
    marginTop: SPACING.md,
    padding: SPACING.md,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    backgroundColor: COLORS.dangerSoft,
  },
  errorTitle: {
    fontSize: FONT.caption,
    fontWeight: "700",
    color: COLORS.danger,
    marginBottom: 4,
  },
  errorText: {
    fontSize: FONT.caption,
    color: COLORS.danger,
    lineHeight: 18,
  },
  deviceRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    marginTop: SPACING.xl,
  },
  deviceDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.neon,
  },
  deviceText: {
    fontSize: FONT.tiny,
    color: COLORS.textFaint,
  },
  deviceId: {
    marginTop: 4,
    fontSize: 10,
    color: COLORS.textFaint,
    textAlign: "center",
    opacity: 0.75,
  },
});
