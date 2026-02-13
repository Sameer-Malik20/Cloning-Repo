/**
 * STREAMING ORCHESTRATOR - Main entry point
 * 
 * Coordinates all streaming pipeline components:
 * - Audio server (WebSocket + VAD)
 * - STT dispatcher
 * - LLM processor
 * - TTS generator
 * - Call bridge to FreeSWITCH
 * 
 * File: backend/streaming/orchestrator.js
 * Run: node orchestrator.js
 */

const express = require('express');
const http = require('http');
const dotenv = require('dotenv');
const pino = require('pino');

// Load environment
dotenv.config({ path: '.env.streaming' });

// Import streaming components
const { StreamingAudioServer } = require('./audio_server');
const { TTSStreamingDispatcher, createTTSServer } = require('./tts_engine');
const { DistributedSessionManager } = require('./session_manager');

// Import existing components
const LLMWrapper = require('../ai/llm_wrapper');
const esl = require('modesl');

// ============================================================================
// LOGGER
// ============================================================================

const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport: {
        target: 'pino-pretty',
        options: { colorize: true }
    }
});

const EventEmitter = require('events');

class StreamingOrchestrator extends EventEmitter {
    constructor(options = {}) {
        super();
        this.options = {
            wsPort: options.wsPort || process.env.WS_PORT || 8080,
            ttsPort: options.ttsPort || process.env.TTS_PORT || 8084,
            apiPort: options.apiPort || process.env.API_PORT || 3000,
            redisUrl: options.redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379',
            maxConcurrent: options.maxConcurrent || process.env.MAX_CONCURRENT_SESSIONS || 50,
            enableCluster: options.enableCluster ?? (process.env.ENABLE_STREAMING_CLUSTER === 'true'),
            ...options
        };

        this.audioServer = null;
        this.ttsDispatcher = null;
        this.sessionManager = null;
        this.llm = null;
        this.fsConnection = null;
        this.apiServer = null;

        this.setupLogging();
    }

    setupLogging() {
        logger.info(`
╔════════════════════════════════════════════════════════════╗
║     STREAMING AI CALLING AGENT - Production Grade         ║
║     Ubuntu Linux • FreeSWITCH • Real-time Audio            ║
╚════════════════════════════════════════════════════════════╝
        `);
    }

    async initialize() {
        try {
            logger.info('Initializing streaming orchestrator...');

            // 1. Setup distributed session manager
            logger.info('[INIT] Starting session manager...');
            this.sessionManager = new DistributedSessionManager({
                redisUrl: this.options.redisUrl,
                maxConcurrent: this.options.maxConcurrent,
                numWorkers: require('os').cpus().length,
                enableCluster: this.options.enableCluster
            });
            
            try {
                await this.sessionManager.initialize();
            } catch (redisErr) {
                logger.warn('[INIT] ⚠ Redis not available - using in-memory sessions (single instance only)');
                logger.warn(`[INIT] To enable clustering: sudo systemctl start redis-server`);
                // Continue without distributed session manager
                this.sessionManager = null;
            }

            // 2. Setup audio server (WebSocket)
            logger.info('[INIT] Starting audio server...');
            this.audioServer = new StreamingAudioServer(this.options.wsPort, {
                maxConnections: this.options.maxConcurrent,
                sampleRate: 16000,
                channels: 1,
                frameSize: 320
            });
            await this.audioServer.start();

            // 3. Setup TTS dispatcher
            logger.info('[INIT] Starting TTS dispatcher...');
            this.ttsDispatcher = new TTSStreamingDispatcher({
                maxConcurrent: Math.ceil(this.options.maxConcurrent / 5) // 1 TTS per 5 calls
            });

            // 4. Setup LLM wrapper
            logger.info('[INIT] Initializing LLM wrapper...');
            this.llm = new LLMWrapper();

            // 5. Setup FreeSWITCH connection
            logger.info('[INIT] Connecting to FreeSWITCH...');
            this.setupFreeSwitchConnection();

            // 6. Setup API server
            logger.info('[INIT] Starting API server...');
            this.setupAPIServer();

            // 7. Setup event handlers
            this.setupEventHandlers();

            logger.info('[INIT] ✓ Streaming orchestrator initialized successfully');

        } catch (err) {
            logger.error(`[INIT] ✗ Failed to initialize: ${err.message}`);
            throw err;
        }
    }

    setupFreeSwitchConnection() {
        try {
            this.fsConnection = new esl.Connection(
                process.env.FS_HOST || '127.0.0.1',
                process.env.FS_PORT || 8021,
                process.env.FS_PASSWORD || 'ClueCon',
                () => {
                    logger.info('[FSW] Connected to FreeSWITCH');
                    this.fsConnection.subscribe(['CHANNEL_ANSWER', 'CHANNEL_HANGUP_COMPLETE']);
                }
            );

            this.fsConnection.on('error', (err) => {
                logger.error(`[FSW] Connection error: ${err.message}`);
            });
        } catch (err) {
            logger.warn(`[FSW] Warning - FreeSWITCH not available: ${err.message}`);
        }
    }

    setupAPIServer() {
        const app = express();
        app.use(express.json());

        // Metrics endpoint
        app.get('/api/metrics', (req, res) => {
            const stats = {
                audioServer: this.audioServer.getStats(),
                tts: this.ttsDispatcher.getStats(),
                uptime: process.uptime()
            };
            
            // Only include session manager stats if available
            if (this.sessionManager) {
                stats.sessionManager = this.sessionManager.getStats();
            } else {
                stats.sessionManager = {
                    status: 'in-memory (Redis not available)',
                    note: 'For clustering: sudo systemctl start redis-server'
                };
            }
            
            res.json(stats);
        });

        // Health check
        app.get('/api/health', (req, res) => {
            res.json({
                status: 'ok',
                audioServer: this.audioServer?.isRunning,
                sessionManager: this.sessionManager?.isReady ? 'redis-backed' : 'in-memory',
                timestamp: new Date().toISOString()
            });
        });

        // Session info
        app.get('/api/sessions', (req, res) => {
            if (!this.sessionManager) {
                return res.json({
                    status: 'in-memory (Redis not available)',
                    note: 'To enable clustering: sudo systemctl start redis-server'
                });
            }
            const stats = this.sessionManager.getStats();
            res.json(stats);
        });

        // TTS test
        app.post('/api/tts/test', async (req, res) => {
            const { text, sessionId } = req.body;
            if (!text) {
                return res.status(400).json({ error: 'Text required' });
            }

            const testId = sessionId || `test_${Date.now()}`;
            const success = await this.ttsDispatcher.sendText(testId, text);

            res.json({
                sessionId: testId,
                text: text,
                success: success
            });
        });

        // Start server
        this.apiServer = http.createServer(app);
        this.apiServer.listen(this.options.apiPort, () => {
            logger.info(`[API] Server listening on port ${this.options.apiPort}`);
        });
    }

    setupEventHandlers() {
        const orchestratorAiLoopEnabled = process.env.ENABLE_ORCHESTRATOR_AI_LOOP === 'true';

        // Audio server events
        this.audioServer.on('audio_frame', async (data) => {
            const { sessionId, frame, frameIndex, vadStats } = data;

            if (!orchestratorAiLoopEnabled) {
                return;
            }

            // Simple VAD filter: Only send if speech is detected
            if (vadStats.isSpeech && frameIndex % 20 === 0) {
                logger.info(`[VAD] Speech Detected for session: ${sessionId}`);
            }

            if (!vadStats.isSpeech && frameIndex % 50 !== 0) {
                return; 
            }

            // Direct STT processing (No Redis needed)
            if (this.llm) {
                try {
                    // Send audio to Python STT via WhisperWrapper (already connected in orchestrator's context or via a new instance)
                    if (!this.whisper) {
                        const WhisperWrapper = require('../ai/whisper_wrapper');
                        this.whisper = new WhisperWrapper();
                    }
                    
                    await this.whisper.sendStreamingAudio(sessionId, frame);
                    
                    // If silence detected, trigger transcription
                    if (!vadStats.isSpeech && vadStats.silenceFrames > 10) {
                        const transcript = await this.whisper.transcribeStreaming(sessionId);
                        if (transcript && transcript.trim()) {
                            this.emit('transcript', { sessionId, text: transcript });
                            this.processAILoop(sessionId, transcript);
                        }
                    }
                } catch (err) {
                    logger.debug(`[STT-DIRECT] Error: ${err.message}`);
                }
            }
        });

        // Session events (only if session manager available)
        if (this.sessionManager) {
            this.sessionManager.on('session_created', (sessionId) => {
                logger.info(`[SESSION] Created: ${sessionId}`);
            });

            this.sessionManager.on('session_closed', (sessionId) => {
                logger.info(`[SESSION] Closed: ${sessionId}`);
            });
        }

        // TTS events
        this.ttsDispatcher.on('audio_frame', async (data) => {
            const { sessionId, frame } = data;

            // Send audio frame back to FreeSWITCH for playback
            this.sendAudioToFreeSWITCH(sessionId, frame.data);
        });

        this.ttsDispatcher.on('tts_complete', (data) => {
            logger.debug(`[TTS] Completed: ${data.sessionId}`);
            this.emit('tts_complete', data);
        });

        this.ttsDispatcher.on('tts_error', (data) => {
            logger.error(`[TTS] Error: ${data.sessionId} - ${data.error}`);
        });

        // Periodic stats logging
        setInterval(() => {
            const stats = {
                timestamp: new Date().toISOString(),
                audio_sessions: this.audioServer.sessionManager.sessions.size,
                tts_active: this.ttsDispatcher.activeCount,
                memory_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
            };

            logger.info(`[METRICS] ${JSON.stringify(stats)}`);
        }, 30000); // Every 30 seconds
    }

    async processAILoop(sessionId, text) {
        try {
            logger.info(`[AI-LOOP] Processing: ${text} for session ${sessionId}`);
            
            // 1. Process via LLM State Machine
            const response = await this.llm.processInput(text); // Assuming llm_wrapper has this
            
            // 2. TTS Generation
            if (response) {
                await this.ttsDispatcher.sendText(sessionId, response);
            }
        } catch (err) {
            logger.error(`[AI-LOOP] Error: ${err.message}`);
        }
    }

    sendAudioToFreeSWITCH(sessionId, audioBuffer) {
        try {
            // Find the WebSocket connection for this session from audio server via session manager
            const session = this.audioServer.sessionManager.getSession(sessionId);
            if (session && session.ws && session.ws.readyState === 1) {
                // Send binary frame back to FreeSWITCH
                session.ws.send(audioBuffer);
            }
        } catch (err) {
            logger.error(`[FSW-SEND] Error: ${err.message}`);
        }
    }

    async shutdown() {
        logger.info('[SHUTDOWN] Initiating graceful shutdown...');

        try {
            if (this.ttsDispatcher) {
                await this.ttsDispatcher.shutdown();
            }

            if (this.audioServer) {
                await this.audioServer.stop();
            }

            if (this.sessionManager) {
                try {
                    await this.sessionManager.shutdown();
                } catch (err) {
                    logger.warn('[SHUTDOWN] Session manager shutdown warning:', err.message);
                }
            }

            if (this.fsConnection) {
                this.fsConnection.disconnect();
            }

            if (this.apiServer) {
                await new Promise(resolve => this.apiServer.close(resolve));
            }

            logger.info('[SHUTDOWN] ✓ Graceful shutdown complete');
            process.exit(0);

        } catch (err) {
            logger.error(`[SHUTDOWN] ✗ Error during shutdown: ${err.message}`);
            process.exit(1);
        }
    }
}

// ============================================================================
// MAIN - Server startup
// ============================================================================

async function main() {
    const orchestrator = new StreamingOrchestrator();

    try {
        await orchestrator.initialize();

        // Graceful shutdown handlers
        process.on('SIGTERM', () => {
            logger.info('SIGTERM received');
            orchestrator.shutdown();
        });

        process.on('SIGINT', () => {
            logger.info('SIGINT received');
            orchestrator.shutdown();
        });

        process.on('uncaughtException', (err) => {
            logger.error(`[CRITICAL] Uncaught exception: ${err.stack || err.message}`);
            orchestrator.shutdown();
        });

        process.on('unhandledRejection', (reason, promise) => {
            logger.error(`Unhandled rejection at ${promise}: ${reason}`);
        });

    } catch (err) {
        logger.error(`Fatal error: ${err.message}`);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = StreamingOrchestrator;
