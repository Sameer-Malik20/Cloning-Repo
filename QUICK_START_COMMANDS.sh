#!/bin/bash

# 🎯 COPY-PASTE THESE COMMANDS TO GET STARTED

echo "╔════════════════════════════════════════════════════════════╗"
echo "║  STREAMING SERVER - QUICK START (Copy-Paste Commands)     ║"
echo "╚════════════════════════════════════════════════════════════╝"
echo ""

# ============================================
# TERMINAL 1: Setup & Install Dependencies
# ============================================

echo "📦 TERMINAL 1: Setup & Install"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "cd /home/sameer/Calling_AI_AGENNT/backend"
echo "npm install"
echo ""
echo "✓ Wait for npm to finish, then move to Terminal 2"
echo ""

# ============================================
# TERMINAL 2: Start Python STT Engine
# ============================================

echo "🐍 TERMINAL 2: Python STT Engine"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "cd /home/sameer/Calling_AI_AGENNT/backend/pybackend"
echo "python3 streaming_stt_engine.py"
echo ""
echo "Expected:"
echo "  [PYTHON] Loading Faster-Whisper Model..."
echo "  [PYTHON] Model Loaded! Ready for requests."
echo ""
echo "✓ Keep this running, then move to Terminal 3"
echo ""

# ============================================
# TERMINAL 3: Start Main Server
# ============================================

echo "🚀 TERMINAL 3: Main Server"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "cd /home/sameer/Calling_AI_AGENNT/backend"
echo "node server.js"
echo ""
echo "Expected:"
echo "  Backend server running on all interfaces on port 5000"
echo "  [INFO] Initializing streaming orchestrator..."
echo "  [INFO] ✓ Streaming pipeline initialized and ready"
echo ""
echo "✓ Server is now running! Move to Terminal 4 to test"
echo ""

# ============================================
# TERMINAL 4: Test & Verify
# ============================================

echo "✅ TERMINAL 4: Test & Verify"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "# Health Check"
echo "curl http://127.0.0.1:5000/api/health"
echo ""
echo "# Streaming Metrics"
echo "curl http://127.0.0.1:5000/api/streaming/metrics | jq ."
echo ""
echo "# Active Sessions"
echo "curl http://127.0.0.1:5000/api/streaming/sessions | jq ."
echo ""
echo "# Test TTS"
echo "curl -X POST http://127.0.0.1:5000/api/streaming/tts/test \\"
echo "  -H 'Content-Type: application/json' \\"
echo "  -d '{\"text\": \"Hello World\", \"sessionId\": \"test_123\"}'"
echo ""
echo "✅ All commands should return 200 OK with JSON responses"
echo ""

# ============================================
# Summary
# ============================================

echo "═════════════════════════════════════════════════════════════"
echo ""
echo "🎉 YOU NOW HAVE A FULLY STREAMING-ENABLED SERVER!"
echo ""
echo "📊 Architecture:"
echo ""
echo "  Terminal 1: npm install (one-time setup)"
echo "  Terminal 2: python3 streaming_stt_engine.py (keeps running)"
echo "  Terminal 3: node server.js (keeps running)"
echo "  Terminal 4: curl commands for testing"
echo ""
echo "🔗 Connection Flow:"
echo ""
echo "  Your Clients/Calls"
echo "         ↓"
echo "  server.js (port 5000)"
echo "         ↓"
echo "  Audio WebSocket (8080)"
echo "         ↓"
echo "  STT Engine (8083) ← Python process"
echo "         ↓"
echo "  LLM Processing"
echo "         ↓"
echo "  TTS Engine (8084)"
echo "         ↓"
echo "  Back to Caller"
echo ""
echo "═════════════════════════════════════════════════════════════"
echo ""
echo "📚 Documentation:"
echo ""
echo "  - Overview: cat STREAMING_SERVER_INTEGRATED.md"
echo "  - Full Guide: cat STREAMING_PRODUCTION_GUIDE.md"
echo "  - Quick Ref: cat STREAMING_QUICK_REFERENCE.md"
echo ""
echo "🆘 Troubleshooting:"
echo ""
echo "  Port in use?"
echo "    lsof -i :5000"
echo "    kill -9 <PID>"
echo ""
echo "  Python crashes?"
echo "    pip3 install --upgrade faster-whisper"
echo ""
echo "  Streaming won't init?"
echo "    redis-cli ping"
echo "    sudo systemctl start redis-server"
echo ""
echo "═════════════════════════════════════════════════════════════"
