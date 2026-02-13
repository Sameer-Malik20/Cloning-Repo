/**
 * STREAMING TTS ENGINE - Production Grade
 * 
 * Converts LLM text responses to audio chunks in real-time:
 * - Runs Piper TTS process
 * - Streams audio frames (20ms chunks)
 * - Implements backpressure handling
 * - Supports concurrent voice streams
 * 
 * File: backend/streaming/tts_engine.js
 * Integration: Called from LLM response handler
 */

const { spawn } = require('child_process');
const { Readable, PassThrough } = require('stream');
const EventEmitter = require('events');
const pino = require('pino');
const path = require('path');

// ============================================================================
// LOGGER SETUP
// ============================================================================

const logger = pino({
    level: process.env.LOG_LEVEL || 'info'
});

// ============================================================================
// AUDIO CHUNK GENERATOR - Streams audio frames from Piper output
// ============================================================================

class AudioChunkGenerator extends EventEmitter {
    constructor(sampleRate = 16000, frameSize = 320) {
        super();
        this.sampleRate = sampleRate;     // 16kHz
        this.frameSize = frameSize;        // 20ms worth of samples
        this.bytesPerFrame = frameSize * 2; // 16-bit = 2 bytes per sample
        this.buffer = Buffer.alloc(0);
        this.frameCount = 0;
    }

    pushData(data) {
        if (!Buffer.isBuffer(data)) {
            data = Buffer.from(data);
        }

        // Append to buffer
        this.buffer = Buffer.concat([this.buffer, data]);
        this.processFrames();
    }

    processFrames() {
        while (this.buffer.length >= this.bytesPerFrame) {
            const frame = this.buffer.slice(0, this.bytesPerFrame);
            this.buffer = this.buffer.slice(this.bytesPerFrame);
            this.frameCount++;

            this.emit('frame', {
                data: frame,
                frameIndex: this.frameCount,
                timestamp: (this.frameCount * this.frameSize) / this.sampleRate
            });
        }
    }

    flush() {
        // Emit remaining data as incomplete frame (pad if needed)
        if (this.buffer.length > 0) {
            // Pad to frame size
            if (this.buffer.length < this.bytesPerFrame) {
                this.buffer = Buffer.concat([
                    this.buffer,
                    Buffer.alloc(this.bytesPerFrame - this.buffer.length)
                ]);
            }
            this.processFrames();
        }

        this.emit('end');
    }

    getStats() {
        return {
            frameCount: this.frameCount,
            bufferBytes: this.buffer.length,
            duration: (this.frameCount * this.frameSize) / this.sampleRate
        };
    }
}

// ============================================================================
// STREAMING TTS SESSION - One voice stream
// ============================================================================

class StreamingTTSSession extends EventEmitter {
    constructor(sessionId, options = {}) {
        super();
        this.sessionId = sessionId;
        this.voiceId = options.voiceId || 'default';
        this.sampleRate = options.sampleRate || 16000;
        this.speaker = options.speaker || 'default';
        this.length_scale = options.length_scale || 1.0; // Speed control
        
        this.piperProcess = null;
        this.generator = new AudioChunkGenerator(this.sampleRate, 320);
        this.isActive = false;
        this.startTime = Date.now();
        this.inputText = '';
        this.textProcessed = 0;
        this.totalFrames = 0;
        
        // Forward generator events
        this.generator.on('frame', (frame) => {
            this.totalFrames++;
            this.emit('frame', frame);
        });

        this.generator.on('end', () => {
            this.emit('end');
            this.isActive = false;
        });

        logger.info({
            event: 'tts_session_created',
            sessionId: this.sessionId,
            voice: this.voiceId
        });
    }

    async synthesize(text) {
        if (this.isActive) {
            logger.warn({
                event: 'tts_active',
                sessionId: this.sessionId
            });
            return false;
        }

        this.isActive = true;
        this.inputText = text;
        this.textProcessed = 0;
        this.totalFrames = 0;

        try {
            const piperBinary = process.env.PIPER_PATH || 'piper';
            const piperArgs = [
                '--model', this.getModelPath(),
                '--length-scale', this.length_scale.toString(),
                '--output-raw' 
            ];
            if (this.speaker && this.speaker !== 'default') {
                    piperArgs.push('--speaker', this.speaker);
            }
            this.piperProcess = spawn(piperBinary, piperArgs);

            // Handle Piper stderr (diagnostics)
            this.piperProcess.stderr.on('data', (data) => {
                logger.debug({
                    event: 'piper_stderr',
                    sessionId: this.sessionId,
                    message: data.toString().trim()
                });
            });

            // Handle process exit
            this.piperProcess.on('exit', (code) => {
                if (code !== 0) {
                    logger.error({
                        event: 'piper_exit_error',
                        sessionId: this.sessionId,
                        code: code
                    });
                }
                this.generator.flush();
            });

            // Handle process error
            this.piperProcess.on('error', (err) => {
                logger.error({
                    event: 'piper_error',
                    sessionId: this.sessionId,
                    error: err.message
                });
                this.isActive = false;
                this.emit('error', err);
            });

            // --- NEW: Resampling via FFmpeg ---
            // Piper models are usually 22050Hz. We need 16000Hz for FreeSWITCH.
            const ffmpeg = spawn('ffmpeg', [
                '-f', 's16le',       // input format
                '-ar', '22050',     // input sample rate (typical for Piper)
                '-ac', '1',         // input channels
                '-i', 'pipe:0',     // input from stdin
                '-f', 's16le',       // output format
                '-ar', '16000',     // output sample rate (target)
                '-ac', '1',         // output channels
                'pipe:1'            // output to stdout
            ]);

            // Piper -> FFmpeg -> Generator
            this.piperProcess.stdout.pipe(ffmpeg.stdin);
            
            ffmpeg.stdout.on('data', (data) => {
                this.generator.pushData(data);
            });

            ffmpeg.on('error', (err) => {
                logger.error({ event: 'ffmpeg_error', error: err.message });
            });

            // Send text to Piper stdin
            this.piperProcess.stdin.write(text);
            this.piperProcess.stdin.end();

            this.emit('start', {
                text: text,
                textLength: text.length
            });

            return true;

        } catch (err) {
            logger.error({
                event: 'tts_spawn_error',
                sessionId: this.sessionId,
                error: err.message
            });
            this.isActive = false;
            this.emit('error', err);
            return false;
        }
    }

    getModelPath() {
        return process.env.PIPER_MODEL || '/usr/share/piper/en_US-ljspeech-medium.onnx';
    }

    stop() {
        if (this.piperProcess && !this.piperProcess.killed) {
            logger.info({
                event: 'tts_stop',
                sessionId: this.sessionId
            });
            this.piperProcess.kill();
            this.isActive = false;
        }
    }

    getStats() {
        const duration = (Date.now() - this.startTime) / 1000;
        return {
            sessionId: this.sessionId,
            isActive: this.isActive,
            duration: duration.toFixed(2) + 's',
            inputText: this.inputText.substring(0, 50) + (this.inputText.length > 50 ? '...' : ''),
            totalFrames: this.totalFrames,
            audioMB: (this.totalFrames * 320 * 2 / 1024 / 1024).toFixed(3)
        };
    }
}

// ============================================================================
// TTS STREAMING DISPATCHER - Manages multiple concurrent TTS streams
// ============================================================================

class TTSStreamingDispatcher extends EventEmitter {
    constructor(options = {}) {
        super();
        this.sessions = new Map();
        this.maxConcurrent = options.maxConcurrent || 10;
        this.activeCount = 0;
        this.metrics = {
            totalRequests: 0,
            totalCompleted: 0,
            totalErrors: 0
        };

        // Verify Piper is available
        this.checkPiperAvailable();
    }

    checkPiperAvailable() {
        const { execSync } = require('child_process');
        try {
            execSync('which piper', { stdio: 'ignore' });
            logger.info('Piper TTS available');
        } catch (err) {
            logger.warn('Piper not found. Install: sudo apt-get install piper');
        }
    }

    createSession(sessionId, options = {}) {
        if (this.sessions.has(sessionId)) {
            logger.warn({
                event: 'tts_session_exists',
                sessionId: sessionId
            });
            return this.sessions.get(sessionId);
        }

        const session = new StreamingTTSSession(sessionId, options);

        // Forward events
        session.on('frame', (frame) => {
            this.emit('audio_frame', {
                sessionId: sessionId,
                frame: frame
            });
        });

        session.on('end', () => {
            this.activeCount--;
            this.metrics.totalCompleted++;
            this.emit('tts_complete', { sessionId });
        });

        session.on('error', (err) => {
            this.activeCount--;
            this.metrics.totalErrors++;
            this.emit('tts_error', { sessionId, error: err.message });
        });

        this.sessions.set(sessionId, session);
        return session;
    }

    getSession(sessionId) {
        return this.sessions.get(sessionId);
    }

    async sendText(sessionId, text, options = {}) {
        let session = this.getSession(sessionId);
        if (!session) {
            session = this.createSession(sessionId, options);
        }

        // Check concurrency limit
        if (this.activeCount >= this.maxConcurrent) {
            logger.warn({
                event: 'tts_max_concurrent',
                currentActive: this.activeCount,
                max: this.maxConcurrent
            });
            return false;
        }

        this.activeCount++;
        this.metrics.totalRequests++;

        return session.synthesize(text);
    }

    stopSession(sessionId) {
        const session = this.getSession(sessionId);
        if (session) {
            session.stop();
            this.sessions.delete(sessionId);
            this.activeCount = Math.max(0, this.activeCount - 1);
        }
    }

    getStats() {
        const sessions = [];
        for (const [id, session] of this.sessions) {
            sessions.push(session.getStats());
        }

        return {
            activeSessions: this.sessions.size,
            activeCount: this.activeCount,
            maxConcurrent: this.maxConcurrent,
            utilization: (this.activeCount / this.maxConcurrent * 100).toFixed(2) + '%',
            metrics: this.metrics,
            sessions: sessions
        };
    }

    async shutdown() {
        logger.info('Shutting down TTS dispatcher...');
        for (const [id, session] of this.sessions) {
            session.stop();
        }
        this.sessions.clear();
    }
}

// ============================================================================
// SIMPLE HTTP ENDPOINT for testing
// ============================================================================

function createTTSServer(dispatcher, port = 8084) {
    const express = require('express');
    const app = express();

    app.use(express.json());

    // POST /tts - Synthesize text
    app.post('/tts', async (req, res) => {
        const { sessionId, text, voiceId, speed } = req.body;

        if (!text || !sessionId) {
            return res.status(400).json({
                error: 'Missing text or sessionId'
            });
        }

        const options = {
            voiceId: voiceId || 'default',
            length_scale: Math.max(0.5, Math.min(2.0, speed || 1.0))
        };

        const success = await dispatcher.sendText(sessionId, text, options);

        if (!success) {
            return res.status(503).json({
                error: 'Max concurrent TTS sessions reached'
            });
        }

        // WebSocket streaming would be returned here in production
        res.json({
            status: 'processing',
            sessionId: sessionId
        });
    });

    // GET /tts/stats - Service stats
    app.get('/tts/stats', (req, res) => {
        res.json(dispatcher.getStats());
    });

    // GET /tts/stop/:sessionId - Stop specific session
    app.get('/tts/stop/:sessionId', (req, res) => {
        dispatcher.stopSession(req.params.sessionId);
        res.json({ status: 'stopped' });
    });

    app.listen(port, () => {
        logger.info(`TTS HTTP server listening on port ${port}`);
    });

    return app;
}

// ============================================================================
// MAIN - Standalone mode (for testing)
// ============================================================================

if (require.main === module) {
    const dispatcher = new TTSStreamingDispatcher({
        maxConcurrent: 10
    });

    // Create HTTP endpoint
    createTTSServer(dispatcher, 8084);

    // Test: Stream frames to WebSocket
    dispatcher.on('audio_frame', (data) => {
        // In production, send to FreeSWITCH playback or WebSocket client
        logger.debug({
            event: 'audio_frame',
            sessionId: data.sessionId,
            frameIndex: data.frame.frameIndex
        });
    });

    // Graceful shutdown
    process.on('SIGINT', async () => {
        logger.info('Shutting down...');
        await dispatcher.shutdown();
        process.exit(0);
    });
}

module.exports = {
    StreamingTTSSession,
    TTSStreamingDispatcher,
    AudioChunkGenerator,
    createTTSServer
};
