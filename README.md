# Smart Meeting Assistant Pro

> **AI-powered meeting intelligence for Google Meet, Zoom, and Microsoft Teams**

Smart Meeting Assistant is a Chrome extension that automatically transcribes meetings, extracts actionable insights, and generates intelligent summaries—all powered by Groq's whisper model and LLM APIs. Never miss important details or lose track of action items again.

## ✨ Features

- **Live Transcription**: Real-time speech-to-text transcription using Groq Whisper (supports multiple speakers)
- **Intelligent Summaries**: AI-powered meeting summaries that filter noise and extract only meaningful information
- **Action Items Extraction**: Automatically identify tasks and assign them to participants
- **Decision Tracking**: Capture and organize all decisions made during meetings
- **Multi-Platform Support**: Works seamlessly with Google Meet, Zoom, and Microsoft Teams
- **Smart Chat**: Ask questions about the meeting while it's happening or after it ends
- **Participant Tracking**: Automatic detection and management of meeting participants
- **Follow-up Emails**: Generate and send personalized email summaries to participants
- **Meeting Dashboard**: View historical meetings, analytics, and task management
- **Session Management**: In-memory cumulative state tracking for accurate, context-aware summaries

## 🏗️ Architecture

### Stack

- **Frontend**: JavaScript (56.7%) + HTML (12.8%) + CSS (19%)
  - Chrome Extension Manifest V3
  - Real-time chat dashboard with Chart.js visualizations
  
- **Backend**: Python (11.5%)
  - FastAPI web framework
  - Groq API integration for LLM and speech-to-text
  - AsyncIO for concurrent processing
  - SMTP email delivery

- **APIs**:
  - [Groq API](https://groq.com) - LLM (gpt-oss-120b) and Whisper transcription
  - Chrome Extension APIs (tabCapture, content scripts, storage)

### Project Structure

```
smart-meeting-assistant/
├── backend/
│   ├── app.py                 FastAPI server, LLM processing, email sending
│   └── live_stt.py            WebSocket server for live speech-to-text
├── chrome-extension/
│   ├── manifest.json          Extension configuration (MV3)
│   ├── background.js          Service worker, message routing, state management
│   ├── content.js             Meeting platform interaction, audio capture
│   ├── popup.html/js/css      Extension popup UI
│   ├── dashboard.html/js/css  Meeting analytics and history dashboard
│   ├── options.html/js/css    Settings and configuration
│   ├── google_meet_participants.js     Google Meet participant extraction
│   ├── zoom-participants.js            Zoom participant extraction
│   ├── styles.css             Shared UI styles
│   ├── icons/                 Extension icons
│   └── shared/                Shared utilities and messaging
├── requirements.txt           Python dependencies
└── .gitignore
```

### How It Works

**Capture Flow:**
1. User starts capture in popup → `background.js` receives `START_CAPTURE` message
2. `content.js` is injected into the meeting tab
3. Platform-specific script (Google Meet/Zoom/Teams) extracts participant data
4. `tabCapture` API gets the audio stream and captures audio via MediaRecorder
5. WebM audio chunks are sent to WebSocket server (`live_stt.py` on port 8001)

**Processing Flow:**
1. Audio chunks arrive via WebSocket → transcribed with Groq Whisper
2. Transcript text sent via `background.js` to FastAPI `/process` endpoint
3. Backend uses LLM to extract: summary, action items, decisions, key topics, next steps
4. Session-aware state merging: new transcript merged with previous cumulative state
5. Results stored in Chrome local storage and displayed in real-time

**Follow-up Flow:**
1. Meeting ends → meeting data archived with participants and transcript
2. LLM generates personalized follow-up emails for each participant
3. Emails sent via configured SMTP (Gmail, Office 365, etc.)
4. Dashboard shows sent/failed status

## 🚀 Quick Start

### Prerequisites

- Node.js/npm (for Chrome extension development)
- Python 3.9+
- Groq API Key (get one at [console.groq.com](https://console.groq.com))
- Chrome/Chromium browser

### Setup

#### 1. Backend Setup

```bash
# Clone the repository
git clone https://github.com/GaganTechnicalPoint/smart-meeting-assistant.git
cd smart-meeting-assistant

# Create Python virtual environment
python -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate

# Install dependencies
pip install -r requirements.txt

# Create .env file
cat > .env << EOF
GROQ_API_KEY=your_groq_api_key_here
GROQ_BASE_URL=https://api.groq.com/openai/v1
MODEL=openai/gpt-oss-120b

# Optional: Email configuration (for follow-up emails)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your-email@gmail.com
SMTP_PASSWORD=your-app-password
SMTP_FROM=your-email@gmail.com
EOF
```

#### 2. Run Backend Servers

Open two terminal windows:

**Terminal 1 - FastAPI Server (port 8000):**
```bash
cd backend
python app.py
# Output: INFO:     Uvicorn running on http://0.0.0.0:8000
```

**Terminal 2 - Live STT WebSocket Server (port 8001):**
```bash
cd backend
python live_stt.py
# Output: 🚀 Live STT (Groq Whisper) Running
#         📡 WebSocket: ws://localhost:8001
```

#### 3. Load Chrome Extension

1. Open `chrome://extensions/` in your browser
2. Enable **Developer mode** (top right)
3. Click **Load unpacked**
4. Select the `chrome-extension` folder from this repository
5. Extension icon should appear in your toolbar

#### 4. Configure Extension

1. Click the extension icon → **Options**
2. Set LLM API Base URL: `http://localhost:8000`
3. (Optional) Add SMTP credentials for follow-up emails
4. Save settings

### Usage

1. **Open a Meeting**: Start or join a meeting on Google Meet, Zoom, or Microsoft Teams
2. **Start Capture**: Click extension icon → **Start Capture**
   - Extension will extract participants and begin transcription
3. **Monitor in Real-Time**:
   - View live transcript in popup
   - Check extracted summary, tasks, and decisions
   - Use **Ask AI** to ask questions about the meeting
4. **End Meeting**: Click **End Meeting** when done
   - Meeting data is archived automatically
   - (Optional) Follow-up emails sent if configured
5. **Review Dashboard**:
   - Click extension icon → **Dashboard**
   - View all past meetings, analytics, and task lists
   - Resend follow-up emails from dashboard

## 🔧 API Reference

### FastAPI Endpoints

#### `POST /process`
Process a transcript segment and extract meeting insights.

**Request:**
```json
{
  "transcript": "Meeting transcript text...",
  "session_id": "optional-session-identifier"
}
```

**Response:**
```json
{
  "summary": "Key discussion points and outcomes",
  "tasks": [
    {"task": "Complete project proposal", "assigned_to": "John"},
    {"task": "Schedule follow-up meeting", "assigned_to": ""}
  ],
  "decisions": ["Use React for frontend", "Deploy to AWS"],
  "key_topics": ["Technical Architecture", "Timeline"],
  "next_steps": ["Send proposal by Friday", "Set up staging environment"],
  "sentiment": "neutral"
}
```

#### `POST /chat`
Ask questions about the meeting with AI assistance.

**Request:**
```json
{
  "message": "What are the main action items?",
  "context": "Optional meeting context/transcript"
}
```

**Response:**
```json
{
  "aiResponse": "Based on the meeting, the main action items are..."
}
```

#### `POST /send_followup`
Generate and send personalized follow-up emails to meeting participants.

**Request:**
```json
{
  "title": "Engineering Sync",
  "summary": "Meeting summary...",
  "action_items": [...],
  "decisions": [...],
  "next_steps": [...],
  "participants": [
    {"name": "Alice", "email": "alice@example.com"},
    {"name": "Bob", "email": "bob@example.com"}
  ],
  "smtp_user": "email@gmail.com",
  "smtp_password": "app-password",
  "meeting_start": "10:00 AM",
  "meeting_end": "10:30 AM",
  "meeting_date": "7/30/2026",
  "meeting_duration": 30
}
```

#### `POST /process/reset`
Clear cumulative session state for starting a fresh meeting.

**Query Parameters:**
- `session_id` (optional): Session identifier to clear

#### `GET /health`
Check backend health and loaded model.

**Response:**
```json
{
  "status": "online",
  "model": "openai/gpt-oss-120b",
  "timestamp": "2026-07-30T15:00:50Z"
}
```

### WebSocket (Live STT)

**URL:** `ws://localhost:8001`

**Query Parameters:**
- `speaker` (optional): Speaker identifier (e.g., `?speaker=You` or `?speaker=John`)

**Client → Server Messages:**
- Audio blobs (binary WebM/Opus format)
- `{"type": "stop"}` - Stop recording and flush queue

**Server → Client Messages:**
```json
{
  "type": "transcript",
  "text": "Speaker: Transcribed text...",
  "chunkId": 42
}
```

```json
{
  "type": "slow_down",
  "enabled": true
}
```

```json
{
  "type": "done"
}
```

## 📋 Environment Variables

### Backend (.env)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GROQ_API_KEY` | ✅ | - | Your Groq API key |
| `GROQ_BASE_URL` | ❌ | `https://api.groq.com/openai/v1` | Groq API endpoint |
| `MODEL` | ❌ | `openai/gpt-oss-120b` | LLM model to use |
| `SMTP_HOST` | ❌ | `smtp.gmail.com` | Email server hostname |
| `SMTP_PORT` | ❌ | `587` | Email server port |
| `SMTP_USER` | ❌ | - | Email account for sending |
| `SMTP_PASSWORD` | ❌ | - | Email account password |
| `SMTP_FROM` | ❌ | `SMTP_USER` | From address for emails |

## 🎯 Key Components

### Backend Components

**app.py**
- FastAPI application with CORS enabled
- `/process` endpoint: LLM-based transcript analysis with session state management
- `/chat` endpoint: Conversational AI for meeting questions
- `/send_followup` endpoint: Email generation and delivery
- Prompt engineering for noise filtering and extraction
- Concurrency control with semaphores and locks

**live_stt.py**
- WebSocket server for real-time audio processing
- Groq Whisper transcription with retry logic
- Backpressure handling and queue management
- Speaker identification from query parameters
- Automatic cleanup on client disconnect

### Frontend Components

**background.js (Service Worker)**
- Central state management (meeting data, transcript history)
- Message routing between content scripts and popup/dashboard
- LLM API calls and session management
- Participant extraction and tracking
- Auto-archiving and follow-up email execution
- Platform detection (Google Meet/Zoom/Teams)

**content.js**
- DOM manipulation and platform-specific integration
- Audio capture via tabCapture API
- WebSocket connection to live STT server
- Message relaying between page and background worker

**popup.js/dashboard.js**
- Real-time meeting status and transcript display
- Dashboard with analytics (meetings, participants, topics, tasks)
- Chart.js visualizations for statistics
- Email configuration and follow-up management

## ⚙️ Configuration

### Extension Options (chrome-extension/options.html)

- **LLM API Base**: URL to FastAPI backend (default: `http://localhost:8000`)
- **SMTP Configuration**: Email credentials for follow-up emails
- **Email Directory**: Map participant names to email addresses
- **Auto-Send Email**: Automatically send follow-ups when meeting ends

### Advanced Configuration

**Session Management:**
- Cumulative state kept in `SESSION_MEMORY` (in-memory dict)
- Per-meeting tracking via `session_id` parameter
- State persists across transcript chunks for context-aware summaries

**LLM Prompts:**
- `PROCESS_PROMPT`: Filters noise, extracts structured insights
- `MERGE_SYSTEM`: Merges new transcript with previous cumulative state
- `CHAT_SYSTEM`: Context-aware conversational AI
- `FOLLOWUP_EMAIL_PROMPT`: Personalized email generation

## 🐛 Troubleshooting

### Backend Won't Start

```bash
# Check Python version
python --version  # Should be 3.9+

# Verify dependencies installed
pip list | grep -E "fastapi|groq|httpx"

# Check Groq API key
echo $GROQ_API_KEY
```

### WebSocket Connection Fails

```
Error: WebSocket connection to 'ws://localhost:8001' failed
```

**Solution**: Ensure `live_stt.py` is running on port 8001

### No Transcript Appearing

1. Verify mic permissions granted to Chrome
2. Check browser console (F12) for errors
3. Verify Groq API key is valid: `curl -H "Authorization: Bearer $GROQ_API_KEY" https://api.groq.com/openai/v1/models`
4. Check backend logs for 500 errors

### Participant Detection Not Working

- Ensure Start Capture was clicked (triggers injection)
- Verify extension has required permissions for platform
- Check browser console for injection errors

### Emails Not Sending

1. Verify SMTP credentials in Options
2. For Gmail: Use [App Password](https://myaccount.google.com/apppasswords), not account password
3. Test with `/test_email` endpoint:
   ```bash
   curl -X POST http://localhost:8000/test_email \
     -H "Content-Type: application/json" \
     -d '{
       "smtpUser": "your@email.com",
       "smtpPassword": "app-password",
       "smtpHost": "smtp.gmail.com",
       "smtpPort": 587
     }'
   ```

## 📊 Dashboard Features

The built-in dashboard provides:

- **Meeting Statistics**: Total meetings, hours, tasks, average duration
- **Platform Distribution**: Pie chart of meeting platforms
- **Participant Analytics**: Most active participants, frequency
- **Task Analytics**: Total, assigned, unassigned tasks
- **Timeline View**: Activity by day of week
- **Topic Trends**: Most discussed topics across meetings
- **Meeting History**: Searchable, filterable list of past meetings
- **Quick Actions**: Resend emails, view transcripts, export data

## 🔐 Privacy & Security

- **Local Processing**: Audio processing happens locally via live_stt.py
- **API Keys**: Stored in Chrome storage (sync) and backend `.env`
- **Meeting Data**: Archived in Chrome local storage (not synced to cloud by default)
- **No External Logging**: Transcripts and meeting data are not sent to external services
- **SMTP Security**: Email credentials support TLS/STARTTLS

⚠️ **Note**: This is a local/self-hosted solution. All data remains on your machine unless you enable Chrome Sync or configure cloud backup.

## 🤝 Contributing

Contributions are welcome! Areas of interest:

- Additional meeting platform support (Webex, Jitsi, etc.)
- Enhanced NLP for better extraction
- Database backend for persistent storage
- Mobile app version
- Real-time collaboration features
- Export formats (PDF, Markdown, etc.)

## 📝 License

No license specified - check with repository owner

## 🙋 Support

For issues and questions:
- Check [Troubleshooting](#-troubleshooting) section
- Review browser console (F12) and backend logs
- Verify all prerequisites are installed and configured

## 🚀 Roadmap

- [ ] Database backend (PostgreSQL/MongoDB)
- [ ] Cloud sync for meeting archives
- [ ] Advanced NLP (entity extraction, sentiment analysis)
- [ ] Custom LLM model fine-tuning
- [ ] Slack/Teams integration for notifications
- [ ] Automated follow-up scheduling
- [ ] Meeting recording storage and playback

---

**Made with ❤️ by Gagan Technical Point**

**Version:** 6.0.0 | Last Updated: July 2026
