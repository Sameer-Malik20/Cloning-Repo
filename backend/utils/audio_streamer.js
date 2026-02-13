/**
 * REAL-TIME AUDIO STREAMER
 * Reads WAV file as it's being written and streams chunks to Node services
 * This enables real-time VAD and STT processing while recording
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

class AudioStreamer extends EventEmitter {
    constructor(filePath, options = {}) {
        super();
        this.filePath = filePath;
        this.chunkSize = options.chunkSize || 4096; // 4KB chunks ~50-100ms of audio
        this.checkInterval = options.checkInterval || 100; // Check file every 100ms
        this.position = 0;
        this.reading = false;
        this.fileHandle = null;
        this.isCompleted = false;
        
        // WAV file header detection
        this.headerSize = 44; // Standard WAV header
        this.sampleRate = 16000;
        this.bytesPerSample = 2;
    }

    async start() {
        try {
            // Wait for file to exist
            let readyWait = 0;
            while (!fs.existsSync(this.filePath) && readyWait < 5000) {
                await new Promise(resolve => setTimeout(resolve, 100));
                readyWait += 100;
            }

            if (!fs.existsSync(this.filePath)) {
                console.error(`[AUDIO-STREAMER] File not found: ${this.filePath}`);
                this.emit('error', new Error(`File not found: ${this.filePath}`));
                return;
            }

            console.log(`[AUDIO-STREAMER] Starting real-time stream of ${this.filePath}`);
            
            // Open file for reading
            this.fileHandle = await fs.promises.open(this.filePath, 'r');
            
            // Skip WAV header
            this.position = this.headerSize;
            
            // Start reading chunks
            this.streamChunks();
        } catch (error) {
            console.error(`[AUDIO-STREAMER] Error starting stream:`, error);
            this.emit('error', error);
        }
    }

    async streamChunks() {
        if (!this.fileHandle) return;

        const checkInterval = setInterval(async () => {
            if (!this.fileHandle || this.isCompleted) return;

            try {
                const stats = await fs.promises.stat(this.filePath);
                const fileSize = stats.size;

                // Read available chunks
                while (this.position < fileSize && !this.isCompleted) {
                    const remainingBytes = fileSize - this.position;
                    const toRead = Math.min(this.chunkSize, remainingBytes);

                    if (toRead > 0) {
                        const buffer = Buffer.alloc(toRead);
                        await this.fileHandle.read(buffer, 0, toRead, this.position);
                        
                        this.position += toRead;

                        // Convert PCM buffer to base64 and emit
                        const base64Audio = buffer.toString('base64');
                        this.emit('chunk', {
                            data: base64Audio,
                            timestamp: Date.now(),
                            bytesRead: toRead
                        });

                        console.log(`[AUDIO-STREAMER] Sent ${toRead} bytes (total: ${this.position})`);
                    } else {
                        // No more data available yet
                        break;
                    }
                }
            } catch (error) {
                console.error(`[AUDIO-STREAMER] Error reading chunks:`, error);
            }
        }, this.checkInterval);

        // Store interval ID for cleanup
        this.checkIntervalId = checkInterval;
    }

    async stop() {
        this.isCompleted = true;
        
        if (this.checkIntervalId) {
            clearInterval(this.checkIntervalId);
        }

        if (this.fileHandle) {
            try {
                await this.fileHandle.close();
            } catch (error) {
                console.error(`[AUDIO-STREAMER] Error closing file:`, error);
            }
        }

        this.emit('end');
        console.log(`[AUDIO-STREAMER] Stream completed`);
    }

    markCompleted() {
        // Signal that recording is complete
        // Still allow final chunks to be read before closing
        setTimeout(() => this.stop(), 500);
    }
}

module.exports = AudioStreamer;
