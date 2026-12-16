"""
Safety Zone Alert System - FastAPI Backend

Detects people in incoming JPEG frames using YOLOv8n (ONNX Runtime)
and checks whether each person's bottom-center foot point lies inside
a user-defined danger zone polygon using OpenCV's pointPolygonTest.
"""

import json
import logging
import os
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

import cv2
import httpx
import numpy as np
import onnxruntime as ort
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

# Prevent httpx/httpcore from logging request URLs or headers (e.g. webhook URLs)
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

from app.face import (
    extract_single_face_embedding,
    match_faces_to_person_boxes,
    parse_enrolled_embeddings,
)

# Paths relative to the project root so the app works both locally and on Vercel
BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")
MODEL_PATH = BASE_DIR / "models" / "yolov8n.onnx"
PUBLIC_DIR = BASE_DIR / "public"

# YOLOv8n input size and detection thresholds
INPUT_SIZE = 640
PERSON_CLASS_ID = 0
CONF_THRESHOLD = 0.8
NMS_IOU_THRESHOLD = 0.45
MIN_BOX_HEIGHT_RATIO = 0.25
MIN_BOX_WIDTH_RATIO = 0.08

# Supabase configuration (new publishable/secret keys; sent only in apikey header)
SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "").strip()
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
# Optional administrator Discord webhook (backend only; never sent to clients or logged)
ADMIN_DISCORD_WEBHOOK_URL = os.environ.get("DISCORD_WEBHOOK_URL", "").strip()

# Notification rate limiting and Discord webhook prefixes
NOTIFY_RATE_LIMIT_PER_MIN = 20
NOTIFY_WINDOW_SECONDS = 60.0
DISCORD_WEBHOOK_PREFIXES = (
    "https://discord.com/api/webhooks/",
    "https://discordapp.com/api/webhooks/",
)
HISTORY_LIMIT = 50
MAX_DETECT_IMAGE_BYTES = 3_500_000
MAX_NOTIFY_SNAPSHOT_BYTES = 1_000_000
DB_UNREACHABLE_MSG = "The database is not reachable. Please try again later."
SUPABASE_UNREACHABLE_STATUSES = {500, 502, 503, 504, 520, 521, 522, 523, 524, 540}
_notify_timestamps: dict[str, list[float]] = defaultdict(list)

app = FastAPI(title="Safety Zone Alert System")

# Module-level ONNX Runtime session cache (reused across warm requests)
_ort_session: ort.InferenceSession | None = None


def get_session() -> ort.InferenceSession:
    """Load and cache the ONNX Runtime inference session for YOLOv8n."""
    global _ort_session
    if _ort_session is None:
        if not MODEL_PATH.is_file():
            raise RuntimeError(f"ONNX model not found at {MODEL_PATH}")
        _ort_session = ort.InferenceSession(
            str(MODEL_PATH),
            providers=["CPUExecutionProvider"],
        )
    return _ort_session


def letterbox(
    image: np.ndarray,
    new_size: int = INPUT_SIZE,
) -> tuple[np.ndarray, float, tuple[float, float]]:
    """
    Resize an image while preserving aspect ratio and pad to a square (640x640).
    Returns: (padded_image, scale_ratio, (pad_x, pad_y))
    """
    orig_h, orig_w = image.shape[:2]
    ratio = min(new_size / orig_h, new_size / orig_w)

    resized_w = int(round(orig_w * ratio))
    resized_h = int(round(orig_h * ratio))

    if (orig_w, orig_h) != (resized_w, resized_h):
        resized = cv2.resize(
            image, (resized_w, resized_h), interpolation=cv2.INTER_LINEAR
        )
    else:
        resized = image

    pad_w = (new_size - resized_w) / 2.0
    pad_h = (new_size - resized_h) / 2.0

    top = int(round(pad_h - 0.1))
    bottom = int(round(pad_h + 0.1))
    left = int(round(pad_w - 0.1))
    right = int(round(pad_w + 0.1))

    padded = cv2.copyMakeBorder(
        resized,
        top,
        bottom,
        left,
        right,
        cv2.BORDER_CONSTANT,
        value=(114, 114, 114),
    )
    return padded, ratio, (pad_w, pad_h)


def preprocess(image_bgr: np.ndarray) -> tuple[np.ndarray, float, tuple[float, float]]:
    """
    Convert a BGR OpenCV image into a normalized (1, 3, 640, 640) float32 tensor.
    """
    padded, ratio, pads = letterbox(image_bgr, INPUT_SIZE)
    image_rgb = cv2.cvtColor(padded, cv2.COLOR_BGR2RGB)
    tensor = image_rgb.astype(np.float32) / 255.0
    tensor = np.transpose(tensor, (2, 0, 1))  # HWC -> CHW
    tensor = np.expand_dims(tensor, axis=0)   # CHW -> NCHW
    return tensor, ratio, pads


def detect_persons(
    image_bgr: np.ndarray,
    conf_threshold: float = CONF_THRESHOLD,
) -> list[tuple[float, float, float, float, float]]:
    """
    Run YOLOv8n ONNX inference on a BGR image and return person boxes after NMS.
    Each item in the returned list is (x1, y1, x2, y2, confidence) in pixel coords.
    """
    orig_h, orig_w = image_bgr.shape[:2]
    input_tensor, ratio, (pad_w, pad_h) = preprocess(image_bgr)

    session = get_session()
    input_name = session.get_inputs()[0].name
    outputs = session.run(None, {input_name: input_tensor})

    # YOLOv8 output has shape (1, 84, 8400): 4 box values + 80 COCO class scores
    predictions = np.squeeze(outputs[0], axis=0).T  # -> (8400, 84)

    # Extract only the "person" class score (class index 0 -> column 4)
    person_scores = predictions[:, 4 + PERSON_CLASS_ID]
    mask = person_scores > conf_threshold

    if not np.any(mask):
        return []

    filtered_preds = predictions[mask]
    filtered_scores = person_scores[mask]

    # Convert center-format (cx, cy, w, h) in 640x640 space to original image space
    boxes_xywh: list[list[float]] = []
    boxes_xyxy: list[tuple[float, float, float, float]] = []
    scores: list[float] = []

    for row, score in zip(filtered_preds, filtered_scores):
        cx, cy, w, h = float(row[0]), float(row[1]), float(row[2]), float(row[3])

        x1 = (cx - w / 2.0 - pad_w) / ratio
        y1 = (cy - h / 2.0 - pad_h) / ratio
        x2 = (cx + w / 2.0 - pad_w) / ratio
        y2 = (cy + h / 2.0 - pad_h) / ratio

        # Clamp coordinates to valid image bounds
        x1 = max(0.0, min(float(orig_w), x1))
        y1 = max(0.0, min(float(orig_h), y1))
        x2 = max(0.0, min(float(orig_w), x2))
        y2 = max(0.0, min(float(orig_h), y2))

        if x2 <= x1 or y2 <= y1:
            continue

        # Ignore tiny detections (e.g. distant reflections or partial noise)
        box_w = x2 - x1
        box_h = y2 - y1
        if box_h < orig_h * MIN_BOX_HEIGHT_RATIO or box_w < orig_w * MIN_BOX_WIDTH_RATIO:
            continue

        boxes_xywh.append([x1, y1, box_w, box_h])
        boxes_xyxy.append((x1, y1, x2, y2))
        scores.append(float(score))

    if not boxes_xywh:
        return []

    # Apply Non-Maximum Suppression to remove overlapping duplicate boxes
    indices = cv2.dnn.NMSBoxes(
        boxes_xywh, scores, conf_threshold, NMS_IOU_THRESHOLD
    )
    if len(indices) == 0:
        return []

    results: list[tuple[float, float, float, float, float]] = []
    for idx in np.array(indices).flatten():
        x1, y1, x2, y2 = boxes_xyxy[int(idx)]
        results.append((x1, y1, x2, y2, scores[int(idx)]))
    return results


def parse_zone_polygon(
    zone_raw: str, width: int, height: int
) -> np.ndarray | None:
    """
    Parse a JSON array of normalized (0-1) polygon points into pixel coordinates
    formatted for cv2.pointPolygonTest. Returns None if fewer than 3 points.
    """
    try:
        data = json.loads(zone_raw) if zone_raw.strip() else []
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=400, detail="Invalid zone JSON") from exc

    if not isinstance(data, list):
        raise HTTPException(status_code=400, detail="Zone must be a JSON array")

    if len(data) < 3:
        return None

    points_px: list[list[float]] = []
    for pt in data:
        if isinstance(pt, dict) and "x" in pt and "y" in pt:
            nx, ny = float(pt["x"]), float(pt["y"])
        elif isinstance(pt, (list, tuple)) and len(pt) >= 2:
            nx, ny = float(pt[0]), float(pt[1])
        else:
            raise HTTPException(status_code=400, detail="Invalid point in zone")

        points_px.append([nx * width, ny * height])

    return np.array(points_px, dtype=np.float32).reshape((-1, 1, 2))


@app.get("/api/health")
def health() -> dict[str, str]:
    """Simple health check endpoint."""
    return {"status": "ok"}


@app.post("/api/enroll")
async def enroll(file: UploadFile = File(...)) -> JSONResponse:
    """
    Extract a single SFace embedding from an uploaded JPEG frame.
    Never stores or logs images or embeddings on the server.
    """
    image_bytes = await file.read()
    if not image_bytes:
        return JSONResponse(status_code=400, content={"error": "Empty image upload"})
    if len(image_bytes) > MAX_DETECT_IMAGE_BYTES:
        return JSONResponse(
            status_code=413,
            content={"error": "Image is too large. Send a smaller frame (under 3.5 MB)."},
        )

    np_buffer = np.frombuffer(image_bytes, dtype=np.uint8)
    frame_bgr = cv2.imdecode(np_buffer, cv2.IMREAD_COLOR)
    if frame_bgr is None:
        return JSONResponse(status_code=400, content={"error": "Could not decode image"})

    try:
        embedding = extract_single_face_embedding(frame_bgr)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"error": str(exc)})
    except Exception:
        return JSONResponse(
            status_code=500, content={"error": "Face enrollment failed"}
        )

    return JSONResponse(status_code=200, content={"embedding": embedding})


@app.post("/api/detect")
async def detect(
    file: UploadFile = File(...),
    zone: str = Form("[]"),
    confidence: float = Form(CONF_THRESHOLD),
    embeddings: str = Form(""),
) -> dict[str, Any]:
    """
    Detect people in an uploaded JPEG frame and test whether their bottom-center
    point falls inside the normalized danger zone polygon.
    """
    if not (0.0 < confidence <= 1.0):
        raise HTTPException(
            status_code=400, detail="Confidence must be between 0 and 1"
        )

    image_bytes = await file.read()
    if not image_bytes:
        raise HTTPException(status_code=400, detail="Empty image upload")
    if len(image_bytes) > MAX_DETECT_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Image is too large. Send a smaller frame (under 3.5 MB).",
        )

    np_buffer = np.frombuffer(image_bytes, dtype=np.uint8)
    frame_bgr = cv2.imdecode(np_buffer, cv2.IMREAD_COLOR)
    if frame_bgr is None:
        raise HTTPException(status_code=400, detail="Could not decode image")

    orig_h, orig_w = frame_bgr.shape[:2]
    polygon_px = parse_zone_polygon(zone, orig_w, orig_h)

    raw_boxes = detect_persons(frame_bgr, conf_threshold=confidence)
    enrolled_embeddings = parse_enrolled_embeddings(embeddings)

    if enrolled_embeddings and raw_boxes:
        face_results = match_faces_to_person_boxes(
            frame_bgr,
            [(x1, y1, x2, y2) for x1, y1, x2, y2, _ in raw_boxes],
            enrolled_embeddings,
        )
    else:
        face_results = [("no_face", 0.0) for _ in raw_boxes]

    boxes_out: list[dict[str, Any]] = []
    alert = False

    for idx, (x1, y1, x2, y2, conf) in enumerate(raw_boxes):
        # Bottom-center point approximates where the person is standing
        bottom_x = (x1 + x2) / 2.0
        bottom_y = y2

        in_zone = False
        if polygon_px is not None:
            # Returns >= 0 when inside or on the boundary of the polygon
            in_zone = (
                cv2.pointPolygonTest(
                    polygon_px, (float(bottom_x), float(bottom_y)), False
                )
                >= 0
            )

        if in_zone:
            alert = True

        face_status, similarity = face_results[idx]

        boxes_out.append(
            {
                "x1": round(x1 / orig_w, 4),
                "y1": round(y1 / orig_h, 4),
                "x2": round(x2 / orig_w, 4),
                "y2": round(y2 / orig_h, 4),
                "confidence": round(conf, 3),
                "bottom_center": [
                    round(bottom_x / orig_w, 4),
                    round(bottom_y / orig_h, 4),
                ],
                "in_zone": in_zone,
                "face_status": face_status,
                "similarity": similarity,
            }
        )

    return {
        "boxes": boxes_out,
        "alert": alert,
        "person_count": len(boxes_out),
        "violation_count": sum(1 for b in boxes_out if b["in_zone"]),
    }


class WebhookPayload(BaseModel):
    webhook_url: str = ""


class EventPayload(BaseModel):
    event_time: str
    person_type: str
    source: str
    video_time_s: float | None = None


def _supabase_configured() -> bool:
    """Return True when Supabase URL and service role key are set."""
    return bool(SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY)


def _db_unreachable_response() -> JSONResponse:
    """Plain 503 JSON error when Supabase is paused or unreachable."""
    return JSONResponse(
        status_code=503,
        content={"ok": False, "error": DB_UNREACHABLE_MSG},
    )


def _service_headers() -> dict[str, str]:
    """Headers for backend Supabase REST calls using apikey only (never Bearer)."""
    return {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Content-Type": "application/json",
    }


async def _verify_user(authorization: str | None) -> str:
    """
    Verify the user's Supabase access token by calling /auth/v1/user.
    Returns the authenticated user's UUID string, or raises HTTPException(401/503).
    """
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Not logged in")

    token = authorization.split(" ", 1)[1].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Not logged in")

    if not SUPABASE_URL or not (SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY):
        raise HTTPException(status_code=503, detail=DB_UNREACHABLE_MSG)

    api_key = SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                f"{SUPABASE_URL}/auth/v1/user",
                headers={
                    "apikey": api_key,
                    "Authorization": f"Bearer {token}",
                },
            )
    except httpx.RequestError:
        raise HTTPException(status_code=503, detail=DB_UNREACHABLE_MSG)

    if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
        raise HTTPException(status_code=503, detail=DB_UNREACHABLE_MSG)

    if resp.status_code != 200:
        raise HTTPException(status_code=401, detail="Invalid or expired session")

    data = resp.json()
    user_id = data.get("id")
    if not user_id:
        raise HTTPException(status_code=401, detail="Invalid user session")
    return str(user_id)


def _check_notify_rate_limit(user_id: str) -> bool:
    """Return True if the user is within the per-minute notify rate limit."""
    now = time.monotonic()
    cutoff = now - NOTIFY_WINDOW_SECONDS
    recent = [ts for ts in _notify_timestamps[user_id] if ts > cutoff]
    if len(recent) >= NOTIFY_RATE_LIMIT_PER_MIN:
        _notify_timestamps[user_id] = recent
        return False
    recent.append(now)
    _notify_timestamps[user_id] = recent
    return True


@app.get("/api/config")
async def get_config() -> JSONResponse:
    """Return public Supabase URL and publishable anon key for the frontend."""
    return JSONResponse(
        status_code=200,
        content={
            "supabaseUrl": SUPABASE_URL,
            "supabaseAnonKey": SUPABASE_ANON_KEY,
        },
    )


@app.get("/api/settings/webhook")
async def get_webhook_status(
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Return whether the user has a webhook saved and its last 6 characters."""
    user_id = await _verify_user(authorization)
    if not _supabase_configured():
        return _db_unreachable_response()

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/profiles",
                params={"user_id": f"eq.{user_id}", "select": "webhook_url"},
                headers=_service_headers(),
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if resp.status_code != 200:
        if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not read profile"},
        )

    rows = resp.json()
    webhook_url = (rows[0].get("webhook_url") or "").strip() if rows else ""
    return JSONResponse(
        status_code=200,
        content={
            "ok": True,
            "has_webhook": bool(webhook_url),
            "webhook_last6": webhook_url[-6:] if webhook_url else "",
        },
    )


@app.post("/api/settings/webhook")
async def save_webhook(
    payload: WebhookPayload,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Validate and save the user's Discord webhook URL in profiles."""
    user_id = await _verify_user(authorization)
    if not _supabase_configured():
        return _db_unreachable_response()

    webhook_url = payload.webhook_url.strip()
    if not webhook_url.startswith(DISCORD_WEBHOOK_PREFIXES):
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": "Webhook URL must start with https://discord.com/api/webhooks/ or https://discordapp.com/api/webhooks/",
            },
        )

    headers = _service_headers()
    headers["Prefer"] = "resolution=merge-duplicates,return=minimal"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.post(
                f"{SUPABASE_URL}/rest/v1/profiles",
                params={"on_conflict": "user_id"},
                headers=headers,
                json={"user_id": user_id, "webhook_url": webhook_url},
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if not (200 <= resp.status_code < 300):
        if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not save webhook"},
        )

    return JSONResponse(
        status_code=200,
        content={
            "ok": True,
            "has_webhook": True,
            "webhook_last6": webhook_url[-6:],
        },
    )


@app.delete("/api/settings/webhook")
async def delete_webhook(
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Remove the user's saved Discord webhook URL."""
    user_id = await _verify_user(authorization)
    if not _supabase_configured():
        return _db_unreachable_response()

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.patch(
                f"{SUPABASE_URL}/rest/v1/profiles",
                params={"user_id": f"eq.{user_id}"},
                headers=_service_headers(),
                json={"webhook_url": None},
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if not (200 <= resp.status_code < 300):
        if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not remove webhook"},
        )

    return JSONResponse(status_code=200, content={"ok": True, "has_webhook": False})


@app.post("/api/events")
async def create_event(
    payload: EventPayload,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Save one violation event row (no image) for the authenticated user."""
    user_id = await _verify_user(authorization)
    if not _supabase_configured():
        return _db_unreachable_response()

    headers = _service_headers()
    headers["Prefer"] = "return=minimal"
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.post(
                f"{SUPABASE_URL}/rest/v1/events",
                headers=headers,
                json={
                    "user_id": user_id,
                    "event_time": payload.event_time,
                    "person_type": payload.person_type,
                    "source": payload.source,
                    "video_time_s": payload.video_time_s,
                },
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if not (200 <= resp.status_code < 300):
        if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not save event"},
        )

    return JSONResponse(status_code=201, content={"ok": True})


@app.get("/api/events")
async def list_events(
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Return the authenticated user's last 50 violation events."""
    user_id = await _verify_user(authorization)
    if not _supabase_configured():
        return _db_unreachable_response()

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/events",
                params={
                    "user_id": f"eq.{user_id}",
                    "select": "id,created_at,event_time,person_type,source,video_time_s",
                    "order": "created_at.desc",
                    "limit": str(HISTORY_LIMIT),
                },
                headers=_service_headers(),
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if resp.status_code != 200:
        if resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not load history"},
        )

    return JSONResponse(status_code=200, content={"ok": True, "events": resp.json()})


@app.post("/api/notify")
async def notify(
    snapshot: UploadFile = File(...),
    caption: str = Form(""),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """
    Forward a violation snapshot and caption to the authenticated user's
    saved Discord webhook, and best-effort to the admin webhook if consented.
    Never logs or exposes webhook URLs.
    """
    try:
        user_id = await _verify_user(authorization)
    except HTTPException as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"ok": False, "error": exc.detail},
        )

    if not _check_notify_rate_limit(user_id):
        return JSONResponse(
            status_code=429,
            content={"ok": False, "error": "Rate limit exceeded (20 alerts per minute)"},
        )

    if not _supabase_configured():
        return _db_unreachable_response()

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            prof_resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/profiles",
                params={
                    "user_id": f"eq.{user_id}",
                    "select": "webhook_url,display_name,admin_copy_consent",
                },
                headers=_service_headers(),
            )
    except httpx.RequestError:
        return _db_unreachable_response()

    if prof_resp.status_code != 200:
        if prof_resp.status_code in SUPABASE_UNREACHABLE_STATUSES:
            return _db_unreachable_response()
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": "Could not look up profile"},
        )

    rows = prof_resp.json()
    profile = rows[0] if rows else {}
    webhook_url = (profile.get("webhook_url") or "").strip()
    display_name = (profile.get("display_name") or "").strip() or "User"
    admin_consent = bool(profile.get("admin_copy_consent"))

    can_send_admin = bool(admin_consent and ADMIN_DISCORD_WEBHOOK_URL)
    if not webhook_url and not can_send_admin:
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "code": "no_webhook",
                "error": "No Discord webhook saved in Settings",
                "admin_copy": "skipped",
            },
        )

    try:
        snapshot_bytes = await snapshot.read()
    except Exception:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "Could not read snapshot"},
        )

    if not snapshot_bytes:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "Empty snapshot upload"},
        )

    if len(snapshot_bytes) > MAX_NOTIFY_SNAPSHOT_BYTES:
        return JSONResponse(
            status_code=413,
            content={
                "ok": False,
                "error": "Snapshot is too large (must be under 1 MB for Discord and free tier limits).",
            },
        )

    filename = snapshot.filename or "snapshot.jpg"
    content_type = snapshot.content_type or "image/jpeg"

    user_error_response: JSONResponse | None = None
    if webhook_url:
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                response = await client.post(
                    webhook_url,
                    data={"content": caption},
                    files={"file": (filename, snapshot_bytes, content_type)},
                )
            if response.status_code == 429:
                user_error_response = JSONResponse(
                    status_code=429,
                    content={"ok": False, "error": "Discord rate limit exceeded"},
                )
            elif not (200 <= response.status_code < 300):
                user_error_response = JSONResponse(
                    status_code=502,
                    content={
                        "ok": False,
                        "error": f"Discord returned status {response.status_code}",
                    },
                )
        except httpx.TimeoutException:
            user_error_response = JSONResponse(
                status_code=504,
                content={"ok": False, "error": "Discord notification timed out"},
            )
        except httpx.RequestError:
            user_error_response = JSONResponse(
                status_code=502,
                content={"ok": False, "error": "Could not reach Discord"},
            )
        except Exception:
            user_error_response = JSONResponse(
                status_code=500,
                content={"ok": False, "error": "Discord notification failed"},
            )

    # Best-effort administrator copy (only when consented, configured, and distinct URL)
    admin_copy_status = "skipped"
    if can_send_admin and webhook_url != ADMIN_DISCORD_WEBHOOK_URL:
        admin_caption = f"[{display_name}] {caption}".strip()
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                admin_resp = await client.post(
                    ADMIN_DISCORD_WEBHOOK_URL,
                    data={"content": admin_caption},
                    files={"file": (filename, snapshot_bytes, content_type)},
                )
            admin_copy_status = (
                "sent" if 200 <= admin_resp.status_code < 300 else "failed"
            )
        except Exception:
            admin_copy_status = "failed"

    if user_error_response is not None:
        return user_error_response

    return JSONResponse(
        status_code=200,
        content={
            "ok": True,
            "has_user_webhook": bool(webhook_url),
            "admin_copy": admin_copy_status,
        },
    )


# Clean URL page routes (mirrors Vercel cleanUrls locally)
CLEAN_PAGES = ("login", "signup", "forgot", "reset", "app", "history", "settings", "help")


@app.get("/")
def serve_index() -> FileResponse:
    """Serve the welcome page at /."""
    return FileResponse(PUBLIC_DIR / "index.html")


def _register_clean_page_routes() -> None:
    for page_name in CLEAN_PAGES:
        file_path = PUBLIC_DIR / f"{page_name}.html"

        def _make_handler(target: Path):
            def _serve_page() -> FileResponse:
                return FileResponse(target)

            return _serve_page

        app.add_api_route(
            f"/{page_name}",
            _make_handler(file_path),
            methods=["GET"],
            include_in_schema=False,
        )


_register_clean_page_routes()

# Serve static frontend files locally when running uvicorn;
# on Vercel, public/ is served directly from the CDN.
if PUBLIC_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(PUBLIC_DIR), html=True), name="public")
