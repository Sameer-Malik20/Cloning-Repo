# STREAMING ARCHITECTURE - SETUP & DEPLOYMENT GUIDE

## Phase 1: Infrastructure Setup (Ubuntu Linux)

### 1.1 System Dependencies

```bash
#!/bin/bash
# install_dependencies.sh

set -e

echo "[SETUP] Starting infrastructure setup..."

# Update package manager
sudo apt update
sudo apt upgrade -y

# Install build tools
sudo apt install -y \
    build-essential \
    libffi-dev \
    libssl-dev \
    git \
    curl \
    wget

# Install Node.js 18+
echo "[SETUP] Installing Node.js..."
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt install -y nodejs

# Install Redis (for distributed state)
echo "[SETUP] Installing Redis..."
sudo apt install -y redis-server
sudo systemctl start redis-server
sudo systemctl enable redis-server

# Verify Redis
redis-cli ping  # Should return PONG

# Install Python 3.9+
echo "[SETUP] Installing Python..."
sudo apt install -y python3.9 python3-pip python3-dev

# Install CUDA (optional, for GPU acceleration)
# echo "[SETUP] Installing CUDA..."
# sudo apt install -y nvidia-cuda-toolkit

# Install Piper TTS
echo "[SETUP] Installing Piper TTS..."
sudo apt install -y piper

# Install FFmpeg (audio processing)
sudo apt install -y ffmpeg

# Verify installations
echo "[SETUP] Verifying installations..."
node --version
npm --version
redis-cli --version
python3 --version
piper --version

echo "[SETUP] Infrastructure setup complete!"
```

Run:
```bash
chmod +x install_dependencies.sh
./install_dependencies.sh
```

### 1.2 Node.js Dependencies

```bash
cd /home/sameer/Calling_AI_AGENNT/backend
npm install --save \
    ws \
    uuid \
    redis \
    bullmq \
    pino \
    pino-pretty \
    express \
    dotenv \
    socket.io
```

### 1.3 Python Dependencies

```bash
cd /home/sameer/Calling_AI_AGENNT/backend/pybackend
pip3 install --upgrade pip
pip3 install \
    faster-whisper \
    websockets \
    numpy>=1.23.0 \
    scipy \
    torch \
    torchaudio
```

---

## Phase 2: FreeSWITCH Configuration

### 2.1 Enable mod_audio_fork

```bash
# SSH into FreeSWITCH server
ssh freeswitch@localhost

# Check if module is compiled
ls -la /usr/lib/freeswitch/mod/mod_audio_fork.so

# If not present, recompile
cd ~/freeswitch
./configure
make mod_audio_fork
make mod_audio_fork-install

# Enable in module config
sudo nano /etc/freeswitch/autoload_configs/modules.conf.xml

# Add (if not present):
# <load module="mod_audio_fork"/>

# Reload FreeSWITCH
sudo systemctl restart freeswitch
# OR from fs_cli: reloadxml
```

### 2.2 Deploy Dialplan Configuration

```bash
# Copy configuration
cp /path/to/freeswitch_streaming_config.xml \
   /etc/freeswitch/dialplan/public/

# Test dialplan
sudo freeswitch -nc

# Verify from fs_cli:
> reloadxml
> show channels
```

### 2.3 Test Audio Fork

```bash
# Make test call to 9999
# Monitor FreeSWITCH logs
tail -f /var/log/freeswitch/console.log

# Verify WebSocket connection
netstat -tuln | grep 8080

# Check audio streaming
ss -tuln | grep LISTEN
```

---

## Phase 3: Deploy Streaming Services

### 3.1 Create .env Configuration

```bash
# File: /home/sameer/Calling_AI_AGENNT/backend/.env.streaming

# Node.js Streaming Server
WS_PORT=8080
LOG_LEVEL=info
DEBUG_METRICS=false

# Python STT Service
STT_HOST=127.0.0.1
STT_PORT=8083
STT_MODEL=base.en
STT_DEVICE=cpu
STT_COMPUTE=int8
STT_WORKERS=4

# TTS Service
TTS_PORT=8084
PIPER_MODEL_PATH=/usr/share/piper

# Redis
REDIS_URL=redis://127.0.0.1:6379

# FreeSWITCH
FS_HOST=127.0.0.1
FS_PORT=8021
FS_PASSWORD=ClueCon

# Session Manager
MAX_CONCURRENT_SESSIONS=50
NUM_WORKERS=4
ENABLE_CLUSTER=true

# Monitoring
PROMETHEUS_PORT=9090
```

### 3.2 Create Systemd Services

```bash
# File: /etc/systemd/system/streaming-audio-server.service

[Unit]
Description=Streaming Audio Server
After=network.target redis-server.service

[Service]
Type=simple
User=sameer
WorkingDirectory=/home/sameer/Calling_AI_AGENNT/backend
ExecStart=/usr/bin/node /home/sameer/Calling_AI_AGENNT/backend/streaming/audio_server.js
EnvironmentFile=/home/sameer/Calling_AI_AGENNT/backend/.env.streaming
Restart=always
RestartSec=5s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

```bash
# File: /etc/systemd/system/streaming-stt-engine.service

[Unit]
Description=Streaming STT Engine
After=network.target redis-server.service

[Service]
Type=simple
User=sameer
WorkingDirectory=/home/sameer/Calling_AI_AGENNT/backend/pybackend
ExecStart=/usr/bin/python3 /home/sameer/Calling_AI_AGENNT/backend/pybackend/streaming_stt_engine.py
EnvironmentFile=/home/sameer/Calling_AI_AGENNT/backend/.env.streaming
Restart=always
RestartSec=5s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

```bash
# File: /etc/systemd/system/streaming-tts-engine.service

[Unit]
Description=Streaming TTS Engine
After=network.target

[Service]
Type=simple
User=sameer
WorkingDirectory=/home/sameer/Calling_AI_AGENNT/backend
ExecStart=/usr/bin/node /home/sameer/Calling_AI_AGENNT/backend/streaming/tts_engine.js
EnvironmentFile=/home/sameer/Calling_AI_AGENNT/backend/.env.streaming
Restart=always
RestartSec=5s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

### 3.3 Register and Start Services

```bash
# Register services
sudo systemctl daemon-reload
sudo systemctl enable streaming-audio-server.service
sudo systemctl enable streaming-stt-engine.service
sudo systemctl enable streaming-tts-engine.service

# Start services
sudo systemctl start streaming-audio-server.service
sudo systemctl start streaming-stt-engine.service
sudo systemctl start streaming-tts-engine.service

# Check status
sudo systemctl status streaming-audio-server.service
sudo systemctl status streaming-stt-engine.service
sudo systemctl status streaming-tts-engine.service

# Follow logs
journalctl -u streaming-audio-server.service -f
journalctl -u streaming-stt-engine.service -f
journalctl -u streaming-tts-engine.service -f
```

---

## Phase 4: Load Testing & Validation

### 4.1 Health Check Endpoints

```bash
# Audio Server health
curl http://127.0.0.1:8080/health || echo "Listening (WebSocket only)"

# STT Service health
curl http://127.0.0.1:8083/stats

# TTS Service health
curl http://127.0.0.1:8084/tts/stats

# Session Manager (via master)
curl http://127.0.0.1:3000/api/sessions/stats
```

### 4.2 Synthetic Load Test

```bash
# File: test_load.js

const WebSocket = require('ws');
const fs = require('fs');

async function generateTestCalls(numCalls = 10) {
    console.log(`[TEST] Starting ${numCalls} concurrent calls...`);
    
    const testAudio = fs.readFileSync('./test_audio.raw');
    const connections = [];
    
    for (let i = 0; i < numCalls; i++) {
        const ws = new WebSocket('ws://127.0.0.1:8080');
        
        ws.on('open', () => {
            console.log(`[CALL ${i+1}] Connected`);
            
            // Send audio frames
            let frameIndex = 0;
            const send = setInterval(() => {
                if (frameIndex * 640 >= testAudio.length) {
                    clearInterval(send);
                    return;
                }
                
                const frame = testAudio.slice(frameIndex * 640, (frameIndex + 1) * 640);
                ws.send(frame);
                frameIndex++;
            }, 20); // 20ms = 1 frame
        });
        
        ws.on('error', (err) => console.error(`[CALL ${i+1}] Error:`, err.message));
        ws.on('close', () => console.log(`[CALL ${i+1}] Closed`));
        
        connections.push(ws);
    }
    
    // Keep alive for 30 seconds
    await new Promise(r => setTimeout(r, 30000));
    
    connections.forEach(ws => ws.close());
}

generateTestCalls(50).catch(console.error);
```

Run:
```bash
cd /home/sameer/Calling_AI_AGENNT/backend
node test_load.js
```

### 4.3 Monitor Resource Usage

```bash
# Terminal 1: CPU/Memory
watch -n 1 'ps aux | grep -E "(audio_server|stt_engine|tts_engine)" | grep -v grep'

# Terminal 2: Redis memory
watch -n 1 'redis-cli INFO memory'

# Terminal 3: Network
watch -n 1 'ss -tuln | grep LISTEN'

# Terminal 4: Top processes
top -p $(pgrep -f "node|python" | tr '\n' ',')
```

---

## Phase 5: Horizontal Scaling (Multi-Server)

### 5.1 Architecture for 50+ Concurrent Calls

**Server 1 (Master):**
- Master Node.js process
- WebSocket load balancer
- Session manager
- Metrics aggregation

**Server 2-4 (Workers):**
- Streaming audio servers (port 8080)
- STT engine pool
- TTS engine pool

**Shared Infrastructure:**
- Redis cluster
- Job queue distributed

### 5.2 Load Balancer Configuration (HAProxy)

```bash
# File: /etc/haproxy/haproxy.cfg

global
    maxconn 4096
    timeout connect 5000ms
    timeout client 50000ms
    timeout server 50000ms

frontend streaming_ws
    bind *:8080
    default_backend streaming_servers

backend streaming_servers
    balance roundrobin
    
    # Server 1
    server audio1 server1.local:8080 check fall 3 rise 2
    
    # Server 2
    server audio2 server2.local:8080 check fall 3 rise 2
    
    # Server 3
    server audio3 server3.local:8080 check fall 3 rise 2

# Install and run
sudo apt install -y haproxy
sudo systemctl start haproxy
```

---

## Phase 6: Monitoring & Observability

### 6.1 Prometheus Metrics

```bash
# Install Prometheus
wget https://github.com/prometheus/prometheus/releases/download/v2.40.0/prometheus-2.40.0.linux-amd64.tar.gz
tar xzf prometheus-2.40.0.linux-amd64.tar.gz
sudo mv prometheus-2.40.0.linux-amd64 /opt/prometheus
```

### 6.2 Grafana Dashboards

```bash
# Install Grafana
sudo apt install -y grafana-server
sudo systemctl start grafana-server

# Open: http://localhost:3000
# Default credentials: admin/admin
```

### 6.3 Log Aggregation

```bash
# Using ELK Stack (optional)
# elasticsearch + logstash + kibana

# Or simpler: Loki (Grafana's log aggregation)
# Configure pino to send logs to Loki
```

---

## Phase 7: Production Checklist

```
Deployment Verification:
□ All services running (systemctl status)
□ Redis persistence enabled
□ Firewall rules configured
□ SSL/TLS certificates installed
□ Backups scheduled
□ Log rotation configured
□ Monitoring alerts active
□ Failover tested
□ Load test passed (50 concurrent)
□ Latency < 500ms end-to-end
□ Accuracy > 95%
□ Zero packet loss on network

Ongoing:
□ Monitor queue depths
□ Track error rates
□ Check service restarts
□ Review resource utilization
□ Audit access logs
□ Test failover monthly
```

---

## Troubleshooting

### Services Won't Start

```bash
# Check logs
journalctl -u streaming-audio-server.service -n 50

# Test manually
cd /home/sameer/Calling_AI_AGENNT/backend
node streaming/audio_server.js

# Common issues:
# 1. Port already in use:
sudo lsof -i :8080
sudo kill -9 <PID>

# 2. Permission denied:
sudo chown -R sameer:sameer /home/sameer/Calling_AI_AGENNT

# 3. Redis not running:
sudo systemctl start redis-server
```

### High Memory Usage

```bash
# Find memory leaks
node --prof streaming/audio_server.js

# Analyze profile
node --prof-process isolate-*.log > profile.txt
```

### WebSocket Connection Issues

```bash
# Test connectivity
wscat -c ws://127.0.0.1:8080

# Monitor connections
ss -tuln | grep 8080
netstat -an | grep 8080

# Check firewall
sudo ufw allow 8080
sudo ufw allow 8083
sudo ufw allow 8084
```

---

## Rollback Procedure

```bash
# Stop new services
sudo systemctl stop streaming-audio-server.service
sudo systemctl stop streaming-stt-engine.service
sudo systemctl stop streaming-tts-engine.service

# Disable autostart
sudo systemctl disable streaming-*.service

# Restore old LLM pipeline
sudo systemctl start backend_legacy.service

# Check FreeSWITCH dialplan (revert if needed)
sudo nano /etc/freeswitch/dialplan/public/01_legacy_route.xml

# Reload FreeSWITCH
sudo freeswitch -nc
```

