"""
Face detection (YuNet) and face recognition (SFace) helpers using OpenCV.
"""

from pathlib import Path
from typing import Any

import cv2
import numpy as np

BASE_DIR = Path(__file__).resolve().parent.parent
YUNET_MODEL_PATH = BASE_DIR / "models" / "face_detection_yunet_2023mar.onnx"
SFACE_MODEL_PATH = BASE_DIR / "models" / "face_recognition_sface_2021dec.onnx"

FACE_MATCH_THRESHOLD = 0.45
MIN_FACE_DET_SCORE = 0.85
MIN_FACE_PIXELS = 48
FACE_MARGIN_REQUIRED = 0.05
YUNET_SCORE_THRESHOLD = 0.70
YUNET_NMS_THRESHOLD = 0.3

_face_detector: Any = None
_face_recognizer: Any = None


def get_face_detector() -> Any:
    """Load and cache the YuNet face detector."""
    global _face_detector
    if _face_detector is None:
        if not YUNET_MODEL_PATH.is_file():
            raise RuntimeError(f"YuNet model not found at {YUNET_MODEL_PATH}")
        _face_detector = cv2.FaceDetectorYN.create(
            str(YUNET_MODEL_PATH),
            "",
            (320, 320),
            YUNET_SCORE_THRESHOLD,
            YUNET_NMS_THRESHOLD,
            5000,
        )
    return _face_detector


def get_face_recognizer() -> Any:
    """Load and cache the SFace recognizer."""
    global _face_recognizer
    if _face_recognizer is None:
        if not SFACE_MODEL_PATH.is_file():
            raise RuntimeError(f"SFace model not found at {SFACE_MODEL_PATH}")
        _face_recognizer = cv2.FaceRecognizerSF.create(
            str(SFACE_MODEL_PATH),
            "",
        )
    return _face_recognizer


def _detect_faces(image_bgr: np.ndarray) -> np.ndarray | None:
    """Run YuNet on a BGR image and return detected face rows, or None."""
    h, w = image_bgr.shape[:2]
    if h < 16 or w < 16:
        return None
    detector = get_face_detector()
    detector.setInputSize((w, h))
    _, faces = detector.detect(image_bgr)
    return faces


def extract_single_face_embedding(image_bgr: np.ndarray) -> list[float]:
    """
    Require exactly one clear face in image_bgr and return its SFace embedding.
    Raises ValueError with a plain message if no face, multiple faces, low score,
    or too small. Always aligns with FaceRecognizerSF.alignCrop before feature().
    """
    faces = _detect_faces(image_bgr)
    if faces is None or len(faces) == 0:
        raise ValueError("No face detected. Look directly at the camera.")
    if len(faces) > 1:
        raise ValueError("Multiple faces detected. Only one person should be in frame.")

    face = faces[0]
    det_score = float(face[14]) if len(face) > 14 else 0.0
    if det_score < MIN_FACE_DET_SCORE:
        raise ValueError(
            "Face is not clear enough. Use better lighting and look directly at the camera."
        )

    face_w = float(face[2])
    face_h = float(face[3])
    if face_w < MIN_FACE_PIXELS or face_h < MIN_FACE_PIXELS:
        raise ValueError("Face is too small. Move closer to the camera.")

    recognizer = get_face_recognizer()
    aligned = recognizer.alignCrop(image_bgr, face)
    if aligned is None or aligned.size == 0:
        raise ValueError("Could not align face. Look directly at the camera.")
    feature = recognizer.feature(aligned)
    return [float(x) for x in feature.flatten()]


def cosine_similarity(vec_a: list[float] | np.ndarray, vec_b: list[float] | np.ndarray) -> float:
    """Compute cosine similarity between two 1D embedding vectors."""
    a = np.asarray(vec_a, dtype=np.float32).flatten()
    b = np.asarray(vec_b, dtype=np.float32).flatten()
    if a.size == 0 or a.shape != b.shape:
        return 0.0
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom <= 0.0:
        return 0.0
    return float(np.dot(a, b) / denom)


def _score_face_against_enrolled(
    image_bgr: np.ndarray,
    face: np.ndarray,
    enrolled_embeddings: list[np.ndarray],
) -> tuple[str, float]:
    """
    Align a YuNet face using landmarks, extract SFace feature, and compare against
    ALL enrolled embeddings using the average of the best two scores.
    Returns ('owner' | 'unknown' | 'no_face', rounded_score). Never raises.
    """
    try:
        recognizer = get_face_recognizer()
        aligned = recognizer.alignCrop(image_bgr, face)
        if aligned is None or aligned.size == 0:
            return "no_face", 0.0
        feature = recognizer.feature(aligned)
        if feature is None or feature.size == 0:
            return "no_face", 0.0

        scores: list[float] = []
        for enrolled in enrolled_embeddings:
            if enrolled.shape != feature.shape:
                continue
            sim = float(
                recognizer.match(feature, enrolled, cv2.FaceRecognizerSF_FR_COSINE)
            )
            if np.isfinite(sim):
                scores.append(sim)

        if not scores:
            return "no_face", 0.0

        scores.sort(reverse=True)
        top_two = scores[:2]
        avg_score = sum(top_two) / len(top_two)
        score_rounded = round(avg_score, 3)

        if avg_score >= FACE_MATCH_THRESHOLD:
            return "owner", score_rounded
        return "unknown", score_rounded
    except Exception:
        return "no_face", 0.0


def match_faces_to_person_boxes(
    image_bgr: np.ndarray,
    boxes_xyxy: list[tuple[float, float, float, float]],
    enrolled_embeddings: list[np.ndarray],
) -> list[tuple[str, float]]:
    """
    Detect faces once on the full frame and assign each valid face to at most ONE
    person box: the box that contains the face center in its upper 60% and has the
    smallest area. Boxes without an assigned face return ('no_face', 0.0).
    Never raises; failures return ('no_face', 0.0) and never 'owner'.
    """
    results: list[tuple[str, float]] = [("no_face", 0.0) for _ in boxes_xyxy]
    if not enrolled_embeddings or not boxes_xyxy:
        return results

    try:
        faces = _detect_faces(image_bgr)
        if faces is None or len(faces) == 0:
            return results

        box_areas = [
            max(0.0, (bx2 - bx1)) * max(0.0, (by2 - by1))
            for bx1, by1, bx2, by2 in boxes_xyxy
        ]

        # Assign each valid face to at most one person box (smallest area containing
        # the face center in its upper 60%).
        assigned_faces: dict[int, list[np.ndarray]] = {}
        for face in faces:
            det_score = float(face[14]) if len(face) > 14 else 0.0
            face_w = float(face[2])
            face_h = float(face[3])
            if det_score < MIN_FACE_DET_SCORE:
                continue
            if face_w < MIN_FACE_PIXELS or face_h < MIN_FACE_PIXELS:
                continue

            face_cx = float(face[0]) + face_w / 2.0
            face_cy = float(face[1]) + face_h / 2.0

            best_box_idx: int | None = None
            best_area = float("inf")
            for idx, (bx1, by1, bx2, by2) in enumerate(boxes_xyxy):
                box_h = by2 - by1
                if box_h <= 0.0 or (bx2 - bx1) <= 0.0:
                    continue
                if not (bx1 <= face_cx <= bx2 and by1 <= face_cy <= by2):
                    continue
                # Upper 60 percent of the person box
                if face_cy > by1 + 0.60 * box_h:
                    continue
                if box_areas[idx] < best_area:
                    best_area = box_areas[idx]
                    best_box_idx = idx

            if best_box_idx is not None:
                assigned_faces.setdefault(best_box_idx, []).append(face)

        for box_idx, box_faces in assigned_faces.items():
            best_face = max(box_faces, key=lambda f: float(f[2]) * float(f[3]))
            results[box_idx] = _score_face_against_enrolled(
                image_bgr, best_face, enrolled_embeddings
            )
    except Exception:
        return [("no_face", 0.0) for _ in boxes_xyxy]

    return results


def parse_enrolled_embeddings(raw: str) -> list[np.ndarray]:
    """
    Parse a JSON string of enrolled embeddings (list of float vectors) into
    (1, 128) float32 numpy arrays for SFace matching.
    """
    import json

    if not raw or not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []

    parsed: list[np.ndarray] = []
    for item in data:
        if isinstance(item, list) and len(item) > 0:
            try:
                arr = np.array(item, dtype=np.float32).reshape(1, -1)
                parsed.append(arr)
            except (ValueError, TypeError):
                continue
    return parsed


def match_face_in_person_box(
    image_bgr: np.ndarray,
    box_xyxy: tuple[float, float, float, float],
    enrolled_embeddings: list[np.ndarray],
) -> tuple[str, float]:
    """
    Search for a face inside a single person's bounding box and compare it against
    enrolled_embeddings using cosine similarity (top-2 average).
    Returns (face_status, similarity) where face_status is 'owner', 'unknown',
    or 'no_face'. Never raises; on failure returns ('no_face', 0.0).
    """
    results = match_faces_to_person_boxes(image_bgr, [box_xyxy], enrolled_embeddings)
    return results[0] if results else ("no_face", 0.0)
