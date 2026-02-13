/**
 * DISTRIBUTED SESSION MANAGER - Scaling to 50+ Concurrent Calls
 * 
 * Architecture:
 * - Multi-process worker separation (cluster module)
 * - Redis-backed distributed state
 * - Job queue for STT/TTS batching (BullMQ)
 * - Session affinity & failover
 * - Metrics & monitoring
 * 
 * File: backend/streaming/session_manager.js
 */

const cluster = require('cluster');
const os = require('os');
const redis = require('redis');
const pino = require('pino');
const { Queue } = require('bullmq');
const { v4: uuidv4 } = require('uuid');
const EventEmitter = require('events');

// ============================================================================
// LOGGER
// ============================================================================

const logger = pino({
    level: process.env.LOG_LEVEL || 'info'
});

// ============================================================================
// DISTRIBUTED SESSION STATE - Redis backed
// ============================================================================

class DistributedSessionStore {
    constructor(redisUrl = 'redis://127.0.0.1:6379') {
        this.redisUrl = redisUrl;
        this.client = null;
        this.connected = false;
    }

    async connect() {
        try {
            this.client = redis.createClient({ url: this.redisUrl });
            await this.client.connect();
            this.connected = true;
            logger.info('Connected to Redis for session storage');
        } catch (err) {
            logger.error(`Failed to connect to Redis: ${err.message}`);
            throw err;
        }
    }

    async saveSession(sessionId, data) {
        try {
            const key = `session:${sessionId}`;
            const ttl = 3600; // 1 hour
            await this.client.setEx(key, ttl, JSON.stringify(data));
        } catch (err) {
            logger.error(`Error saving session: ${err.message}`);
        }
    }

    async getSession(sessionId) {
        try {
            const key = `session:${sessionId}`;
            const data = await this.client.get(key);
            return data ? JSON.parse(data) : null;
        } catch (err) {
            logger.error(`Error retrieving session: ${err.message}`);
            return null;
        }
    }

    async deleteSession(sessionId) {
        try {
            const key = `session:${sessionId}`;
            await this.client.del(key);
        } catch (err) {
            logger.error(`Error deleting session: ${err.message}`);
        }
    }

    async updateSessionMetrics(sessionId, metrics) {
        try {
            const key = `metrics:${sessionId}`;
            const ttl = 7200; // 2 hours
            await this.client.setEx(key, ttl, JSON.stringify(metrics));
        } catch (err) {
            logger.error(`Error updating metrics: ${err.message}`);
        }
    }

    async close() {
        if (this.client) {
            await this.client.quit();
            this.connected = false;
        }
    }
}

// ============================================================================
// DISTRIBUTED QUEUE - STT/TTS Job Distribution
// ============================================================================

class DistributedJobQueue {
    constructor(redisUrl = 'redis://127.0.0.1:6379') {
        this.redisUrl = redisUrl;
        this.sttQueue = null;
        this.ttsQueue = null;
        this.workers = [];
    }

    async initialize() {
        try {
            const connection = {
                host: new URL(this.redisUrl).hostname,
                port: new URL(this.redisUrl).port || 6379
            };

            // STT Queue - High priority
            this.sttQueue = new Queue('stt_transcribe', { connection });

            // TTS Queue - Normal priority
            this.ttsQueue = new Queue('tts_synthesize', { connection });

            logger.info('Job queues initialized');
        } catch (err) {
            logger.error(`Failed to initialize job queues: ${err.message}`);
            throw err;
        }
    }

    async queueSTTTask(sessionId, audioBuffer) {
        try {
            const job = await this.sttQueue.add(
                'transcribe',
                {
                    sessionId: sessionId,
                    audio: audioBuffer.toString('base64')
                },
                {
                    priority: 1, // High priority
                    attempts: 3,
                    backoff: { type: 'exponential', delay: 2000 },
                    removeOnComplete: true
                }
            );

            logger.debug(`Queued STT job ${job.id} for session ${sessionId}`);
            return job.id;
        } catch (err) {
            logger.error(`Error queueing STT task: ${err.message}`);
            return null;
        }
    }

    async queueTTSTask(sessionId, text, options = {}) {
        try {
            const job = await this.ttsQueue.add(
                'synthesize',
                {
                    sessionId: sessionId,
                    text: text,
                    ...options
                },
                {
                    priority: 0, // Normal priority
                    attempts: 2,
                    backoff: { type: 'exponential', delay: 1000 },
                    removeOnComplete: true
                }
            );

            logger.debug(`Queued TTS job ${job.id} for session ${sessionId}`);
            return job.id;
        } catch (err) {
            logger.error(`Error queueing TTS task: ${err.message}`);
            return null;
        }
    }

    async registerSTTWorker(concurrency = 4) {
        try {
            const processor = this.sttQueue.process(concurrency, async (job) => {
                // This would be called from Python STT service
                // Simulate processing here
                logger.info(`Processing STT job ${job.id}`);
                return { success: true };
            });

            this.workers.push(processor);
            logger.info(`Registered STT worker with concurrency ${concurrency}`);
        } catch (err) {
            logger.error(`Error registering STT worker: ${err.message}`);
        }
    }

    async getQueueStats() {
        try {
            const sttCounts = await this.sttQueue.getJobCounts();
            const ttsCounts = await this.ttsQueue.getJobCounts();

            return {
                stt: sttCounts,
                tts: ttsCounts
            };
        } catch (err) {
            logger.error(`Error getting queue stats: ${err.message}`);
            return null;
        }
    }

    async close() {
        for (const worker of this.workers) {
            await worker.close();
        }
        if (this.sttQueue) await this.sttQueue.close();
        if (this.ttsQueue) await this.ttsQueue.close();
    }
}

// ============================================================================
// CLUSTER MANAGER - Multi-process worker management
// ============================================================================

class ClusterManager extends EventEmitter {
    constructor(options = {}) {
        super();
        this.numWorkers = options.numWorkers || os.cpus().length;
        this.workers = new Map();
        this.sessionToWorker = new Map(); // Session affinity
        this.isRunning = false;

        logger.info(`Initializing cluster with ${this.numWorkers} workers`);
    }

    async start(workerScript) {
        if (!cluster.isMaster) {
            logger.error('ClusterManager.start() can only be called from master process');
            return;
        }

        if (this.isRunning) {
            logger.warn('Cluster already running');
            return;
        }

        logger.info(`Master ${process.pid} forking ${this.numWorkers} workers`);

        // Fork workers
        for (let i = 0; i < this.numWorkers; i++) {
            this.createWorker(i);
        }

        // Handle worker death
        cluster.on('exit', (worker, code, signal) => {
            logger.warn(
                `Worker ${worker.process.pid} died (${signal || code}). Restarting...`
            );

            // Remove from maps
            this.workers.delete(worker.id);
            for (const [sessionId, workerId] of this.sessionToWorker) {
                if (workerId === worker.id) {
                    this.sessionToWorker.delete(sessionId);
                }
            }

            // Restart
            this.createWorker(worker.id % this.numWorkers);
        });

        this.isRunning = true;
        this.emit('started');
    }

    createWorker(id) {
        const worker = cluster.fork();
        this.workers.set(worker.id, {
            id: worker.id,
            process: worker,
            workerId: id,
            sessions: 0,
            avgLatency: 0
        });

        logger.info(`Worker ${worker.process.pid} (slot ${id}) started`);
    }

    assignSessionToWorker(sessionId) {
        // Session affinity - always route to same worker
        if (this.sessionToWorker.has(sessionId)) {
            return this.sessionToWorker.get(sessionId);
        }

        // Find least loaded worker
        let leastLoadedWorkerId = null;
        let minSessions = Infinity;

        for (const [workerId, workerData] of this.workers) {
            if (workerData.sessions < minSessions) {
                minSessions = workerData.sessions;
                leastLoadedWorkerId = workerId;
            }
        }

        if (leastLoadedWorkerId) {
            this.sessionToWorker.set(sessionId, leastLoadedWorkerId);
            const workerData = this.workers.get(leastLoadedWorkerId);
            workerData.sessions++;

            logger.debug(`Session ${sessionId} assigned to worker ${leastLoadedWorkerId}`);
            return leastLoadedWorkerId;
        }

        return null;
    }

    releaseSession(sessionId) {
        const workerId = this.sessionToWorker.get(sessionId);
        if (workerId) {
            this.sessionToWorker.delete(sessionId);
            const workerData = this.workers.get(workerId);
            if (workerData) {
                workerData.sessions = Math.max(0, workerData.sessions - 1);
            }
        }
    }

    getClusterStats() {
        const stats = {
            master: process.pid,
            workers: this.numWorkers,
            totalSessions: this.sessionToWorker.size,
            workerStats: []
        };

        for (const [workerId, workerData] of this.workers) {
            stats.workerStats.push({
                workerId: workerData.workerId,
                pid: workerData.process.pid,
                sessions: workerData.sessions,
                avgLatency: workerData.avgLatency + 'ms'
            });
        }

        return stats;
    }

    async shutdown() {
        logger.info('Shutting down cluster...');

        for (const [workerId, workerData] of this.workers) {
            workerData.process.kill();
        }

        this.workers.clear();
        this.sessionToWorker.clear();
        this.isRunning = false;
    }
}

// ============================================================================
// DISTRIBUTED SESSION MANAGER - Combines all components
// ============================================================================

class DistributedSessionManager extends EventEmitter {
    constructor(options = {}) {
        super();
        this.options = {
            redisUrl: options.redisUrl || 'redis://127.0.0.1:6379',
            maxConcurrent: options.maxConcurrent || 50,
            numWorkers: options.numWorkers || os.cpus().length,
            enableCluster: options.enableCluster !== false,
            ...options
        };

        this.sessionStore = new DistributedSessionStore(this.options.redisUrl);
        this.jobQueue = new DistributedJobQueue(this.options.redisUrl);
        this.clusterManager = new ClusterManager({
            numWorkers: this.options.numWorkers
        });

        this.sessions = new Map();
        this.isReady = false;
    }

    async initialize() {
        try {
            logger.info('Initializing distributed session manager...');

            // Connect to Redis
            await this.sessionStore.connect();

            // Initialize job queues
            await this.jobQueue.initialize();

            // Start cluster if enabled
            if (this.options.enableCluster && cluster.isMaster) {
                await this.clusterManager.start();
            }

            this.isReady = true;
            logger.info('Distributed session manager ready');
            this.emit('ready');

        } catch (err) {
            logger.error(`Failed to initialize: ${err.message}`);
            throw err;
        }
    }

    async createSession(callData) {
        try {
            const sessionId = uuidv4();
            const workerId = this.clusterManager.assignSessionToWorker(sessionId);

            const sessionData = {
                sessionId: sessionId,
                workerId: workerId,
                callData: callData,
                createdAt: new Date().toISOString(),
                state: 'active',
                transcript: '',
                metrics: {
                    audioFrames: 0,
                    sttLatency: 0,
                    ttsLatency: 0,
                    totalLatency: 0
                }
            };

            // Save to Redis
            await this.sessionStore.saveSession(sessionId, sessionData);

            // Track locally
            this.sessions.set(sessionId, sessionData);

            logger.info({
                event: 'session_created',
                sessionId: sessionId,
                workerId: workerId
            });

            this.emit('session_created', sessionId);
            return sessionId;

        } catch (err) {
            logger.error(`Error creating session: ${err.message}`);
            return null;
        }
    }

    async closeSession(sessionId) {
        try {
            await this.sessionStore.deleteSession(sessionId);
            this.clusterManager.releaseSession(sessionId);
            this.sessions.delete(sessionId);

            logger.info({
                event: 'session_closed',
                sessionId: sessionId
            });

            this.emit('session_closed', sessionId);

        } catch (err) {
            logger.error(`Error closing session: ${err.message}`);
        }
    }

    async getSessionStats() {
        return {
            activeSessions: this.sessions.size,
            maxConcurrent: this.options.maxConcurrent,
            utilization: (this.sessions.size / this.options.maxConcurrent * 100).toFixed(2) + '%',
            cluster: this.clusterManager.getClusterStats(),
            queues: await this.jobQueue.getQueueStats()
        };
    }

    async shutdown() {
        logger.info('Shutting down distributed session manager...');

        // Close all sessions
        for (const [sessionId, _] of this.sessions) {
            await this.closeSession(sessionId);
        }

        // Shutdown components
        await this.jobQueue.close();
        await this.clusterManager.shutdown();
        await this.sessionStore.close();

        this.isReady = false;
    }
}

// ============================================================================
// MAIN - Example usage
// ============================================================================

if (require.main === module) {
    const manager = new DistributedSessionManager({
        maxConcurrent: 50,
        numWorkers: os.cpus().length,
        enableCluster: true
    });

    manager.on('ready', () => {
        logger.info('Manager ready for sessions');
    });

    manager.on('session_created', (sessionId) => {
        logger.info(`New session created: ${sessionId}`);
    });

    manager.on('session_closed', (sessionId) => {
        logger.info(`Session closed: ${sessionId}`);
    });

    // Initialize
    manager.initialize().catch(err => {
        logger.error(`Fatal error: ${err.message}`);
        process.exit(1);
    });

    // Graceful shutdown
    process.on('SIGINT', async () => {
        logger.info('SIGINT received');
        await manager.shutdown();
        process.exit(0);
    });

    process.on('SIGTERM', async () => {
        logger.info('SIGTERM received');
        await manager.shutdown();
        process.exit(0);
    });
}

module.exports = {
    DistributedSessionManager,
    DistributedSessionStore,
    DistributedJobQueue,
    ClusterManager
};
