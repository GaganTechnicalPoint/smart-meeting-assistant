import pyaudio
import websocket
import json
import threading
import time
import wave
import requests
from urllib.parse import urlencode
from datetime import datetime

# ─── CONFIG ────────────────────────────────────────────────────────────────
API_KEY = "ff0c6f2453814c1eb7b132a9c14f559d"

BACKEND_URL = "http://localhost:8000/process"

CONNECTION_PARAMS = {
    "sample_rate": 16000,
    "speech_model": "u3-rt-pro"
}

API_ENDPOINT_BASE_URL = "wss://streaming.assemblyai.com/v3/ws"
API_ENDPOINT = f"{API_ENDPOINT_BASE_URL}?{urlencode(CONNECTION_PARAMS)}"

FRAMES_PER_BUFFER = 1024
SAMPLE_RATE = 16000
CHANNELS = 1
FORMAT = pyaudio.paInt16

# ─── GLOBALS ───────────────────────────────────────────────────────────────
audio = None
stream = None
ws_app = None
audio_thread = None
stop_event = threading.Event()

# Transcript buffer
full_transcript = ""
transcript_lock = threading.Lock()

# WAV file
wav_file = None

# ─── BACKEND SENDER ────────────────────────────────────────────────────────
def send_to_backend(text):
    try:
        response = requests.post(
            BACKEND_URL,
            json={"transcript": text},
            timeout=10
        )
        print(f"\n[Backend] Response: {response.status_code}")
    except Exception as e:
        print(f"\n[Backend ERROR]: {e}")

# ─── AUDIO STREAMING ───────────────────────────────────────────────────────
def stream_audio(ws):
    global stream, wav_file

    print("🎤 Streaming audio...")

    while not stop_event.is_set():
        try:
            if not stream or not stream.is_active():
                break

            data = stream.read(FRAMES_PER_BUFFER, exception_on_overflow=False)

            # Save directly to WAV (no memory buildup)
            if wav_file:
                wav_file.writeframes(data)

            ws.send(data, websocket.ABNF.OPCODE_BINARY)

        except Exception as e:
            print(f"[Audio Error]: {e}")
            break

    print("🛑 Audio streaming stopped.")

# ─── WEBSOCKET HANDLERS ────────────────────────────────────────────────────
def on_open(ws):
    print("✅ WebSocket connected")

    global audio_thread
    audio_thread = threading.Thread(target=stream_audio, args=(ws,))
    audio_thread.start()

def on_message(ws, message):
    global full_transcript

    try:
        data = json.loads(message)
        msg_type = data.get("type")

        if msg_type == "Turn":
            transcript = data.get("transcript", "")
            is_final = data.get("turn_is_formatted", False)

            if is_final and transcript.strip():
                print(f"\n📝 {transcript}")

                # Store transcript
                with transcript_lock:
                    full_transcript += " " + transcript

                # Send periodically
                if len(full_transcript.split()) > 50:
                    send_to_backend(full_transcript)
                    full_transcript = ""

            else:
                print(f"\r{transcript}", end="")

        elif msg_type == "Begin":
            print("🎬 Session started")

        elif msg_type == "Termination":
            print("🛑 Session ended")

    except Exception as e:
        print(f"[Message Error]: {e}")

def on_error(ws, error):
    print(f"\n❌ WebSocket Error: {error}")

def on_close(ws, code, msg):
    print(f"\n🔌 Disconnected: {code} {msg}")

# ─── WAV SETUP ─────────────────────────────────────────────────────────────
def init_wav():
    global wav_file

    filename = f"meeting_{datetime.now().strftime('%Y%m%d_%H%M%S')}.wav"
    wf = wave.open(filename, "wb")
    wf.setnchannels(CHANNELS)
    wf.setsampwidth(2)
    wf.setframerate(SAMPLE_RATE)

    print(f"💾 Recording to {filename}")
    return wf

# ─── MAIN RUNNER ───────────────────────────────────────────────────────────
def run():
    global audio, stream, ws_app, wav_file

    audio = pyaudio.PyAudio()

    try:
        stream = audio.open(
            input=True,
            frames_per_buffer=FRAMES_PER_BUFFER,
            channels=CHANNELS,
            format=FORMAT,
            rate=SAMPLE_RATE,
        )
    except Exception as e:
        print(f"Mic error: {e}")
        return

    wav_file = init_wav()

    while not stop_event.is_set():
        print("🔄 Connecting to AssemblyAI...")

        ws_app = websocket.WebSocketApp(
            API_ENDPOINT,
            header={"Authorization": API_KEY},
            on_open=on_open,
            on_message=on_message,
            on_error=on_error,
            on_close=on_close,
        )

        ws_app.run_forever(ping_interval=20, ping_timeout=10)

        if not stop_event.is_set():
            print("♻️ Reconnecting in 2 seconds...")
            time.sleep(2)

# ─── CLEAN EXIT ────────────────────────────────────────────────────────────
def shutdown():
    global stream, audio, wav_file

    print("\n🛑 Shutting down...")

    stop_event.set()

    if ws_app:
        ws_app.close()

    if stream:
        stream.stop_stream()
        stream.close()

    if audio:
        audio.terminate()

    if wav_file:
        wav_file.close()

# ─── ENTRY POINT ───────────────────────────────────────────────────────────
if __name__ == "__main__":
    try:
        run()
    except KeyboardInterrupt:
        shutdown()