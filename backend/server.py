import socketio
import eventlet
import random
from threading import Thread
import time

# Initialize the Server
sio = socketio.Server(cors_allowed_origins='*')
app = socketio.WSGIApp(sio)

# GLOBAL STATE
state = {
    "is_focus_mode": False,
    "water_intake": 0,      # In ml
    "active_time": "0m",
    "attention_level": "High"
}

# --- EVENT LISTENERS ---

@sio.event
def connect(sid, environ):
    print(f"✅ Device Connected: {sid}")
    sio.emit('update_stats', state, to=sid)

@sio.event
def disconnect(sid):
    print(f"❌ Device Disconnected: {sid}")

@sio.event
def start_session(sid, data):
    print(f"⚡ START SESSION RECEIVED: {data}")
    state["is_focus_mode"] = True
    # Here you would start the AI monitoring threads
    sio.emit('session_status', {'active': True})

@sio.event
def stop_session(sid):
    print(f"🛑 STOP SESSION RECEIVED")
    state["is_focus_mode"] = False
    sio.emit('session_status', {'active': False})

# --- BACKGROUND TASKS (SIMULATING AI) ---
def ai_simulation_loop():
    """
    Simulates data coming from the NPU
    """
    start_time = time.time()
    
    while True:
        eventlet.sleep(3)
        
        if state["is_focus_mode"]:
            # Update Active Time
            elapsed = int((time.time() - start_time) / 60)
            state["active_time"] = f"{elapsed}m"

            # Simulate Drinking Water (Randomly)
            if random.random() > 0.8: 
                state["water_intake"] += 50
                print(f"💧 AI Detected Drinking! Total: {state['water_intake']}ml")
            
            # Simulate Attention Level
            state["attention_level"] = random.choice(["Peak Flow", "High", "Distracted"])
            
            # Send to Phone
            sio.emit('update_stats', state)

# Start the simulation thread
thread = Thread(target=ai_simulation_loop)
thread.daemon = True
thread.start()

if __name__ == '__main__':
    # Listen on all network interfaces
    print("🚀 VitalSync AI Server starting on Port 5000...")
    eventlet.wsgi.server(eventlet.listen(('0.0.0.0', 5000)), app)