#!/usr/bin/env python3
"""
Silero VAD WebSocket server using ONNX Runtime (Lighter, Faster, No Torch Errors)

Accepts JSON messages with base64-encoded PCM16LE 16k audio chunks:
  {"id": <int>, "audio": "<base64>"}

Responds with JSON: {"id": <int>, "speech": true|false}
"""
import asyncio
import base64
import json
import logging
import os
import urllib.request
import numpy as np
import onnxruntime as ort
import websockets

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger('silero-vad-onnx')

MODEL_URL = "https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx"
MODEL_PATH = "silero_vad.onnx"

def download_model():
    if not os.path.exists(MODEL_PATH):
        logger.info(f"Downloading Silero VAD ONNX model from {MODEL_URL}...")
        try:
            opener = urllib.request.build_opener()
            opener.addheaders = [('User-agent', 'Mozilla/5.0')]
            urllib.request.install_opener(opener)
            urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
            logger.info("Model downloaded successfully.")
        except Exception as e:
            logger.error(f"Failed to download model: {e}")
            raise

class VADService:
    def __init__(self, model_path, sample_rate=16000):
        self.sample_rate = sample_rate
        # Initialize ONNX session
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        self.session = ort.InferenceSession(model_path, sess_options=opts)
        
        # Initial state for the model (Silero v5 uses a single [2, 1, 128] state)
        self._state = np.zeros((2, 1, 128)).astype('float32')

    def reset_states(self):
        self._state = np.zeros((2, 1, 128)).astype('float32')

    def analyze_buffer(self, pcm_float32):
        if pcm_float32.size == 0:
            return False
            
        try:
            # Silero VAD expects [1, num_samples]
            input_tensor = pcm_float32[np.newaxis, :]
            
            # Prepare inputs for the ONNX model (v5 expects 'input', 'state', 'sr')
            ort_inputs = {
                'input': input_tensor,
                'state': self._state,
                'sr': np.array(self.sample_rate).astype('int64')
            }
            
            # Run inference
            out, state = self.session.run(None, ort_inputs)
            
            # Update state
            self._state = state
            
            # Out is a probability of speech
            prob = out[0][0]
            return prob > 0.5
            
        except Exception as e:
            logger.error(f"Inference error: {e}")
            return False

async def handler(websocket, service: VADService):
    logger.info('Client connected for VAD (ONNX)')
    try:
        async for message in websocket:
            try:
                data = json.loads(message)
            except:
                continue

            msg_id = data.get('id')
            audio_b64 = data.get('audio')
            
            if not audio_b64:
                await websocket.send(json.dumps({'id': msg_id, 'speech': False}))
                continue

            try:
                raw = base64.b64decode(audio_b64)
                samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            except:
                await websocket.send(json.dumps({'id': msg_id, 'speech': False}))
                continue

            # Run VAD
            is_speech = service.analyze_buffer(samples)

            await websocket.send(json.dumps({
                'id': msg_id,
                'speech': bool(is_speech)
            }))

    except websockets.ConnectionClosed:
        logger.info('Client disconnected')
    except Exception as e:
        logger.error(f"Handler error: {e}")

async def _async_main(host, port):
    download_model()
    service = VADService(MODEL_PATH)

    async def _handler(ws):
        await handler(ws, service)

    logger.info(f"Starting ONNX VAD Server on {host}:{port}")
    async with websockets.serve(_handler, host, port):
        await asyncio.Future()

def main():
    port = int(os.environ.get('SILERO_VAD_PORT', 8091))
    host = os.environ.get('SILERO_VAD_HOST', '127.0.0.1')
    asyncio.run(_async_main(host, port))

if __name__ == '__main__':
    main()
