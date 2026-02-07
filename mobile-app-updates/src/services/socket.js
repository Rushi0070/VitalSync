// src/services/socket.js
//
// Socket.IO connection to the VitalSync desktop backend.
//
// HOW IT WORKS:
//   The desktop PC runs a FastAPI + Socket.IO server on port 8000.
//   This file creates a persistent connection from the phone to that server
//   over the local WiFi network.  Both devices must be on the same WiFi.
//
// TO CHANGE THE DESKTOP IP:
//   Run 'ipconfig' on the Windows PC and look for the IPv4 address
//   under the WiFi adapter.  Update DESKTOP_IP below.

import io from 'socket.io-client';

// ---------------------------------------------------------------------------
// Desktop PC's local IP address (the Snapdragon laptop running the backend)
// ---------------------------------------------------------------------------
const DESKTOP_IP = '192.168.1.162';
const DESKTOP_PORT = 8000;

const SOCKET_URL = `http://${DESKTOP_IP}:${DESKTOP_PORT}`;

console.log('[VitalSync] Connecting to:', SOCKET_URL);

export const socket = io(SOCKET_URL, {
  // Let Socket.IO start with HTTP polling, then auto-upgrade to WebSocket.
  // Using ['websocket'] alone can fail on some Android devices because the
  // direct WebSocket upgrade gets blocked or dropped silently.
  // The default ['polling', 'websocket'] is the most reliable approach.
  transports: ['polling', 'websocket'],
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
});

// ---------------------------------------------------------------------------
// Debug logging -- helps diagnose connection issues.
// Your friend can see these logs by running:   npx react-native log-android
// or in Android Studio's Logcat, filter by "ReactNativeJS".
// ---------------------------------------------------------------------------
socket.on('connect', () => {
  console.log('[VitalSync] Socket connected! ID:', socket.id);
});

socket.on('connect_error', (err) => {
  console.log('[VitalSync] Connection error:', err.message);
  console.log('[VitalSync] Error details:', JSON.stringify(err));
});

socket.on('disconnect', (reason) => {
  console.log('[VitalSync] Disconnected. Reason:', reason);
});
