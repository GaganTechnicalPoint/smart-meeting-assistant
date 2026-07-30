from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from openai import OpenAI, AsyncOpenAI
import json, re, os, smtplib, asyncio, logging, uuid
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from datetime import datetime
from typing import Optional, List
from dotenv import load_dotenv


# ─── CONFIG ────────────────────────────────────────────────────────────────
load_dotenv()

GROQ_GPT_API_KEY = os.getenv("GROQ_GPT_API_KEY")
if not GROQ_GPT_API_KEY:
    raise ValueError("GROQ_GPT_API_KEY environment variable is missing")

GROQ_BASE_URL = os.getenv(
    "GROQ_BASE_URL",
    "https://api.groq.com/openai/v1"
)

MODEL = os.getenv("MODEL", "openai/gpt-oss-120b")
client = OpenAI(base_url=GROQ_BASE_URL, api_key=GROQ_GPT_API_KEY)
async_client = AsyncOpenAI(base_url=GROQ_BASE_URL, api_key=GROQ_GPT_API_KEY)

SMTP_HOST = os.getenv("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER = os.getenv("SMTP_USER")
SMTP_PASSWORD = os.getenv("SMTP_PASSWORD")
SMTP_FROM = os.getenv("SMTP_FROM", SMTP_USER)

# Concurrency control
PROCESS_SEMAPHORE = asyncio.Semaphore(3)
SESSION_LOCK = asyncio.Lock()
# Per-session cumulative summary for /process (keyed by session_id from live_stt.py)
SESSION_MEMORY: dict[str, dict] = {}

# Logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("sma")

# ─── APP ───────────────────────────────────────────────────────────────────
app = FastAPI(title="Smart Meeting Assistant API", version="6.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── PROMPTS ───────────────────────────────────────────────────────────────
PROCESS_PROMPT = """You are an AI meeting analyst. Your task is NOT to summarize everything.

You must FILTER OUT noise and extract ONLY meaningful information.

STRICT RULES:
- IGNORE greetings, small talk, repeated phrases, filler words, multilingual noise, and meaningless fragments.
- IGNORE statements like "hello", "thank you", "okay", "hmm", or repeated acknowledgments.
- IGNORE incomplete or nonsensical sentences.
- DO NOT mention or describe irrelevant conversation.

ONLY extract:

1. SUMMARY (max 4-5 bullet points)
   - Only core discussion points
   - No fluff, no narrative storytelling

2. ACTION ITEMS
   - Who needs to do what
   - If unclear, still extract task

3. DECISIONS
   - Explicit or implied decisions

4. KEY TOPICS
   - Main subjects discussed

5. NEXT STEPS
   - What happens next

OUTPUT FORMAT (STRICT JSON):
{
  "summary": [],
  "action_items": [],
  "decisions": [],
  "key_topics": [],
  "next_steps": []
}

IMPORTANT:
- If something is not useful → DO NOT include it
- Prefer missing data over wrong or noisy data
- Be concise, structured, and signal-focused
"""

MERGE_SYSTEM = """You maintain a RUNNING meeting extraction that must stay CONSISTENT as new transcript arrives.

INPUT:
1) PREVIOUS_STATE — JSON object with fields: summary (string), tasks (array of {task, assigned_to}), decisions, next_steps, key_topics (arrays of strings), sentiment (string).
2) NEW_TRANSCRIPT — additional transcribed lines from the same meeting.

RULES:
- Merge NEW_TRANSCRIPT into PREVIOUS_STATE: add genuinely new action items, decisions, topics, next steps; refine the summary so it stays coherent (max 5 short bullet lines in summary, as a single string with newline-separated bullets if needed).
- Remove duplicates and near-duplicates. If NEW contradicts OLD on the same fact, prefer the newer correction.
- Preserve important prior items unless clearly superseded.
- Output STRICT JSON only with this exact shape:
{
  "summary": "",
  "tasks": [{"task": "", "assigned_to": ""}],
  "decisions": [],
  "key_topics": [],
  "next_steps": [],
  "sentiment": "neutral"
}
Use empty arrays / empty summary only if nothing useful remains.
"""

CHAT_SYSTEM = """You are a concise meeting assistant. The user message is followed below by structured MEETING CONTEXT (summary, tasks, decisions, live captions).

Rules:
- When MEETING SUMMARY or LIVE CAPTIONS / TRANSCRIPT sections are present, use them to answer questions like "what is happening" or "recap the meeting". Prefer the summary for the big picture; use captions for specifics.
- If a section says "(none yet)" or is empty, say briefly what is missing instead of claiming you have no access if another section has content.
- Be direct and practical; short paragraphs or bullets unless the user asks for detail.
- Do not invent attendees, decisions, or tasks not supported by the context.
- If nothing in the context supports the question, say it wasn't captured."""

FOLLOWUP_EMAIL_PROMPT = """
Generate a concise and professional email Subject Line and a personalized Message Body for a meeting participant using the EXACT format below:

Subject: <Provide a clear and concise 3–5 word subject line>
Message:
Your meeting ({duration}) held from {start} to {end} on {date} has concluded.

Summary:
{Provide a clear and concise summary of the meeting in 3–5 lines. Ensure it captures the key decisions, discussions, and outcomes.}

Assigned Tasks:
{List ONLY the tasks assigned specifically to this participant. Do NOT include tasks assigned to others. Use bullet points if multiple tasks exist.}

Deadline:
{Provide the deadline for the assigned tasks. If no deadline is specified, infer a reasonable one based on context, or write 'TBD'.}

This is an auto-generated email. If you notice any discrepancies or errors, please contact the meeting host.

CRITICAL INSTRUCTIONS:
- You will be provided with meeting details including summary, tasks, date, duration, and participant-specific assignments.
- Personalize the content strictly for the given participant.
- Do NOT include tasks that are not assigned to this participant.
- Keep the tone formal, clear, and professional.
- Ensure the summary is concise (3–5 lines maximum).
- Maintain the exact structure and labels as shown above.
- Output plain text only. Do NOT use markdown, JSON, or additional formatting.
"""

# ─── MODELS ────────────────────────────────────────────────────────────────
class ProcessRequest(BaseModel):
    transcript: str
    session_id: Optional[str] = None

class ChatRequest(BaseModel):
    message: str
    context: str = ""  # Optional meeting transcript context from the extension

class FollowupRequest(BaseModel):
    title: str = "Meeting Summary"
    summary: str = ""
    action_items: List[dict] = []
    decisions: List[str] = []
    next_steps: List[str] = []
    participants: List[dict] = []
    # Dynamic SMTP Credentials
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_host: str = "smtp.gmail.com"
    smtp_port: int = 587
    # Meeting Time Info
    meeting_start: str = ""
    meeting_end: str = ""
    meeting_date: str = ""
    meeting_duration: int = 0

# ─── HELPERS ───────────────────────────────────────────────────────────────
def normalize(text):
    return re.sub(r'\W+', '', (text or "").lower())

def chunk_text(text, size=400):
    words = text.split()
    return [" ".join(words[i:i+size]) for i in range(0, len(words), size)]

def safe_parse(text):
    if text is None or not isinstance(text, str):
        return {"tasks": [], "decisions": [], "next_steps": [], "key_topics": []}
    try:
        text = text[text.find("{"):text.rfind("}")+1]
        return json.loads(text)
    except Exception:
        return {"tasks": [], "decisions": [], "next_steps": [], "key_topics": []}

async def process_chunk(chunk):
    for attempt in range(3):
        try:
            res = await async_client.chat.completions.create(
                model=MODEL,
                messages=[
                    {"role": "system", "content": PROCESS_PROMPT},
                    {"role": "user", "content": chunk}
                ],
                temperature=0.3,
                max_tokens=2000
            )
            return safe_parse(res.choices[0].message.content)
        except Exception as e:
            logger.warning(f"Retry {attempt+1}: {e}")
            await asyncio.sleep(1)
    return {}

def _summary_to_plain_text(summary) -> str:
    """PROCESS_PROMPT asks for summary as JSON array; merge() must join strings only."""
    if summary is None:
        return ""
    if isinstance(summary, list):
        parts = [str(p).strip() for p in summary if str(p).strip()]
        return " ".join(parts)
    return str(summary).strip()


def _dedupe_stringish(items):
    """Dedupe without set(unhashable): LLM may return nested structures."""
    out = []
    seen = set()
    for x in items or []:
        if x is None:
            continue
        if isinstance(x, (dict, list)):
            key = json.dumps(x, ensure_ascii=False, sort_keys=True)
        else:
            key = str(x).strip()
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(x if not isinstance(x, (dict, list)) else key)
    return out


def merge(results):
    final = {
        "summary": "",
        "tasks": [],
        "decisions": [],
        "next_steps": [],
        "key_topics": [],
        "sentiment": "neutral"
    }

    seen = set()
    summaries = []

    for r in results:
        summaries.append(_summary_to_plain_text(r.get("summary")))

        task_list = r.get("tasks") or r.get("action_items") or []
        for t in task_list:
            if isinstance(t, str):
                t = {"task": t, "assigned_to": ""}
            if not isinstance(t, dict):
                continue
            key = (normalize(t.get("task")), normalize(t.get("assigned_to")))
            if key not in seen:
                seen.add(key)
                final["tasks"].append({
                    "task": t.get("task") or t.get("description") or "",
                    "assigned_to": t.get("assigned_to") or t.get("who") or "",
                })

        for key in ("decisions", "next_steps", "key_topics"):
            raw = r.get(key) or []
            if isinstance(raw, list):
                final[key].extend(raw)
            elif raw:
                final[key].append(raw)

    final["summary"] = " ".join(summaries)[:1000]
    final["decisions"] = _dedupe_stringish(final["decisions"])
    final["next_steps"] = _dedupe_stringish(final["next_steps"])
    final["key_topics"] = _dedupe_stringish(final["key_topics"])

    return final


def normalize_stored_state(d: Optional[dict]) -> dict:
    """Canonical shape for SESSION_MEMORY and API responses."""
    d = d or {}
    summary = d.get("summary", "")
    if isinstance(summary, list):
        summary = "\n".join(f"• {str(s).strip()}" for s in summary if str(s).strip())
    summary = str(summary).strip()[:8000]

    tasks_out = []
    for t in d.get("tasks") or d.get("action_items") or []:
        if isinstance(t, str):
            tasks_out.append({"task": t, "assigned_to": ""})
        elif isinstance(t, dict):
            tasks_out.append({
                "task": str(t.get("task") or t.get("description") or "").strip(),
                "assigned_to": str(t.get("assigned_to") or t.get("who") or "").strip(),
            })

    return {
        "summary": summary,
        "tasks": tasks_out,
        "decisions": list(dict.fromkeys(str(x) for x in (d.get("decisions") or []) if x)),
        "next_steps": list(dict.fromkeys(str(x) for x in (d.get("next_steps") or []) if x)),
        "key_topics": list(dict.fromkeys(str(x) for x in (d.get("key_topics") or []) if x)),
        "sentiment": str(d.get("sentiment") or "neutral"),
    }


async def merge_incremental_llm(previous: dict, new_transcript: str) -> Optional[dict]:
    """Single LLM pass: previous cumulative state + new transcript → updated JSON."""
    payload = json.dumps(previous, ensure_ascii=False, indent=2)
    user = f"PREVIOUS_STATE:\n{payload}\n\nNEW_TRANSCRIPT:\n{new_transcript.strip()}"

    for attempt in range(3):
        try:
            res = await async_client.chat.completions.create(
                model=MODEL,
                messages=[
                    {"role": "system", "content": MERGE_SYSTEM},
                    {"role": "user", "content": user},
                ],
                temperature=0.2,
                max_tokens=2500,
            )
            raw = safe_parse(res.choices[0].message.content)
            if raw:
                return raw
        except Exception as e:
            logger.warning(f"merge_incremental retry {attempt + 1}: {e}")
            await asyncio.sleep(1)
    return None

# ─── ROUTES ────────────────────────────────────────────────────────────────
@app.get("/")
async def root():
    return {"status": "ok", "model": MODEL}
@app.get("/health")
async def health():
    return {
        "status": "online",
        "model": MODEL,
        "timestamp": datetime.now().isoformat()
    }

@app.post("/process")
async def process(req: ProcessRequest):
    request_id = str(uuid.uuid4())
    sid = (req.session_id or "default").strip() or "default"
    logger.info(f"[{request_id}] Processing started session={sid[:16]!r}")

    if len(req.transcript) < 20:
        async with SESSION_LOCK:
            prev = SESSION_MEMORY.get(sid)
        if prev:
            return prev
        return {"summary": "", "tasks": []}

    async with SESSION_LOCK:
        previous = SESSION_MEMORY.get(sid)

    async with PROCESS_SEMAPHORE:
        if previous:
            merged_raw = await merge_incremental_llm(previous, req.transcript)
            if merged_raw:
                normalized = normalize_stored_state(merged_raw)
            else:
                logger.warning(f"[{request_id}] incremental merge failed; keeping previous session state")
                normalized = previous
        else:
            chunks = chunk_text(req.transcript)
            tasks = [process_chunk(c) for c in chunks]
            results = await asyncio.gather(*tasks)
            output = merge(results)
            normalized = normalize_stored_state(output)

    async with SESSION_LOCK:
        SESSION_MEMORY[sid] = normalized

    logger.info(f"[{request_id}] Done")
    return normalized


@app.post("/process/reset")
async def process_reset(session_id: Optional[str] = Query(default=None)):
    """Clear in-memory cumulative state for a session (optional: new meeting)."""
    sid = (session_id or "default").strip() or "default"
    async with SESSION_LOCK:
        SESSION_MEMORY.pop(sid, None)
    return {"ok": True, "session_id": sid}

# @app.post("/chat")
# async def chat(req: ChatRequest):
#     async def stream():
#         stream = await async_client.chat.completions.create(
#             model=MODEL,
#             messages=[
#                 {"role": "system", "content": CHAT_SYSTEM},
#                 {"role": "user", "content": f"Respond naturally to this message:\n{req.message}"}
#             ],
#             temperature=0.7,
#             stream=True
#         )
#         async for chunk in stream:
#             if chunk.choices[0].delta.content:
#                 yield f"data: {chunk.choices[0].delta.content}\n\n"

#     return StreamingResponse(stream(), media_type="text/event-stream")
@app.post("/chat")
async def chat(req: ChatRequest):
    try:
        # Build system prompt — inject live meeting transcript as context
        # so the AI can answer questions like "what did we decide?" or "who owns task X?"
        system_prompt = CHAT_SYSTEM
        if req.context and req.context.strip():
            system_prompt += (
                "\n\n--- MEETING CONTEXT (structured; read all sections) ---\n"
                + req.context.strip()[:12000]
                + "\n--- END MEETING CONTEXT ---"
            )

        res = await async_client.chat.completions.create(
            model=MODEL,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": req.message}
            ],
            temperature=0.7,
            max_tokens=300
        )

        reply = res.choices[0].message.content.strip()
        return {"aiResponse": reply}

    except Exception as e:
        logger.error(f"Chat error: {e}")
        return {"aiResponse": "Something went wrong. Is the backend running?"}

@app.post("/send_followup")
async def send_followup(req: FollowupRequest):
    # Filter valid emails
    valid_participants = [p for p in req.participants if p.get("email") and "@" in p.get("email")]

    if not valid_participants and not req.smtp_user:
        return {"preview": "Require valid emails and SMTP credentials."}
    elif not valid_participants:
        raise HTTPException(400, "No valid participant emails provided.")

    smtp_user = req.smtp_user or SMTP_USER
    smtp_password = req.smtp_password or SMTP_PASSWORD
    smtp_host = req.smtp_host or SMTP_HOST
    smtp_port = req.smtp_port or SMTP_PORT

    if not smtp_user or not smtp_password:
        return {"preview": "SMTP details missing. Please configure them in Extension Options."}

    sent_list = []
    failed_list = []

    # Authenticate SMTP once
    try:
        server = smtplib.SMTP(smtp_host, smtp_port)
        server.starttls()
        server.login(smtp_user, smtp_password)
    except Exception as e:
        logger.error(f"SMTP Login Failed: {e}")
        raise HTTPException(status_code=401, detail=f"SMTP Authentication failed: {e}")

    try:
        for p in valid_participants:
            email = p["email"]
            name = p.get("name", "Participant")
            
            # Context for the LLM to personalize the email
            llm_context = {
                "meeting_date": req.meeting_date,
                "meeting_start": req.meeting_start,
                "meeting_end": req.meeting_end,
                "meeting_duration_minutes": req.meeting_duration,
                "overall_summary": req.summary,
                "all_action_items": req.action_items,
                "target_participant_name": name,
                "target_participant_email": email
            }

            completion = client.chat.completions.create(
                model=MODEL,
                messages=[
                    {"role": "system", "content": FOLLOWUP_EMAIL_PROMPT},
                    {"role": "user", "content": json.dumps(llm_context)}
                ],
                temperature=0.3
            )

            raw_txt = completion.choices[0].message.content.strip()
            
            # Basic parsing of Subject vs Message
            subject = f"Meeting Summary - {req.title}"
            body = raw_txt
            
            if "Subject:" in raw_txt and "Message:" in raw_txt:
                parts = raw_txt.split("Message:", 1)
                subject = parts[0].replace("Subject:", "").strip()
                body = parts[1].strip()

            msg = MIMEMultipart()
            msg["From"] = smtp_user
            msg["To"] = email
            msg["Subject"] = subject
            msg.attach(MIMEText(body, "plain"))

            try:
                server.sendmail(smtp_user, email, msg.as_string())
                sent_list.append(email)
            except Exception as e:
                logger.error(f"Failed sending to {email}: {e}")
                failed_list.append(email)

    finally:
        server.quit()

    return {"success": True, "sent": sent_list, "failed": failed_list}

@app.post("/test_email")
async def test_email(req: dict):
    try:
        server = smtplib.SMTP(req.get("smtpHost", "smtp.gmail.com"), int(req.get("smtpPort", 587)))
        server.starttls()
        server.login(req.get("smtpUser"), req.get("smtpPassword"))
        
        msg = MIMEMultipart()
        msg["From"] = req.get("smtpUser")
        msg["To"] = req.get("smtpUser")  # Send to self
        msg["Subject"] = "Test Email - Smart Meeting Assistant"
        msg.attach(MIMEText("Your SMTP connection is working correctly!", "plain"))
        
        server.sendmail(req.get("smtpUser"), req.get("smtpUser"), msg.as_string())
        server.quit()
        return {"success": True}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

# ─── DASHBOARD API ─────────────────────────────────────────────────────────────
@app.get("/api/dashboard/stats")
async def dashboard_stats():
    """Get aggregate statistics for dashboard."""
    return {
        "totalMeetings": 0,
        "totalHours": 0,
        "totalTasks": 0,
        "avgDuration": 0,
        "platformDistribution": {"Google Meet": 0, "Zoom": 0, "Microsoft Teams": 0},
        "tasksByAssignee": {},
        "topParticipants": [],
        "activityByDay": [0, 0, 0, 0, 0, 0, 0],
        "topTopics": []
    }

@app.get("/api/dashboard/meetings")
async def dashboard_meetings(
    page: int = Query(default=1),
    limit: int = Query(default=20),
    platform: str = Query(default=None),
    search: str = Query(default=None)
):
    """Get paginated meeting list for dashboard."""
    return {
        "meetings": [],
        "total": 0,
        "page": page,
        "limit": limit
    }

@app.get("/api/dashboard/participants")
async def dashboard_participants():
    """Get participant analytics for dashboard."""
    return {"participants": []}

@app.get("/api/dashboard/tasks")
async def dashboard_tasks():
    """Get task analytics for dashboard."""
    return {
        "total": 0,
        "assigned": 0,
        "unassigned": 0,
        "tasks": []
    }

@app.get("/api/dashboard/export")
async def dashboard_export(format: str = Query(default="csv")):
    """Export meeting data in various formats."""
    return {"message": "Export functionality handled client-side"}

# ─── MAIN ──────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)