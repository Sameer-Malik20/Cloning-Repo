#!/usr/bin/env python3
"""
STREAMING STT ENGINE - Production Grade

Implements real-time speech-to-text using Faster-Whisper with:
- Chunked audio processing
- Incremental partial results
- Multi-worker pool for 50+ concurrent calls
- WebSocket interface to Node.js
- Configurable accuracy/speed tradeoff

File: backend/pybackend/streaming_stt_engine.py
Run: python3 streaming_stt_engine.py
"""

import asyncio
import websockets
import logging
import json
from faster_whisper import WhisperModel
import numpy as np
from io import BytesIO
# import torch (Removed to eliminate hardware errors)
import sys
from threading import Thread, Lock
from queue import Queue
import time
from dataclasses import dataclass, asdict
from typing import Optional, List, Dict, Any
import os
from multiprocessing import Pool, Manager

# ============================================================================
# LOGGING SETUP
# ============================================================================

logging.basicConfig(
    level=logging.INFO,
    format='[%(asctime)s] [%(levelname)s] [%(name)s] %(message)s',
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler('/tmp/stt_engine.log')
    ]
)
logger = logging.getLogger(__name__)

# ============================================================================
# CONFIGURATION
# ============================================================================

@dataclass
class STTConfig:
    """STT Engine configuration"""
    model_name: str = "base.en"  # Options: tiny, base, small, medium
    device: str = "cpu"  # cuda or cpu
    compute_type: str = "int8"  # int8, int16, float32
    language: str = "en"
    beam_size: int = 1  # 1=fastest, 3-5=best accuracy
    best_of: int = 1
    patience: float = 1.0
    max_workers: int = 4
    chunk_duration_ms: int = 500  # Process chunks every 500ms
    vad_filter: bool = False  # Use VAD filtering
    temperature: float = 0.0

# ============================================================================
# STREAMING STT SESSION
# ============================================================================

@dataclass
class TranscriptionResult:
    """Result of transcription"""
    text: str
    partial: bool = False
    confidence: float = 0.0
    language: str = "en"
    start_time: float = 0.0
    end_time: float = 0.0


class StreamingSTTSession:
    """Manages one streaming transcription session"""
    
    def __init__(self, session_id: str, model: WhisperModel, config: STTConfig):
        self.session_id = session_id
        self.model = model
        self.config = config
        self.audio_buffer = BytesIO()
        self.frame_count = 0
        self.start_time = time.time()
        self.is_active = True
        self.last_result_time = time.time()
        self.partial_text = ""
        self.full_text = ""
        self.lock = Lock()
        
        logger.info(f"[STT-SESSION] Created session: {session_id}")
    
    def add_audio_chunk(self, audio_bytes: bytes, service_queue: Optional[Queue] = None) -> bool:
        """Add audio chunk to buffer"""
        try:
            with self.lock:
                if not self.is_active:
                    return False
                
                self.audio_buffer.write(audio_bytes)
                self.frame_count += 1
                
                # Check if we have enough audio for a chunk (e.g. 500ms @ 16kHz = 16000 samples = 32000 bytes)
                if service_queue and self.audio_buffer.tell() >= 16000: # ~500ms
                    return True # Trigger elsewhere or handle here
                return True
        except Exception as e:
            logger.error(f"[STT-SESSION] Error adding audio: {e}")
            return False
    
    def get_buffered_audio(self) -> Optional[np.ndarray]:
        """Atomically drain audio buffer and convert to numpy array"""
        try:
            with self.lock:
                if self.audio_buffer.tell() == 0:
                    return None
                
                self.audio_buffer.seek(0)
                audio_bytes = self.audio_buffer.read()
                # Reset immediately so newly arriving audio is not lost during transcription time.
                self.audio_buffer = BytesIO()
                self.partial_text = ""
                
                # Convert bytes to numpy array (int16 PCM)
                audio_array = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32) / 32768.0
                return audio_array
        except Exception as e:
            logger.error(f"[STT-SESSION] Error converting audio: {e}")
            return None
    
    def transcribe_buffer(self) -> Optional[TranscriptionResult]:
        """Transcribe buffered audio"""
        try:
            audio_array = self.get_buffered_audio()
            if audio_array is None or len(audio_array) == 0:
                return None
            
            # Transcribe using Faster-Whisper
            segments, info = self.model.transcribe(
                audio=audio_array,
                language=self.config.language,
                beam_size=self.config.beam_size,
                best_of=self.config.best_of,
                patience=self.config.patience,
                temperature=self.config.temperature,
                vad_filter=self.config.vad_filter
            )
            
            # Collect results
            text = "".join([segment.text.strip() for segment in segments])
            
            if text:
                self.full_text += " " + text if self.full_text else text
                self.partial_text = text
            
            result = TranscriptionResult(
                text=text,
                partial=False,
                confidence=info.language_probability if info else 0.0,
                language=info.language if info else "en",
                start_time=time.time() - self.start_time,
                end_time=time.time() - self.start_time
            )
            
            self.last_result_time = time.time()
            return result
            
        except Exception as e:
            logger.error(f"[STT-SESSION] Transcription error: {e}")
            return None
    
    def get_partial_result(self) -> Optional[TranscriptionResult]:
        """Return partial (interim) result without full transcription"""
        # This simulates streaming partial results
        # In production, use CTC or other real-time mechanisms
        if self.partial_text:
            return TranscriptionResult(
                text=self.partial_text,
                partial=True,
                confidence=0.7,  # Lower confidence for partial
                start_time=time.time() - self.start_time
            )
        return None
    
    def clear_buffer(self):
        """Clear audio buffer after transcription"""
        with self.lock:
            self.audio_buffer = BytesIO()
            self.partial_text = ""
    
    def get_stats(self) -> Dict[str, Any]:
        """Get session statistics"""
        with self.lock:
            duration = time.time() - self.start_time
            return {
                'session_id': self.session_id,
                'is_active': self.is_active,
                'duration': round(duration, 2),
                'frame_count': self.frame_count,
                'buffer_size_bytes': self.audio_buffer.tell(),
                'text_length': len(self.full_text),
                'full_text': self.full_text[:100] + '...' if len(self.full_text) > 100 else self.full_text
            }

    def get_buffer_size_bytes(self) -> int:
        with self.lock:
            return self.audio_buffer.tell()
    
    def close(self):
        """Close session"""
        with self.lock:
            self.is_active = False
            self.audio_buffer.close()
        logger.info(f"[STT-SESSION] Closed session: {self.session_id}")


# ============================================================================
# STREAMING STT SERVICE - Main service handling all sessions
# ============================================================================

class StreamingSTTService:
    """
    Main STT service managing multiple concurrent transcription sessions.
    
    Architecture:
    - Worker thread pool processes audio chunks
    - One session per active call
    - Queued transcription tasks
    - Partial result streaming
    """
    
    def __init__(self, config: STTConfig = None):
        self.config = config or STTConfig()
        self.sessions: Dict[str, StreamingSTTSession] = {}
        self.session_lock = Lock()
        self.pending_transcribe_lock = Lock()
        self.pending_transcribe_sessions = set()
        self.model = None
        self.task_queue = Queue()
        self.workers_running = True
        self.start_time = time.time()
        
        # Start model loading
        self.load_model()
        
        # Start worker threads
        self.worker_threads = []
        for i in range(self.config.max_workers):
            t = Thread(target=self.worker_loop, daemon=True)
            t.start()
            self.worker_threads.append(t)
        
        logger.info(f"[STT-SERVICE] Started with {self.config.max_workers} workers")
    
    def load_model(self):
        """Load Faster-Whisper model"""
        try:
            logger.info(f"[STT-SERVICE] Loading {self.config.model_name} model...")
            
            # Check GPU availability without torch
            device = self.config.device
            if device == "cuda":
                try:
                    import ctypes
                    # Basic check for libcuda.so as a proxy for CUDA availability
                    ctypes.CDLL('libcuda.so')
                except:
                    logger.warn("[STT-SERVICE] CUDA requested but libcuda.so not found, falling back to CPU")
                    device = "cpu"
            
            self.model = WhisperModel(
                model_size_or_path=self.config.model_name,
                device=device,
                compute_type=self.config.compute_type,
                download_root="/tmp/whisper_models"
            )
            
            logger.info(f"[STT-SERVICE] Model loaded on {device}")
            
        except Exception as e:
            logger.error(f"[STT-SERVICE] Failed to load model: {e}")
            sys.exit(1)
    
    def worker_loop(self):
        """Worker thread - processes transcription tasks"""
        while self.workers_running:
            try:
                # Get task with timeout
                task = self.task_queue.get(timeout=1)
                self.process_task(task)
                self.task_queue.task_done()
            except Exception as e:
                logger.debug(f"Worker timeout or error: {e}")
    
    def process_task(self, task: Dict[str, Any]):
        """Process a transcription task"""
        task_type = task.get('type')
        session_id = task.get('session_id')
        
        try:
            with self.session_lock:
                session = self.sessions.get(session_id)
            
            if not session:
                logger.warn(f"[STT-SERVICE] Task for unknown session: {session_id}")
                return
            
            if task_type == 'transcribe':
                result = session.transcribe_buffer()
                if result:
                    task['callback'](result)
            
            elif task_type == 'partial':
                result = session.get_partial_result()
                if result:
                    task['callback'](result)
            
        except Exception as e:
            logger.error(f"[STT-SERVICE] Error processing task: {e}")
        finally:
            if task_type == 'transcribe' and session_id:
                with self.pending_transcribe_lock:
                    self.pending_transcribe_sessions.discard(session_id)
    
    def create_session(self, session_id: str) -> StreamingSTTSession:
        """Create new transcription session"""
        try:
            with self.session_lock:
                if session_id in self.sessions:
                    logger.warn(f"Session already exists: {session_id}")
                    return self.sessions[session_id]
                
                session = StreamingSTTSession(session_id, self.model, self.config)
                self.sessions[session_id] = session
                return session
        except Exception as e:
            logger.error(f"[STT-SERVICE] Failed to create session: {e}")
            return None
    
    def add_audio(self, session_id: str, audio_bytes: bytes) -> bool:
        """Add audio chunk to session"""
        try:
            with self.session_lock:
                session = self.sessions.get(session_id)
            
            if session:
                return session.add_audio_chunk(audio_bytes)
            return False
        except Exception as e:
            logger.error(f"[STT-SERVICE] Error adding audio: {e}")
            return False
    
    def transcribe(self, session_id: str, callback) -> bool:
        """Queue transcription task"""
        try:
            with self.pending_transcribe_lock:
                if session_id in self.pending_transcribe_sessions:
                    return False
                self.pending_transcribe_sessions.add(session_id)

            self.task_queue.put({
                'type': 'transcribe',
                'session_id': session_id,
                'callback': callback
            })
            return True
        except Exception as e:
            with self.pending_transcribe_lock:
                self.pending_transcribe_sessions.discard(session_id)
            logger.error(f"Error queuing transcribe task: {e}")
            return False

    def get_session_buffer_size(self, session_id: str) -> int:
        try:
            with self.session_lock:
                session = self.sessions.get(session_id)
            if not session:
                return 0
            return session.get_buffer_size_bytes()
        except Exception:
            return 0
    
    def close_session(self, session_id: str):
        """Close transcription session"""
        try:
            with self.session_lock:
                session = self.sessions.pop(session_id, None)
            
            if session:
                session.close()
                logger.info(f"[STT-SERVICE] Session closed: {session_id}")
        except Exception as e:
            logger.error(f"Error closing session: {e}")
    
    def get_stats(self) -> Dict[str, Any]:
        """Get service statistics"""
        with self.session_lock:
            sessions_list = [s.get_stats() for s in self.sessions.values()]
        
        return {
            'service_uptime': round(time.time() - self.start_time, 2),
            'active_sessions': len(self.sessions),
            'pending_tasks': self.task_queue.qsize(),
            'workers': self.config.max_workers,
            'model': self.config.model_name,
            'device': self.config.device,
            'sessions': sessions_list
        }
    
    async def shutdown(self):
        """Graceful shutdown"""
        logger.info("[STT-SERVICE] Shutting down...")
        self.workers_running = False
        
        # Close all sessions
        with self.session_lock:
            for session in self.sessions.values():
                session.close()
            self.sessions.clear()
        
        logger.info("[STT-SERVICE] Shutdown complete")


# ============================================================================
# WEBSOCKET ENDPOINT - Interface to Node.js streaming server
# ============================================================================

stt_service = None


async def handle_websocket(websocket):
    """Handle WebSocket connection from Node.js"""
    session_id = None
    try:
        loop = asyncio.get_running_loop()
        logger.info(f"[WS] New connection: {websocket.remote_address}")
        
        async for message in websocket:
            # Parse incoming message (binary or JSON)
            try:
                # Try JSON first
                if isinstance(message, str):
                    msg = json.loads(message)
                else:
                    # Try parsing as JSON, fallback to raw binary for batch mode
                    try:
                        msg = json.loads(message.decode('utf-8'))
                    except:
                        # Raw binary audio (batch mode, old behavior)
                        msg = {'type': 'audio_binary', 'data': message}
            except Exception as e:
                logger.error(f"Parse error: {e}")
                await websocket.send(json.dumps({'error': 'Invalid message'}))
                continue
            
            msg_type = msg.get('type')
            # Accept both 'session_id' (snake_case) and 'sessionId' (camelCase)
            session_id = msg.get('sessionId') or msg.get('session_id')
            
            if msg_type == 'init':
                # Create new session
                session = stt_service.create_session(session_id)
                if session:
                    await websocket.send(json.dumps({
                        'type': 'session_created',
                        'session_id': session_id,
                        'sessionId': session_id
                    }))
                else:
                    await websocket.send(json.dumps({
                        'type': 'error',
                        'error': 'Failed to create session'
                    }))
            
            elif msg_type == 'audio' or msg_type == 'audio_binary' or not isinstance(message, str):
                # Receive audio chunk
                import base64
                
                if isinstance(message, bytes):
                    # mod_audio_stream binary
                    audio_data = message
                elif msg_type == 'audio':
                    audio_b64 = msg.get('audio') or msg.get('data', '')
                    audio_data = base64.b64decode(audio_b64)
                else:
                    audio_data = msg.get('data', b'')
                
                if session_id:
                    if session_id not in stt_service.sessions:
                        stt_service.create_session(session_id)
                    
                    stt_service.add_audio(session_id, audio_data)
                else:
                    logger.warn("[WS] Audio received but no session_id")
            
            elif msg_type == 'transcribe':
                # Transcribe buffered audio
                if not session_id:
                    await websocket.send(json.dumps({'error': 'No session_id'}))
                    continue
                
                logger.info(f"[WS] Transcribe requested for session {session_id}")
                # Wait until we have enough audio to decode meaningful words.
                # 16000 sample rate, 16-bit mono => ~16000 bytes ~= 0.5 second.
                if stt_service.get_session_buffer_size(session_id) < 16000:
                    await websocket.send(json.dumps({
                        'sessionId': session_id,
                        'session_id': session_id,
                        'text': '',
                        'partial': True,
                        'confidence': 0.0
                    }))
                    continue
                
                def send_result_callback(result):
                    async def _send():
                        try:
                            if result.text and result.text.strip():
                                logger.info(f"[WS] Transcript ready for {session_id}: {result.text[:120]}")
                            resp = {
                                'sessionId': session_id,
                                'session_id': session_id,
                                'text': result.text,
                                'partial': result.partial,
                                'confidence': result.confidence
                            }
                            await websocket.send(json.dumps(resp))
                        except Exception as e:
                            logger.error(f"Send result error: {e}")
                    
                    loop.call_soon_threadsafe(lambda: loop.create_task(_send()))
                
                stt_service.transcribe(session_id, send_result_callback)
            
            elif msg_type == 'stats':
                # Return service stats
                stats = stt_service.get_stats()
                await websocket.send(json.dumps({
                    'type': 'stats',
                    'data': stats
                }))
            
            elif msg_type == 'close':
                # Close session
                stt_service.close_session(session_id)
                await websocket.send(json.dumps({
                    'type': 'session_closed',
                    'session_id': session_id
                }))
    
    except websockets.exceptions.ConnectionClosed:
        logger.info(f"[WS] Connection closed: {websocket.remote_address}")
        if session_id:
            stt_service.close_session(session_id)
    except Exception as e:
        logger.error(f"[WS] Error: {e}")
        if session_id:
            stt_service.close_session(session_id)


# ============================================================================
# MAIN - Server startup
# ============================================================================

async def main():
    global stt_service
    
    config = STTConfig(
        model_name=os.getenv('STT_MODEL', 'base.en'),
        device=os.getenv('STT_DEVICE', 'cpu'),
        compute_type=os.getenv('STT_COMPUTE', 'int8'),
        max_workers=int(os.getenv('STT_WORKERS', '4'))
    )
    
    stt_service = StreamingSTTService(config)
    
    # Start WebSocket server
    ws_host = os.getenv('STT_HOST', '127.0.0.1')
    ws_port = int(os.getenv('STT_PORT', '8083'))
    
    logger.info(f"[MAIN] Starting WebSocket server on {ws_host}:{ws_port}")
    
    async with websockets.serve(handle_websocket, ws_host, ws_port):
        await asyncio.Future()  # Run forever


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        logger.info("Shutting down...")
    except Exception as e:
        logger.error(f"Fatal error: {e}")
        sys.exit(1)
