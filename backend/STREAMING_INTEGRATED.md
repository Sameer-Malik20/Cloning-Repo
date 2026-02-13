# 🚀 STREAMING INTEGRATED - QUICK START

Streaming ab aapke **server.js** mein fully integrated ho gaya hai!

## ⚡ Bas isse run karo:

### Step 1: Dependencies Install Karo
```bash
cd /home/sameer/Calling_AI_AGENNT/backend
npm install
```

### Step 2: Python STT Engine Start Karo (Alag terminal)
```bash
cd /home/sameer/Calling_AI_AGENNT/backend/pybackend
python3 streaming_stt_engine.py
```

### Step 3: Main Server Start Karo
```bash
cd /home/sameer/Calling_AI_AGENNT/backend
node server.js
```

**Bas! Ab tumhara server streaming mode mein chal raha hai!** 🎉

---

## ✅ Check Kro Kya Chal Raha Hai:

```bash
# 1. Health check
curl http://127.0.0.1:5000/api/health

# Output:
# {
#   "status": "ok",
#   "streaming": "active",
#   "timestamp": "2024-02-10T10:30:00Z"
# }

# 2. Streaming metrics
curl http://127.0.0.1:5000/api/streaming/metrics | jq .

# 3. Active sessions
curl http://127.0.0.1:5000/api/streaming/sessions | jq .
```

---

## 🎯 Key Changes:

✅ **Streaming Orchestrator automatically initialized** on server start  
✅ **New API endpoints added:**
- `GET /api/health` - Server + streaming status
- `GET /api/streaming/metrics` - Audio server metrics
- `GET /api/streaming/sessions` - Active session count
- `POST /api/streaming/tts/test` - Test TTS

✅ **Graceful shutdown** - Streaming properly closes on SIGTERM/SIGINT  
✅ **Error handling** - If streaming fails, server continues without it  
✅ **Logging with Pino** - Structured logs for better debugging

---

## 📊 Architecture:

```
Your Frontend/Calls
       ↓
   server.js (port 5000)        ← Main entry point
       ├─ API Routes
       ├─ Campaign Manager
       └─ Streaming Orchestrator (new!)
           ├─ Audio Server (ws://127.0.0.1:8080)
           ├─ STT Engine (127.0.0.1:8083)
           ├─ TTS Engine (127.0.0.1:8084)
           ├─ Session Manager
           └─ Redis State
```

---

## 🔧 Configuration:

Create/Edit: `.env.streaming`

```bash
WS_PORT=8080
STT_PORT=8083
TTS_PORT=8084
MAX_CONCURRENT_SESSIONS=50
STT_MODEL=base.en
STT_WORKERS=4
```

---

## 📚 For Full Details:

- **Architecture**: Read `STREAMING_ARCHITECTURE.md`
- **Setup Guide**: Read `STREAMING_SETUP_GUIDE.md`
- **Quick Reference**: Read `STREAMING_QUICK_REFERENCE.md`

---

## 🆘 Issues?

**Streaming not initializing?**
```bash
# Check logs
grep "Streaming" output.log

# Verify Redis running
redis-cli ping

# Verify Python STT running
curl http://127.0.0.1:8083/stats
```

**Port already in use?**
```bash
lsof -i :8080  # Check port 8080
kill -9 <PID>  # Kill process
```

---

**Ab bas run karo aur enjoy the streaming! 🎉**

`node server.js` करते ही streaming pipeline automatically active हो जाएगा।
