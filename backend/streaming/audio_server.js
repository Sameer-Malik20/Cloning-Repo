/**
 * STREAMING AUDIO SERVER - Production Grade
 * 
 * Handles:
 * - WebSocket connections from FreeSWITCH (mod_audio_fork)
 * - Ring buffer audio frames
 * - Real-time VAD (Voice Activity Detection)
 * - Session management (50+ concurrent)
 * - Backpressure handling
 * - Graceful shutdown
 * 
 * File: backend/streaming/audio_server.js
 * Run: node audio_server.js
 */

const WebSocket = require('ws');
const { EventEmitter } = require('events');
const pino = require('pino');
const { v4: uuidv4 } = require('uuid');
const redis = require('redis');

// ============================================================================
// LOGGER SETUP
// ============================================================================

const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport: {
        target: 'pino-pretty',
        options: { colorize: true, singleLine: false }
    }
});

// ============================================================================
// RING BUFFER - Fixed size circular buffer for audio frames
// ============================================================================

class RingBuffer {
    constructor(maxFrames = 500) {
        this.maxFrames = maxFrames;
        this.buffer = new Array(maxFrames);
        this.head = 0;
        this.tail = 0;
        this.size = 0;
        this.timestamp = Date.now();
    }

    push(frame) {
        if (this.size < this.maxFrames) {
            this.buffer[this.tail] = frame;
            this.tail = (this.tail + 1) % this.maxFrames;
            this.size++;
        } else {
            // Buffer full, overwrite oldest
            this.buffer[this.head] = frame;
            this.head = (this.head + 1) % this.maxFrames;
            this.tail = (this.tail + 1) % this.maxFrames;
        }
        this.timestamp = Date.now();
    }

    getFrames(count) {
        const frames = [];
        for (let i = 0; i < Math.min(count, this.size); i++) {
            frames.push(this.buffer[(this.head + i) % this.maxFrames]);
        }
        return frames;
    }

    clear() {
        this.buffer = new Array(this.maxFrames);
        this.head = 0;
        this.tail = 0;
        this.size = 0;
    }

    isFull() {
        return this.size >= this.maxFrames * 0.8; // 80% full = backpressure
    }

    isEmpty() {
        return this.size === 0;
    }

    getStats() {
        return {
            size: this.size,
            maxFrames: this.maxFrames,
            utilization: (this.size / this.maxFrames * 100).toFixed(2) + '%',
            timestamp: this.timestamp
        };
    }
}

// ============================================================================
// STREAMING SESSION - Represents one active call
// ============================================================================

class StreamingSession extends EventEmitter {
    constructor(sessionId, ws, metadata = {}) {
        super();
        this.sessionId = sessionId;
        this.ws = ws;
        this.metadata = metadata;
        this.buffer = new RingBuffer(300); // 2 seconds @ 50fps
        this.isActive = true;
        this.startTime = Date.now();
        this.frameCount = 0;
        this.errors = 0;
        this.backpressure = false;
        this.partialTranscript = '';
        this.finalTranscript = '';
        
        logger.info({
            event: 'session_created',
            sessionId: this.sessionId,
            metadata: this.metadata
        });
    }

    addFrame(frame) {
        if (!this.isActive) return false;
        
        try {
            this.buffer.push(frame);
            this.frameCount++;
            
            // Emit frame for VAD processing
            this.emit('frame', frame);
            // 🔴 SEND AUDIO TO STT
if (global.whisperInstance) {
    global.whisperInstance.sendStreamingAudio(this.sessionId, frame);
}

            
            // Check backpressure
            const wasFull = this.backpressure;
            this.backpressure = this.buffer.isFull();
            
            if (this.backpressure && !wasFull) {
                logger.warn({
                    event: 'backpressure_start',
                    sessionId: this.sessionId,
                    bufferStats: this.buffer.getStats()
                });
                this.emit('backpressure', true);
                // Do not stop processing frames; STT/VAD pipeline must stay live.
                // Ring buffer already overwrites oldest frames when full.
                return true;
            }
            
            if (!this.backpressure && wasFull) {
                logger.info({
                    event: 'backpressure_relief',
                    sessionId: this.sessionId
                });
                this.emit('backpressure', false);
            }
            
            return true;
        } catch (err) {
            logger.error({
                event: 'frame_error',
                sessionId: this.sessionId,
                error: err.message
            });
            this.errors++;
            return false;
        }
    }

    sendAudio(audioBuffer) {
        if (!this.isActive || this.ws.readyState !== WebSocket.OPEN) {
            return false;
        }
        
        try {
            this.ws.send(audioBuffer, { binary: true });
            return true;
        } catch (err) {
            logger.error({
                event: 'send_error',
                sessionId: this.sessionId,
                error: err.message
            });
            return false;
        }
    }

    getStats() {
        const duration = (Date.now() - this.startTime) / 1000;
        return {
            sessionId: this.sessionId,
            isActive: this.isActive,
            duration: duration.toFixed(2) + 's',
            frameCount: this.frameCount,
            frameRate: (this.frameCount / duration).toFixed(2) + ' fps',
            errors: this.errors,
            backpressure: this.backpressure,
            bufferStats: this.buffer.getStats(),
            metadata: this.metadata
        };
    }

    close() {
        this.isActive = false;
        this.buffer.clear();
        
        const stats = this.getStats();
        logger.info({
            event: 'session_closed',
            ...stats
        });
        
        this.emit('close', stats);
    }
}

// ============================================================================
// VAD PROCESSOR - Voice Activity Detection using Silero VAD
// ============================================================================

class VADProcessor extends EventEmitter {
    constructor(vadUrl = process.env.SILERO_VAD_WS || 'ws://127.0.0.1:8091') {
        super();
        this.frameBuffer = [];
        this.isActive = false;
        this.silenceFramesCount = 0;
        this.speechFramesCount = 0;
        this.silenceThreshold = 30; // frames = 600ms @ 50fps
        this.speechThreshold = 5;   // frames = 100ms @ 50fps

        // Local energy fallback threshold (used when Silero service unreachable)
        this.energyThreshold = 200;

        // WebSocket client to Silero VAD service
        this.vadUrl = vadUrl;
        this.ws = null;
        this.frameCounter = 0;
        this.pending = new Map(); // id -> { frame, timer }
        this.connecting = false;
        this.reconnectDelay = 1000; // start 1s
        this.maxReconnectDelay = 30000; // 30s
        this.pendingTimeoutMs = 1500; // ms to wait for VAD reply before fallback

        this.connectToVad();
        logger.info('VAD processor initialized (Silero WS: ' + this.vadUrl + ')');
    }

    connectToVad() {
        if (this.connecting || (this.ws && this.ws.readyState === WebSocket.OPEN)) return;
        this.connecting = true;
        try {
            this.ws = new WebSocket(this.vadUrl);

            this.ws.on('open', () => {
                this.connecting = false;
                this.reconnectDelay = 1000; // reset backoff
                logger.info({ event: 'vad_connected', url: this.vadUrl });
            });

            this.ws.on('message', (msg) => {
                try {
                    const data = JSON.parse(msg.toString());
                    const id = data.id;
                    const isSpeech = !!data.speech;
                    this._clearPendingTimer(id);
                    this._handleVadResult(id, isSpeech);
                } catch (e) {
                    logger.error({ event: 'vad_parse_error', err: String(e) });
                }
            });

            this.ws.on('close', (code, reason) => {
                this.connecting = false;
                const reasonStr = reason ? reason.toString() : '';
                logger.warn({ event: 'vad_ws_closed', url: this.vadUrl, code, reason: reasonStr });
                // schedule reconnect with backoff
                setTimeout(() => this.connectToVad(), this.reconnectDelay);
                this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
            });

            this.ws.on('error', (err) => {
                logger.error({ event: 'vad_ws_error', err: String(err) });
                try { if (this.ws) this.ws.terminate(); } catch (e) {}
            });
        } catch (e) {
            this.connecting = false;
            logger.error({ event: 'vad_connect_failed', err: String(e) });
            this.ws = null;
            setTimeout(() => this.connectToVad(), this.reconnectDelay);
            this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
        }
    }

    _handleVadResult(id, isSpeech) {
        const meta = this.pending.get(id);
        if (!meta) return;
        this.pending.delete(id);

        const energy = this.calculateEnergy(meta.frame);

        if (isSpeech) {
            this.speechFramesCount++;
            this.silenceFramesCount = 0;
            if (!this.isActive && this.speechFramesCount >= this.speechThreshold) {
                this.isActive = true;
                this.emit('speech_start');
            }
        } else {
            this.silenceFramesCount++;
            this.speechFramesCount = 0;
            if (this.isActive && this.silenceFramesCount >= this.silenceThreshold) {
                this.isActive = false;
                this.emit('speech_end');
            }
        }

        // Emit frame for STT pipeline with VAD result
        this.emit('frame', meta.frame, { energy, isSpeech });
    }

    processFrame(frame) {
        if (!Buffer.isBuffer(frame)) {
            frame = Buffer.from(frame);
        }

        this.frameBuffer.push(frame);
        if (this.frameBuffer.length > 1000) this.frameBuffer.shift();

        const id = ++this.frameCounter;
        // set a pending entry with a timeout to fallback to energy VAD
        const timer = setTimeout(() => {
            if (this.pending.has(id)) {
                const meta = this.pending.get(id);
                this.pending.delete(id);
                const energy = this.calculateEnergy(meta.frame);
                const isSpeech = energy > this.energyThreshold;
                this.emit('frame', meta.frame, { energy, isSpeech });
                logger.warn({ event: 'vad_timeout_fallback', id });
            }
        }, this.pendingTimeoutMs);
        this.pending.set(id, { frame, timer });

        // If Silero VAD WS is available, send frame; otherwise fallback to energy VAD
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            const payload = JSON.stringify({ id, audio: frame.toString('base64'), sample_rate: 16000 });
            try {
                this.ws.send(payload, (err) => {
                    if (err) logger.error({ event: 'vad_send_error', err: String(err) });
                });
            } catch (e) {
                logger.error({ event: 'vad_send_exception', err: String(e) });
                // fallback immediate handling
                this._clearPendingTimer(id);
                const energy = this.calculateEnergy(frame);
                const isSpeech = energy > this.energyThreshold;
                this._handleVadResult(id, isSpeech);
            }
        } else {
            const energy = this.calculateEnergy(frame);
            const isSpeech = energy > this.energyThreshold;
            this._handleVadResult(id, isSpeech);
        }
    }

    calculateEnergy(frame) {
        if (!Buffer.isBuffer(frame)) return 0;
        let sum = 0;
        for (let i = 0; i < frame.length; i += 2) {
            const sample = frame.readInt16LE(i);
            sum += sample * sample;
        }
        return Math.sqrt(sum / (frame.length / 2));
    }

    getStats() {
        return {
            isActive: this.isActive,
            isSpeech: this.isActive,
            frameBufferSize: this.frameBuffer.length,
            silenceFrames: this.silenceFramesCount,
            speechFrames: this.speechFramesCount,
            vadUrl: this.vadUrl,
            wsConnected: !!(this.ws && this.ws.readyState === WebSocket.OPEN)
        };
    }

    _clearPendingTimer(id) {
        const meta = this.pending.get(id);
        if (!meta) return;
        if (meta.timer) clearTimeout(meta.timer);
        this.pending.delete(id);
    }

    reset() {
        this.frameBuffer = [];
        this.isActive = false;
        this.silenceFramesCount = 0;
        this.speechFramesCount = 0;
        this.pending.clear();
    }
}

// ============================================================================
// SESSION MANAGER - Tracks all active sessions
// ============================================================================

class SessionManager extends EventEmitter {
    constructor(maxSessions = 50) {
        super();
        this.sessions = new Map();
        this.maxSessions = maxSessions;
        this.metrics = {
            totalCreated: 0,
            totalClosed: 0,
            peakConcurrent: 0
        };
    }

    createSession(sessionId, ws, metadata) {
        if (this.sessions.size >= this.maxSessions) {
            logger.warn({
                event: 'max_sessions_reached',
                current: this.sessions.size,
                max: this.maxSessions
            });
            return null;
        }

        const session = new StreamingSession(sessionId, ws, metadata);
        session.vad = new VADProcessor();


        this.sessions.set(sessionId, session);
        this.metrics.totalCreated++;

        // Update peak
        if (this.sessions.size > this.metrics.peakConcurrent) {
            this.metrics.peakConcurrent = this.sessions.size;
        }

        this.emit('session_created', sessionId);
        return session;
    }

    getSession(sessionId) {
        return this.sessions.get(sessionId);
    }

    removeSession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (session) {
            session.close();
            this.sessions.delete(sessionId);
            this.metrics.totalClosed++;
            this.emit('session_removed', sessionId);
        }
        
    }
    

    getStats() {
        const stats = {
            currentSessions: this.sessions.size,
            maxSessions: this.maxSessions,
            utilization: (this.sessions.size / this.maxSessions * 100).toFixed(2) + '%',
            ...this.metrics,
            sessions: []
        };

        for (const [id, session] of this.sessions) {
            stats.sessions.push(session.getStats());
        }

        return stats;
    }

    closeAll() {
        for (const [id, session] of this.sessions) {
            session.close();
        }
        this.sessions.clear();
    }
}

// ============================================================================
// STREAMING AUDIO SERVER
// ============================================================================

class StreamingAudioServer extends EventEmitter {
    constructor(port = 8080, options = {}) {
        super();
        this.port = port;
        this.options = {
            maxConnections: options.maxConnections || 50,
            sampleRate: options.sampleRate || 16000,
            channels: options.channels || 1,
            frameSize: options.frameSize || 320, // 20ms @ 16kHz
            ...options
        };

        this.sessionManager = new SessionManager(this.options.maxConnections);
        this.vadProcessor = new VADProcessor();
        this.wss = null;
        this.redisClient = null;
        this.isRunning = false;

        this.setupServer();
    }

    setupServer() {
        this.wss = new WebSocket.Server({ port: this.port });

        this.wss.on('connection', (ws, req) => {
            this.handleConnection(ws, req);
        });

        this.wss.on('error', (err) => {
            logger.error({
                event: 'wss_error',
                error: err.message
            });
        });

        logger.info(`WebSocket server listening on port ${this.port}`);
    }

    handleConnection(ws, req) {
        const remoteIp = req.socket.remoteAddress;
        
        // Extract sessionId from URL (e.g., /session_id or /uuid)
        let sessionId = req.url.split('/').pop();
        if (!sessionId || sessionId === '' || sessionId === '/') {
            sessionId = uuidv4();
        }
        
        const metadata = {
            sessionId: sessionId,
            remoteIp: remoteIp,
            timestamp: new Date().toISOString(),
            path: req.url
        };

        logger.info({
            event: 'client_connected',
            sessionId: sessionId,
            remoteIp: remoteIp
        });

        const session = this.sessionManager.createSession(sessionId, ws, metadata);
        
        if (!session) {
            ws.close(1008, 'Max sessions reached');
            return;
        }


        // Binary frame handler
        ws.on('message', (data, isBinary) => {
            if (!isBinary) {
                logger.warn({
                    event: 'non_binary_message',
                    sessionId: sessionId
                });
                return;
            }

            this.handleAudioFrame(session, data);
        });

        // Backpressure handler
        ws.on('drain', () => {
            logger.debug({
                event: 'ws_drain',
                sessionId: sessionId
            });
        });

        // Close handler
        ws.on('close', () => {
            this.sessionManager.removeSession(sessionId);
            logger.info({
                event: 'client_disconnected',
                sessionId: sessionId
            });
        });

        // Error handler
        ws.on('error', (err) => {
            logger.error({
                event: 'ws_error',
                sessionId: sessionId,
                error: err.message
            });
            this.sessionManager.removeSession(sessionId);
        });
    }

    handleAudioFrame(session, frameData) {
        // --- FIX: Buffer type check to prevent crash on metadata ---
        if (!Buffer.isBuffer(frameData)) {
            return;
        }

        const added = session.addFrame(frameData);
        if (!added) return;

        // Process frame through session-specific VAD
        if (session.vad) {
            session.vad.processFrame(frameData);
        }

        // Emit for STT pipeline
        this.emit('audio_frame', {
            sessionId: session.sessionId,
            frame: frameData,
            frameIndex: session.frameCount,
            vadStats: session.vad ? session.vad.getStats() : {}
        });
    }

    async start() {
        try {
            // Optional: Connect to Redis for distributed state
            if (process.env.REDIS_URL) {
                this.redisClient = redis.createClient({
                    url: process.env.REDIS_URL
                });
                await this.redisClient.connect();
                logger.info('Connected to Redis');
            }

            this.isRunning = true;
            logger.info('Streaming audio server started');

            // Emit metrics periodically
            this.metricsInterval = setInterval(() => {
                const stats = this.getStats();
                this.emit('metrics', stats);
                
                if (process.env.DEBUG_METRICS) {
                    logger.debug({
                        event: 'metrics_tick',
                        ...stats
                    });
                }
            }, 10000); // Every 10 seconds

        } catch (err) {
            logger.error({
                event: 'startup_error',
                error: err.message
            });
            process.exit(1);
        }
    }

    async stop() {
        logger.info('Stopping streaming audio server...');

        clearInterval(this.metricsInterval);
        this.sessionManager.closeAll();

        return new Promise((resolve) => {
            this.wss.close(() => {
                this.isRunning = false;
                logger.info('Streaming audio server stopped');
                resolve();
            });
        });
    }

    getStats() {
        return {
            server: {
                port: this.port,
                isRunning: this.isRunning,
                uptime: process.uptime().toFixed(2) + 's'
            },
            sessions: this.sessionManager.getStats(),
            vad: this.vadProcessor.getStats(),
            memory: {
                heapUsed: (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2) + ' MB',
                heapTotal: (process.memoryUsage().heapTotal / 1024 / 1024).toFixed(2) + ' MB'
            }
        };
    }
}

// ============================================================================
// MAIN - Server startup
// ============================================================================

if (require.main === module) {
    const port = process.env.WS_PORT || 8080;
    const server = new StreamingAudioServer(port);

    server.on('audio_frame', (data) => {
        // Forward to STT service (see streaming_stt_client.js)
        logger.debug({
            event: 'audio_frame_emitted',
            sessionId: data.sessionId,
            frameIndex: data.frameIndex
        });
    });

    server.on('metrics', (stats) => {
        logger.info({
            event: 'metrics',
            currentSessions: stats.sessions.currentSessions,
            memory: stats.memory
        });
    });

    // Graceful shutdown
    process.on('SIGTERM', async () => {
        logger.info('SIGTERM received, shutting down gracefully');
        await server.stop();
        process.exit(0);
    });

    process.on('SIGINT', async () => {
        logger.info('SIGINT received, shutting down gracefully');
        await server.stop();
        process.exit(0);
    });

    server.start().catch(err => {
        logger.error('Failed to start server:', err);
        process.exit(1);
    });
}

module.exports = {
    StreamingAudioServer,
    SessionManager,
    StreamingSession,
    VADProcessor,
    RingBuffer
};
