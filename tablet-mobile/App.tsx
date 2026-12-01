/**
 * ============================================================================
 *  App.tsx — BioBridge Work Tablet Station Shell
 * ============================================================================
 */

import { StatusBar } from "expo-status-bar";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Easing,
  Image,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { TabletAuthProvider, useTabletAuth } from "@/lib/session";
import { StationLogin } from "@/screens/StationLogin";
import { TabletStationScreen } from "@/screens/TabletStationScreen";
import { COLORS, SPACING, TEXT } from "@/theme";

import LOGO from "./assets/icon.png";

const INTRO_MIN_MS = 1_200;
const INTRO_MAX_MS = 3_500;
const INTRO_FADE_MS = 380;

function Intro({ fade }: { fade: Animated.Value }): React.ReactElement {
  const enter = useRef(new Animated.Value(0)).current;
  const copy = useRef(new Animated.Value(0)).current;
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const anim = Animated.parallel([
      Animated.spring(enter, {
        toValue: 1,
        friction: 7,
        tension: 55,
        useNativeDriver: true,
      }),
      Animated.timing(copy, {
        toValue: 1,
        delay: 220,
        duration: 500,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(progress, {
        toValue: 1,
        delay: 240,
        duration: 950,
        easing: Easing.inOut(Easing.cubic),
        useNativeDriver: true,
      }),
    ]);
    anim.start();
    return () => anim.stop();
  }, [copy, enter, progress]);

  return (
    <Animated.View style={[styles.intro, { opacity: fade }]}>
      <Animated.View
        style={[
          styles.logoWrap,
          {
            opacity: enter,
            transform: [
              {
                scale: enter.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.76, 1],
                }),
              },
            ],
          },
        ]}
      >
        <Image source={LOGO} style={styles.logo} resizeMode="cover" />
      </Animated.View>

      <Animated.View style={[styles.brandBlock, { opacity: copy }]}>
        <Text style={styles.brand}>BIOBRIDGE</Text>
        <Text style={styles.tagline}>WORK TABLET STATION</Text>
      </Animated.View>

      <View style={styles.progressTrack}>
        <Animated.View
          style={[
            styles.progressFill,
            {
              transform: [
                {
                  translateX: progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-70, 0],
                  }),
                },
                { scaleX: progress },
              ],
            },
          ]}
        />
      </View>
    </Animated.View>
  );
}

function Restoring(): React.ReactElement {
  return (
    <View style={styles.splash}>
      <Image source={LOGO} style={styles.splashLogo} resizeMode="cover" />
      <Text style={styles.brandMark}>BIOBRIDGE</Text>
      <ActivityIndicator color={COLORS.neon} style={styles.spinner} />
      <Text style={styles.splashText}>Loading Work Tablet Station…</Text>
    </View>
  );
}

function Screens(): React.ReactElement {
  const { status } = useTabletAuth();
  const [introVisible, setIntroVisible] = useState(true);
  const [leaving, setLeaving] = useState(false);
  const [minElapsed, setMinElapsed] = useState(false);
  const [maxElapsed, setMaxElapsed] = useState(false);
  const fade = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const min = setTimeout(() => setMinElapsed(true), INTRO_MIN_MS);
    const max = setTimeout(() => setMaxElapsed(true), INTRO_MAX_MS);
    return () => {
      clearTimeout(min);
      clearTimeout(max);
    };
  }, []);

  const authSettled = status !== "restoring";

  useEffect(() => {
    if (!introVisible || leaving) return;
    if (!minElapsed) return;
    if (!authSettled && !maxElapsed) return;
    setLeaving(true);
  }, [authSettled, introVisible, leaving, maxElapsed, minElapsed]);

  useEffect(() => {
    if (!leaving) return;
    const animation = Animated.timing(fade, {
      toValue: 0,
      duration: INTRO_FADE_MS,
      easing: Easing.inOut(Easing.quad),
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished) setIntroVisible(false);
    });
    return () => animation.stop();
  }, [fade, leaving]);

  return (
    <View style={styles.root}>
      {status === "signed-in" ? (
        <TabletStationScreen />
      ) : status === "signed-out" ? (
        <StationLogin />
      ) : (
        <Restoring />
      )}
      {introVisible ? <Intro fade={fade} /> : null}
    </View>
  );
}

export default function App(): React.ReactElement {
  return (
    <SafeAreaProvider>
      <TabletAuthProvider>
        <StatusBar style="light" />
        <Screens />
      </TabletAuthProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  intro: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: COLORS.background,
  },
  logoWrap: {
    width: 112,
    height: 112,
    borderRadius: 28,
    shadowColor: COLORS.neon,
    shadowOpacity: 0.45,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 0 },
    elevation: 8,
  },
  logo: {
    width: 112,
    height: 112,
    borderRadius: 28,
  },
  brandBlock: {
    alignItems: "center",
    marginTop: SPACING.xl,
  },
  brand: {
    fontSize: 24,
    fontWeight: "800",
    letterSpacing: 7,
    color: COLORS.white,
    textAlign: "center",
  },
  tagline: {
    marginTop: SPACING.sm,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 2.6,
    color: COLORS.neon,
    textAlign: "center",
  },
  progressTrack: {
    width: 140,
    height: 3,
    marginTop: SPACING.xxl,
    borderRadius: 2,
    overflow: "hidden",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  progressFill: {
    width: 140,
    height: 3,
    borderRadius: 2,
    backgroundColor: COLORS.neon,
  },
  splash: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: COLORS.background,
    padding: SPACING.xl,
  },
  splashLogo: {
    width: 80,
    height: 80,
    borderRadius: 20,
    marginBottom: SPACING.lg,
  },
  brandMark: {
    fontSize: 28,
    fontWeight: "800",
    letterSpacing: 4,
    color: COLORS.neon,
  },
  spinner: {
    marginTop: SPACING.lg,
  },
  splashText: {
    ...TEXT.caption,
    marginTop: SPACING.md,
  },
});
