import subprocess
import time
import sys
import os

def run_servers():
    print("🚀 Starting AI Python Servers (VAD & STT)...")
    
    # Paths to the scripts
    vad_script = "silero_vad_server.py"
    stt_script = "streaming_stt_engine.py"
    
    # Start VAD Server
    print(f"📦 Starting VAD Server on port 8091...")
    vad_proc = subprocess.Popen([sys.executable, vad_script])
    
    # Wait a bit
    time.sleep(2)
    
    # Start STT Server
    print(f"📦 Starting STT Engine on port 8083...")
    stt_proc = subprocess.Popen([sys.executable, stt_script])
    
    print("\n✅ Both servers are running!")
    print("Press Ctrl+C to stop both servers.\n")
    
    try:
        while True:
            # Check if processes are still alive
            if vad_proc.poll() is not None:
                print("❌ VAD Server crashed! Restarting...")
                vad_proc = subprocess.Popen([sys.executable, vad_script])
            
            if stt_proc.poll() is not None:
                print("❌ STT Server crashed! Restarting...")
                stt_proc = subprocess.Popen([sys.executable, stt_script])
                
            time.sleep(5)
    except KeyboardInterrupt:
        print("\n🛑 Stopping servers...")
        vad_proc.terminate()
        stt_proc.terminate()
        print("👋 Bye!")

if __name__ == "__main__":
    # Ensure we are in the right directory
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    run_servers()