# Safety Zone Alert System

Browser-based monitoring system that detects people in live camera feeds or uploaded videos using YOLOv8n (ONNX Runtime) and raises an alert when a person enters a user-defined polygon danger zone.

## Project Structure

- `app/main.py` — FastAPI backend (`POST /api/detect`, `GET /api/health`) using `onnxruntime`, `numpy`, and `opencv-python-headless`.
- `public/index.html`, `public/style.css`, `public/app.js` — Mobile-first static frontend served from Vercel CDN (or by FastAPI locally).
- `models/yolov8n.onnx` — Pre-exported YOLOv8n ONNX model (committed to Git for deployment).
- `requirements.txt` — Lightweight runtime dependencies without PyTorch or Ultralytics.
- `vercel.json` — Bundles `models/**` into the `app/main.py` serverless function.

## Run Locally

1. Activate the virtual environment (Windows PowerShell):

```powershell
.\venv\Scripts\Activate.ps1
```

On macOS / Linux:

```bash
source venv/bin/activate
```

2. Install the backend dependencies:

```bash
pip install -r requirements.txt
```

3. Start the FastAPI server:

```bash
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

4. Open `http://localhost:8000` in your browser.

## Deploy on Vercel

1. Make sure `models/yolov8n.onnx` is committed in your Git repository (it is not ignored in `.gitignore`).
2. Install the Vercel CLI if you do not already have it:

```bash
npm install -g vercel
```

3. Log in and deploy from the project root:

```bash
vercel login
vercel --prod
```

Alternatively, push the repository to GitHub/GitLab/Bitbucket and import the project in the Vercel dashboard; Vercel automatically detects `app/main.py`, `requirements.txt`, `public/`, and `vercel.json`.
