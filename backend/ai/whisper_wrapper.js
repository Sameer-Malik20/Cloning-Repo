const WebSocket = require('ws');
const fs = require('fs');

class WhisperWrapper {
    constructor() {
        this.ws = new WebSocket('ws://127.0.0.1:8083');
        this.messageQueue = [];
        this.pendingTranscribes = new Map(); // sessionId -> { resolve, timer }
        
        this.ws.on('open', () => {
            console.log('[NODE] Connected to Python STT Engine');
            while (this.messageQueue.length > 0) {
                this.ws.send(this.messageQueue.shift());
            }
        });

        this.ws.on('message', (data) => this.handleIncomingMessage(data));
        this.ws.on('error', (err) => console.error('[NODE] STT Engine Connection Error:', err.message));
        this.ws.on('close', () => console.warn('[NODE] STT Engine Connection Closed'));
    }

    handleIncomingMessage(data) {
        let parsed = null;
        let rawText = '';

        try {
            rawText = data.toString();
            parsed = JSON.parse(rawText);
        } catch (_) {
            parsed = null;
        }

        const parsedSessionId = parsed?.sessionId || parsed?.session_id;
        const text = typeof parsed?.text === 'string' ? parsed.text : rawText;

        if (parsedSessionId && this.pendingTranscribes.has(parsedSessionId)) {
            const pending = this.pendingTranscribes.get(parsedSessionId);
            clearTimeout(pending.timer);
            this.pendingTranscribes.delete(parsedSessionId);
            pending.resolve(text || '');
            return;
        }

        // Fallback for non-session responses: resolve the oldest pending request.
        if (!parsedSessionId && this.pendingTranscribes.size > 0) {
            const [sessionId, pending] = this.pendingTranscribes.entries().next().value;
            clearTimeout(pending.timer);
            this.pendingTranscribes.delete(sessionId);
            pending.resolve(text || '');
        }
    }

    async sendStreamingAudio(sessionId, audioBuffer) {
        const msg = JSON.stringify({
            type: 'audio',
            sessionId,
            audio: audioBuffer.toString('base64'),
            timestamp: Date.now()
        });

        return new Promise((resolve) => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(msg);
                resolve(true);
            } else {
                this.messageQueue.push(msg);
                resolve(false);
            }
        });
    }

    async transcribeStreaming(sessionId) {
        if (!sessionId) return '';

        // Only one in-flight request per session to avoid listener/memory leaks.
        if (this.pendingTranscribes.has(sessionId)) {
            return '';
        }

        const msg = JSON.stringify({
            type: 'transcribe',
            sessionId
        });

        return new Promise((resolve) => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(msg);
                const timer = setTimeout(() => {
                    this.pendingTranscribes.delete(sessionId);
                    resolve('');
                }, 2000);
                this.pendingTranscribes.set(sessionId, { resolve, timer });
            } else {
                resolve('');
            }
        });
    }

    async transcribe(wavPath) {
        return new Promise((resolve) => {
            if (!fs.existsSync(wavPath)) return resolve("");

            const audioBuffer = fs.readFileSync(wavPath);
            
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(audioBuffer);

                this.ws.once('message', (data) => {
                    resolve(data.toString());
                });
            } else {
                resolve("");
            }
        });
    }
}

module.exports = WhisperWrapper;
