# TESTING GUIDE - Verify Real-Time Streaming Works

## Quick Diagnostics Checklist

Run this after implementing fixes:

### 1. Check Python Services Are Running

```bash
# Check if Silero VAD server is running
curl http://127.0.0.1:8091 2>/dev/null && echo "❌ VAD not ready" || echo "✅ VAD responding"

# Check if STT server is running  
curl http://127.0.0.1:8083 2>/dev/null && echo "❌ STT not ready" || echo "✅ STT responding"

# Better: Use websocket test
npm install -g wscat

# Test Silero VAD WebSocket
wscat -c ws://127.0.0.1:8091

# Test STT WebSocket
wscat -c ws://127.0.0.1:8083
```

### 2. Start Backend Server

```bash
cd /home/sameer/Calling_AI_AGENNT/backend
node server.js
```

### 3. Watch Console Logs During Call

Look for these specific log patterns indicating everything is working:

**✅ GOOD SIGNS (Real-time streaming working):**
```
[PARALLEL-START] Starting streaming capture for <channelId> immediately
[REC-STARTED] Recording to /tmp/rec_streaming_<sessionId>.wav
[STREAM-SENT] Chunk 4096 bytes to STT (session: streaming_...)
[STREAM-SENT] Chunk 4096 bytes to STT...
[STREAM-SENT] Chunk 2048 bytes to STT...
[STREAMING-DONE] Silence detected after <time>ms
[STREAMING-FINALIZE] Requesting transcription for session...
```

**❌ BAD SIGNS (Something wrong):**
```
No [STREAM-SENT] messages at all → Audio not streaming
No acknowledgment sounds ("uh_huh.wav") → System not responding to user
Long gaps between messages → Blocking still happening
[STREAM-ERROR] messages → WebSocket connection issues
```

---

## Test Scenarios

### Scenario 1: Basic Greeting Response (5-10 seconds total)

**What to do:**
1. Make a test call to the system
2. Let it ring and answer
3. Listen for greeting within 1-2 seconds (NOT 10-12)
4. Speak something like "I am interested in booking a demo"

**Expected log sequence:**
```
Call answered → recording immediately starts → VAD streaming begins → greeting plays in background
User speaks → audio chunks flowing to STT → silence detected → acknowledgment sound plays → response ready
```

**Timing:**
- Greeting appears: < 1 second from call answer
- Response ready: 2-4 seconds from user stops talking
- Total flow latency: 1.5-2 seconds

---

### Scenario 2: Check Audio Streaming

**In another terminal, monitor the temp directory:**
```bash
watch -n 0.5 'ls -lh /tmp/rec_*.wav 2>/dev/null | tail -5'
```

**Expected behavior:**
- File appears immediately when call answered
- File size grows continuously while user speaking
- File stops growing when silence detected

---

### Scenario 3: Check Python STT Logs

**Terminal 1: Start STT server with verbose logging**
```bash
cd /home/sameer/Calling_AI_AGENNT/backend/pybackend
export PYTHONUNBUFFERED=1
python streaming_stt_engine.py
```

**Expected to see:**
```
[STT-SESSION] Created session: streaming_<channelId>_<time>
[STT-AUDIO] Received 4096 bytes for session streaming_...
[STT-AUDIO] Received 4096 bytes for session streaming_...
[STT-TRANSCRIBE] Processing audio buffer for session...
[STT-RESULT] Transcription: "I am interested in booking a demo"
```

---

### Scenario 4: Check Python VAD Logs  

**Terminal 2: Start VAD server with logging**
```bash
cd /home/sameer/Calling_AI_AGENNT/backend/pybackend
python silero_vad_server.py
```

**Expected to see:**
```
Silero VAD service listening on ws://127.0.0.1:8091
[VAD] Received frame from Node (frame_id=1, audio_len=4096)
[VAD] Speech detected: True (confidence: 0.87)
[VAD] Frame processed (response_time: 45ms)
[VAD] Speech ended, silence detected
```

---

## Performance Metrics to Track

### Good System (After Fix)
- **Greeting delay:** < 0.5 seconds
- **Answer to first response:** 1.5-2 seconds for simple phrases
- **Audio chunk latency:** < 100ms from speaking to chunk reaching Python
- **Chunk streaming:** Continuous while user speaking (no gaps)

### Bad System (Before Fix)
- **Greeting delay:** 10-12 seconds
- **Answer to first response:** 15-20 seconds
- **Audio chunk latency:** Starts only after silence detected (huge delay)
- **Chunk streaming:** Non-existent (batch processing only)

---

## Debugging Common Issues

### Issue: Still seeing 10+ second delays

**Check:**
1. Is AudioStreamer being instantiated? Search logs for `[STREAM-INIT-ERROR]`
2. Is the recording file being created? Check `/tmp/` for `rec_*.wav` files
3. Are chunks being emitted? Search for `[STREAM-SENT]` messages

**If no STREAM-SENT messages:**
- Recording file NOT being monitored
- AudioStreamer crashed silently
- Check console for `[STREAM-INIT-ERROR]` or `[STREAM-ERROR]`

---

### Issue: Python STT not receiving audio

**Check:**
1. WebSocket connection status: Search for connection messages in STT logs
2. Message format: Is it JSON with base64 audio?
3. Session ID consistency: Does sessionId in logs match between Node and Python?

**Direct test:**
```javascript
// In Node console:
const ws = new WebSocket('ws://127.0.0.1:8083');
ws.on('open', () => {
    const msg = JSON.stringify({
        type: 'audio',
        sessionId: 'test_123',
        audio: Buffer.alloc(4096).toString('base64')
    });
    ws.send(msg);
    console.log('Sent test chunk');
});
```

---

### Issue: Silero VAD not receiving frames

**Check:**
1. Is VADProcessor being created in audio_server.js?
2. Are frames from AudioStreamer being passed to VADProcessor?
3. Check for Silero VAD connection errors

**Note:** This fix does NOT directly integrate VADProcessor. VAD integration is a separate architectural component. For now, verify that audio is streaming to STT correctly. VAD frame flow is a follow-up optimization.

---

## Success Criteria

✅ **System is FIXED when:**
1. Greeting plays within 1 second of call answer (not 10-12)
2. `[STREAM-SENT]` messages appear continuously in console
3. Python STT logs show session creation and audio reception
4. Response plays within 2-3 seconds of user finishing speech
5. No more "Unknown session" errors in Python STT

❌ **Still broken if:**
1. Greeting still takes 10+ seconds
2. No `[STREAM-SENT]` messages in logs
3. Python STT logs are silent/inactive
4. Still getting "session" errors in Python

---

## Next Steps After Verification

- If streaming is working: **VAD frame integration** can be optimized (currently not critical path)
- If audio is flowing: **STT performance** is now main latency factor (Whisper inference time)
- Monitor real calls and measure actual latencies (1.5-2s should be achievable)
