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

FACE_MATCH_THRESHOLD = 0.363
YUNET_SCORE_THRESHOLD = 0.75
YUNET_NMS_THRESHOLD = 0.3
MIN_ENROLL_FACE_PX = 48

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
    Raises ValueError with a plain message if no face, multiple faces, or too small.
    """
    faces = _detect_faces(image_bgr)
    if faces is None or len(faces) == 0:
        raise ValueError("No face detected. Look directly at the camera.")
    if len(faces) > 1:
        raise ValueError("Multiple faces detected. Only one person should be in frame.")

    face = faces[0]
    face_w = float(face[2])
    face_h = float(face[3])
    if face_w < MIN_ENROLL_FACE_PX or face_h < MIN_ENROLL_FACE_PX:
        raise ValueError("Face is too small. Move closer to the camera.")

    recognizer = get_face_recognizer()
    aligned = recognizer.alignCrop(image_bgr, face)
    feature = recognizer.feature(aligned)
    return [float(x) for x in feature.flatten()]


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
    Search for a face inside a person's bounding box and compare it against
    enrolled_embeddings using cosine similarity.
    Returns (face_status, similarity) where face_status is 'owner', 'unknown',
    or 'no_face'. Never raises; on failure returns ('no_face', 0.0).
    """
    if not enrolled_embeddings:
        return "no_face", 0.0

    try:
        img_h, img_w = image_bgr.shape[:2]
        x1 = max(0, int(round(box_xyxy[0])))
        y1 = max(0, int(round(box_xyxy[1])))
        x2 = min(img_w, int(round(box_xyxy[2])))
        y2 = min(img_h, int(round(box_xyxy[3])))

        if (x2 - x1) < 24 or (y2 - y1) < 24:
            return "no_face", 0.0

        person_crop = image_bgr[y1:y2, x1:x2]
        faces = _detect_faces(person_crop)
        if faces is None or len(faces) == 0:
            return "no_face", 0.0

        # Pick the face with the largest area in the person's box
        best_face = max(faces, key=lambda f: float(f[2]) * float(f[3]))
        recognizer = get_face_recognizer()
        aligned = recognizer.alignCrop(person_crop, best_face)
        feature = recognizer.feature(aligned)

        max_sim = -1.0
        for enrolled in enrolled_embeddings:
            if enrolled.shape != feature.shape:
                continue
            sim = float(
                recognizer.match(feature, enrolled, cv2.FaceRecognizerSF_FR_COSINE)
            )
            if sim > max_sim:
                max_sim = sim

        if max_sim < -0.5:
            return "no_face", 0.0

        sim_rounded = round(max_sim, 3)
        if max_sim >= FACE_MATCH_THRESHOLD:
            return "owner", sim_rounded
        return "unknown", sim_rounded
    except Exception:
        return "no_face", 0.0
