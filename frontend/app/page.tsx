"use client";

// ---------------------------------------------------------------------------
// VitalSync Dashboard
// ---------------------------------------------------------------------------
// This is the main (and only) page of the frontend.  It has three phases:
//
//   1. SETUP   -- User picks session duration, screenshot frequency, and
//                 hydration reminder interval, then hits "Start".
//   2. ACTIVE  -- Countdown timer, periodic productivity checks via the
//                 backend, hydration popup overlay, live activity log.
//   3. SUMMARY -- Session is over; show stats and a "Start New" button.
//
// All timers (countdown, analysis interval, hydration interval) live here
// in the frontend.  The backend just does the heavy lifting (screenshot +
// AI inference) when we call POST /analyze.
// ---------------------------------------------------------------------------

import { useState, useEffect, useRef, useCallback } from "react";
import {
  Camera,
  Clock,
  Droplets,
  Play,
  Square,
  CheckCircle,
  AlertOctagon,
  Activity,
  Cpu,
  MonitorCheck,
  History,
  Trash2,
  ChevronDown,
  ChevronUp,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type AnalysisResult = {
  verdict: string;
  reason: string;
  processing_time: number;
  timestamp: string;
};

/** A saved session summary returned by GET /history. */
type PastSession = {
  date: string;
  time: string;
  planned_minutes: number;
  actual_minutes: number;
  productivity_percent: number;
  total_checks: number;
  productive_checks: number;
  sip_count: number;
  activity_log: AnalysisResult[];
};

/** The three phases the dashboard goes through. */
type SessionPhase = "setup" | "active" | "summary";

// Backend URL -- both services run locally
const API_BASE = "http://localhost:8000";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Turn a number of seconds into a "MM:SS" string for the countdown. */
function formatTime(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function Dashboard() {
  // ---- Session configuration (set on the SETUP screen) ----
  const [sessionMinutes, setSessionMinutes] = useState(45);
  const [screenshotFreq, setScreenshotFreq] = useState(5);
  const [hydrationInterval, setHydrationInterval] = useState(20);

  // ---- Custom input toggles (show/hide the text input for each setting) ----
  const [showCustomSession, setShowCustomSession] = useState(false);
  const [showCustomFreq, setShowCustomFreq] = useState(false);
  const [showCustomHydration, setShowCustomHydration] = useState(false);

  // ---- Session history (loaded from backend on mount) ----
  const [pastSessions, setPastSessions] = useState<PastSession[]>([]);
  const [expandedSession, setExpandedSession] = useState<number | null>(null);

  // ---- Runtime state (used during ACTIVE phase) ----
  const [phase, setPhase] = useState<SessionPhase>("setup");
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [analysisHistory, setAnalysisHistory] = useState<AnalysisResult[]>([]);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [sipCount, setSipCount] = useState(0);
  const [showHydrationPopup, setShowHydrationPopup] = useState(false);

  // ---- Refs that hold interval IDs so we can clear them later ----
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const analysisRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hydrationRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // We store stopSession in a ref so the countdown callback always has
  // the latest version (avoids stale closure problems).
  const stopSessionRef = useRef<() => void>(() => {});

  // ------------------------------------------------------------------
  // Clear every running interval -- used when session ends or unmounts
  // ------------------------------------------------------------------
  const clearAllIntervals = useCallback(() => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    if (analysisRef.current) clearInterval(analysisRef.current);
    if (hydrationRef.current) clearInterval(hydrationRef.current);
    countdownRef.current = null;
    analysisRef.current = null;
    hydrationRef.current = null;
  }, []);

  // ------------------------------------------------------------------
  // Fetch past session history from the backend
  // ------------------------------------------------------------------
  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/history`);
      if (res.ok) {
        const data: PastSession[] = await res.json();
        setPastSessions(data);
      }
    } catch {
      // Backend might not be running yet -- that is fine
    }
  }, []);

  // Load history on first render
  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  // ------------------------------------------------------------------
  // Clear all session history
  // ------------------------------------------------------------------
  const clearHistory = async () => {
    try {
      await fetch(`${API_BASE}/history`, { method: "DELETE" });
      setPastSessions([]);
      setExpandedSession(null);
    } catch {
      console.error("Could not clear history");
    }
  };

  // ------------------------------------------------------------------
  // Stop Session
  // ------------------------------------------------------------------
  const stopSession = useCallback(() => {
    clearAllIntervals();
    setShowHydrationPopup(false);
    setPhase("summary");

    // Tell the backend the session is over (fire-and-forget)
    fetch(`${API_BASE}/session/stop`, { method: "POST" }).catch(() => {});
  }, [clearAllIntervals]);

  // Keep the ref in sync so the countdown interval can call the latest version
  useEffect(() => {
    stopSessionRef.current = stopSession;
  }, [stopSession]);

  // ------------------------------------------------------------------
  // Run a single productivity analysis
  // ------------------------------------------------------------------
  const runAnalysis = async () => {
    setIsAnalyzing(true);
    try {
      const res = await fetch(`${API_BASE}/analyze`, { method: "POST" });
      if (res.ok) {
        const data: AnalysisResult = await res.json();
        setAnalysisHistory((prev) => [data, ...prev]);
      }
    } catch (err) {
      console.error("Analysis request failed:", err);
    } finally {
      setIsAnalyzing(false);
    }
  };

  // ------------------------------------------------------------------
  // Start Session
  // ------------------------------------------------------------------
  const startSession = async () => {
    // 1. Tell the backend about the new session config
    try {
      await fetch(`${API_BASE}/session/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_minutes: sessionMinutes,
          screenshot_freq_minutes: screenshotFreq,
          hydration_interval_minutes: hydrationInterval,
        }),
      });
    } catch (err) {
      console.error("Could not reach backend -- is it running?", err);
    }

    // 2. Reset local state
    const totalSeconds = sessionMinutes * 60;
    setSecondsLeft(totalSeconds);
    setAnalysisHistory([]);
    setSipCount(0);
    setShowHydrationPopup(false);
    setPhase("active");

    // 3. Start the countdown timer (ticks every second)
    countdownRef.current = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          // Time is up -- end the session
          stopSessionRef.current();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    // 4. Run the first productivity check right away, then repeat
    runAnalysis();
    analysisRef.current = setInterval(() => {
      runAnalysis();
    }, screenshotFreq * 60 * 1000);

    // 5. Start the hydration reminder interval
    hydrationRef.current = setInterval(() => {
      setShowHydrationPopup(true);
    }, hydrationInterval * 60 * 1000);
  };

  // ------------------------------------------------------------------
  // Dismiss Hydration Popup
  // ------------------------------------------------------------------
  const dismissHydration = async () => {
    setShowHydrationPopup(false);
    setSipCount((prev) => prev + 1);

    // Record the sip on the backend
    fetch(`${API_BASE}/hydration/dismiss`, { method: "POST" }).catch(() => {});
  };

  // ------------------------------------------------------------------
  // Reset back to the setup screen
  // ------------------------------------------------------------------
  const resetToSetup = () => {
    clearAllIntervals();
    setPhase("setup");
    setAnalysisHistory([]);
    setSipCount(0);
    setShowHydrationPopup(false);
    setExpandedSession(null);

    // Refresh history so the session we just completed appears in the list
    fetchHistory();
  };

  // ------------------------------------------------------------------
  // Cleanup on unmount (e.g. page navigation)
  // ------------------------------------------------------------------
  useEffect(() => {
    return () => clearAllIntervals();
  }, [clearAllIntervals]);

  // ------------------------------------------------------------------
  // Derived stats
  // ------------------------------------------------------------------
  const productiveCount = analysisHistory.filter(
    (a) => a.verdict === "PRODUCTIVE"
  ).length;
  const totalChecks = analysisHistory.length;
  const productivityPercent =
    totalChecks > 0 ? Math.round((productiveCount / totalChecks) * 100) : 0;

  const totalSessionSeconds = sessionMinutes * 60;
  const progressPercent =
    totalSessionSeconds > 0
      ? Math.round(
          ((totalSessionSeconds - secondsLeft) / totalSessionSeconds) * 100
        )
      : 0;

  // ====================================================================
  //  SETUP VIEW
  // ====================================================================
  if (phase === "setup") {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-200 flex flex-col items-center justify-center p-6">
        <div className="w-full max-w-lg">
          {/* ---------- Header ---------- */}
          <div className="text-center mb-10">
            <h1 className="text-4xl font-bold bg-gradient-to-r from-blue-400 to-purple-500 bg-clip-text text-transparent mb-2">
              VitalSync
            </h1>
            <p className="text-slate-400 text-sm">
              AI-Powered Productivity &amp; Wellness Dashboard
            </p>
            <p className="text-slate-500 text-xs mt-1 flex items-center justify-center gap-1">
              <Cpu size={12} />
              Powered by Snapdragon NPU via Ollama
            </p>
          </div>

          {/* ---------- Settings Card ---------- */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-8">
            {/* -- Session Duration -- */}
            <div>
              <label className="text-sm font-semibold text-slate-300 flex items-center gap-2 mb-3">
                <Clock size={16} className="text-blue-400" />
                Session Duration
              </label>
              <div className="grid grid-cols-5 gap-2">
                {[25, 45, 60, 90].map((mins) => (
                  <button
                    key={mins}
                    onClick={() => {
                      setSessionMinutes(mins);
                      setShowCustomSession(false);
                    }}
                    className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                      sessionMinutes === mins && !showCustomSession
                        ? "bg-blue-600 text-white shadow-lg shadow-blue-600/20"
                        : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                    }`}
                  >
                    {mins} min
                  </button>
                ))}
                <button
                  onClick={() => setShowCustomSession(!showCustomSession)}
                  className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                    showCustomSession
                      ? "bg-blue-600 text-white shadow-lg shadow-blue-600/20"
                      : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                  }`}
                >
                  Custom
                </button>
              </div>
              {showCustomSession && (
                <div className="mt-3 flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={480}
                    value={sessionMinutes}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      if (!isNaN(val) && val > 0) setSessionMinutes(val);
                    }}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-blue-500 transition-colors"
                    placeholder="Enter minutes"
                  />
                  <span className="text-sm text-slate-400 shrink-0">min</span>
                </div>
              )}
            </div>

            {/* -- Screenshot Frequency -- */}
            <div>
              <label className="text-sm font-semibold text-slate-300 flex items-center gap-2 mb-3">
                <Camera size={16} className="text-purple-400" />
                Productivity Check Frequency
              </label>
              <p className="text-xs text-slate-500 mb-2">
                How often the AI takes a screenshot and judges your activity.
              </p>
              <div className="grid grid-cols-4 gap-2">
                {[2, 5, 10].map((mins) => (
                  <button
                    key={mins}
                    onClick={() => {
                      setScreenshotFreq(mins);
                      setShowCustomFreq(false);
                    }}
                    className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                      screenshotFreq === mins && !showCustomFreq
                        ? "bg-purple-600 text-white shadow-lg shadow-purple-600/20"
                        : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                    }`}
                  >
                    Every {mins} min
                  </button>
                ))}
                <button
                  onClick={() => setShowCustomFreq(!showCustomFreq)}
                  className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                    showCustomFreq
                      ? "bg-purple-600 text-white shadow-lg shadow-purple-600/20"
                      : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                  }`}
                >
                  Custom
                </button>
              </div>
              {showCustomFreq && (
                <div className="mt-3 flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={screenshotFreq}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      if (!isNaN(val) && val > 0) setScreenshotFreq(val);
                    }}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500 transition-colors"
                    placeholder="Enter minutes"
                  />
                  <span className="text-sm text-slate-400 shrink-0">min</span>
                </div>
              )}
            </div>

            {/* -- Hydration Interval -- */}
            <div>
              <label className="text-sm font-semibold text-slate-300 flex items-center gap-2 mb-3">
                <Droplets size={16} className="text-cyan-400" />
                Hydration Reminder
              </label>
              <p className="text-xs text-slate-500 mb-2">
                A popup will remind you to take a sip of water at this interval.
              </p>
              <div className="grid grid-cols-4 gap-2">
                {[15, 20, 30].map((mins) => (
                  <button
                    key={mins}
                    onClick={() => {
                      setHydrationInterval(mins);
                      setShowCustomHydration(false);
                    }}
                    className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                      hydrationInterval === mins && !showCustomHydration
                        ? "bg-cyan-600 text-white shadow-lg shadow-cyan-600/20"
                        : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                    }`}
                  >
                    Every {mins} min
                  </button>
                ))}
                <button
                  onClick={() => setShowCustomHydration(!showCustomHydration)}
                  className={`py-2.5 rounded-lg text-sm font-medium transition-all ${
                    showCustomHydration
                      ? "bg-cyan-600 text-white shadow-lg shadow-cyan-600/20"
                      : "bg-slate-800 text-slate-400 hover:bg-slate-700"
                  }`}
                >
                  Custom
                </button>
              </div>
              {showCustomHydration && (
                <div className="mt-3 flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={hydrationInterval}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      if (!isNaN(val) && val > 0) setHydrationInterval(val);
                    }}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-cyan-500 transition-colors"
                    placeholder="Enter minutes"
                  />
                  <span className="text-sm text-slate-400 shrink-0">min</span>
                </div>
              )}
            </div>

            {/* -- Start Button -- */}
            <button
              onClick={startSession}
              className="w-full py-4 rounded-xl font-bold text-lg bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white shadow-lg transition-all active:scale-[0.98] flex items-center justify-center gap-2"
            >
              <Play size={20} />
              Start Focus Session
            </button>
          </div>

          {/* ---------- Past Sessions ---------- */}
          {pastSessions.length > 0 && (
            <div className="mt-6 bg-slate-900 border border-slate-800 rounded-2xl p-6">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-sm font-semibold text-slate-300 flex items-center gap-2">
                  <History size={16} className="text-slate-400" />
                  Past Sessions ({pastSessions.length})
                </h3>
                <button
                  onClick={clearHistory}
                  className="text-xs text-slate-500 hover:text-red-400 transition-colors flex items-center gap-1"
                >
                  <Trash2 size={12} />
                  Clear All
                </button>
              </div>

              <div className="space-y-3 max-h-80 overflow-y-auto">
                {pastSessions.map((session, idx) => (
                  <div
                    key={idx}
                    className="bg-slate-800/50 rounded-xl overflow-hidden"
                  >
                    {/* Session summary row -- click to expand */}
                    <button
                      onClick={() =>
                        setExpandedSession(expandedSession === idx ? null : idx)
                      }
                      className="w-full p-3 flex items-center gap-3 hover:bg-slate-800 transition-colors text-left"
                    >
                      {/* Productivity indicator dot */}
                      <div
                        className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                          session.productivity_percent >= 70
                            ? "bg-green-500"
                            : session.productivity_percent >= 40
                            ? "bg-yellow-500"
                            : "bg-red-500"
                        }`}
                      />

                      {/* Date and time */}
                      <div className="shrink-0">
                        <p className="text-xs font-medium text-slate-300">
                          {session.date}
                        </p>
                        <p className="text-xs text-slate-500">{session.time}</p>
                      </div>

                      {/* Stats */}
                      <div className="flex items-center gap-4 ml-auto text-xs text-slate-400">
                        <span
                          className={`font-semibold ${
                            session.productivity_percent >= 70
                              ? "text-green-400"
                              : session.productivity_percent >= 40
                              ? "text-yellow-400"
                              : "text-red-400"
                          }`}
                        >
                          {session.productivity_percent}%
                        </span>
                        <span>{session.actual_minutes}m</span>
                        <span className="flex items-center gap-1">
                          <Camera size={10} />
                          {session.total_checks}
                        </span>
                        <span className="flex items-center gap-1">
                          <Droplets size={10} />
                          {session.sip_count}
                        </span>
                        {expandedSession === idx ? (
                          <ChevronUp size={14} className="text-slate-500" />
                        ) : (
                          <ChevronDown size={14} className="text-slate-500" />
                        )}
                      </div>
                    </button>

                    {/* Expanded activity log */}
                    {expandedSession === idx && session.activity_log.length > 0 && (
                      <div className="px-3 pb-3 space-y-1.5 border-t border-slate-700/50 pt-2">
                        {session.activity_log.map((entry, logIdx) => (
                          <div
                            key={logIdx}
                            className="flex items-center gap-2 text-xs"
                          >
                            {entry.verdict === "PRODUCTIVE" ? (
                              <CheckCircle
                                size={12}
                                className="text-green-500 shrink-0"
                              />
                            ) : (
                              <AlertOctagon
                                size={12}
                                className="text-red-500 shrink-0"
                              />
                            )}
                            <span className="text-slate-500 font-mono">
                              {entry.timestamp}
                            </span>
                            <span className="text-slate-400 truncate">
                              {entry.reason}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>
    );
  }

  // ====================================================================
  //  ACTIVE SESSION VIEW
  // ====================================================================
  if (phase === "active") {
    const latestResult =
      analysisHistory.length > 0 ? analysisHistory[0] : null;

    return (
      <main className="min-h-screen bg-slate-950 text-slate-200 p-6">
        {/* ---- Hydration Popup Overlay ---- */}
        {showHydrationPopup && (
          <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-cyan-500/30 rounded-2xl p-8 max-w-sm w-full text-center shadow-2xl shadow-cyan-500/10">
              <Droplets
                size={64}
                className="text-cyan-400 mx-auto mb-4 animate-bounce"
              />
              <h2 className="text-2xl font-bold text-cyan-300 mb-2">
                Time to Hydrate!
              </h2>
              <p className="text-slate-400 mb-6">
                Take a sip of water to stay focused and healthy.
              </p>
              <button
                onClick={dismissHydration}
                className="w-full py-3 rounded-xl font-semibold bg-cyan-600 hover:bg-cyan-500 text-white transition-all active:scale-[0.98]"
              >
                I Took a Sip
              </button>
            </div>
          </div>
        )}

        <div className="max-w-4xl mx-auto">
          {/* ---- Top Bar ---- */}
          <div className="flex items-center justify-between mb-6">
            <h1 className="text-2xl font-bold bg-gradient-to-r from-blue-400 to-purple-500 bg-clip-text text-transparent">
              VitalSync
            </h1>
            <button
              onClick={stopSession}
              className="px-4 py-2 rounded-lg bg-red-600/20 text-red-400 border border-red-600/30 hover:bg-red-600/30 transition-all flex items-center gap-2 text-sm font-medium"
            >
              <Square size={14} />
              End Session
            </button>
          </div>

          {/* ---- Row 1: Timer + Latest Check ---- */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            {/* Session Timer */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
              <div className="flex items-center gap-2 text-sm text-slate-400 mb-4">
                <Clock size={14} />
                Session Timer
              </div>
              <div className="text-5xl font-mono font-bold text-white mb-4 tracking-wider">
                {formatTime(secondsLeft)}
              </div>
              {/* Progress Bar */}
              <div className="w-full bg-slate-800 rounded-full h-2 mb-2">
                <div
                  className="bg-gradient-to-r from-blue-500 to-purple-500 h-2 rounded-full transition-all duration-1000"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <p className="text-xs text-slate-500">
                {progressPercent}% complete
              </p>
            </div>

            {/* Latest Productivity Check */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
              <div className="flex items-center gap-2 text-sm text-slate-400 mb-4">
                <MonitorCheck size={14} />
                Latest Check
                {isAnalyzing && (
                  <span className="ml-auto text-xs text-blue-400 animate-pulse">
                    Analyzing...
                  </span>
                )}
              </div>

              {latestResult ? (
                <div>
                  <div className="flex items-center gap-3 mb-2">
                    {latestResult.verdict === "PRODUCTIVE" ? (
                      <CheckCircle size={32} className="text-green-500" />
                    ) : (
                      <AlertOctagon size={32} className="text-red-500" />
                    )}
                    <span
                      className={`text-2xl font-bold ${
                        latestResult.verdict === "PRODUCTIVE"
                          ? "text-green-400"
                          : "text-red-400"
                      }`}
                    >
                      {latestResult.verdict}
                    </span>
                  </div>
                  <p className="text-sm text-slate-400 italic">
                    &quot;{latestResult.reason}&quot;
                  </p>
                  <p className="text-xs text-slate-500 mt-2">
                    at {latestResult.timestamp} &middot;{" "}
                    {latestResult.processing_time}s inference
                  </p>
                </div>
              ) : (
                <div className="text-slate-600 flex items-center gap-2">
                  <Camera size={20} />
                  <span className="text-sm">
                    Running first check now...
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* ---- Row 2: Three stat cards ---- */}
          <div className="grid grid-cols-3 gap-4 mb-4">
            {/* Productivity Score */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 text-center">
              <Activity size={16} className="text-purple-400 mx-auto mb-2" />
              <div className="text-2xl font-bold text-white">
                {productivityPercent}%
              </div>
              <p className="text-xs text-slate-500">Productivity</p>
            </div>

            {/* Checks Done */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 text-center">
              <Camera size={16} className="text-blue-400 mx-auto mb-2" />
              <div className="text-2xl font-bold text-white">{totalChecks}</div>
              <p className="text-xs text-slate-500">Checks Done</p>
            </div>

            {/* Sips Taken */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 text-center">
              <Droplets size={16} className="text-cyan-400 mx-auto mb-2" />
              <div className="text-2xl font-bold text-white">{sipCount}</div>
              <p className="text-xs text-slate-500">Sips Taken</p>
            </div>
          </div>

          {/* ---- Row 3: Activity Log ---- */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
            <h3 className="text-sm font-semibold text-slate-300 mb-4 flex items-center gap-2">
              <Activity size={14} />
              Activity Log
            </h3>

            {analysisHistory.length === 0 ? (
              <p className="text-sm text-slate-600 text-center py-8">
                No checks yet. The first analysis is running now...
              </p>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto">
                {analysisHistory.map((entry, index) => (
                  <div
                    key={index}
                    className="flex items-center gap-3 p-3 bg-slate-800/50 rounded-lg"
                  >
                    {entry.verdict === "PRODUCTIVE" ? (
                      <CheckCircle
                        size={16}
                        className="text-green-500 shrink-0"
                      />
                    ) : (
                      <AlertOctagon
                        size={16}
                        className="text-red-500 shrink-0"
                      />
                    )}
                    <span className="text-xs text-slate-500 font-mono shrink-0">
                      {entry.timestamp}
                    </span>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        entry.verdict === "PRODUCTIVE"
                          ? "text-green-400"
                          : "text-red-400"
                      }`}
                    >
                      {entry.verdict}
                    </span>
                    <span className="text-xs text-slate-400 truncate">
                      {entry.reason}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </main>
    );
  }

  // ====================================================================
  //  SUMMARY VIEW
  // ====================================================================
  return (
    <main className="min-h-screen bg-slate-950 text-slate-200 flex flex-col items-center justify-center p-6">
      <div className="w-full max-w-lg">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center">
          <h2 className="text-3xl font-bold text-white mb-2">
            Session Complete
          </h2>
          <p className="text-slate-400 mb-8">
            Great work! Here is your session summary.
          </p>

          {/* Stats Row */}
          <div className="grid grid-cols-3 gap-4 mb-8">
            <div className="bg-slate-800 rounded-xl p-4">
              <div className="text-2xl font-bold text-purple-400">
                {productivityPercent}%
              </div>
              <p className="text-xs text-slate-500 mt-1">Productive</p>
            </div>
            <div className="bg-slate-800 rounded-xl p-4">
              <div className="text-2xl font-bold text-blue-400">
                {totalChecks}
              </div>
              <p className="text-xs text-slate-500 mt-1">Checks</p>
            </div>
            <div className="bg-slate-800 rounded-xl p-4">
              <div className="text-2xl font-bold text-cyan-400">{sipCount}</div>
              <p className="text-xs text-slate-500 mt-1">Sips</p>
            </div>
          </div>

          {/* Mini Activity Log */}
          {analysisHistory.length > 0 && (
            <div className="mb-8 text-left">
              <h3 className="text-sm font-semibold text-slate-300 mb-3">
                Activity Log
              </h3>
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {analysisHistory.map((entry, index) => (
                  <div
                    key={index}
                    className="flex items-center gap-2 p-2 bg-slate-800/50 rounded-lg"
                  >
                    {entry.verdict === "PRODUCTIVE" ? (
                      <CheckCircle
                        size={14}
                        className="text-green-500 shrink-0"
                      />
                    ) : (
                      <AlertOctagon
                        size={14}
                        className="text-red-500 shrink-0"
                      />
                    )}
                    <span className="text-xs text-slate-500 font-mono">
                      {entry.timestamp}
                    </span>
                    <span className="text-xs text-slate-400 truncate">
                      {entry.reason}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Restart Button */}
          <button
            onClick={resetToSetup}
            className="w-full py-4 rounded-xl font-bold text-lg bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white shadow-lg transition-all active:scale-[0.98]"
          >
            Start New Session
          </button>
        </div>
      </div>
    </main>
  );
}
