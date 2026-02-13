#!/bin/bash

# =============================================================================
# STREAMING SERVER QUICK SETUP
# =============================================================================

set -e

PROJECT_DIR="/home/sameer/Calling_AI_AGENNT"
BACKEND_DIR="$PROJECT_DIR/backend"
PYBACKEND_DIR="$BACKEND_DIR/pybackend"

echo "╔════════════════════════════════════════════════════════════╗"
echo "║     STREAMING AI CALLING AGENT - QUICK SETUP              ║"
echo "╚════════════════════════════════════════════════════════════╝"
echo ""

# =============================================================================
# 1. Check NodeJS
# =============================================================================

echo "[1/5] Checking Node.js installation..."
if ! command -v node &> /dev/null; then
    echo "❌ Node.js not found. Install it first:"
    echo "   curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -"
    echo "   sudo apt install -y nodejs"
    exit 1
fi
echo "✓ Node.js $(node --version) found"

# =============================================================================
# 2. Install Node Dependencies
# =============================================================================

echo ""
echo "[2/5] Installing Node.js dependencies..."
cd "$BACKEND_DIR"
npm install --legacy-peer-deps 2>&1 | tail -5
echo "✓ Node dependencies installed"

# =============================================================================
# 3. Check Python
# =============================================================================

echo ""
echo "[3/5] Checking Python installation..."
if ! command -v python3 &> /dev/null; then
    echo "❌ Python3 not found. Install it first:"
    echo "   sudo apt install -y python3 python3-pip"
    exit 1
fi
echo "✓ Python $(python3 --version) found"

# =============================================================================
# 4. Install Python Dependencies
# =============================================================================

echo ""
echo "[4/5] Installing Python dependencies..."
cd "$PYBACKEND_DIR"
pip3 install --upgrade -q \
    faster-whisper \
    websockets \
    numpy \
    scipy \
    torch \
    torchaudio 2>&1 | grep -i "successfully\|already" || true
echo "✓ Python dependencies installed"

# =============================================================================
# 5. Check Redis
# =============================================================================

echo ""
echo "[5/5] Checking Redis installation..."
if ! command -v redis-server &> /dev/null; then
    echo "⚠ Redis not found. Installing..."
    sudo apt update -qq
    sudo apt install -y -qq redis-server
    sudo systemctl start redis-server
    echo "✓ Redis installed and started"
else
    echo "✓ Redis found"
    if ! sudo systemctl is-active --quiet redis-server; then
        echo "Starting Redis..."
        sudo systemctl start redis-server
        echo "✓ Redis started"
    fi
fi

# =============================================================================
# 6. Create Configuration
# =============================================================================

echo ""
echo "═════════════════════════════════════════════════════════════"
echo "✓ ALL SETUP COMPLETE!"
echo "═════════════════════════════════════════════════════════════"
echo ""

echo "📝 Next steps:"
echo ""
echo "1. Start Python STT Engine (Terminal 1):"
echo "   cd $PYBACKEND_DIR"
echo "   python3 streaming_stt_engine.py"
echo ""
echo "2. Start Main Server (Terminal 2):"
echo "   cd $BACKEND_DIR"
echo "   node server.js"
echo ""
echo "3. Check Status (Terminal 3):"
echo "   curl http://127.0.0.1:5000/api/health"
echo ""
echo "✨ Streaming fully integrated! Run above commands to start."
