# Safety Zone Alert System

A multi-user web app that monitors a live camera or uploaded video, detects people with YOLOv8n (ONNX Runtime), and triggers alerts when someone steps inside a user-drawn floor danger zone.

## Features

- **Accounts & Guest Mode**: Sign up, log in, reset password, or continue as guest.
- **Per-User Discord Alerts**: Each user saves their own Discord webhook in Settings; violation snapshots are forwarded only to their own channel.
- **History**: Last 50 violation events (no images stored) with Known/Unknown filter and CSV export.
- **First-Time Guided Tour**: 8-step walkthrough for new users and guests, replayable anytime from **Help**.
- **Detection & Zone Tools**: Live camera, uploaded video Analyze mode, polygon zone drawing, confidence slider, browser-only owner face enrollment, session recording, and CSV export.

## Supabase Setup

1. Create a new project in [Supabase](https://supabase.com/).
2. Open the **SQL Editor** and run the contents of `supabase/schema.sql`.
3. In **Project Settings -> API Keys**, copy:
   - `SUPABASE_URL` (Project URL)
   - `SUPABASE_ANON_KEY` (Publishable key `sb_publishable_...`)
   - `SUPABASE_SERVICE_ROLE_KEY` (Secret key `sb_secret_...`)

## Environment Variables

Create a `.env` file in the project root (for local development) and set the same variables in your hosting provider:

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=sb_publishable_...
SUPABASE_SERVICE_ROLE_KEY=sb_secret_...
```

> **Note:** `SUPABASE_SERVICE_ROLE_KEY` is used only on the backend and is never sent to the browser.

## Local Run

```powershell
.\venv\Scripts\python.exe -m uvicorn app.main:app --reload
```

Open `http://127.0.0.1:8000` in your browser.

## Vercel Deploy

1. Push the repository to GitHub/GitLab/Bitbucket and import it into Vercel.
2. Add `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` in **Project Settings -> Environment Variables**.
3. Deploy. `vercel.json` bundles `models/**` with `app/main.py`, enables `cleanUrls`, and serves `public/` as static assets.

## Free tier notes

- **Supabase pausing**: Supabase Free projects pause after 7 days of inactivity. If the app shows `"The database is not reachable. Please try again later."`, open your Supabase dashboard and click **Restore project** (guest mode continues working in the meantime).
- **Supabase email limit**: Supabase Free has a strict built-in email rate limit (~2–4 emails/hour for sign-up confirmations and password resets). For personal testing or demos, you can turn off **Confirm email** under **Authentication -> Providers -> Email** in the Supabase dashboard.
- **Supabase Redirect URLs**: Under **Authentication -> URL Configuration**, add your local and deployed reset URLs to **Redirect URLs**, for example:
  - `http://127.0.0.1:8000/reset`
  - `http://localhost:8000/reset`
  - `https://your-app.vercel.app/reset`
- **Vercel 4.5 MB request limit & Discord file limit**: Live detection frames are downscaled to max 640 px width (JPEG quality 0.7), and Discord alert snapshots are compressed under 1 MB before upload so neither Vercel's 4.5 MB serverless payload limit nor Discord's upload limit is exceeded.
- **Vercel Hobby plan**: Vercel Hobby is for personal, non-commercial use only.
