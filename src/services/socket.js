// src/services/socket.js
import io from 'socket.io-client';

// STEP A: USE YOUR LENOVO YOGA'S IP FOR DEV
// Run 'ipconfig' in terminal to find this (e.g., 192.168.1.5)
const DEV_IP = '192.168.1.157'; 

// STEP B: SNAPDRAGON LAPTOP IP (Teammate's PC)
// When integrating, you will change this to their IP
const LAPTOP_IP = '192.168.1.162'; 

// Current Target
const SOCKET_URL = `http://${DEV_IP}:5000`; 

export const socket = io(SOCKET_URL, {
  transports: ['websocket'],
  reconnection: true,
  reconnectionAttempts: Infinity,
});