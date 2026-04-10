from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from openai import OpenAI, AsyncOpenAI
import json, re, os, smtplib, asyncio, logging, uuid
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from datetime import datetime
from typing import Optional, List

# ─── CONFIG ────────────────────────────────────────────────────────────────
MODEL = os.getenv("MODEL", "openai/gpt-oss-120b")
client = OpenAI(base_url="https://api.groq.com/openai/v1", api_key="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")
async_client = AsyncOpenAI(base_url="https://api.groq.com/openai/v1", api_key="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")

SMTP_HOST = os.getenv("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER = os.getenv("SMTP_USER")
SMTP_PASSWORD = os.getenv("SMTP_PASSWORD")
SMTP_FROM = os.getenv("SMTP_FROM", SMTP_USER)

# Concurrency control
PROCESS_SEMAPHORE = asyncio.Semaphore(3)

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

FOLLOWUP_EMAIL_PROMPT = """Generate a short email Subject Line and a personalized Message Body for a meeting participant according to THIS EXACT FORMAT:

Subject: <generate a short 3-5 word subject>
Message:
your meeting {duration} from {start} to {end} on {date}
has concluded that the summary is {generate a summary of the meeting}
Your task : {list ONLY the specific tasks assigned to THIS specific participant}
Deadline : {extract or propose a reasonable deadline for these tasks, or 'TBD'}

this Mail is Auto-generated. if mistaken or error Kindly contact the host

CRITICAL INSTRUCTIONS:
- You will be provided with the meeting summary, all tasks, the meeting duration/date, and the SPECIFIC Participant details.
- Fill in the brackets {} based on the data.
- Ensure 'Your task' ONLY lists tasks assigned to the current participant. Do NOT list everyone else's tasks.
- Keep the summary short (3-5 lines).
- Output the raw text exactly matching the format above. Do not wrap in markdown or JSON."""

# ─── MODELS ────────────────────────────────────────────────────────────────
class ProcessRequest(BaseModel):
    transcript: str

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
    try:
        text = text[text.find("{"):text.rfind("}")+1]
        return json.loads(text)
    except:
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
        summaries.append(r.get("summary", ""))

        for t in r.get("tasks", []):
            key = (normalize(t.get("task")), normalize(t.get("assigned_to")))
            if key not in seen:
                seen.add(key)
                final["tasks"].append(t)

        final["decisions"].extend(r.get("decisions", []))
        final["next_steps"].extend(r.get("next_steps", []))
        final["key_topics"].extend(r.get("key_topics", []))

    final["summary"] = " ".join(summaries)[:1000]
    final["decisions"] = list(set(final["decisions"]))
    final["next_steps"] = list(set(final["next_steps"]))
    final["key_topics"] = list(set(final["key_topics"]))

    return final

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
    logger.info(f"[{request_id}] Processing started")

    if len(req.transcript) < 20:
        return {"summary": "", "tasks": []}

    async with PROCESS_SEMAPHORE:
        chunks = chunk_text(req.transcript)

        tasks = [process_chunk(c) for c in chunks]
        results = await asyncio.gather(*tasks)

        output = merge(results)

        logger.info(f"[{request_id}] Done")

        return output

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
                "\n\n--- LIVE MEETING TRANSCRIPT (use this to answer meeting questions) ---\n"
                + req.context.strip()[:3000]
                + "\n--- END TRANSCRIPT ---"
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

# ─── MAIN ──────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)