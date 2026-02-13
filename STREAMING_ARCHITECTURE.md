# Streaming AI Agent Architecture - Complete Refactor

## 1. ARCHITECTURE DIAGRAM

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         CALLER (PSTN/VoIP)                                 │
│                              ↓ RTP Audio                                    │
├─────────────────────────────────────────────────────────────────────────────┤
│                     FreeSWITCH (Port 5060-5061)                             │
│                      ┌─────────────────────┐                               │
│                      │ mod_audio_fork      │ (Media bug streaming)         │
│                      │ 16kHz mono PCM      │                               │
│                      │ 20ms frames         │                               │
│                      └────────┬────────────┘                               │
│                               │ WebSocket                                   │
├────────────────┬──────────────┼──────────────┬────────────────────────────┤
│   STREAMING    │              │              │       BACKEND               │
│   PIPELINE     │              ↓              │                             │
│                │   ┌──────────────────┐     │                             │
│                │   │ Audio Buffer     │     │                             │
│                │   │ (Ring buffer)    │     │                             │
│                │   └────────┬─────────┘     │                             │
│                │            │               │                             │
│                │            ↓               │                             │
│                │   ┌──────────────────┐     │                             │
│                │   │ VAD (Silero)     │     │  Node.js Streaming Server  │
│                │   │ Real-time        │     │  (Port 8080 WS)            │
│                │   └────────┬─────────┘     │                             │
│                │            │               │                             │
│                │      ┌─────▼─────┐         │                             │
│                │      │ Speech on  │        │                             │
│                │      │ Speech off │        │                             │
│                │      └──────┬─────┘        │                             │
│                │             │              │                             │
│                └─────────────┼──────────────┘                             │
│                              │                                            │
├──────────────────────────────┼────────────────────────────────────────────┤
│                  STT SERVICE (Python)                                      │
│           ┌──────────────────┴──────────────────┐                         │
│           │  Streaming STT Server (Port 8083)   │                         │
│           │  • Faster-Whisper (streaming mode)  │                         │
│           │  • VAD segmentation                 │                         │
│           │  • Partial results streaming        │                         │
│           │  • Multi-worker pool                │                         │
│           └──────────────────┬──────────────────┘                         │
│                              │                                            │
├──────────────────────────────┼────────────────────────────────────────────┤
│                   LLM + TTS PIPELINE                                       │
│           ┌──────────────────┴──────────────────┐                         │
│           ↓                                      ↓                          │
│    ┌─────────────┐                      ┌─────────────┐                   │
│    │ LLM Handler │                      │ TTS Stream  │                   │
│    │ (Ollama)    │                      │ (Piper)     │                   │
│    └──────┬──────┘                      └──────┬──────┘                   │
│           │                                     │                          │
│           │    Streaming chunked response       │                          │
│           │                                     ↓                          │
│           └───────────────┬────────────────────────────────┐               │
│                           │                                │               │
│                      ┌────▼─────────┐                       │              │
│                      │ Audio Frames  │                       │              │
│                      │ 16kHz PCM     │◄──────────────────────┘              │
│                      │ 20ms chunks   │                                     │
│                      └────┬──────────┘                                     │
│                           │                                               │
├──────────────────────────┼──────────────────────────────────────────────┤
│                   FREESWITCH PLAYBACK                                     │
│           ┌──────────────┴──────────────┐                                │
│           │ mod_spandsp or mod_opus     │                                │
│           │ (Real-time audio playback)  │                                │
│           └──────────────┬──────────────┘                                │
│                          │ RTP Audio                                      │
│                          ↓                                                │
│              ┌────────────────────────┐                                  │
│              │ PSTN/VoIP Response     │                                  │
│              │ (Back to Caller)       │                                  │
│              └────────────────────────┘                                  │
└──────────────────────────────────────────────────────────────────────────┘

SESSION MANAGEMENT (Scaled to 50 concurrent):

┌─────────────────────────────────────────────────────────────┐
│ Node.js Streaming Server (Multi-core)                       │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│ Master Process                                               │
│ ├── WebSocket Server (primary listener)                      │
│ └── Session Router                                           │
│                                                              │
│ Worker Processes (# = CPU cores)                             │
│ ├── Worker 1: Sessions 1-12 + STT Queue                      │
│ ├── Worker 2: Sessions 13-25 + STT Queue                     │
│ ├── Worker 3: Sessions 26-37 + STT Queue                     │
│ └── Worker 4: Sessions 38-50 + STT Queue                     │
│                                                              │
│ Shared Resources:                                            │
│ ├── Redis: Session state + metrics                           │
│ ├── Job Queue: STT/TTS work distribution                     │
│ └── Memory Store: Active session cache                       │
└─────────────────────────────────────────────────────────────┘
```

---

## 2. MIGRATION PLAN (Phase-by-Phase)

### Phase 1: Infrastructure Setup (Week 1)
- [x] Install Node.js streaming dependencies
- [x] Setup Python streaming STT service
- [x] Configure Redis for distributed session state
- [x] Enable FreeSWITCH mod_audio_fork module

### Phase 2: Core Streaming Pipeline (Week 2-3)
- [ ] Build Node.js WebSocket audio server
- [ ] Implement ring buffer + backpressure handling
- [ ] Integrate Silero VAD for speech detection
- [ ] Create streaming STT dispatcher

### Phase 3: STT & LLM Integration (Week 3-4)
- [ ] Refactor Python STT for streaming chunks
- [ ] Implement partial result streaming
- [ ] Connect to LLM streaming pipeline
- [ ] Setup error recovery + retry logic

### Phase 4: TTS & Audio Playback (Week 4-5)
- [ ] Build streaming TTS chunk generator
- [ ] Implement audio frame queueing
- [ ] Setup FreeSWITCH playback bridge
- [ ] Test end-to-end latency

### Phase 5: Concurrency & Scaling (Week 5-6)
- [ ] Implement worker process separation
- [ ] Setup job queue for STT/TTS batching
- [ ] Build session manager with Redis
- [ ] Load test to 50 concurrent calls

### Phase 6: Production Hardening (Week 6-7)
- [ ] Circuit breaker for service failures
- [ ] Graceful degradation mode
- [ ] Comprehensive logging + monitoring
- [ ] Performance profiling + optimization

---

## 3. KEY PERFORMANCE TARGETS

| Metric | Target | Current |
|--------|--------|---------|
| E2E Latency (silence→response)| < 500ms | ~2000ms |
| STT Latency (audio→text) | < 300ms | ~1500ms |
| TTS Latency (text→audio) | < 200ms | ~800ms |
| Concurrent Calls | 50 | 10 |
| Memory per Call | < 15MB | >50MB |
| CPU per Core | < 80% @ 50 calls | Not measured |
| Transcription Accuracy | > 95% | > 93% |

---

## 4. DEPENDENCIES TO INSTALL

```bash
# Ubuntu dependencies
sudo apt update
sudo apt install -y \
    build-essential \
    libffi-dev \
    libssl-dev \
    yarn \
    redis-server \
    python3-dev \
    python3-pip

# Node.js packages
npm install --save \
    ws \
    uuid \
    silero-vad-node \
    redis \
    pino \
    pino-transport \
    dotenv \
    bullmq

# Python packages
pip3 install --upgrade \
    faster-whisper \
    websockets \
    numpy \
    scipy \
    torch
```

---

## 5. SCALING ARCHITECTURE FOR 50 CONCURRENT CALLS

### Horizontal vs Vertical Scaling

**Vertical (Single Machine):**
- 4-core CPU: 12-15 concurrent calls
- 8-core CPU: 25-30 concurrent calls
- 16-core CPU: 50+ concurrent calls

**Horizontal (Multiple Machines):**
```
Load Balancer (HAProxy/Nginx)
├── Server 1 (Node WS + 12 sessions)
├── Server 2 (Node WS + 12 sessions)
├── Server 3 (Node WS + 13 sessions)
└── Server 4 (Node WS + 13 sessions)
    + Shared Redis
    + Shared STT Pool (2-3 GPUs)
```

### Resource Allocation @ 50 Concurrent

```
Memory:
├── Node.js: 4GB (8 workers × 500MB)
├── Python STT: 3GB (4 workers × 750MB)
├── Redis: 1GB
└── OS + Buffers: 2GB
Total: ~10GB RAM (t3.xlarge / r5.xlarge)

CPU:
├── Node WS/VAD: 60% (4 cores)
├── Python STT: 80% (4 cores)
└── LLM/TTS: 20% (1 core)
Total: 8-core CPU required

Disk:
├── Model cache: ~500MB (Whisper base)
├── Temp audio: ~100MB rotating
└── Logs: ~50MB/day
Total: 1GB minimum SSD

Network:
├── Inbound RTP: 50 × 64kbps = 3.2 Mbps
├── WebSocket: 50 × 20kbps = 1 Mbps
└── STT/API: 2 Mbps
Total: ~6-7 Mbps (gigabit sufficient)
```

---

## 6. DEPLOYMENT CHECKLIST

- [ ] Enable FreeSWITCH mod_audio_fork
- [ ] Configure Redis persistence
- [ ] Setup systemd services
- [ ] Configure logrotation
- [ ] Setup monitoring (Prometheus/Datadog)
- [ ] Load test with synthetic calls
- [ ] Gradual traffic switchover (10% → 100%)
- [ ] Implement circuit breakers
- [ ] Add healthcheck endpoints
- [ ] Document failover procedures
