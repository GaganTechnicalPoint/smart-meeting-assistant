# import asyncio
# import websockets
# import json
# import requests
# import wave
# from datetime import datetime
# import os

# # ─── CONFIG ────────────────────────────────────────────────────────────────
# API_KEY = os.getenv("ASSEMBLYAI_KEY", "ff0c6f2453814c1eb7b132a9c14f559d")

# ASSEMBLYAI_WS = "wss://streaming.assemblyai.com/v3/ws?sample_rate=16000&speech_model=u3-rt-pro"

# BACKEND_URL = "http://localhost:8000/process"

# HOST = "0.0.0.0"
# PORT = 8001

# # ─── GLOBAL STATE ──────────────────────────────────────────────────────────
# clients = set()

# # ─── BACKEND SENDER ────────────────────────────────────────────────────────
# async def send_to_backend(transcript):
#     try:
#         response = requests.post(
#             BACKEND_URL,
#             json={"transcript": transcript},
#             timeout=10
#         )
#         print(f"🧠 Backend processed: {response.status_code}")
#     except Exception as e:
#         print(f"❌ Backend error: {e}")

# # ─── ASSEMBLYAI PIPELINE ───────────────────────────────────────────────────
# async def assemblyai_stream(client_ws):
#     headers = [("Authorization", API_KEY)]

#     async with websockets.connect(ASSEMBLYAI_WS, extra_headers=headers) as aai_ws:
#         print("🧠 Connected to AssemblyAI")

#         transcript_buffer = ""

#         async def receive_transcripts():
#             nonlocal transcript_buffer
#             try:
#                 async for message in aai_ws:
#                     data = json.loads(message)

#                     if data.get("type") == "Turn":
#                         text = data.get("transcript", "")
#                         is_final = data.get("turn_is_formatted", False)

#                         if is_final and text.strip():
#                             print(f"📝 {text}")

#                             transcript_buffer += " " + text

#                             # Send every ~50 words
#                             if len(transcript_buffer.split()) > 50:
#                                 await send_to_backend(transcript_buffer)
#                                 transcript_buffer = ""

#                             # Optional: send back to client UI
#                             await client_ws.send(json.dumps({
#                                 "type": "transcript",
#                                 "text": text
#                             }))

#             except Exception as e:
#                 print(f"❌ AssemblyAI receive error: {e}")

#         async def send_audio():
#             try:
#                 async for audio_chunk in client_ws:
#                     await aai_ws.send(audio_chunk)
#             except Exception as e:
#                 print(f"❌ Audio send error: {e}")

#         await asyncio.gather(receive_transcripts(), send_audio())

# # ─── CLIENT HANDLER ────────────────────────────────────────────────────────
# async def handle_client(websocket):
#     clients.add(websocket)
#     print(f"🔗 Client connected ({len(clients)} total)")

#     try:
#         await assemblyai_stream(websocket)
#     except Exception as e:
#         print(f"❌ Client error: {e}")
#     finally:
#         clients.remove(websocket)
#         print(f"🔌 Client disconnected ({len(clients)} left)")

# # ─── SERVER ────────────────────────────────────────────────────────────────
# async def main():
#     print("🚀 Live STT Server Running")
#     print(f"📡 WebSocket: ws://localhost:{PORT}")
#     print("🎤 Waiting for Chrome extension audio...")

#     async with websockets.serve(
#         handle_client,
#         HOST,
#         PORT,
#         max_size=10_000_000,
#         ping_interval=20,
#         ping_timeout=10
#     ):
#         await asyncio.Future()  # run forever

# # ─── ENTRY ─────────────────────────────────────────────────────────────────
# if __name__ == "__main__":
#     try:
#         asyncio.run(main())
#     except KeyboardInterrupt:
#         print("\n🛑 Server stopped")


# Smart Meeting Assistant — Live STT (Groq Whisper FINAL)

import asyncio
import websockets
import json
import requests
import tempfile
import os
import time
import urllib.parse

# ─── CONFIG ───────────────────────────────────────────
GROQ_API_KEY = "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"
GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"

BACKEND_URL = "http://localhost:8000/process"

HOST = "0.0.0.0"
PORT = 8001

# Chrome sends WebM/Opus from MediaRecorder — flush often so /process + UI see text quickly.
MIN_BUFFER_BYTES = 32 * 1024
MAX_BUFFER_BYTES = 220 * 1024
FLUSH_INTERVAL_SEC = 4.0
MIN_FLUSH_BYTES = 6 * 1024
QUEUE_MAX_ITEMS = 24
BACKPRESSURE_HIGH_WATER = 18
BACKPRESSURE_LOW_WATER = 8
DRAIN_TIMEOUT_SEC = 7.0

clients = set()

# Removed: send_to_backend logic. background.js handles the LLM API calls correctly.

# ───────────────── SEND TO GROQ ─────────────────
def transcribe_with_groq(audio_bytes):
    try:
        # MediaRecorder yields WebM (Opus), not WAV — wrong extension breaks transcription.
        with tempfile.NamedTemporaryFile(delete=False, suffix=".webm") as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        with open(tmp_path, "rb") as f:
            response = requests.post(
                GROQ_URL,
                headers={
                    "Authorization": f"Bearer {GROQ_API_KEY}"
                },
                files={
                    "file": ("audio.webm", f, "audio/webm")
                },
                data={
                    "model": "whisper-large-v3-turbo"
                }
            )

        os.remove(tmp_path)

        if response.status_code != 200:
            print("❌ Groq error:", response.text)
            return None

        data = response.json()
        return data.get("text", "")

    except Exception as e:
        print("❌ Groq transcription error:", e)
        return None

# ───────────────── AUDIO HANDLER ─────────────────
async def handle_client(websocket):
    clients.add(websocket)
    print(f"🔗 Client connected ({len(clients)} total)")

    # Extract speaker identity from the websocket query URL (?speaker=You or ?speaker=Other)
    speaker = ""
    try:
        path = getattr(websocket, "path", "")
        if getattr(websocket, "request", None):
            path = getattr(websocket.request, "path", path)
        query = urllib.parse.urlparse(path).query
        params = urllib.parse.parse_qs(query)
        if "speaker" in params and params["speaker"]:
            speaker = params["speaker"][0] + ": "
    except Exception as e:
        print(f"⚠️ Failed to parse speaker from URL: {e}")

    # IMPORTANT: Each browser MediaRecorder "dataavailable" blob is typically its own WebM container.
    # Concatenating WebM blobs often produces an invalid file => Groq "could not process file".
    # Process each message independently via an async worker queue.
    queue: asyncio.Queue[tuple[int, bytes]] = asyncio.Queue(maxsize=QUEUE_MAX_ITEMS)
    stop_requested = asyncio.Event()
    worker_should_exit = asyncio.Event()
    slow_mode = False
    chunk_counter = 0

    async def send_json_with_retry(payload: dict, retries: int = 2):
        for attempt in range(retries + 1):
            try:
                await websocket.send(json.dumps(payload))
                return True
            except Exception as e:
                if attempt >= retries:
                    print(f"⚠️ control send failed: {payload.get('type')} ({e})")
                    return False
                await asyncio.sleep(0.25)
        return False

    async def worker():
        nonlocal slow_mode
        while True:
            if worker_should_exit.is_set() and queue.empty():
                break
            try:
                chunk_id, blob_bytes = await asyncio.wait_for(queue.get(), timeout=0.5)
            except asyncio.TimeoutError:
                continue

            try:
                if not blob_bytes or len(blob_bytes) < MIN_FLUSH_BYTES:
                    continue
                print(f"🎤 Processing chunk #{chunk_id} for '{speaker.strip()}' ({len(blob_bytes)} bytes)")
                raw_text = await asyncio.to_thread(transcribe_with_groq, blob_bytes)
                if raw_text and raw_text.strip():
                    text = f"{speaker}{raw_text.strip()}"
                    print(f"📝 chunk #{chunk_id}: {text}")
                    try:
                        await websocket.send(json.dumps({
                            "type": "transcript",
                            "text": text,
                            "chunkId": chunk_id
                        }))
                    except Exception as e:
                        print(f"⚠️ WS send failed for chunk #{chunk_id}: {e}")
            finally:
                queue.task_done()

            if slow_mode and queue.qsize() <= BACKPRESSURE_LOW_WATER:
                slow_mode = False
                await send_json_with_retry({"type": "slow_down", "enabled": False}, retries=0)

    worker_task = asyncio.create_task(worker())

    try:
        async for message in websocket:
            if isinstance(message, str):
                try:
                    payload = json.loads(message)
                except Exception:
                    payload = {}
                if payload.get("type") == "stop":
                    print("🛑 Stop received from client, draining queue...")
                    stop_requested.set()
                    break
                continue

            if stop_requested.is_set():
                continue

            chunk_counter += 1
            if queue.full():
                if not slow_mode:
                    slow_mode = True
                    await send_json_with_retry({"type": "slow_down", "enabled": True}, retries=0)
                print(f"⚠️ Queue full; dropping chunk #{chunk_counter}")
                continue

            await queue.put((chunk_counter, message))
            if not slow_mode and queue.qsize() >= BACKPRESSURE_HIGH_WATER:
                slow_mode = True
                await send_json_with_retry({"type": "slow_down", "enabled": True}, retries=0)

    except websockets.exceptions.ConnectionClosed:
        # Normal when the browser stops capture or navigates.
        pass
    except Exception as e:
        print(f"❌ Client error: {e}")

    finally:
        worker_should_exit.set()
        try:
            await asyncio.wait_for(queue.join(), timeout=DRAIN_TIMEOUT_SEC)
        except asyncio.TimeoutError:
            print("⚠️ Drain timeout reached; forcing shutdown")
        try:
            await asyncio.wait_for(worker_task, timeout=1.5)
        except asyncio.TimeoutError:
            worker_task.cancel()
            try:
                await worker_task
            except Exception:
                pass

        if getattr(websocket, "state", None) and getattr(websocket.state, "name", "") == "OPEN":
            await send_json_with_retry({"type": "done"}, retries=2)
        clients.remove(websocket)
        print(f"🔌 Client disconnected ({len(clients)} left)")

# ───────────────── SERVER ─────────────────
async def main():
    print("🚀 Live STT (Groq Whisper) Running")
    print(f"📡 WebSocket: ws://localhost:{PORT}")

    async with websockets.serve(
        handle_client,
        HOST,
        PORT,
        max_size=50_000_000,   # Accommodate larger buffered audio if lagging
        ping_interval=60,      # Give generous 60s ping loops
        ping_timeout=120       # Survive 2-minute latency spikes
    ):
        await asyncio.Future()

# ───────────────── ENTRY ─────────────────
if __name__ == "__main__":
    asyncio.run(main())