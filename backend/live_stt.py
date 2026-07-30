# Smart Meeting Assistant — Live STT (Groq Whisper FINAL)

import asyncio
import websockets
import websockets.exceptions
import json
import requests
import tempfile
import os
import urllib.parse
import uuid
from contextlib import suppress

from websockets.datastructures import Headers
from websockets.http11 import Request, Response

# ─── CONFIG ───────────────────────────────────────────
from dotenv import load_dotenv

load_dotenv()

GROQ_API_KEY = os.getenv("GROQ_API_KEY")
if not GROQ_API_KEY:
    raise ValueError("GROQ_API_KEY environment variable is missing")

GROQ_URL = f"{os.getenv('GROQ_BASE_URL', 'https://api.groq.com/openai/v1')}/audio/transcriptions"

# BACKEND_URL removed — background.js is the sole /process caller (A1)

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
transcribe_semaphore = asyncio.Semaphore(2)

# Removed: send_to_backend logic. background.js handles the LLM API calls correctly.

# ───────────────── SEND TO GROQ ─────────────────
def transcribe_with_groq(audio_bytes):
    """Write WebM to disk with handle closed before read/upload; always delete temp file."""
    tmp_path = ""
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".webm") as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        with open(tmp_path, "rb") as f:
            response = requests.post(
                GROQ_URL,
                headers={"Authorization": f"Bearer {GROQ_API_KEY}"},
                files={"file": ("audio.webm", f, "audio/webm")},
                data={"model": "whisper-large-v3-turbo"},
                timeout=120,
            )

        if response.status_code != 200:
            print("❌ Groq error:", response.text)
            return None

        data = response.json()
        return data.get("text", "")
    except Exception as e:
        print("❌ Groq transcription error:", e)
        return None
    finally:
        if tmp_path:
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _ws_is_open(websocket) -> bool:
    st = getattr(websocket, "state", None)
    return bool(st and getattr(st, "name", "") == "OPEN")


def reject_non_websocket_handshake(_connection, request: Request) -> Response | None:
    """Avoid noisy failed handshakes when something probes the port with plain HTTP."""
    upgrade = (request.headers.get("Upgrade") or "").lower()
    if upgrade != "websocket":
        return Response(
            400,
            "Bad Request",
            Headers([("Content-Type", "text/plain; charset=utf-8"), ("Connection", "close")]),
            b"WebSocket upgrade required.\n",
        )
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

    session_id = str(uuid.uuid4())  # kept for future use (e.g. /process session tracking)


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
            if not _ws_is_open(websocket):
                return False
            try:
                await websocket.send(json.dumps(payload))
                return True
            except websockets.exceptions.ConnectionClosed:
                return False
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
                async with transcribe_semaphore:
                    raw_text = await asyncio.to_thread(transcribe_with_groq, blob_bytes)
                if raw_text and raw_text.strip():
                    text = f"{speaker}{raw_text.strip()}"
                    print(f"📝 chunk #{chunk_id}: {text}")
                    if _ws_is_open(websocket):
                        try:
                            await websocket.send(json.dumps({
                                "type": "transcript",
                                "text": text,
                                "chunkId": chunk_id
                            }))
                        except websockets.exceptions.ConnectionClosed:
                            pass
                        except Exception as e:
                            print(f"⚠️ WS send failed for chunk #{chunk_id}: {e}")
                    else:
                        print(f"ℹ️ chunk #{chunk_id} transcript not delivered (client disconnected)")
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
            # Cancellation during shutdown is expected; don't let it bubble and crash the handler.
            with suppress(asyncio.CancelledError, Exception):
                await worker_task


        if getattr(websocket, "state", None) and getattr(websocket.state, "name", "") == "OPEN":
            await send_json_with_retry({"type": "done"}, retries=2)
        # Safe cleanup in racey disconnect paths.
        clients.discard(websocket)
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
        ping_timeout=120,     # Survive 2-minute latency spikes
        process_request=reject_non_websocket_handshake,
    ):
        await asyncio.Future()

# ───────────────── ENTRY ─────────────────
if __name__ == "__main__":
    asyncio.run(main())