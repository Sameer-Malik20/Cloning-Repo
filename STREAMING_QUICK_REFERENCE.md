# STREAMING MIGRATION - QUICK REFERENCE CARD

## 📦 NEW FILES CREATED

### Core Services
```
backend/streaming/
├── audio_server.js          - WebSocket audio + VAD processor
├── tts_engine.js            - Piper TTS stream orchestrator
├── session_manager.js       - Distributed session & cluster mgmt
└── orchestrator.js          - Main entry point

backend/pybackend/
└── streaming_stt_engine.py  - Faster-Whisper streaming service
```

### Configuration
```
backend/
├── freeswitch_streaming_config.xml  - Dialplan & mod_audio_fork
└── .env.streaming                   - Environment variables

/etc/systemd/system/
├── streaming-audio-server.service
├── streaming-stt-engine.service
└── streaming-tts-engine.service
```

### Documentation
```
STREAMING_ARCHITECTURE.md        - System design & diagrams
STREAMING_SETUP_GUIDE.md         - Ubuntu deployment procedures
STREAMING_PRODUCTION_GUIDE.md    - Complete operations manual
```

---

## 🚀 QUICK COMMANDS

### Start Services
```bash
cd ~/Calling_AI_AGENNT/backend

# Option 1: Systemd (production)
sudo systemctl start streaming-audio-server.service
sudo systemctl start streaming-stt-engine.service
sudo systemctl start streaming-tts-engine.service

# Option 2: Direct (development)
node streaming/orchestrator.js &
python3 pybackend/streaming_stt_engine.py &
```

### Check Status
```bash
# All services
sudo systemctl status streaming-*.service

# Metrics
curl http://127.0.0.1:3000/api/metrics | jq .

# Health
curl http://127.0.0.1:3000/api/health | jq .

# Session count
curl http://127.0.0.1:3000/api/sessions | jq .sessions.length
```

### View Logs
```bash
# Audio server
journalctl -u streaming-audio-server.service -f

# STT engine
journalctl -u streaming-stt-engine.service -f

# TTS engine  
journalctl -u streaming-tts-engine.service -f

# All combined
journalctl -u streaming-*.service -f
```

### Load Testing
```bash
cd ~/Calling_AI_AGENNT/backend

# Test with 10 concurrent calls
node test_load.js --concurrent 10 --duration 60

# Monitor resource usage
watch -n 1 'ps aux | grep -E "(audio_server|stt|tts)" | grep -v grep'
```

### Stop Services
```bash
sudo systemctl stop streaming-*.service

# Or to restart
sudo systemctl restart streaming-audio-server.service
```

---

## ⚙️ CONFIGURATION REFERENCE

### .env.streaming
```bash
# Audio Server
WS_PORT=8080
MAX_CONCURRENT_SESSIONS=50

# Python STT
STT_HOST=127.0.0.1
STT_PORT=8083
STT_MODEL=base.en           # tiny.en, base.en, small.en
STT_DEVICE=cpu              # gpu, cuda
STT_COMPUTE=int8            # int8, int16, float32
STT_WORKERS=4               # Per CPU core

# TTS
TTS_PORT=8084
PIPER_MODEL_PATH=/usr/share/piper

# Infrastructure
REDIS_URL=redis://127.0.0.1:6379
FS_HOST=127.0.0.1
FS_PORT=8021

# Monitoring
LOG_LEVEL=info              # debug, info, warn, error
DEBUG_METRICS=false
```

---

## 📊 PERFORMANCE TARGETS

| Metric | Target | How to Measure |
|--------|--------|---------|
| **E2E Latency** | < 500ms | `grep "total_latency" streaming.log` |
| **STT Latency** | < 300ms | `grep "stt.*latency" streaming.log` |
| **TTS Latency** | < 200ms | `grep "tts.*duration" streaming.log` |
| **Memory/Call** | < 15MB | `ps -aux \| grep node \| awk '{print $6}'` |
| **Accuracy** | > 95% | Manual test with known phrase |
| **Concurrent** | 50 calls | `curl api/sessions \| jq .currentSessions` |
| **Error Rate** | < 1% | `grep ERROR streaming.log \| wc -l` |

---

## 🔧 COMMON TASKS

### Increase STT Performance
```bash
# Edit .env.streaming
STT_MODEL=tiny.en    # Save 300ms per call
STT_WORKERS=8        # Increase workers

# Restart
sudo systemctl restart streaming-stt-engine.service
```

### Increase TTS Concurrency
```bash
# Edit orchestrator.js (line ~XX)
maxConcurrent: Math.ceil(this.options.maxConcurrent / 3)  // was /5

# Restart
sudo systemctl restart streaming-tts-engine.service
```

### Enable GPU Acceleration
```bash
# .env.streaming
STT_DEVICE=cuda
STT_COMPUTE=float32  # Better with GPU

# Must have CUDA installed:
sudo apt install -y nvidia-cuda-toolkit
python3 -c "import torch; print(torch.cuda.is_available())"
```

### Monitor Queue Depths
```bash
# STT queue size
redis-cli LLEN stt:transcribe

# TTS queue size
redis-cli LLEN tts:synthesize

# See all keys
redis-cli KEYS "*" | wc -l
```

---

## 🆘 TROUBLESHOOTING

### Service Won't Start
```bash
# Check what's using the port
lsof -i :8080
lsof -i :8083
lsof -i :8084

# If port in use, kill it
sudo kill -9 <PID>

# Then restart
sudo systemctl start streaming-audio-server.service
```

### High Memory Usage
```bash
# Check heap size
ps aux | grep node | grep -v grep | awk '{print $6}'

# If > 2GB, restart service
sudo systemctl restart streaming-audio-server.service

# Or increase limit in service file:
# ExecStart=/usr/bin/node --max-old-space-size=4096 ...
```

### STT Not Processing
```bash
# Check if service running
systemctl status streaming-stt-engine.service

# Check Python error
journalctl -u streaming-stt-engine.service -n 50

# Verify model loaded
redis-cli INFO | grep connected

# Restart
sudo systemctl restart streaming-stt-engine.service
```

### No Audio Frames
```bash
# Check FreeSWITCH connection
nc -zv 127.0.0.1 8021

# Test audio server WebSocket
wscat -c ws://127.0.0.1:8080

# Check dialplan
fs_cli -x "show channels"

# If no channels: Make test call to 9999
```

---

## 🔄 ROLLBACK PROCEDURE

```bash
# 1. Stop new services
sudo systemctl stop streaming-*.service

# 2. Disable autostart
sudo systemctl disable streaming-*.service

# 3. Switch FreeSWITCH dialplan
sudo nano /etc/freeswitch/dialplan/public/01_legacy_route.xml

# 4. Reload FreeSWITCH
fs_cli -x "reloadxml"

# 5. Restart legacy backend
sudo systemctl start backend_legacy.service

# 6. Verify
curl http://127.0.0.1:3000/api/health
```

---

## 📈 SCALING CHECKLIST

For 50+ concurrent calls:
- [ ] 8+ core CPU
- [ ] 16GB RAM
- [ ] SSD storage
- [ ] `STT_WORKERS` = (cores - 2)
- [ ] `MAX_CONCURRENT_SESSIONS` = (cores * 6)
- [ ] Redis persistent storage
- [ ] Load balancer (HAProxy)
- [ ] Multiple service instances
- [ ] Monitoring alerts active

---

## 🚀 NEXT STEPS

1. **Setup Infrastructure** (STREAMING_SETUP_GUIDE.md)
2. **Deploy Services** (Phase 1-2 in this guide)
3. **Load Test** (50 concurrent calls)
4. **Migrate Traffic** (10% → 100% gradual)
5. **Monitor Metrics** (First week intensive)
6. **Optimize Performance** (Baseline → Target)
7. **Document Learnings** (For future scaling)

---

## 📞 SUPPORT

**Emergency Contact:**
- On-call engineer: `echo "Check /var/log/freeswitch/console.log"`

**Key Logs Location:**
- FreeSWITCH: `/var/log/freeswitch/`
- Services: `journalctl -u streaming-*.service`
- Python: `/tmp/stt_engine.log`

**Escalation:**
1. Check service status
2. Review logs
3. Check resource usage (memory/CPU/disk)
4. Restart affected service
5. If issue persists, roll back

---

**Last Updated:** February 10, 2026
**Version:** 1.0.0 - Production Ready
