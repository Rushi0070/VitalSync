// App.tsx
//
// VitalSync Mobile -- React Native app that acts as a remote control
// and live dashboard for the VitalSync desktop backend.
//
// HOW IT WORKS:
//   - The phone connects to the desktop PC via Socket.IO over WiFi.
//   - The phone sends commands (start session, stop session, dismiss hydration).
//   - The desktop does all the heavy work (screenshots, AI inference on the NPU).
//   - The desktop pushes live data back (timer, verdicts, hydration reminders).
//   - The phone just renders the data.  No AI runs on the phone.
//
// THREE PHASES:
//   1. DASHBOARD  -- Configure and start a session
//   2. FOCUS      -- Live timer, verdicts, and stats during a session
//   3. SUMMARY    -- Session results after completion

import React, {useState, useEffect, useRef} from 'react';
import {
  SafeAreaView,
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  StatusBar,
  ScrollView,
  Dimensions,
  Vibration,
  Platform,
  TextInput,
  Modal,
} from 'react-native';
import {socket} from './src/services/socket';

const {width} = Dimensions.get('window');

// ---------------------------------------------------------------------------
// THEME CONFIGURATION (unchanged from original)
// ---------------------------------------------------------------------------
const THEMES = {
  dark: {
    background: '#121212',
    cardBg: '#1E1E1E',
    textPrimary: '#FFFFFF',
    textSecondary: '#888888',
    borderColor: '#2A2A2A',
    focusInactive: '#1A1A1A',
    accent: '#CCFF00',
    danger: '#FF4444',
    success: '#4ADE80',
    warning: '#FBBF24',
    cyan: '#22D3EE',
    statusBar: 'light-content' as const,
    toggleIcon: 'light',
  },
  light: {
    background: '#F2F5F8',
    cardBg: '#FFFFFF',
    textPrimary: '#1A1A1A',
    textSecondary: '#64748B',
    borderColor: '#E2E8F0',
    focusInactive: '#E2E8F0',
    accent: '#3B82F6',
    danger: '#FF4444',
    success: '#16A34A',
    warning: '#D97706',
    cyan: '#0891B2',
    statusBar: 'dark-content' as const,
    toggleIcon: 'dark',
  },
};

// ---------------------------------------------------------------------------
// TYPES
// ---------------------------------------------------------------------------
type AnalysisResult = {
  verdict: string;
  reason: string;
  processing_time: number;
  timestamp: string;
};

type SessionSummary = {
  productivity_percent: number;
  total_checks: number;
  productive_checks: number;
  sip_count: number;
  actual_minutes: number;
  activity_log: AnalysisResult[];
};

type AppPhase = 'dashboard' | 'focus' | 'summary';

// ---------------------------------------------------------------------------
// HELPER: FORMAT SECONDS AS MM:SS
// ---------------------------------------------------------------------------
const formatTime = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
};

// ---------------------------------------------------------------------------
// REUSABLE SELECTOR ROW (unchanged from original)
// ---------------------------------------------------------------------------
const SelectorRow = ({
  label,
  options,
  selected,
  onSelect,
  theme,
  customVal,
  onCustomChange,
}: any) => (
  <View style={styles.selectorContainer}>
    <Text style={[styles.sectionLabel, {color: theme.textSecondary}]}>
      {label}
    </Text>
    <View style={styles.optionsRow}>
      {options.map((opt: string) => (
        <TouchableOpacity
          key={opt}
          style={[
            styles.optionBtn,
            {
              backgroundColor:
                selected === opt ? theme.accent : theme.focusInactive,
              borderWidth: 1,
              borderColor:
                selected === opt ? theme.accent : theme.borderColor,
            },
          ]}
          onPress={() => onSelect(opt)}>
          <Text
            style={[
              styles.optionText,
              {
                color: selected === opt ? '#000' : theme.textSecondary,
                fontWeight: selected === opt ? '800' : '500',
              },
            ]}>
            {opt}
          </Text>
        </TouchableOpacity>
      ))}
      <TouchableOpacity
        style={[
          styles.optionBtn,
          {
            backgroundColor:
              selected === 'Custom' ? theme.accent : theme.focusInactive,
            borderWidth: 1,
            borderColor:
              selected === 'Custom' ? theme.accent : theme.borderColor,
          },
        ]}
        onPress={() => onSelect('Custom')}>
        <Text
          style={[
            styles.customLabel,
            {color: selected === 'Custom' ? '#000' : theme.textSecondary},
          ]}>
          CUSTOM
        </Text>
        {selected === 'Custom' ? (
          <TextInput
            style={[styles.miniInput, {color: '#000'}]}
            keyboardType="numeric"
            value={customVal}
            onChangeText={onCustomChange}
            placeholder="--"
            placeholderTextColor="#666"
          />
        ) : (
          <Text style={[styles.optionText, {color: theme.textSecondary}]}>
            --
          </Text>
        )}
      </TouchableOpacity>
    </View>
  </View>
);

// =========================================================================
//
//  MAIN APP COMPONENT
//
// =========================================================================

function App(): React.JSX.Element {
  // ---- Theme ----
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>('dark');
  const theme = THEMES[themeMode];

  // ---- App phase ----
  const [phase, setPhase] = useState<AppPhase>('dashboard');

  // ---- Connection status ----
  const [connected, setConnected] = useState(false);

  // ---- Device name (for display) ----
  const [deviceName, setDeviceName] = useState('DETECTING...');

  // ---- Config (set on the dashboard screen) ----
  const [duration, setDuration] = useState('45');
  const [customDuration, setCustomDuration] = useState('');
  const [checkFreq, setCheckFreq] = useState('5');
  const [customCheck, setCustomCheck] = useState('');
  const [waterFreq, setWaterFreq] = useState('20');
  const [customWater, setCustomWater] = useState('');

  // ---- Session state (updated by Socket.IO events from desktop) ----
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [totalSessionSeconds, setTotalSessionSeconds] = useState(0);
  const [analysisHistory, setAnalysisHistory] = useState<AnalysisResult[]>([]);
  const [sipCount, setSipCount] = useState(0);
  const [isAnalyzing, setIsAnalyzing] = useState(false);

  // ---- Hydration popup ----
  const [showHydrationPopup, setShowHydrationPopup] = useState(false);

  // ---- Summary data (shown after session ends) ----
  const [summary, setSummary] = useState<SessionSummary | null>(null);

  // ---- Ref to track if we are mounted (avoid state updates after unmount) ----
  const mountedRef = useRef(true);

  // ------------------------------------------------------------------
  // Detect device name
  // ------------------------------------------------------------------
  useEffect(() => {
    if (Platform.OS === 'android') {
      const brand = (Platform.constants as any).Brand || 'Android';
      const model = (Platform.constants as any).Model || 'Device';
      setDeviceName(`${brand} ${model}`.toUpperCase());
    } else {
      setDeviceName('IOS DEVICE');
    }
  }, []);

  // ------------------------------------------------------------------
  // Socket.IO: Connect and set up all event listeners
  // ------------------------------------------------------------------
  useEffect(() => {
    mountedRef.current = true;

    // ---- Connection events ----
    socket.on('connect', () => {
      console.log('[Socket] Connected:', socket.id);
      if (mountedRef.current) {
        setConnected(true);
      }
    });

    socket.on('disconnect', () => {
      console.log('[Socket] Disconnected');
      if (mountedRef.current) {
        setConnected(false);
      }
    });

    // ---- Initial state sync (sent by backend right after connect) ----
    socket.on('session_state', (state: any) => {
      console.log('[Socket] Received session_state:', state.active);
      if (!mountedRef.current) return;

      if (state.active) {
        // A session is already running -- sync up to it
        setTotalSessionSeconds(state.session_minutes * 60);
        setSecondsLeft(state.seconds_left || 0);
        setAnalysisHistory(state.analysis_history || []);
        setSipCount(state.sip_count || 0);
        setPhase('focus');
      } else {
        setPhase('dashboard');
      }
    });

    // ---- Session started (from this phone OR the desktop) ----
    socket.on('session_started', (data: any) => {
      console.log('[Socket] Session started:', data);
      if (!mountedRef.current) return;

      setTotalSessionSeconds(data.session_minutes * 60);
      setSecondsLeft(data.session_minutes * 60);
      setAnalysisHistory([]);
      setSipCount(0);
      setSummary(null);
      setIsAnalyzing(false);
      setShowHydrationPopup(false);
      setPhase('focus');
    });

    // ---- Timer tick (every second from the backend) ----
    socket.on('timer_tick', (data: any) => {
      if (!mountedRef.current) return;
      setSecondsLeft(data.seconds_left);
    });

    // ---- Backend is about to take a screenshot ----
    socket.on('analyzing', () => {
      if (!mountedRef.current) return;
      setIsAnalyzing(true);
    });

    // ---- AI verdict arrived ----
    socket.on('verdict_update', (result: AnalysisResult) => {
      console.log('[Socket] Verdict:', result.verdict, '-', result.reason);
      if (!mountedRef.current) return;

      setIsAnalyzing(false);
      setAnalysisHistory(prev => [result, ...prev]);
    });

    // ---- Hydration reminder ----
    socket.on('hydration_reminder', () => {
      console.log('[Socket] Hydration reminder');
      if (!mountedRef.current) return;

      setShowHydrationPopup(true);
      Vibration.vibrate([0, 300, 200, 300]);
    });

    // ---- Sip count updated ----
    socket.on('sip_recorded', (data: any) => {
      if (!mountedRef.current) return;
      setSipCount(data.sip_count);
      setShowHydrationPopup(false);
    });

    // ---- Session ended (from timer expiry, this phone, or desktop) ----
    socket.on('session_ended', (data: any) => {
      console.log('[Socket] Session ended');
      if (!mountedRef.current) return;

      setShowHydrationPopup(false);
      setIsAnalyzing(false);

      if (data.summary) {
        setSummary(data.summary);
        setPhase('summary');
      } else {
        setPhase('dashboard');
      }

      Vibration.vibrate([0, 500, 500, 500]);
    });

    // ---- Analysis error ----
    socket.on('analysis_error', (data: any) => {
      console.log('[Socket] Analysis error:', data.error);
      if (!mountedRef.current) return;
      setIsAnalyzing(false);
    });

    // ---- Hydration timeout (sip detection timed out on desktop) ----
    // Close the popup so the mobile UI is not stuck forever.
    socket.on('hydration_timeout', () => {
      console.log('[Socket] Hydration sip detection timed out');
      if (!mountedRef.current) return;
      setShowHydrationPopup(false);
    });

    // Connect the socket
    if (!socket.connected) {
      socket.connect();
    }

    // Cleanup on unmount
    return () => {
      mountedRef.current = false;
      socket.off('connect');
      socket.off('disconnect');
      socket.off('session_state');
      socket.off('session_started');
      socket.off('timer_tick');
      socket.off('analyzing');
      socket.off('verdict_update');
      socket.off('hydration_reminder');
      socket.off('sip_recorded');
      socket.off('session_ended');
      socket.off('analysis_error');
      socket.off('hydration_timeout');
    };
  }, []);

  // ------------------------------------------------------------------
  // Derived stats
  // ------------------------------------------------------------------
  const totalChecks = analysisHistory.length;
  const productiveCount = analysisHistory.filter(
    a => a.verdict === 'PRODUCTIVE',
  ).length;
  const productivityPercent =
    totalChecks > 0 ? Math.round((productiveCount / totalChecks) * 100) : 0;

  const progressPercent =
    totalSessionSeconds > 0
      ? Math.round(
          ((totalSessionSeconds - secondsLeft) / totalSessionSeconds) * 100,
        )
      : 0;

  // ------------------------------------------------------------------
  // Actions: Send commands to the desktop
  // ------------------------------------------------------------------
  const handleStartSession = () => {
    const sessionMin =
      parseInt(duration === 'Custom' ? customDuration : duration) || 45;
    const checkMin =
      parseInt(checkFreq === 'Custom' ? customCheck : checkFreq) || 5;
    const waterMin =
      parseInt(waterFreq === 'Custom' ? customWater : waterFreq) || 20;

    Vibration.vibrate([0, 50, 50, 50]);

    socket.emit('start_session_request', {
      session_minutes: sessionMin,
      screenshot_freq_minutes: checkMin,
      hydration_interval_minutes: waterMin,
    });
  };

  const handleStopSession = () => {
    Vibration.vibrate(100);
    socket.emit('stop_session_request', {});
  };

  // NOTE: There is no handleDismissHydration function.
  // The hydration popup can ONLY be closed when the desktop webcam
  // detects the user taking a sip.  The backend emits 'sip_recorded'
  // when that happens, which auto-closes the popup (see useEffect above).

  const handleBackToDashboard = () => {
    setSummary(null);
    setAnalysisHistory([]);
    setSipCount(0);
    setPhase('dashboard');
  };

  const toggleTheme = () => {
    setThemeMode(prev => (prev === 'dark' ? 'light' : 'dark'));
  };

  // ------------------------------------------------------------------
  // Latest verdict (for display in focus mode)
  // ------------------------------------------------------------------
  const latestVerdict =
    analysisHistory.length > 0 ? analysisHistory[0] : null;

  // ====================================================================
  //
  //  RENDER: DASHBOARD PHASE
  //
  // ====================================================================
  if (phase === 'dashboard') {
    return (
      <SafeAreaView style={[styles.container, {backgroundColor: theme.background}]}>
        <StatusBar barStyle={theme.statusBar} backgroundColor={theme.background} />

        {/* HEADER */}
        <View style={[styles.header, {borderBottomColor: theme.borderColor}]}>
          <View>
            <Text style={[styles.headerTitle, {color: theme.textPrimary}]}>
              VitalSync
            </Text>
            <Text style={[styles.headerSubtitle, {color: theme.textSecondary}]}>
              DEVICE: {deviceName}
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.themeToggle, {borderColor: theme.borderColor, backgroundColor: theme.cardBg}]}
            onPress={toggleTheme}>
            <Text style={{fontSize: 18}}>
              {theme.toggleIcon === 'light' ? '\u2600\uFE0F' : '\uD83C\uDF19'}
            </Text>
          </TouchableOpacity>
        </View>

        <ScrollView contentContainerStyle={styles.scrollContent}>
          {/* CONNECTION STATUS */}
          <View
            style={[
              styles.connectionBadge,
              {backgroundColor: connected ? '#064E3B' : '#7F1D1D'},
            ]}>
            <View
              style={[
                styles.connectionDot,
                {backgroundColor: connected ? '#4ADE80' : '#F87171'},
              ]}
            />
            <Text
              style={[
                styles.connectionText,
                {color: connected ? '#6EE7B7' : '#FCA5A5'},
              ]}>
              {connected ? 'Connected to Desktop' : 'Disconnected'}
            </Text>
          </View>

          {/* HERO -- START SESSION BUTTON */}
          <View style={styles.heroSection}>
            <TouchableOpacity
              style={[
                styles.focusButton,
                {
                  borderColor: connected ? theme.accent : theme.borderColor,
                  backgroundColor: theme.focusInactive,
                  opacity: connected ? 1 : 0.5,
                },
              ]}
              onPress={handleStartSession}
              disabled={!connected}>
              <View style={styles.focusInnerCircle}>
                <Text style={styles.focusIcon}>{'\uD83D\uDEE1\uFE0F'}</Text>
                <Text style={[styles.focusText, {color: theme.accent}]}>
                  START{'\n'}SESSION
                </Text>
              </View>
            </TouchableOpacity>
            <Text style={[styles.statusText, {color: theme.textSecondary}]}>
              {connected ? 'System Ready' : 'Waiting for Desktop...'}
            </Text>
          </View>

          {/* CONFIG SELECTORS */}
          <SelectorRow
            label="SESSION DURATION (MIN)"
            options={['25', '45', '60', '90']}
            selected={duration}
            onSelect={setDuration}
            theme={theme}
            customVal={customDuration}
            onCustomChange={setCustomDuration}
          />
          <SelectorRow
            label="CHECK FREQUENCY (MIN)"
            options={['2', '5', '10']}
            selected={checkFreq}
            onSelect={setCheckFreq}
            theme={theme}
            customVal={customCheck}
            onCustomChange={setCustomCheck}
          />
          <SelectorRow
            label="HYDRATION REMINDER (MIN)"
            options={['15', '20', '30']}
            selected={waterFreq}
            onSelect={setWaterFreq}
            theme={theme}
            customVal={customWater}
            onCustomChange={setCustomWater}
          />
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ====================================================================
  //
  //  RENDER: FOCUS PHASE (active session)
  //
  // ====================================================================
  if (phase === 'focus') {
    return (
      <SafeAreaView style={[styles.container, {backgroundColor: theme.background}]}>
        <StatusBar barStyle={theme.statusBar} backgroundColor={theme.background} />

        {/* HYDRATION POPUP */}
        {/* This popup has NO dismiss button.  It closes automatically     */}
        {/* when the desktop webcam detects the user taking a sip.         */}
        {/* The backend emits 'sip_recorded' which sets showHydrationPopup */}
        {/* to false (see the useEffect socket listener above).            */}
        <Modal
          visible={showHydrationPopup}
          transparent
          animationType="fade"
          onRequestClose={() => {}}>
          <View style={styles.modalOverlay}>
            <View style={[styles.hydrationCard, {backgroundColor: theme.cardBg}]}>
              <Text style={styles.hydrationIcon}>{'\uD83D\uDCA7'}</Text>
              <Text style={[styles.hydrationTitle, {color: theme.cyan}]}>
                Time to Hydrate!
              </Text>
              <Text style={[styles.hydrationText, {color: theme.textSecondary}]}>
                Take a sip of water in front of your desktop camera.
                This screen will close automatically once your sip is detected.
              </Text>
              <View style={[styles.hydrationWaiting, {borderColor: theme.borderColor}]}>
                <View style={[styles.hydrationPulse, {backgroundColor: theme.cyan}]} />
                <Text style={[styles.hydrationWaitingText, {color: theme.textSecondary}]}>
                  Watching for sip...
                </Text>
              </View>
            </View>
          </View>
        </Modal>

        <ScrollView contentContainerStyle={styles.focusScrollContent}>
          {/* CONNECTION + ANALYZING STATUS */}
          <View style={styles.focusHeaderRow}>
            <View style={[styles.focusStatusBadge, {backgroundColor: 'rgba(0,0,0,0.5)'}]}>
              <View style={[styles.liveDot, {backgroundColor: connected ? theme.success : theme.danger}]} />
              <Text style={[styles.focusStatusText, {color: theme.textPrimary}]}>
                {isAnalyzing ? 'ANALYZING...' : 'LIVE MONITORING'}
              </Text>
            </View>
          </View>

          {/* MAIN TIMER */}
          <View style={styles.timerCenter}>
            <Text style={[styles.timerMainText, {color: theme.textPrimary}]}>
              {formatTime(secondsLeft)}
            </Text>
            <Text style={[styles.timerLabel, {color: theme.textSecondary}]}>
              TIME REMAINING
            </Text>

            {/* Progress bar */}
            <View style={[styles.progressBarOuter, {backgroundColor: theme.borderColor}]}>
              <View
                style={[
                  styles.progressBarInner,
                  {width: `${progressPercent}%`, backgroundColor: theme.accent},
                ]}
              />
            </View>
            <Text style={[styles.progressText, {color: theme.textSecondary}]}>
              {progressPercent}% complete
            </Text>
          </View>

          {/* STATS ROW */}
          <View style={styles.statsRow}>
            <View style={[styles.statCard, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
              <Text style={[styles.statValue, {color: theme.accent}]}>
                {productivityPercent}%
              </Text>
              <Text style={[styles.statLabel, {color: theme.textSecondary}]}>
                Productivity
              </Text>
            </View>
            <View style={[styles.statCard, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
              <Text style={[styles.statValue, {color: theme.textPrimary}]}>
                {totalChecks}
              </Text>
              <Text style={[styles.statLabel, {color: theme.textSecondary}]}>
                Checks
              </Text>
            </View>
            <View style={[styles.statCard, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
              <Text style={[styles.statValue, {color: theme.cyan}]}>
                {sipCount}
              </Text>
              <Text style={[styles.statLabel, {color: theme.textSecondary}]}>
                Sips
              </Text>
            </View>
          </View>

          {/* ACTION BUTTONS */}
          {/* No manual "I Took a Sip" button -- sip detection is camera-based. */}
          {/* The hydration popup appears automatically and closes only when     */}
          {/* the desktop webcam verifies a sip.                                */}
          <View style={styles.actionRow}>
            <TouchableOpacity
              style={[styles.stopButton, {borderColor: theme.danger, flex: 1}]}
              onPress={handleStopSession}>
              <Text style={[styles.stopButtonIcon, {color: theme.danger}]}>
                {'\u23F9'}
              </Text>
              <Text style={[styles.stopButtonText, {color: theme.danger}]}>
                STOP SESSION
              </Text>
            </TouchableOpacity>
          </View>

          {/* LATEST VERDICT */}
          {latestVerdict && (
            <View style={[styles.verdictCard, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
              <Text style={[styles.verdictHeader, {color: theme.textSecondary}]}>
                Latest Check
              </Text>
              <View style={styles.verdictRow}>
                <Text
                  style={[
                    styles.verdictBadge,
                    {
                      backgroundColor:
                        latestVerdict.verdict === 'PRODUCTIVE'
                          ? '#064E3B'
                          : '#7F1D1D',
                      color:
                        latestVerdict.verdict === 'PRODUCTIVE'
                          ? '#4ADE80'
                          : '#F87171',
                    },
                  ]}>
                  {latestVerdict.verdict}
                </Text>
                <Text style={[styles.verdictTime, {color: theme.textSecondary}]}>
                  {latestVerdict.timestamp}
                </Text>
              </View>
              <Text style={[styles.verdictReason, {color: theme.textSecondary}]}>
                "{latestVerdict.reason}"
              </Text>
              <Text style={[styles.verdictMeta, {color: theme.borderColor}]}>
                {latestVerdict.processing_time}s inference
              </Text>
            </View>
          )}

          {/* ACTIVITY LOG */}
          <View style={[styles.logSection, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
            <Text style={[styles.logTitle, {color: theme.textSecondary}]}>
              Activity Log
            </Text>
            {analysisHistory.length === 0 ? (
              <Text style={[styles.logEmpty, {color: theme.borderColor}]}>
                Waiting for first check...
              </Text>
            ) : (
              analysisHistory.map((entry, index) => (
                <View key={index} style={[styles.logEntry, {borderBottomColor: theme.borderColor}]}>
                  <View
                    style={[
                      styles.logDot,
                      {
                        backgroundColor:
                          entry.verdict === 'PRODUCTIVE'
                            ? theme.success
                            : entry.verdict === 'PROCRASTINATION'
                            ? theme.danger
                            : theme.warning,
                      },
                    ]}
                  />
                  <Text style={[styles.logTime, {color: theme.textSecondary}]}>
                    {entry.timestamp}
                  </Text>
                  <Text
                    style={[styles.logReason, {color: theme.textSecondary}]}
                    numberOfLines={1}>
                    {entry.reason}
                  </Text>
                </View>
              ))
            )}
          </View>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // ====================================================================
  //
  //  RENDER: SUMMARY PHASE (session complete)
  //
  // ====================================================================
  return (
    <SafeAreaView style={[styles.container, {backgroundColor: theme.background}]}>
      <StatusBar barStyle={theme.statusBar} backgroundColor={theme.background} />

      <ScrollView contentContainerStyle={styles.summaryContent}>
        <Text style={[styles.summaryTitle, {color: theme.textPrimary}]}>
          Session Complete
        </Text>
        <Text style={[styles.summarySubtitle, {color: theme.textSecondary}]}>
          Great work! Here is your session summary.
        </Text>

        {/* SUMMARY STATS */}
        {summary && (
          <>
            <View style={styles.summaryStatsRow}>
              <View style={[styles.summaryStatCard, {backgroundColor: theme.cardBg}]}>
                <Text style={[styles.summaryStatValue, {color: theme.accent}]}>
                  {summary.productivity_percent}%
                </Text>
                <Text style={[styles.summaryStatLabel, {color: theme.textSecondary}]}>
                  Productive
                </Text>
              </View>
              <View style={[styles.summaryStatCard, {backgroundColor: theme.cardBg}]}>
                <Text style={[styles.summaryStatValue, {color: theme.textPrimary}]}>
                  {summary.total_checks}
                </Text>
                <Text style={[styles.summaryStatLabel, {color: theme.textSecondary}]}>
                  Checks
                </Text>
              </View>
              <View style={[styles.summaryStatCard, {backgroundColor: theme.cardBg}]}>
                <Text style={[styles.summaryStatValue, {color: theme.cyan}]}>
                  {summary.sip_count}
                </Text>
                <Text style={[styles.summaryStatLabel, {color: theme.textSecondary}]}>
                  Sips
                </Text>
              </View>
            </View>

            <View style={[styles.summaryDuration, {backgroundColor: theme.cardBg}]}>
              <Text style={[styles.summaryDurationText, {color: theme.textSecondary}]}>
                Duration: {summary.actual_minutes} minutes
              </Text>
            </View>

            {/* SUMMARY ACTIVITY LOG */}
            {summary.activity_log && summary.activity_log.length > 0 && (
              <View style={[styles.logSection, {backgroundColor: theme.cardBg, borderColor: theme.borderColor}]}>
                <Text style={[styles.logTitle, {color: theme.textSecondary}]}>
                  Activity Log
                </Text>
                {summary.activity_log.map((entry, index) => (
                  <View key={index} style={[styles.logEntry, {borderBottomColor: theme.borderColor}]}>
                    <View
                      style={[
                        styles.logDot,
                        {
                          backgroundColor:
                            entry.verdict === 'PRODUCTIVE'
                              ? theme.success
                              : entry.verdict === 'PROCRASTINATION'
                              ? theme.danger
                              : theme.warning,
                        },
                      ]}
                    />
                    <Text style={[styles.logTime, {color: theme.textSecondary}]}>
                      {entry.timestamp}
                    </Text>
                    <Text
                      style={[styles.logReason, {color: theme.textSecondary}]}
                      numberOfLines={1}>
                      {entry.reason}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </>
        )}

        {/* NEW SESSION BUTTON */}
        <TouchableOpacity
          style={[styles.newSessionButton, {backgroundColor: theme.accent}]}
          onPress={handleBackToDashboard}>
          <Text style={styles.newSessionButtonText}>Start New Session</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

// =========================================================================
//
//  STYLES
//
// =========================================================================
const styles = StyleSheet.create({
  container: {flex: 1},

  // HEADER
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingVertical: 20,
    borderBottomWidth: 1,
  },
  headerTitle: {fontSize: 26, fontWeight: '800', letterSpacing: 0.5},
  headerSubtitle: {
    fontSize: 10,
    fontWeight: '700',
    marginTop: 4,
    letterSpacing: 1,
  },
  themeToggle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    elevation: 2,
  },
  scrollContent: {padding: 24},

  // CONNECTION BADGE
  connectionBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 8,
    marginBottom: 16,
  },
  connectionDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 8,
  },
  connectionText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.5,
  },

  // SELECTORS
  selectorContainer: {marginBottom: 20},
  sectionLabel: {
    fontSize: 12,
    fontWeight: 'bold',
    marginBottom: 10,
    letterSpacing: 1.5,
    textTransform: 'uppercase',
  },
  optionsRow: {
    flexDirection: 'row',
    width: '100%',
    gap: 8,
    justifyContent: 'space-between',
  },
  optionBtn: {
    flex: 1,
    aspectRatio: 1,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
  },
  optionText: {fontSize: 13},
  customLabel: {fontSize: 8, marginBottom: 2, fontWeight: '700'},
  miniInput: {
    fontSize: 14,
    fontWeight: 'bold',
    padding: 0,
    textAlign: 'center',
    width: '100%',
  },

  // HERO
  heroSection: {alignItems: 'center', marginBottom: 30, marginTop: 10},
  focusButton: {
    width: width * 0.5,
    height: width * 0.5,
    borderRadius: (width * 0.5) / 2,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 2,
    elevation: 8,
  },
  focusInnerCircle: {alignItems: 'center'},
  focusIcon: {fontSize: 36, marginBottom: 5},
  focusText: {fontSize: 16, fontWeight: '900', textAlign: 'center'},
  statusText: {marginTop: 15, fontSize: 13, fontWeight: '500'},

  // FOCUS SCREEN
  focusScrollContent: {padding: 24, paddingBottom: 40},
  focusHeaderRow: {alignItems: 'center', marginBottom: 20},
  focusStatusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 20,
  },
  liveDot: {width: 8, height: 8, borderRadius: 4, marginRight: 8},
  focusStatusText: {fontSize: 12, fontWeight: 'bold', letterSpacing: 1},

  // TIMER
  timerCenter: {alignItems: 'center', marginBottom: 24},
  timerMainText: {
    fontSize: 72,
    fontWeight: '900',
    fontVariant: ['tabular-nums'],
    letterSpacing: -2,
  },
  timerLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 3,
    marginTop: 8,
  },
  progressBarOuter: {
    width: '80%',
    height: 6,
    borderRadius: 3,
    marginTop: 16,
    overflow: 'hidden',
  },
  progressBarInner: {height: '100%', borderRadius: 3},
  progressText: {fontSize: 11, marginTop: 6},

  // STATS ROW
  statsRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  statCard: {
    flex: 1,
    borderRadius: 12,
    padding: 14,
    alignItems: 'center',
    borderWidth: 1,
  },
  statValue: {fontSize: 22, fontWeight: 'bold'},
  statLabel: {fontSize: 10, marginTop: 4},

  // ACTION BUTTONS
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
  },
  sipButton: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    borderWidth: 1,
  },
  sipButtonText: {fontSize: 14, fontWeight: '700'},
  stopButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 2,
  },
  stopButtonIcon: {fontSize: 16, marginRight: 8, fontWeight: '900'},
  stopButtonText: {fontSize: 14, fontWeight: '900', letterSpacing: 1},

  // VERDICT CARD
  verdictCard: {
    borderRadius: 12,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
  },
  verdictHeader: {fontSize: 11, fontWeight: '600', marginBottom: 8},
  verdictRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 6,
  },
  verdictBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    fontSize: 12,
    fontWeight: '800',
    overflow: 'hidden',
  },
  verdictTime: {fontSize: 11, fontFamily: 'monospace'},
  verdictReason: {fontSize: 12, fontStyle: 'italic', marginTop: 4},
  verdictMeta: {fontSize: 10, marginTop: 6},

  // ACTIVITY LOG
  logSection: {
    borderRadius: 12,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
  },
  logTitle: {fontSize: 12, fontWeight: '700', marginBottom: 10, letterSpacing: 1},
  logEmpty: {textAlign: 'center', paddingVertical: 20, fontSize: 12},
  logEntry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  logDot: {width: 8, height: 8, borderRadius: 4},
  logTime: {fontSize: 11, fontFamily: 'monospace'},
  logReason: {fontSize: 11, flex: 1},

  // HYDRATION POPUP
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  hydrationCard: {
    borderRadius: 16,
    padding: 32,
    alignItems: 'center',
    width: '100%',
    maxWidth: 320,
  },
  hydrationIcon: {fontSize: 48, marginBottom: 12},
  hydrationTitle: {fontSize: 22, fontWeight: 'bold', marginBottom: 8},
  hydrationText: {fontSize: 14, textAlign: 'center', marginBottom: 20},
  hydrationWaiting: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: 12,
    borderWidth: 1,
    gap: 10,
  },
  hydrationPulse: {
    width: 10,
    height: 10,
    borderRadius: 5,
    opacity: 0.8,
  },
  hydrationWaitingText: {fontSize: 14, fontWeight: '600'},

  // SUMMARY SCREEN
  summaryContent: {padding: 24, alignItems: 'center', paddingBottom: 40},
  summaryTitle: {fontSize: 28, fontWeight: '800', marginTop: 40, marginBottom: 8},
  summarySubtitle: {fontSize: 14, marginBottom: 30},
  summaryStatsRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
    width: '100%',
  },
  summaryStatCard: {
    flex: 1,
    borderRadius: 16,
    padding: 18,
    alignItems: 'center',
  },
  summaryStatValue: {fontSize: 26, fontWeight: 'bold'},
  summaryStatLabel: {fontSize: 11, marginTop: 4},
  summaryDuration: {
    width: '100%',
    borderRadius: 12,
    padding: 14,
    alignItems: 'center',
    marginBottom: 16,
  },
  summaryDurationText: {fontSize: 14, fontWeight: '600'},
  newSessionButton: {
    width: '100%',
    paddingVertical: 18,
    borderRadius: 16,
    alignItems: 'center',
    marginTop: 10,
  },
  newSessionButtonText: {
    color: '#000000',
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
});

export default App;
