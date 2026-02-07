# backend/main.py
#
# FastAPI + Socket.IO server that powers VitalSync.
#
# It handles:
#   1. Session lifecycle (start / stop / status) via HTTP *and* Socket.IO
#   2. Screenshot analysis via Ollama (productivity check)
#   3. Hydration enforcement (webcam-based sip detection via YOLO on NPU)
#   4. Real-time communication with a mobile app over Socket.IO
#
# HOW IT WORKS:
#   - The desktop Next.js frontend still talks over HTTP (nothing changes).
#   - The mobile app connects via Socket.IO over the local WiFi network.
#   - Both FastAPI (HTTP) and Socket.IO run on the SAME port (8000).
#   - Background tasks (timer countdown, analysis loop, hydration reminders)
#     now live here in the backend so the mobile stays in sync automatically.
#
# RUN:
#   uv run uvicorn backend.main:combined_app --reload --port 8000

# ---------------------------------------------------------------------------
# Imports
# ---------------------------------------------------------------------------
from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from datetime import datetime
from pathlib import Path
from PIL import Image
import pyautogui
import socketio
import asyncio
import logging
import ollama
import subprocess
import json
import time
import sys
import re
import io

# ---------------------------------------------------------------------------
# Logger -- We create our own handler that writes directly to stderr.
# This guarantees output appears in the terminal even when uvicorn runs
# with --reload (which swallows stdout from print() calls).
# ---------------------------------------------------------------------------
logger = logging.getLogger("vitalsync")
logger.setLevel(logging.DEBUG)
if not logger.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setLevel(logging.DEBUG)
    _handler.setFormatter(logging.Formatter("%(levelname)s:     %(message)s"))
    logger.addHandler(_handler)


# ---------------------------------------------------------------------------
# 1. Create the Socket.IO server
# ---------------------------------------------------------------------------
# async_mode="asgi" makes it compatible with FastAPI (both are ASGI apps).
# cors_allowed_origins="*" lets the mobile app connect from any IP on the LAN.
# ---------------------------------------------------------------------------
sio = socketio.AsyncServer(
    async_mode="asgi",
    cors_allowed_origins="*",
)

# ---------------------------------------------------------------------------
# 2. Create the FastAPI app (your existing HTTP API)
# ---------------------------------------------------------------------------
app = FastAPI()

# ---------------------------------------------------------------------------
# 3. Wrap them together into a single ASGI application
# ---------------------------------------------------------------------------
# When a request comes in on port 8000:
#   - If it is a Socket.IO request (e.g. /socket.io/...) --> handled by sio
#   - If it is a normal HTTP request (e.g. /session/start) --> handled by app
# This is why both can share the same port.
# ---------------------------------------------------------------------------
combined_app = socketio.ASGIApp(sio, other_asgi_app=app)


@app.on_event("startup")
async def _on_startup():
    """Log a confirmation message when the server is ready."""
    logger.info("VitalSync backend is ready. Logging is working.")


# ---------------------------------------------------------------------------
# CORS -- allow the desktop frontend AND any mobile device on the LAN
# ---------------------------------------------------------------------------
# "*" means "allow requests from any origin".  This is safe because this
# server only runs on your local machine and is not exposed to the internet.
# ---------------------------------------------------------------------------
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Shared prompts for the AI vision model
# ---------------------------------------------------------------------------
SYSTEM_PROMPT = (
    "You are a screen activity classifier. "
    "You will receive a screenshot of a user's desktop. "
    "Your ONLY job is to classify the visible activity as PRODUCTIVE or PROCRASTINATION.\n\n"
    "Rules:\n"
    "- PRODUCTIVE: coding, writing, reading documentation, studying, work tools "
    "(IDE, terminal, Slack, Teams, email, spreadsheets, Notion, Google Docs)\n"
    "- PROCRASTINATION: social media feeds, gaming, entertainment videos, memes, online shopping\n"
    "- YouTube is PRODUCTIVE only if the video title is clearly educational or a tutorial\n"
    "- If you are unsure, lean towards PRODUCTIVE\n\n"
    "You MUST reply in EXACTLY this format and nothing else:\n"
    "VERDICT: PRODUCTIVE\n"
    "REASON: One short sentence\n\n"
    "Examples:\n"
    "VERDICT: PRODUCTIVE\n"
    "REASON: User is writing Python code in VS Code.\n\n"
    "VERDICT: PROCRASTINATION\n"
    "REASON: User is scrolling the Instagram feed.\n"
)

USER_PROMPT = "Classify this screenshot. /no_think"


# ---------------------------------------------------------------------------
# In-memory session state
# ---------------------------------------------------------------------------
# This dictionary holds everything about the current focus session.
# It resets each time a new session starts.
# ---------------------------------------------------------------------------
session_state = {
    "active": False,
    "start_time": None,
    "session_minutes": 60,
    "screenshot_freq_minutes": 5,
    "hydration_interval_minutes": 20,
    "analysis_history": [],
    "sip_count": 0,
}

# ---------------------------------------------------------------------------
# Background task references
# ---------------------------------------------------------------------------
# We keep references to the running asyncio tasks so we can cancel them
# when the session ends.  Keys: "timer", "analysis", "hydration"
# ---------------------------------------------------------------------------
_background_tasks: dict[str, asyncio.Task | None] = {
    "timer": None,
    "analysis": None,
    "hydration": None,
}

# ---------------------------------------------------------------------------
# Sip detector subprocess
# ---------------------------------------------------------------------------
# The YOLO sip detector runs as a SEPARATE PROCESS (not a thread) because
# the Qualcomm QNN execution provider only works correctly in a standalone
# Python process -- it fails silently inside uvicorn's worker process.
#
# We keep a reference to the running subprocess so we can kill it when
# the session ends.
# ---------------------------------------------------------------------------
_sip_process: subprocess.Popen | None = None

# Path to the sip detection script.
# We use app.py directly because it is the proven-working script that
# loads the YOLO model on the NPU via QNNExecutionProvider.
# The --hydration flag puts it in hydration-check mode.
_SIP_CHECK_SCRIPT = str(Path(__file__).parent.parent / "app.py")

# Path to the Python executable inside the virtual environment.
# IMPORTANT: We cannot use sys.executable because when uvicorn runs
# with --reload, the worker process uses the base Python interpreter
# (not the venv one), and the base Python does not have onnxruntime-qnn.
# By explicitly pointing to the venv Python, the sip detector subprocess
# always has access to the correct packages.
_PROJECT_ROOT = Path(__file__).parent.parent
_VENV_PYTHON = str(_PROJECT_ROOT / ".venv" / "Scripts" / "python.exe")
if not Path(_VENV_PYTHON).exists():
    # Fallback: if the venv path doesn't exist, use whatever Python
    # is currently running (works when NOT using --reload).
    _VENV_PYTHON = sys.executable
    logger.warning(
        f"[Config] Venv python not found at expected path, "
        f"falling back to sys.executable: {_VENV_PYTHON}"
    )


# ---------------------------------------------------------------------------
# Session history persistence (unchanged from before)
# ---------------------------------------------------------------------------
HISTORY_FILE = Path(__file__).parent / "session_history.json"


def load_history() -> list:
    """Read the session history from disk. Returns [] if file missing."""
    if HISTORY_FILE.exists():
        try:
            return json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return []
    return []


def save_history(history: list) -> None:
    """Write the session history list to disk as formatted JSON."""
    HISTORY_FILE.write_text(
        json.dumps(history, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )


def save_current_session() -> dict:
    """
    Build a summary of the current session and append it to the history file.
    Called when a session is stopped (either manually or when the timer ends).
    Returns the summary dict.
    """
    checks = session_state["analysis_history"]
    total_checks = len(checks)
    productive_checks = sum(1 for c in checks if c.get("verdict") == "PRODUCTIVE")
    productivity_percent = (
        round((productive_checks / total_checks) * 100) if total_checks > 0 else 0
    )

    elapsed_minutes = 0
    if session_state["start_time"]:
        elapsed_minutes = round((time.time() - session_state["start_time"]) / 60, 1)

    summary = {
        "date": datetime.now().strftime("%Y-%m-%d"),
        "time": datetime.now().strftime("%H:%M"),
        "planned_minutes": session_state["session_minutes"],
        "actual_minutes": elapsed_minutes,
        "productivity_percent": productivity_percent,
        "total_checks": total_checks,
        "productive_checks": productive_checks,
        "sip_count": session_state["sip_count"],
        "activity_log": checks,
    }

    history = load_history()
    history.insert(0, summary)
    save_history(history)

    logger.info(f"[History] Session saved. Total sessions on file: {len(history)}")
    return summary


# ---------------------------------------------------------------------------
# Pydantic models for HTTP request bodies
# ---------------------------------------------------------------------------
class SessionConfig(BaseModel):
    """Body sent by the frontend when the user clicks 'Start Session'."""
    session_minutes: int
    screenshot_freq_minutes: int
    hydration_interval_minutes: int


# ===================================================================
#
#  CORE LOGIC: SCREENSHOT ANALYSIS
#
# ===================================================================
# This function is shared by both the HTTP endpoint and the background
# analysis loop.  It captures the screen, sends it to Ollama, parses
# the response, stores the result, and broadcasts it via Socket.IO.
# ===================================================================

def _blocking_screenshot_and_inference() -> dict:
    """
    This function runs the BLOCKING parts of the analysis:
      1. Take a screenshot (pyautogui -- blocking)
      2. Send it to Ollama (ollama.chat -- blocking, takes 5-20 seconds)
      3. Parse the response

    It runs in a separate thread via asyncio.to_thread() so it does NOT
    freeze the event loop.  This is important because while Ollama is
    thinking, the timer_loop still needs to emit "timer_tick" every second.

    Returns a dict with the result, or raises an exception on failure.
    """
    start = time.time()

    # ------------------------------------------------------------------
    # Step 1: Capture the screen and resize to 768px wide
    # ------------------------------------------------------------------
    screenshot = pyautogui.screenshot()

    base_width = 768
    width_ratio = base_width / float(screenshot.size[0])
    new_height = int(float(screenshot.size[1]) * width_ratio)
    screenshot = screenshot.resize(
        (base_width, new_height), Image.Resampling.LANCZOS
    )

    # ------------------------------------------------------------------
    # Step 2: Convert to JPEG bytes (quality 70)
    # ------------------------------------------------------------------
    buffer = io.BytesIO()
    screenshot.save(buffer, format="JPEG", quality=70)
    image_bytes = buffer.getvalue()

    logger.info(
        f"[Analysis] Screenshot: {base_width}x{new_height}, "
        f"payload: {len(image_bytes) / 1024:.1f} KB"
    )

    # ------------------------------------------------------------------
    # Step 3: Send to the vision model via Ollama (BLOCKING call)
    # ------------------------------------------------------------------
    response = ollama.chat(
        model="qwen3-vl",
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": USER_PROMPT, "images": [image_bytes]},
        ],
        options={"num_predict": 200, "temperature": 0},
    )

    full_text = response["message"]["content"]

    logger.info("=" * 60)
    logger.info("RAW MODEL OUTPUT:")
    logger.info(full_text)
    logger.info("=" * 60)

    # ------------------------------------------------------------------
    # Step 4: Parse the response
    # ------------------------------------------------------------------
    cleaned_text = re.sub(
        r"<think>.*?</think>", "", full_text, flags=re.DOTALL
    ).strip()

    verdict = "UNKNOWN"
    reason = cleaned_text

    # Strategy 1: Look for structured VERDICT: / REASON: format
    if "VERDICT:" in cleaned_text.upper():
        parts = re.split(r"REASON:", cleaned_text, flags=re.IGNORECASE)
        verdict_part = (
            re.split(r"VERDICT:", parts[0], flags=re.IGNORECASE)[-1]
            .strip()
            .upper()
        )

        if "PRODUCTIVE" in verdict_part and "PROCRASTINATION" not in verdict_part:
            verdict = "PRODUCTIVE"
        elif "PROCRASTINATION" in verdict_part:
            verdict = "PROCRASTINATION"

        if len(parts) > 1:
            reason = parts[1].strip()

    # Strategy 2: Fallback keyword search
    if verdict == "UNKNOWN":
        upper_text = cleaned_text.upper()
        if "PROCRASTINATION" in upper_text:
            verdict = "PROCRASTINATION"
        elif "PRODUCTIVE" in upper_text:
            verdict = "PRODUCTIVE"

    result = {
        "verdict": verdict,
        "reason": reason,
        "processing_time": round(time.time() - start, 2),
        "timestamp": datetime.now().strftime("%H:%M:%S"),
    }

    logger.info(f"[Analysis] VERDICT: {verdict} | REASON: {reason}")
    return result


async def run_analysis() -> dict | None:
    """
    Capture a screenshot, send it to the AI, parse the verdict,
    save it to session_state, and broadcast to all socket clients.

    The heavy work (screenshot + Ollama inference) runs in a background
    thread via asyncio.to_thread() so the event loop stays free for
    timer ticks, Socket.IO events, and HTTP requests.

    Returns the result dict, or None if an error occurred.
    """
    try:
        # Run the blocking screenshot + AI call in a separate thread
        result = await asyncio.to_thread(_blocking_screenshot_and_inference)

        # Save to session history (back on the main thread)
        session_state["analysis_history"].insert(0, result)

        # Broadcast the result to all connected Socket.IO clients (mobile)
        await sio.emit("verdict_update", result)

        return result

    except Exception as e:
        logger.error(f"[Analysis] Error: {e}")
        await sio.emit("analysis_error", {"error": str(e)})
        return None


# ===================================================================
#
#  BACKGROUND TASKS
#
# ===================================================================
# These three async loops run in the background while a session is
# active.  They push real-time updates to all connected Socket.IO
# clients so the mobile app stays perfectly in sync.
#
# Previously, these timers lived in the Next.js frontend (page.tsx).
# Moving them here means:
#   - The mobile gets live data without polling
#   - Closing the browser tab does not kill the session
#   - There is one source of truth (the backend)
# ===================================================================

async def timer_loop():
    """
    Runs every second.  Calculates seconds_left and emits "timer_tick"
    to all connected clients.  When time is up, it auto-stops the session.
    """
    logger.info("[Timer] Background timer started")
    try:
        while session_state["active"]:
            elapsed = time.time() - session_state["start_time"]
            total = session_state["session_minutes"] * 60
            seconds_left = max(0, int(total - elapsed))

            await sio.emit("timer_tick", {"seconds_left": seconds_left})

            if seconds_left <= 0:
                logger.info("[Timer] Time is up -- auto-stopping session")
                await _stop_session_internal()
                break

            await asyncio.sleep(1)
    except asyncio.CancelledError:
        logger.info("[Timer] Background timer cancelled")


async def analysis_loop():
    """
    Runs the AI screenshot analysis at the configured interval.
    The first check fires immediately, then repeats every N minutes.
    """
    logger.info("[Analysis] Background analysis loop started")
    try:
        while session_state["active"]:
            # Tell clients we are about to take a screenshot
            await sio.emit("analyzing", {})

            # Run the actual analysis (screenshot + AI)
            await run_analysis()

            # Wait for the configured interval before the next check
            await asyncio.sleep(
                session_state["screenshot_freq_minutes"] * 60
            )
    except asyncio.CancelledError:
        logger.info("[Analysis] Background analysis loop cancelled")


async def hydration_loop():
    """
    Runs every hydration_interval_minutes.  When the timer fires:

      1. Notify all clients (mobile shows a "take a sip" screen).
      2. Launch the sip detector as a SEPARATE PROCESS.
         This is critical because the QNN (NPU) execution provider only
         works correctly in a standalone Python process -- it fails
         silently inside uvicorn's worker.
      3. When the subprocess exits with code 0 (sip detected) or 1
         (timeout), update the sip count and tell all clients.

    The YOLO model runs via ONNX Runtime with the QNN Execution Provider
    in the subprocess, so you will see an NPU spike in Task Manager.
    """
    global _sip_process

    logger.info("[Hydration] Background hydration loop started")
    try:
        while session_state["active"]:
            # Wait first, then remind (so the first reminder is not immediate)
            await asyncio.sleep(
                session_state["hydration_interval_minutes"] * 60
            )

            if not session_state["active"]:
                break

            # --- Step 1: Notify all clients ---
            await sio.emit("hydration_reminder", {})
            logger.info("[Hydration] Reminder sent -- launching sip detector subprocess")

            # --- Step 2: Launch the sip detector as a subprocess ---
            # Key details:
            #   - We use subprocess.Popen (NOT asyncio.create_subprocess_exec)
            #     because Windows' default event loop does not support async
            #     subprocess creation (raises NotImplementedError).
            #   - asyncio.to_thread() runs the blocking .communicate() in a
            #     background thread so the event loop stays free for timer
            #     ticks, Socket.IO events, etc.
            #   - _VENV_PYTHON = the Python inside the venv (has onnxruntime-qnn)
            #     We do NOT use sys.executable because --reload makes it point
            #     to the base Python which lacks our packages.
            #   - "-u" flag = unbuffered output so we see logs immediately
            #   - cwd = project root, so "yolo11n.onnx" resolves correctly
            #   - This runs as a SEPARATE PROCESS so QNN/NPU works
            #     (QNN fails silently inside uvicorn's worker process)
            project_root = str(Path(__file__).parent.parent)
            timeout_sec = 300  # 5 minutes max wait

            logger.info(f"[Hydration] Using Python: {_VENV_PYTHON}")
            logger.info(f"[Hydration] Script: {_SIP_CHECK_SCRIPT}")
            logger.info(f"[Hydration] CWD: {project_root}")

            try:
                _sip_process = subprocess.Popen(
                    [_VENV_PYTHON, "-u", _SIP_CHECK_SCRIPT,
                     "--hydration", "--timeout", str(timeout_sec)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    cwd=project_root,
                )
            except Exception as spawn_err:
                logger.error(f"[Hydration] Failed to launch subprocess: {spawn_err}")
                continue

            logger.info(f"[Hydration] Sip detector started (PID {_sip_process.pid})")

            # Wait for the subprocess in a background thread so the
            # asyncio event loop stays responsive for other tasks.
            stdout_bytes, _ = await asyncio.to_thread(_sip_process.communicate)

            # Print the subprocess output for debugging
            if stdout_bytes:
                for line in stdout_bytes.decode(errors="replace").strip().splitlines():
                    logger.info(f"[Sip Detector] {line}")

            exit_code = _sip_process.returncode
            _sip_process = None

            if not session_state["active"]:
                break

            # --- Step 3: Update state and notify clients ---
            if exit_code == 0:
                # Exit code 0 = sip was detected
                session_state["sip_count"] += 1
                count = session_state["sip_count"]
                logger.info(f"[Hydration] Sip verified by camera! Total: {count}")
                await sio.emit("sip_recorded", {"sip_count": count})
            else:
                # Exit code 1 = timeout or error
                logger.info("[Hydration] Sip detection timed out or failed")
                await sio.emit("hydration_timeout", {
                    "sip_count": session_state["sip_count"],
                })

    except asyncio.CancelledError:
        # Session ended while sip detector was running -- kill it
        if _sip_process is not None and _sip_process.returncode is None:
            logger.info("[Hydration] Killing sip detector subprocess")
            _sip_process.kill()
            _sip_process = None
        logger.info("[Hydration] Background hydration loop cancelled")


# ===================================================================
#
#  HELPER FUNCTIONS: START / STOP BACKGROUND TASKS
#
# ===================================================================

def _start_background_tasks(include_analysis: bool = True):
    """
    Start the background loops for the active session.

    Args:
        include_analysis: If True, also start the automatic analysis loop.
            Set to False when the desktop frontend starts the session,
            because it already runs its own analysis timer via setInterval
            and calls POST /analyze.  Set to True when the mobile starts
            the session, because there is no frontend timer -- the backend
            needs to handle everything.
    """
    loop = asyncio.get_event_loop()
    _background_tasks["timer"] = loop.create_task(timer_loop())
    _background_tasks["hydration"] = loop.create_task(hydration_loop())

    if include_analysis:
        _background_tasks["analysis"] = loop.create_task(analysis_loop())
        logger.info("[Tasks] All background tasks started (including analysis)")
    else:
        logger.info("[Tasks] Timer + hydration tasks started (analysis handled by frontend)")


def _cancel_background_tasks():
    """Cancel all running background tasks and stop sip detection."""
    global _sip_process

    # Kill the sip detector subprocess if it is running
    if _sip_process is not None and _sip_process.returncode is None:
        _sip_process.kill()
        _sip_process = None

    for key in _background_tasks:
        task = _background_tasks[key]
        if task is not None and not task.done():
            task.cancel()
        _background_tasks[key] = None
    logger.info("[Tasks] All background tasks cancelled")


async def _stop_session_internal():
    """
    Shared logic for stopping a session.  Called by:
      - The HTTP POST /session/stop endpoint (desktop frontend)
      - The Socket.IO "stop_session_request" event (mobile)
      - The timer_loop when time runs out (auto-stop)

    Saves the session, cancels background tasks, and notifies all clients.
    """
    summary = None
    if session_state["active"]:
        summary = save_current_session()

    session_state["active"] = False
    _cancel_background_tasks()

    payload = {
        "summary": summary,
        "total_checks": len(session_state["analysis_history"]),
        "sip_count": session_state["sip_count"],
    }

    await sio.emit("session_ended", payload)
    logger.info(f"[Session] Ended. Checks: {payload['total_checks']}, Sips: {payload['sip_count']}")

    return payload


# ===================================================================
#
#  SOCKET.IO EVENT HANDLERS (for the mobile app)
#
# ===================================================================
# These are the events the mobile app can send to the desktop.
# Think of each @sio.event function as the Socket.IO equivalent
# of a FastAPI @app.post() endpoint.
# ===================================================================

@sio.event
async def connect(sid, environ):
    """
    A new client (mobile phone) just connected over Socket.IO.
    We immediately send them the current session state so their
    UI can render the correct screen (setup vs active vs summary).
    """
    logger.info(f"[Socket.IO] Client connected: {sid}")

    # Build a snapshot of the current state
    elapsed = 0.0
    seconds_left = 0
    if session_state["active"] and session_state["start_time"]:
        elapsed = time.time() - session_state["start_time"]
        total = session_state["session_minutes"] * 60
        seconds_left = max(0, int(total - elapsed))

    state_snapshot = {
        "active": session_state["active"],
        "session_minutes": session_state["session_minutes"],
        "screenshot_freq_minutes": session_state["screenshot_freq_minutes"],
        "hydration_interval_minutes": session_state["hydration_interval_minutes"],
        "elapsed_seconds": round(elapsed, 1),
        "seconds_left": seconds_left,
        "analysis_history": session_state["analysis_history"],
        "sip_count": session_state["sip_count"],
    }

    # Send ONLY to the client that just connected (not everyone)
    await sio.emit("session_state", state_snapshot, to=sid)


@sio.event
async def disconnect(sid):
    """A client disconnected. Just log it."""
    logger.info(f"[Socket.IO] Client disconnected: {sid}")


@sio.event
async def start_session_request(sid, data):
    """
    The mobile client wants to start a new focus session.

    Expected data:
    {
        "session_minutes": 45,
        "screenshot_freq_minutes": 5,
        "hydration_interval_minutes": 20
    }
    """
    logger.info(f"[Socket.IO] Start session requested by {sid}")

    # If a session is already running, stop it first
    if session_state["active"]:
        await _stop_session_internal()

    # Update session state with the mobile's config
    session_state["active"] = True
    session_state["start_time"] = time.time()
    session_state["session_minutes"] = data.get("session_minutes", 45)
    session_state["screenshot_freq_minutes"] = data.get("screenshot_freq_minutes", 5)
    session_state["hydration_interval_minutes"] = data.get("hydration_interval_minutes", 20)
    session_state["analysis_history"] = []
    session_state["sip_count"] = 0

    # Start the background loops (timer, analysis, hydration)
    _start_background_tasks()

    # Tell ALL connected clients the session has started
    await sio.emit("session_started", {
        "session_minutes": session_state["session_minutes"],
        "screenshot_freq_minutes": session_state["screenshot_freq_minutes"],
        "hydration_interval_minutes": session_state["hydration_interval_minutes"],
    })


@sio.event
async def stop_session_request(sid, data):
    """The mobile client wants to stop the current session."""
    logger.info(f"[Socket.IO] Stop session requested by {sid}")
    await _stop_session_internal()


@sio.event
async def dismiss_hydration_request(sid, data):
    """
    Previously allowed manual sip dismissal from the phone.

    Now that sip detection is camera-based, this event is ignored.
    The hydration popup can ONLY be closed by taking a sip in front
    of the desktop webcam.  The backend's sip_detector handles
    everything and emits 'sip_recorded' when a sip is verified.
    """
    logger.info(f"[Socket.IO] Manual dismiss attempt from {sid} -- ignored (camera-only)")


@sio.event
async def request_history(sid, data):
    """The mobile client is asking for past session history."""
    history = load_history()
    # Send ONLY to the requesting client
    await sio.emit("history_data", history, to=sid)


# ===================================================================
#
#  HTTP ENDPOINTS (for the desktop Next.js frontend)
#
# ===================================================================
# These are your ORIGINAL endpoints.  They still work exactly the same
# for the desktop frontend.  The only additions are:
#   - Starting/stopping background tasks
#   - Broadcasting Socket.IO events so the mobile stays in sync
# ===================================================================

@app.post("/session/start")
async def http_start_session(config: SessionConfig):
    """
    Initialize a new focus session with the user's chosen settings.
    Called by the desktop Next.js frontend via HTTP POST.
    """
    # If a session is already running, stop it first
    if session_state["active"]:
        await _stop_session_internal()

    session_state["active"] = True
    session_state["start_time"] = time.time()
    session_state["session_minutes"] = config.session_minutes
    session_state["screenshot_freq_minutes"] = config.screenshot_freq_minutes
    session_state["hydration_interval_minutes"] = config.hydration_interval_minutes
    session_state["analysis_history"] = []
    session_state["sip_count"] = 0

    logger.info(
        f"[HTTP] Session started: {config.session_minutes}min, "
        f"screenshots every {config.screenshot_freq_minutes}min, "
        f"hydration every {config.hydration_interval_minutes}min"
    )

    # Start background tasks so the mobile gets live updates.
    # include_analysis=False because the desktop frontend already
    # runs its own analysis timer via setInterval in page.tsx.
    _start_background_tasks(include_analysis=False)

    # Notify all Socket.IO clients that a session was started
    await sio.emit("session_started", {
        "session_minutes": config.session_minutes,
        "screenshot_freq_minutes": config.screenshot_freq_minutes,
        "hydration_interval_minutes": config.hydration_interval_minutes,
    })

    return {"status": "started", "config": config.model_dump()}


@app.post("/session/stop")
async def http_stop_session():
    """
    End the current focus session.
    Called by the desktop Next.js frontend via HTTP POST.
    """
    payload = await _stop_session_internal()

    return {
        "status": "stopped",
        "total_checks": payload["total_checks"],
        "total_sips": payload["sip_count"],
        "saved_summary": payload["summary"],
    }


@app.get("/session/status")
async def http_get_session_status():
    """Return the full current state of the session (used for polling)."""
    elapsed = 0.0
    if session_state["active"] and session_state["start_time"]:
        elapsed = time.time() - session_state["start_time"]

    return {
        "active": session_state["active"],
        "session_minutes": session_state["session_minutes"],
        "screenshot_freq_minutes": session_state["screenshot_freq_minutes"],
        "hydration_interval_minutes": session_state["hydration_interval_minutes"],
        "elapsed_seconds": round(elapsed, 1),
        "analysis_history": session_state["analysis_history"],
        "sip_count": session_state["sip_count"],
    }


@app.post("/analyze")
async def http_analyze_screen():
    """
    Capture the screen, send to AI, return the verdict.
    Called by the desktop Next.js frontend on its timer.

    NOTE: Now that background tasks also run analysis, the desktop
    frontend's calls and the background loop might overlap.  That is
    fine -- each call is independent and the results accumulate.
    If you want to avoid double-analysis, you can remove the
    setInterval in page.tsx and let the backend handle it entirely.
    """
    if not session_state["active"]:
        raise HTTPException(status_code=400, detail="No active session")

    result = await run_analysis()

    if result is None:
        raise HTTPException(status_code=500, detail="Analysis failed")

    return result


@app.get("/history")
async def http_get_history():
    """Return all past session summaries (newest first)."""
    return load_history()


@app.delete("/history")
async def http_clear_history():
    """Delete all saved session history."""
    save_history([])
    logger.info("[HTTP] Session history cleared.")
    return {"status": "cleared"}


@app.post("/hydration/dismiss")
async def http_dismiss_hydration():
    """
    Previously allowed manual hydration dismissal from the desktop frontend.

    Now that sip detection is camera-based, this endpoint is a no-op.
    The hydration popup is only dismissed when the YOLO sip detector
    verifies the user took a sip.  The backend emits 'sip_recorded'
    automatically when that happens.

    Kept for backward compatibility so the desktop frontend does not
    break if it still calls this endpoint.
    """
    logger.info("[HTTP] Manual hydration dismiss attempted -- ignored (camera-only)")
    return {
        "status": "ignored",
        "message": "Sip detection is now camera-based. Take a sip in front of the webcam.",
        "sip_count": session_state["sip_count"],
    }


# ===================================================================
#
#  MOBILE TEST PAGE
#
# ===================================================================
# A simple HTML page you can open on your phone to test the Socket.IO
# connection.  Access it at:  http://YOUR_PC_IP:8000/mobile-test
# ===================================================================

@app.get("/mobile-test")
async def mobile_test_page():
    """Serve the test_mobile.html file for phone-based testing."""
    html_path = Path(__file__).parent / "test_mobile.html"
    if not html_path.exists():
        return HTMLResponse("<h1>test_mobile.html not found</h1>", status_code=404)
    return HTMLResponse(html_path.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# Run directly with:
#   uv run uvicorn backend.main:combined_app --reload --port 8000
#
# IMPORTANT: notice we now point to "combined_app" (not "app") so that
# both FastAPI HTTP routes AND Socket.IO connections are served.
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(combined_app, host="0.0.0.0", port=8000)
