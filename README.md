# WA AI Assistant

A personal WhatsApp AI assistant that monitors incoming messages, generates AI-drafted replies in your writing style, and lets you approve/edit/reject them from a web dashboard before sending.

## How it works

1. You visit the dashboard and enter your name
2. Click **Start Listener** — a Chrome window opens (via Xvfb on cloud)
3. Scan the QR code shown at `/qr`
4. Incoming WhatsApp DMs appear on the dashboard with AI-drafted replies
5. Approve to send instantly, edit the text, or reject

## Environment Variables

Set these in your Railway dashboard (or a local `.env` file):

| Variable | Required | Description |
|---|---|---|
| `GROQ_API_KEY` | **Yes** | Primary Groq API key for LLM inference |
| `GROQ_API_KEY_2` | No | Fallback Groq key (rate-limit rotation) |
| `GROQ_API_KEY_3` | No | Fallback Groq key (rate-limit rotation) |
| `SESSION_SECRET` | Recommended | Secret for signing session cookies. Set to a long random string. Auto-generated if omitted (sessions reset on restart). |
| `MY_WHATSAPP_NAME` | No | Default WhatsApp display name (overridden by per-user setup). Defaults to `Madan`. |
| `PORT` | Auto | Set automatically by Railway. Defaults to `3000` locally. |

### Getting a Groq API key

1. Sign up at [console.groq.com](https://console.groq.com)
2. Create an API key under **API Keys**
3. Free tier is sufficient for personal use

## Local development

```bash
npm install
cp .env.example .env   # fill in your keys
npm start
# Open http://localhost:3000
```

## Deploy to Railway

1. Push this repo to GitHub
2. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo**
3. Select your repo
4. Go to **Variables** and add your environment variables (see table above)
5. Railway auto-detects `nixpacks.toml` and installs Chromium + Xvfb
6. Once deployed, visit your Railway URL → enter your name → scan QR at `/qr`

### Important notes for cloud deployment

- **WhatsApp session persistence**: The `wa_session_USERNAME/` directory is ephemeral on Railway's free tier. You will need to re-scan the QR code after each redeploy or if the dyno restarts. To persist sessions, upgrade to a paid Railway plan with a persistent volume mounted at `/app/wa_session_*`.
- **Database persistence**: SQLite `.db` files are also ephemeral. For persistent data, use Railway's PostgreSQL plugin or mount a volume.
- **Puppeteer**: The app uses a full headed Chrome inside Xvfb (virtual display) to avoid WhatsApp Web bot detection. This requires ~512MB RAM minimum.

## Project structure

```
server.js          Express API + session auth
scraper.js         Puppeteer browser automation (per-user)
ai.js              Groq LLM — drafts replies in your style
db.js              sql.js SQLite factory (per-user DB)
trainer.js         Parse WhatsApp .txt exports for style training
dashboard/
  index.html       Main dashboard SPA
  setup.html       First-visit name entry
start.sh           Starts Xvfb then node server.js (used by Railway)
nixpacks.toml      Tells Railway which system packages to install
Procfile           Entry point: web: bash start.sh
```
