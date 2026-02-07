import React, { useState, useEffect } from 'react';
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
} from 'react-native';
import { socket } from './src/services/socket';

const { width } = Dimensions.get('window');

// --- THEME CONFIGURATION ---
const THEMES = {
  dark: {
    background: '#121212',
    cardBg: '#1E1E1E',
    textPrimary: '#FFFFFF',
    textSecondary: '#888888',
    borderColor: '#2A2A2A',
    focusInactive: '#1A1A1A',
    accent: '#CCFF00', // Volt Green
    danger: '#FF4444',
    statusBar: 'light-content',
    toggleIcon: '☀️',
  },
  light: {
    background: '#F2F5F8',
    cardBg: '#FFFFFF',
    textPrimary: '#1A1A1A',
    textSecondary: '#64748B',
    borderColor: '#E2E8F0',
    focusInactive: '#E2E8F0',
    accent: '#3B82F6', // Electric Blue
    danger: '#FF4444',
    statusBar: 'dark-content',
    toggleIcon: '🌙',
  }
};

// --- HELPER: FORMAT TIME (MM:SS) ---
const formatTime = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
};

// --- REUSABLE SELECTOR ROW ---
const SelectorRow = ({ label, options, selected, onSelect, theme, customVal, onCustomChange }: any) => (
  <View style={styles.selectorContainer}>
    <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>{label}</Text>
    
    <View style={styles.optionsRow}>
      {/* PRESETS */}
      {options.map((opt: string) => (
        <TouchableOpacity
          key={opt}
          style={[
            styles.optionBtn,
            { 
              backgroundColor: theme.cardBg, 
              borderColor: selected === opt ? theme.accent : theme.borderColor,
              borderWidth: selected === opt ? 2 : 1
            }
          ]}
          onPress={() => onSelect(opt)}
        >
          <Text style={[
            styles.optionText, 
            { color: selected === opt ? theme.textPrimary : theme.textSecondary, fontWeight: selected === opt ? '900' : '600' }
          ]}>
            {opt}
          </Text>
        </TouchableOpacity>
      ))}
      
      {/* CUSTOM BUTTON */}
      <TouchableOpacity
        style={[
          styles.optionBtn, 
          { 
            backgroundColor: theme.cardBg, 
            borderColor: selected === 'Custom' ? theme.accent : theme.borderColor,
            borderWidth: selected === 'Custom' ? 2 : 1,
            borderStyle: 'dashed', 
          }
        ]}
        onPress={() => onSelect('Custom')}
      >
        <Text style={[styles.customLabel, { color: theme.textSecondary }]}>CUSTOM</Text>
        {selected === 'Custom' ? (
           <TextInput 
             style={[styles.miniInput, { color: theme.textPrimary }]}
             placeholder="--"
             placeholderTextColor={theme.textSecondary}
             keyboardType="numeric"
             value={customVal}
             onChangeText={onCustomChange}
             maxLength={3}
             returnKeyType="done"
           />
        ) : (
            <Text style={[styles.miniInput, { color: theme.textSecondary }]}>--</Text>
        )}
      </TouchableOpacity>
    </View>
  </View>
);

function App(): React.JSX.Element {
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>('dark');
  const theme = THEMES[themeMode];

  const [isFocusMode, setIsFocusMode] = useState(false);
  const [timer, setTimer] = useState(0); 
  const [deviceName, setDeviceName] = useState('DETECTING...'); 

  // Config States
  const [duration, setDuration] = useState('45');
  const [customDuration, setCustomDuration] = useState('');
  
  const [checkFreq, setCheckFreq] = useState('5');
  const [customCheck, setCustomCheck] = useState('');

  const [waterFreq, setWaterFreq] = useState('20');
  const [customWater, setCustomWater] = useState('');

  const [stats, setStats] = useState({
    waterIntake: 0,
    activeTime: '45m',
    attentionLevel: 'High',
  });

  useEffect(() => {
    if (Platform.OS === 'android') {
      const brand = Platform.constants.Brand || 'Android';
      const model = Platform.constants.Model || 'Device';
      setDeviceName(`${brand} ${model}`.toUpperCase());
    } else {
      setDeviceName('IOS DEVICE');
    }

    socket.on('connect', () => console.log('Connected:', socket.id));
    socket.on('update_stats', (data: any) => setStats(data));

    return () => {
        socket.off('connect');
        socket.off('update_stats');
    };
  }, []);

  // --- TIMER LOGIC ---
  useEffect(() => {
    let interval: NodeJS.Timeout;
    if (isFocusMode && timer > 0) {
      interval = setInterval(() => {
        setTimer((prev) => prev - 1);
      }, 1000);
    } else if (isFocusMode && timer === 0) {
      // Session Completed
      setIsFocusMode(false);
      Vibration.vibrate([0, 500, 500, 500]); 
      socket.emit('stop_session');
    }
    return () => clearInterval(interval);
  }, [isFocusMode, timer]);

  const toggleTheme = () => {
    setThemeMode(prev => prev === 'dark' ? 'light' : 'dark');
  };

  const toggleFocus = () => {
    if (!isFocusMode) {
      // START SESSION
      const durationMin = parseInt(duration === 'Custom' ? customDuration : duration) || 25;
      setTimer(durationMin * 60);

      Vibration.vibrate([0, 50, 50, 50]); 
      socket.emit('start_session', {
        duration: durationMin,
        check_freq: checkFreq === 'Custom' ? customCheck : checkFreq,
        water_freq: waterFreq === 'Custom' ? customWater : waterFreq
      });
      setIsFocusMode(true);
    } else {
      // STOP SESSION
      Vibration.vibrate(100);
      socket.emit('stop_session');
      setIsFocusMode(false);
    }
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.background }]}>
      <StatusBar barStyle={theme.statusBar as any} backgroundColor={theme.background} />

      {/* --- CONDITIONAL RENDERING FOR MODES --- */}
      
      {!isFocusMode ? (
        /* ======================== */
        /* MODE A: DASHBOARD      */
        /* ======================== */
        <>
          {/* HEADER (Only visible in Dashboard) */}
          <View style={[styles.header, { borderColor: theme.borderColor }]}>
            <View>
              <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>VitalSync</Text>
              <Text style={[styles.headerSubtitle, { color: theme.textSecondary }]}>
                DEVICE: {deviceName}
              </Text>
            </View>
            <TouchableOpacity 
              style={[styles.themeToggle, { backgroundColor: theme.cardBg, borderColor: theme.borderColor }]}
              onPress={toggleTheme}
              activeOpacity={0.7}
            >
              <Text style={{ fontSize: 20 }}>{theme.toggleIcon}</Text>
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={styles.scrollContent}>
            {/* HERO */}
            <View style={styles.heroSection}>
              <TouchableOpacity
                activeOpacity={0.9}
                onPress={toggleFocus}
                style={[
                  styles.focusButton,
                  { backgroundColor: theme.focusInactive, borderColor: theme.borderColor }
                ]}
              >
                <View style={styles.focusInnerCircle}>
                  <Text style={[styles.focusIcon, { color: theme.textPrimary }]}>🛡️</Text>
                  <Text style={[styles.focusText, { color: theme.textPrimary }]}>START{'\n'}SESSION</Text>
                </View>
              </TouchableOpacity>
              <Text style={[styles.statusText, { color: theme.textSecondary }]}>System Idle</Text>
            </View>

            {/* CONTROLS */}
            <View style={{ marginBottom: 30 }}>
                <SelectorRow 
                    label="SESSION DURATION (MIN)" 
                    options={['25', '45', '60', '90']} 
                    selected={duration} onSelect={setDuration} theme={theme}
                    customVal={customDuration} onCustomChange={setCustomDuration}
                />
                <SelectorRow 
                    label="PRODUCTIVITY CHECK (FREQ)" 
                    options={['2', '5', '10', '15']} 
                    selected={checkFreq} onSelect={setCheckFreq} theme={theme}
                    customVal={customCheck} onCustomChange={setCustomCheck}
                />
                <SelectorRow 
                    label="HYDRATION REMINDER (MIN)" 
                    options={['15', '20', '30', '45']} 
                    selected={waterFreq} onSelect={setWaterFreq} theme={theme}
                    customVal={customWater} onCustomChange={setCustomWater}
                />
            </View>

            {/* METRICS */}
            <Text style={[styles.sectionLabel, { color: theme.textSecondary }]}>LIVE METRICS</Text>
            <View style={styles.gridContainer}>
              <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: theme.borderColor }]}>
                <View style={[styles.iconContainer, { backgroundColor: '#E0F7FA' }]}> 
                  <Text style={styles.icon}>💧</Text>
                </View>
                <Text style={[styles.cardValue, { color: theme.textPrimary }]}>
                  {stats.waterIntake} <Text style={[styles.unit, { color: theme.textSecondary }]}>ml</Text>
                </Text>
                <Text style={[styles.cardTitle, { color: theme.textSecondary }]}>Hydration</Text>
                <View style={[styles.barBg, { backgroundColor: theme.borderColor }]}>
                   <View style={[styles.barFill, { width: '40%', backgroundColor: '#00E0FF' }]} />
                </View>
              </View>

              <View style={[styles.card, { backgroundColor: theme.cardBg, borderColor: theme.borderColor }]}>
                 <View style={[styles.iconContainer, { backgroundColor: '#F9FBE7' }]}>
                  <Text style={styles.icon}>🔥</Text>
                </View>
                <Text style={[styles.cardValue, { color: theme.textPrimary }]}>{stats.activeTime}</Text>
                <Text style={[styles.cardTitle, { color: theme.textSecondary }]}>Active Time</Text>
                 <View style={[styles.barBg, { backgroundColor: theme.borderColor }]}>
                   <View style={[styles.barFill, { width: '45%', backgroundColor: theme.accent }]} />
                </View>
              </View>

              <View style={[styles.card, { width: '100%', flexDirection: 'row', alignItems: 'center', backgroundColor: theme.cardBg, borderColor: theme.borderColor }]}>
                 <View style={{ flex: 1 }}>
                    <Text style={[styles.cardTitle, { color: theme.textSecondary, marginBottom: 4 }]}>Attention Level</Text>
                    <Text style={[styles.cardValue, { color: theme.textPrimary }]}>{stats.attentionLevel}</Text>
                    <View style={[styles.barBg, { backgroundColor: theme.borderColor, marginTop: 8 }]}>
                       <View style={[styles.barFill, { width: '90%', backgroundColor: '#AA00FF' }]} />
                    </View>
                 </View>
                 <View style={[styles.iconContainer, { backgroundColor: '#F3E5F5', marginLeft: 15 }]}>
                  <Text style={styles.icon}>🧠</Text>
                </View>
              </View>
            </View>
          </ScrollView>
        </>
      ) : (
        /* ======================== */
        /* MODE B: FOCUS SCREEN   */
        /* ======================== */
        <View style={styles.focusScreenContainer}>
          
          {/* Top Status */}
          <View style={styles.focusHeader}>
            <View style={[styles.liveDot, { backgroundColor: theme.accent }]} />
            <Text style={[styles.focusStatusText, { color: theme.accent }]}>LIVE MONITORING</Text>
          </View>

          {/* Main Timer */}
          <View style={styles.timerCenter}>
            <Text style={[styles.timerMainText, { color: theme.textPrimary }]}>
              {formatTime(timer)}
            </Text>
            <Text style={[styles.timerLabel, { color: theme.textSecondary }]}>
              TIME REMAINING
            </Text>
          </View>

          {/* Stop Button */}
          <TouchableOpacity 
            style={[styles.stopButton, { borderColor: theme.danger, backgroundColor: 'rgba(255, 68, 68, 0.1)' }]}
            onPress={toggleFocus}
            activeOpacity={0.7}
          >
             <Text style={[styles.stopButtonIcon, { color: theme.danger }]}>⏹</Text>
             <Text style={[styles.stopButtonText, { color: theme.danger }]}>STOP SESSION</Text>
          </TouchableOpacity>

        </View>
      )}

    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  
  // HEADER
  header: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 24, paddingVertical: 20, borderBottomWidth: 1,
  },
  headerTitle: { fontSize: 26, fontWeight: '800', letterSpacing: 0.5 },
  headerSubtitle: { fontSize: 10, fontWeight: '700', marginTop: 4, letterSpacing: 1 },
  themeToggle: {
    width: 44, height: 44, borderRadius: 22,
    justifyContent: 'center', alignItems: 'center', borderWidth: 1, elevation: 2,
  },
  
  scrollContent: { padding: 24 },
  
  // SELECTORS
  selectorContainer: { marginBottom: 20 },
  sectionLabel: { fontSize: 12, fontWeight: 'bold', marginBottom: 10, letterSpacing: 1.5, textTransform: 'uppercase' },
  optionsRow: { 
    flexDirection: 'row', width: '100%', gap: 8, justifyContent: 'space-between'
  },
  optionBtn: {
    flex: 1, aspectRatio: 1, borderRadius: 14, justifyContent: 'center', alignItems: 'center', overflow: 'hidden',
  },
  optionText: { fontSize: 13 },
  customLabel: { fontSize: 8, marginBottom: 2, fontWeight: '700' },
  miniInput: { fontSize: 14, fontWeight: 'bold', padding: 0, textAlign: 'center', width: '100%' },

  // HERO
  heroSection: { alignItems: 'center', marginBottom: 30, marginTop: 10 },
  focusButton: {
    width: width * 0.5, height: width * 0.5, borderRadius: (width * 0.5) / 2,
    justifyContent: 'center', alignItems: 'center', borderWidth: 2, elevation: 8,
  },
  focusInnerCircle: { alignItems: 'center' },
  focusIcon: { fontSize: 36, marginBottom: 5 },
  focusText: { fontSize: 16, fontWeight: '900', textAlign: 'center' },
  statusText: { marginTop: 15, fontSize: 13, fontWeight: '500' },

  // --- IMMERSIVE FOCUS MODE STYLES ---
  focusScreenContainer: {
    flex: 1,
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 60,
  },
  focusHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: 20,
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  liveDot: {
    width: 8, height: 8, borderRadius: 4, marginRight: 8,
  },
  focusStatusText: {
    fontSize: 12, fontWeight: 'bold', letterSpacing: 1,
  },
  timerCenter: {
    alignItems: 'center',
  },
  timerMainText: {
    fontSize: 90,
    fontWeight: '900',
    fontVariant: ['tabular-nums'],
    letterSpacing: -2,
  },
  timerLabel: {
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 3,
    marginTop: 10,
  },
  stopButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 20,
    paddingHorizontal: 40,
    borderRadius: 40,
    borderWidth: 2,
  },
  stopButtonIcon: {
    fontSize: 20, marginRight: 10, fontWeight: '900',
  },
  stopButtonText: {
    fontSize: 16, fontWeight: '900', letterSpacing: 1,
  },

  // GRID
  gridContainer: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginBottom: 20 },
  card: {
    width: '48%', borderRadius: 20, padding: 18, marginBottom: 15, borderWidth: 1,
    justifyContent: 'space-between', elevation: 2,
  },
  iconContainer: {
    width: 38, height: 38, borderRadius: 12, justifyContent: 'center', alignItems: 'center', marginBottom: 12,
  },
  icon: { fontSize: 20 },
  cardValue: { fontSize: 22, fontWeight: 'bold', marginBottom: 2 },
  unit: { fontSize: 14, fontWeight: 'normal' },
  cardTitle: { fontSize: 13, fontWeight: '600', marginBottom: 12 },
  barBg: { height: 6, borderRadius: 3, width: '100%', overflow: 'hidden' },
  barFill: { height: '100%', borderRadius: 3 },
});

export default App;