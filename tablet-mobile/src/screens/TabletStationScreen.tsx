/**
 * ============================================================================
 *  TabletStationScreen.tsx — Shared Work Tablet Attendance Kiosk UI
 * ============================================================================
 *
 *  Matches the web Work Tablet Station flow on native Android tablets:
 *    - Persistent signed-in station header (branch, account, live clock, sync badge)
 *    - Standby view: Enter Employee ID + single smart CLOCK IN / OUT button
 *    - Large tactile keypad + optional soft-keyboard toggle for letter prefixes
 *    - Automatic offline queueing when connectivity drops, plus FIFO auto-sync
 *    - Color-coded punch confirmation (Green In / Amber Out / Cyan Offline) with
 *      haptic feedback and 3-second auto-reset + "DONE / NEXT PERSON IN LINE ->"
 *    - Password-protected Sign Out lock modal for reception security
 */

import * as Network from "expo-network";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  Vibration,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PrimaryButton } from "@/components/PrimaryButton";
import { useTabletQueue } from "@/hooks/useTabletQueue";
import { HttpError, NetworkError, submitTabletPunch } from "@/lib/api";
import { createClientPunchId } from "@/lib/queue";
import { useTabletAuth } from "@/lib/session";
import type { ConfirmedPunchView, TabletClockPayload } from "@/lib/types";
import { COLORS, FONT, GLOW, RADIUS, SPACING } from "@/theme";

import LOGO from "../../assets/icon.png";

const KEYPAD_ROWS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
  ["EMP", "0", "CLEAR"],
] as const;

function formatTime24(ts: number | Date): string {
  const d = ts instanceof Date ? ts : new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function formatDateLong(d: Date): string {
  const days = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  return `${days[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

function heroNameSize(name: string): number {
  const len = name.trim().length;
  if (len > 30) return 28;
  if (len > 19) return 34;
  return 42;
}

export function TabletStationScreen(): React.ReactElement {
  const {
    session,
    credentials,
    updateActiveSession,
    findRosterEmployee,
    signOutWithPassword,
  } = useTabletAuth();
  const {
    isOnline,
    pending,
    syncing,
    syncMessage,
    syncError,
    queueOfflinePunch,
    triggerSync,
  } = useTabletQueue(session, credentials, updateActiveSession);

  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const isWide = width >= 720;

  const [now, setNow] = useState<Date>(() => new Date());
  const [empInput, setEmpInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowSoftKeyboard, setAllowSoftKeyboard] = useState(false);

  const [confirmedPunch, setConfirmedPunch] = useState<ConfirmedPunchView | null>(null);
  const [countdown, setCountdown] = useState(3);

  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signOutPwd, setSignOutPwd] = useState("");
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [signOutErr, setSignOutErr] = useState<string | null>(null);

  const busyRef = useRef(false);
  const inputRef = useRef<TextInput>(null);

  // Live ticking digital clock (updates every second)
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const resetKiosk = useCallback(() => {
    busyRef.current = false;
    setConfirmedPunch(null);
    setCountdown(3);
    setEmpInput("");
    setError(null);
    setBusy(false);
    setTimeout(() => {
      if (allowSoftKeyboard) {
        inputRef.current?.focus();
      }
    }, 60);
  }, [allowSoftKeyboard]);

  // Snappy 3-second auto-reset after each punch confirmation
  useEffect(() => {
    if (!confirmedPunch) return;
    let remaining = 3;
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(timer);
        resetKiosk();
      } else {
        setCountdown(remaining);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [confirmedPunch, resetKiosk]);

  const stationBranch = session?.station.branchName || "Main Office";
  const stationAccountName = session?.station.name || "Work Tablet";

  const handleKeypadPress = (key: string) => {
    if (busy) return;
    if (error) setError(null);
    if (key === "CLEAR") {
      setEmpInput("");
      return;
    }
    if (key === "BACK") {
      setEmpInput((prev) => prev.slice(0, -1));
      return;
    }
    if (key === "EMP") {
      setEmpInput((prev) => (prev.toUpperCase().startsWith("EMP") ? prev : `EMP${prev}`));
      return;
    }
    setEmpInput((prev) => `${prev}${key}`.toUpperCase());
  };

  const triggerHaptic = () => {
    try {
      Vibration.vibrate([0, 90, 50, 90]);
    } catch {
      /* ignore devices without vibrator */
    }
  };

  const handleClock = async () => {
    if (!session) return;
    const refToUse = empInput.trim().toUpperCase();
    if (!refToUse || busyRef.current) return;

    busyRef.current = true;
    setBusy(true);
    setError(null);

    const punchTime = Date.now();
    const payload: TabletClockPayload = {
      employeeRef: refToUse,
      timestamp: punchTime,
      clientPunchId: createClientPunchId(refToUse, punchTime),
      deviceId: session.deviceId,
      deviceName: session.deviceName,
    };

    const rosterMatch = findRosterEmployee(refToUse);

    const commitOffline = async (reason?: string) => {
      await queueOfflinePunch(payload, {
        displayName: rosterMatch?.fullName ?? null,
        branch: rosterMatch?.branch || stationBranch,
        error: reason,
      });
      triggerHaptic();
      setCountdown(3);
      setConfirmedPunch({
        kind: "OFFLINE",
        employeeName: rosterMatch?.fullName ?? refToUse,
        employeeRef: rosterMatch?.erpUserId ?? refToUse,
        timestamp: punchTime,
        branch: rosterMatch?.branch || stationBranch,
      });
    };

    try {
      // Fast offline check so staff aren't kept waiting when Wi-Fi is down
      let connected = isOnline;
      try {
        const net = await Network.getNetworkStateAsync();
        connected = net.isConnected === true && net.isInternetReachable !== false;
      } catch {
        /* proceed to attempt network call */
      }

      if (!connected) {
        await commitOffline("Device offline at clock time");
        return;
      }

      const result = await submitTabletPunch(session, credentials, payload);
      if (result.updatedSession) {
        await updateActiveSession(result.updatedSession);
      }

      const p = result.response.punch!;
      triggerHaptic();
      setCountdown(3);
      setConfirmedPunch({
        kind: p.direction,
        employeeName: p.employeeName,
        employeeRef: p.erpUserId || refToUse,
        timestamp: Number.isFinite(p.timestamp) ? p.timestamp : punchTime,
        branch: p.branch || stationBranch,
        duplicate: result.response.duplicate,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        // Explicit server rejection (not found / inactive / forbidden) -> do not queue
        setError(err.message);
      } else if (err instanceof NetworkError) {
        await commitOffline(err.message);
      } else {
        await commitOffline("Bridge unreachable");
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleConfirmSignOut = async () => {
    if (signOutBusy) return;
    setSignOutErr(null);
    setSignOutBusy(true);
    const res = await signOutWithPassword(signOutPwd);
    setSignOutBusy(false);
    if (!res.ok) {
      setSignOutErr(res.error ?? "Incorrect password.");
      return;
    }
    setSignOutOpen(false);
    setSignOutPwd("");
  };

  const badgeTone =
    syncing
      ? "cyan"
      : !isOnline || pending.length > 0
        ? "amber"
        : "neon";

  const badgeLabel = syncing
    ? `SYNCING ${pending.length}…`
    : !isOnline && pending.length > 0
      ? `OFFLINE · ${pending.length} QUEUED`
      : !isOnline
        ? "OFFLINE"
        : pending.length > 0
          ? `ONLINE · ${pending.length} QUEUED`
          : "ONLINE";

  return (
    <View
      style={[
        styles.root,
        {
          paddingTop: insets.top + SPACING.md,
          paddingBottom: insets.bottom + SPACING.md,
          paddingLeft: insets.left + (isWide ? SPACING.xl : SPACING.lg),
          paddingRight: insets.right + (isWide ? SPACING.xl : SPACING.lg),
        },
      ]}
    >
      {/* ── Top Station Header Bar ─────────────────────────────────────────── */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View style={styles.headerIconBox}>
            <Image source={LOGO} style={styles.headerIcon} resizeMode="cover" />
          </View>
          <View style={styles.headerTitles}>
            <View style={styles.titleRow}>
              <Text style={styles.headerBrand} numberOfLines={1}>
                BIOBRIDGE · WORK TABLET STATION
              </Text>
              <Pressable
                onPress={() => setQueueModalOpen(true)}
                style={[
                  styles.statusPill,
                  badgeTone === "neon" && styles.pillNeon,
                  badgeTone === "amber" && styles.pillAmber,
                  badgeTone === "cyan" && styles.pillCyan,
                ]}
              >
                <View
                  style={[
                    styles.pillDot,
                    badgeTone === "neon" && { backgroundColor: COLORS.neon },
                    badgeTone === "amber" && { backgroundColor: COLORS.amber },
                    badgeTone === "cyan" && { backgroundColor: COLORS.cyan },
                  ]}
                />
                <Text
                  style={[
                    styles.pillText,
                    badgeTone === "neon" && { color: COLORS.neon },
                    badgeTone === "amber" && { color: COLORS.amber },
                    badgeTone === "cyan" && { color: COLORS.cyan },
                  ]}
                >
                  {badgeLabel}
                </Text>
              </Pressable>
            </View>
            <Text style={styles.siteSubtitle} numberOfLines={1}>
              Station Site: <Text style={styles.siteStrong}>{stationBranch}</Text> ·{" "}
              {stationAccountName}
            </Text>
          </View>
        </View>

        <View style={styles.headerRight}>
          <View style={styles.clockBox}>
            <Text style={styles.clockTime}>{formatTime24(now)}</Text>
            <Text style={styles.clockDate}>{formatDateLong(now)}</Text>
          </View>
          <Pressable
            onPress={() => {
              setSignOutPwd("");
              setSignOutErr(null);
              setSignOutOpen(true);
            }}
            style={styles.signOutBtn}
          >
            <Text style={styles.signOutText}>Sign Out</Text>
          </Pressable>
        </View>
      </View>

      {/* Auto-sync status toast banner when offline queue drains */}
      {syncMessage || syncError ? (
        <View style={[styles.toastBar, syncError ? styles.toastErr : styles.toastOk]}>
          <Text style={[styles.toastText, syncError ? { color: COLORS.amber } : { color: COLORS.neon }]}>
            {syncError || syncMessage}
          </Text>
        </View>
      ) : null}

      {/* ── Main Content Stage ─────────────────────────────────────────────── */}
      <ScrollView
        contentContainerStyle={styles.stageScroll}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {!confirmedPunch ? (
          <View style={[styles.standbyGrid, isWide && styles.standbyGridWide]}>
            {/* Left / Top Pane: Logo, Input & Single Action Button */}
            <View style={[styles.entryPane, isWide && styles.entryPaneWide]}>
              <View style={styles.heroLogoWrap}>
                <Image source={LOGO} style={styles.heroLogo} resizeMode="cover" />
              </View>
              <Text style={styles.headline}>Employee Attendance</Text>
              <Text style={styles.instruction}>
                Enter your Employee ID and tap{" "}
                <Text style={styles.instructionStrong}>CLOCK IN / OUT</Text>.
              </Text>

              <View style={styles.inputWrap}>
                <TextInput
                  ref={inputRef}
                  value={empInput}
                  onChangeText={(txt) => {
                    setEmpInput(txt.toUpperCase());
                    if (error) setError(null);
                  }}
                  placeholder="e.g. EMP1003 or 1003"
                  placeholderTextColor="rgba(125, 116, 143, 0.5)"
                  autoCapitalize="characters"
                  autoCorrect={false}
                  showSoftInputOnFocus={allowSoftKeyboard}
                  editable={!busy}
                  returnKeyType="go"
                  onSubmitEditing={() => void handleClock()}
                  style={[styles.empInput, empInput.length > 0 && styles.empInputActive]}
                />
                <Pressable
                  onPress={() => {
                    const next = !allowSoftKeyboard;
                    setAllowSoftKeyboard(next);
                    if (next) {
                      setTimeout(() => inputRef.current?.focus(), 40);
                    }
                  }}
                  style={[styles.kbToggle, allowSoftKeyboard && styles.kbToggleActive]}
                  hitSlop={8}
                >
                  <Text style={[styles.kbToggleText, allowSoftKeyboard && { color: COLORS.neon }]}>
                    {allowSoftKeyboard ? "ABC ON" : "ABC"}
                  </Text>
                </Pressable>
              </View>

              {error ? (
                <View style={styles.errorBanner}>
                  <Text style={styles.errorBannerText}>{error}</Text>
                </View>
              ) : null}

              <PrimaryButton
                label={busy ? "RECORDING PUNCH…" : "CLOCK IN / OUT"}
                variant="neon"
                loading={busy}
                disabled={!empInput.trim()}
                onPress={() => void handleClock()}
                style={styles.clockBtn}
              />
            </View>

            {/* Right / Bottom Pane: Touch Keypad */}
            <View style={[styles.keypadPane, isWide && styles.keypadPaneWide]}>
              {KEYPAD_ROWS.map((row, idx) => (
                <View key={idx} style={styles.keypadRow}>
                  {row.map((key) => {
                    const isUtil = key === "EMP" || key === "CLEAR";
                    return (
                      <Pressable
                        key={key}
                        onPress={() => handleKeypadPress(key)}
                        style={({ pressed }) => [
                          styles.keyBtn,
                          isUtil && styles.keyBtnUtil,
                          key === "CLEAR" && styles.keyBtnClear,
                          pressed && styles.keyBtnPressed,
                        ]}
                      >
                        <Text
                          style={[
                            styles.keyText,
                            key === "EMP" && { color: COLORS.neon, fontSize: 15 },
                            key === "CLEAR" && { color: COLORS.danger, fontSize: 14 },
                          ]}
                        >
                          {key}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ))}

              <Pressable
                onPress={() => handleKeypadPress("BACK")}
                style={({ pressed }) => [
                  styles.backspaceBtn,
                  pressed && styles.keyBtnPressed,
                ]}
              >
                <Text style={styles.backspaceText}>⌫ BACKSPACE</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          /* ── Confirmation Screen: Color-Coded Card + 3s Auto-Reset ────────── */
          <View style={styles.confirmOuter}>
            <View
              style={[
                styles.confirmCard,
                confirmedPunch.kind === "IN" && styles.confirmCardIn,
                confirmedPunch.kind === "OUT" && styles.confirmCardOut,
                confirmedPunch.kind === "OFFLINE" && styles.confirmCardOffline,
              ]}
            >
              <View
                style={[
                  styles.checkCircle,
                  confirmedPunch.kind === "IN" && styles.checkCircleIn,
                  confirmedPunch.kind === "OUT" && styles.checkCircleOut,
                  confirmedPunch.kind === "OFFLINE" && styles.checkCircleOffline,
                ]}
              >
                <Text
                  style={[
                    styles.checkGlyph,
                    confirmedPunch.kind === "IN" && { color: COLORS.neon },
                    confirmedPunch.kind === "OUT" && { color: COLORS.amber },
                    confirmedPunch.kind === "OFFLINE" && { color: COLORS.cyan },
                  ]}
                >
                  ✓
                </Text>
              </View>

              <Text
                style={[
                  styles.eyebrowStatus,
                  confirmedPunch.kind === "IN" && { color: COLORS.neon },
                  confirmedPunch.kind === "OUT" && { color: COLORS.amber },
                  confirmedPunch.kind === "OFFLINE" && { color: COLORS.cyan },
                ]}
              >
                {confirmedPunch.kind === "OFFLINE"
                  ? "PUNCH SAVED OFFLINE"
                  : "PUNCH RECORDED"}
              </Text>

              <Text style={styles.employeeLabel}>EMPLOYEE</Text>
              <Text
                style={[
                  styles.heroName,
                  { fontSize: heroNameSize(confirmedPunch.employeeName) },
                ]}
              >
                {confirmedPunch.employeeName}
              </Text>
              <Text style={styles.heroEmpId}>{confirmedPunch.employeeRef}</Text>

              <View style={styles.punchMetaRow}>
                <View
                  style={[
                    styles.directionBadge,
                    confirmedPunch.kind === "IN" && styles.badgeIn,
                    confirmedPunch.kind === "OUT" && styles.badgeOut,
                    confirmedPunch.kind === "OFFLINE" && styles.badgeOffline,
                  ]}
                >
                  <Text
                    style={[
                      styles.directionBadgeText,
                      confirmedPunch.kind === "IN" && { color: COLORS.neon },
                      confirmedPunch.kind === "OUT" && { color: COLORS.amber },
                      confirmedPunch.kind === "OFFLINE" && { color: COLORS.cyan },
                    ]}
                  >
                    {confirmedPunch.kind === "IN"
                      ? "CLOCKED IN"
                      : confirmedPunch.kind === "OUT"
                        ? "CLOCKED OUT"
                        : "SAVED OFFLINE"}
                  </Text>
                </View>

                <Text style={styles.confirmClockTime}>
                  {formatTime24(confirmedPunch.timestamp)}
                </Text>
              </View>

              <Text style={styles.branchRecordedText}>
                {confirmedPunch.kind === "OFFLINE" ? (
                  <>
                    Queued at <Text style={styles.siteStrong}>{confirmedPunch.branch}</Text> ·
                    Will auto-sync when connection returns.
                  </>
                ) : (
                  <>
                    Recorded at <Text style={styles.siteStrong}>{confirmedPunch.branch}</Text> ·
                    Stored safely in system.
                  </>
                )}
              </Text>

              <View style={styles.countdownPill}>
                <View
                  style={[
                    styles.countdownDot,
                    confirmedPunch.kind === "IN" && { backgroundColor: COLORS.neon },
                    confirmedPunch.kind === "OUT" && { backgroundColor: COLORS.amber },
                    confirmedPunch.kind === "OFFLINE" && { backgroundColor: COLORS.cyan },
                  ]}
                />
                <Text style={styles.countdownText}>
                  Resetting for next person in{" "}
                  <Text
                    style={[
                      styles.countdownNum,
                      confirmedPunch.kind === "IN" && { color: COLORS.neon },
                      confirmedPunch.kind === "OUT" && { color: COLORS.amber },
                      confirmedPunch.kind === "OFFLINE" && { color: COLORS.cyan },
                    ]}
                  >
                    {countdown}s
                  </Text>
                </Text>
              </View>

              <PrimaryButton
                label="DONE / NEXT PERSON IN LINE →"
                variant={
                  confirmedPunch.kind === "OUT"
                    ? "amber"
                    : confirmedPunch.kind === "OFFLINE"
                      ? "cyan"
                      : "neon"
                }
                onPress={resetKiosk}
                style={styles.nextBtn}
              />

              <View style={styles.confirmBrandRow}>
                <Image source={LOGO} style={styles.confirmBrandLogo} resizeMode="cover" />
                <Text style={styles.confirmBrandText}>BIOBRIDGE · WORK TABLET STATION</Text>
              </View>
            </View>
          </View>
        )}
      </ScrollView>

      {/* ── Offline Queue Details Modal ─────────────────────────────────────── */}
      <Modal
        visible={queueModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setQueueModalOpen(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Station Sync &amp; Offline Queue</Text>
            <Text style={styles.modalSub}>
              {pending.length === 0
                ? "All tablet punches are synced cleanly with BioBridge."
                : `${pending.length} offline punch${pending.length === 1 ? "" : "es"} queued in chronological FIFO order.`}
            </Text>

            {pending.length > 0 ? (
              <ScrollView style={styles.queueList}>
                {pending.map((item) => (
                  <View key={item.id} style={styles.queueRow}>
                    <View style={styles.queueRowTop}>
                      <Text style={styles.queueEmp}>
                        {item.displayName
                          ? `${item.displayName} (${item.payload.employeeRef})`
                          : item.payload.employeeRef}
                      </Text>
                      <Text style={styles.queueTime}>
                        {formatTime24(item.payload.timestamp)}
                      </Text>
                    </View>
                    <Text style={styles.queueNote}>
                      {item.error || "Waiting for internet connection"}
                    </Text>
                  </View>
                ))}
              </ScrollView>
            ) : null}

            <View style={styles.modalActions}>
              {pending.length > 0 ? (
                <PrimaryButton
                  label={syncing ? "SYNCING…" : "RETRY SYNC NOW"}
                  variant="neon"
                  loading={syncing}
                  onPress={() => void triggerSync()}
                  style={styles.modalBtn}
                />
              ) : null}
              <PrimaryButton
                label="CLOSE"
                variant="ghost"
                onPress={() => setQueueModalOpen(false)}
                style={styles.modalBtn}
              />
            </View>
          </View>
        </View>
      </Modal>

      {/* ── Password-Protected Sign Out Modal ───────────────────────────────── */}
      <Modal
        visible={signOutOpen}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!signOutBusy) setSignOutOpen(false);
        }}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Unlock &amp; Sign Out Station</Text>
            <Text style={styles.modalSub}>
              Enter the password for <Text style={styles.siteStrong}>{session?.station.email}</Text>{" "}
              to exit Work Tablet Station mode.
            </Text>

            {pending.length > 0 ? (
              <View style={styles.warnBox}>
                <Text style={styles.warnText}>
                  {pending.length} offline punch{pending.length === 1 ? " is" : "es are"} still
                  waiting to sync. Consider syncing before switching accounts.
                </Text>
              </View>
            ) : null}

            <TextInput
              value={signOutPwd}
              onChangeText={(txt) => {
                setSignOutPwd(txt);
                if (signOutErr) setSignOutErr(null);
              }}
              placeholder="Station password"
              placeholderTextColor={COLORS.textFaint}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!signOutBusy}
              onSubmitEditing={() => void handleConfirmSignOut()}
              style={styles.modalInput}
            />

            {signOutErr ? (
              <Text style={styles.modalError}>{signOutErr}</Text>
            ) : null}

            <View style={styles.modalActions}>
              <PrimaryButton
                label="CANCEL"
                variant="ghost"
                disabled={signOutBusy}
                onPress={() => setSignOutOpen(false)}
                style={styles.modalBtn}
              />
              <PrimaryButton
                label="SIGN OUT"
                variant="danger"
                loading={signOutBusy}
                onPress={() => void handleConfirmSignOut()}
                style={styles.modalBtn}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: SPACING.md,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
    paddingBottom: SPACING.md,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACING.md,
    flexShrink: 1,
  },
  headerIconBox: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.neonBorder,
    backgroundColor: COLORS.background,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  headerIcon: {
    width: 44,
    height: 44,
    borderRadius: 11,
  },
  headerTitles: {
    flexShrink: 1,
  },
  titleRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: SPACING.sm,
  },
  headerBrand: {
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 1.6,
    color: COLORS.white,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
  },
  pillNeon: {
    backgroundColor: COLORS.neonSoft,
    borderColor: COLORS.neonBorder,
  },
  pillAmber: {
    backgroundColor: COLORS.amberSoft,
    borderColor: COLORS.amberBorder,
  },
  pillCyan: {
    backgroundColor: COLORS.cyanSoft,
    borderColor: COLORS.cyanBorder,
  },
  pillDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  pillText: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.9,
  },
  siteSubtitle: {
    marginTop: 4,
    fontSize: 12,
    color: COLORS.textFaint,
  },
  siteStrong: {
    color: COLORS.white,
    fontWeight: "700",
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACING.md,
  },
  clockBox: {
    alignItems: "flex-end",
  },
  clockTime: {
    fontFamily: "monospace",
    fontSize: 22,
    fontWeight: "900",
    letterSpacing: 1.4,
    color: COLORS.neon,
  },
  clockDate: {
    fontSize: 10,
    fontWeight: "600",
    letterSpacing: 0.6,
    color: COLORS.textFaint,
    textTransform: "uppercase",
  },
  signOutBtn: {
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  signOutText: {
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.textMuted,
  },
  toastBar: {
    marginTop: SPACING.sm,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs + 2,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  toastOk: {
    backgroundColor: COLORS.neonSoft,
    borderColor: COLORS.neonBorder,
  },
  toastErr: {
    backgroundColor: COLORS.amberSoft,
    borderColor: COLORS.amberBorder,
  },
  toastText: {
    fontSize: 12,
    fontWeight: "700",
    textAlign: "center",
  },
  stageScroll: {
    flexGrow: 1,
    justifyContent: "center",
    paddingVertical: SPACING.lg,
  },
  standbyGrid: {
    width: "100%",
    maxWidth: 480,
    alignSelf: "center",
    gap: SPACING.xl,
  },
  standbyGridWide: {
    maxWidth: 940,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: SPACING.xxl,
  },
  entryPane: {
    width: "100%",
  },
  entryPaneWide: {
    flex: 1,
    maxWidth: 460,
  },
  heroLogoWrap: {
    width: 68,
    height: 68,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: COLORS.neonBorder,
    backgroundColor: COLORS.background,
    overflow: "hidden",
    alignSelf: "center",
    marginBottom: SPACING.md,
    ...GLOW,
  },
  heroLogo: {
    width: 68,
    height: 68,
    borderRadius: 17,
  },
  headline: {
    fontSize: 26,
    fontWeight: "800",
    color: COLORS.white,
    textAlign: "center",
  },
  instruction: {
    marginTop: 6,
    fontSize: 14,
    color: COLORS.textMuted,
    textAlign: "center",
  },
  instructionStrong: {
    color: COLORS.neon,
    fontWeight: "800",
  },
  inputWrap: {
    marginTop: SPACING.xl,
    position: "relative",
    justifyContent: "center",
  },
  empInput: {
    backgroundColor: COLORS.panelDeep,
    borderWidth: 2,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    paddingHorizontal: 58,
    paddingVertical: 18,
    fontFamily: "monospace",
    fontSize: 24,
    fontWeight: "800",
    letterSpacing: 2,
    color: COLORS.white,
    textAlign: "center",
  },
  empInputActive: {
    borderColor: COLORS.neonBorder,
    backgroundColor: "rgba(0, 230, 118, 0.05)",
  },
  kbToggle: {
    position: "absolute",
    right: 12,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.panel,
  },
  kbToggleActive: {
    borderColor: COLORS.neonBorder,
    backgroundColor: COLORS.neonSoft,
  },
  kbToggleText: {
    fontSize: 10,
    fontWeight: "800",
    color: COLORS.textFaint,
  },
  errorBanner: {
    marginTop: SPACING.md,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    backgroundColor: COLORS.dangerSoft,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
  },
  errorBannerText: {
    fontSize: 13,
    fontWeight: "700",
    color: COLORS.danger,
    textAlign: "center",
  },
  clockBtn: {
    marginTop: SPACING.lg,
    minHeight: 62,
    borderRadius: RADIUS.lg,
  },
  keypadPane: {
    width: "100%",
    gap: SPACING.sm,
  },
  keypadPaneWide: {
    width: 370,
  },
  keypadRow: {
    flexDirection: "row",
    gap: SPACING.sm,
  },
  keyBtn: {
    flex: 1,
    height: 62,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.panel,
    alignItems: "center",
    justifyContent: "center",
  },
  keyBtnUtil: {
    backgroundColor: COLORS.panelDeep,
  },
  keyBtnClear: {
    borderColor: "rgba(255, 92, 92, 0.25)",
  },
  keyBtnPressed: {
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    transform: [{ scale: 0.96 }],
  },
  keyText: {
    fontFamily: "monospace",
    fontSize: 22,
    fontWeight: "800",
    color: COLORS.white,
  },
  backspaceBtn: {
    height: 52,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.panelDeep,
    alignItems: "center",
    justifyContent: "center",
  },
  backspaceText: {
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 1.2,
    color: COLORS.textMuted,
  },

  /* Confirmation card ------------------------------------------------------ */
  confirmOuter: {
    width: "100%",
    maxWidth: 540,
    alignSelf: "center",
  },
  confirmCard: {
    borderRadius: RADIUS.xl,
    borderWidth: 1.5,
    padding: SPACING.xl,
    alignItems: "center",
    backgroundColor: COLORS.panel,
  },
  confirmCardIn: {
    borderColor: COLORS.neonBorder,
    ...GLOW,
  },
  confirmCardOut: {
    borderColor: COLORS.amberBorder,
  },
  confirmCardOffline: {
    borderColor: COLORS.cyanBorder,
  },
  checkCircle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: SPACING.md,
  },
  checkCircleIn: {
    borderColor: COLORS.neon,
    backgroundColor: COLORS.neonSoft,
  },
  checkCircleOut: {
    borderColor: COLORS.amber,
    backgroundColor: COLORS.amberSoft,
  },
  checkCircleOffline: {
    borderColor: COLORS.cyan,
    backgroundColor: COLORS.cyanSoft,
  },
  checkGlyph: {
    fontSize: 36,
    fontWeight: "900",
  },
  eyebrowStatus: {
    fontSize: 13,
    fontWeight: "900",
    letterSpacing: 3.6,
    textTransform: "uppercase",
  },
  employeeLabel: {
    marginTop: SPACING.xl,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 3,
    color: COLORS.textFaint,
  },
  heroName: {
    marginTop: 6,
    fontWeight: "900",
    color: COLORS.white,
    textAlign: "center",
  },
  heroEmpId: {
    marginTop: 6,
    fontFamily: "monospace",
    fontSize: 16,
    fontWeight: "700",
    letterSpacing: 2.2,
    color: COLORS.textMuted,
  },
  punchMetaRow: {
    marginTop: SPACING.lg,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.md,
  },
  directionBadge: {
    paddingHorizontal: SPACING.md,
    paddingVertical: 7,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
  },
  badgeIn: {
    borderColor: COLORS.neonBorder,
    backgroundColor: COLORS.neonSoft,
  },
  badgeOut: {
    borderColor: COLORS.amberBorder,
    backgroundColor: COLORS.amberSoft,
  },
  badgeOffline: {
    borderColor: COLORS.cyanBorder,
    backgroundColor: COLORS.cyanSoft,
  },
  directionBadgeText: {
    fontSize: 17,
    fontWeight: "900",
    letterSpacing: 1.8,
  },
  confirmClockTime: {
    fontFamily: "monospace",
    fontSize: 28,
    fontWeight: "900",
    letterSpacing: 1.5,
    color: COLORS.white,
  },
  branchRecordedText: {
    marginTop: SPACING.md,
    fontSize: 14,
    color: COLORS.textMuted,
    textAlign: "center",
  },
  countdownPill: {
    marginTop: SPACING.xl,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: SPACING.lg,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: "rgba(255, 255, 255, 0.04)",
  },
  countdownDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  countdownText: {
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.textMuted,
  },
  countdownNum: {
    fontFamily: "monospace",
    fontSize: 14,
    fontWeight: "900",
  },
  nextBtn: {
    marginTop: SPACING.md,
    width: "100%",
  },
  confirmBrandRow: {
    marginTop: SPACING.lg,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: SPACING.sm,
    opacity: 0.72,
  },
  confirmBrandLogo: {
    width: 18,
    height: 18,
    borderRadius: 5,
  },
  confirmBrandText: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.6,
    color: COLORS.textFaint,
  },

  /* Modals ----------------------------------------------------------------- */
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.78)",
    alignItems: "center",
    justifyContent: "center",
    padding: SPACING.xl,
  },
  modalCard: {
    width: "100%",
    maxWidth: 440,
    backgroundColor: COLORS.panel,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SPACING.xl,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "800",
    color: COLORS.white,
  },
  modalSub: {
    marginTop: 6,
    fontSize: 13,
    lineHeight: 19,
    color: COLORS.textMuted,
  },
  queueList: {
    marginTop: SPACING.md,
    maxHeight: 220,
  },
  queueRow: {
    paddingVertical: SPACING.sm + 2,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.borderSoft,
  },
  queueRowTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  queueEmp: {
    fontSize: 13,
    fontWeight: "700",
    color: COLORS.white,
  },
  queueTime: {
    fontFamily: "monospace",
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.amber,
  },
  queueNote: {
    marginTop: 2,
    fontSize: 11,
    color: COLORS.textFaint,
  },
  warnBox: {
    marginTop: SPACING.md,
    padding: SPACING.md,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.amberBorder,
    backgroundColor: COLORS.amberSoft,
  },
  warnText: {
    fontSize: 12,
    color: COLORS.amber,
    lineHeight: 17,
  },
  modalInput: {
    marginTop: SPACING.lg,
    backgroundColor: COLORS.panelDeep,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: SPACING.lg,
    paddingVertical: 14,
    fontSize: FONT.body,
    color: COLORS.white,
  },
  modalError: {
    marginTop: SPACING.sm,
    fontSize: 12,
    fontWeight: "700",
    color: COLORS.danger,
  },
  modalActions: {
    marginTop: SPACING.lg,
    flexDirection: "row",
    gap: SPACING.md,
  },
  modalBtn: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: SPACING.md,
  },
});
