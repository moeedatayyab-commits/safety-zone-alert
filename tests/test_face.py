"""
Unit tests for face recognition fixes (Part A) using synthetic non-real-person fixtures.
"""

from pathlib import Path
import unittest

import cv2
import numpy as np

from app.face import (
    FACE_MARGIN_REQUIRED,
    FACE_MATCH_THRESHOLD,
    MIN_FACE_DET_SCORE,
    MIN_FACE_PIXELS,
    cosine_similarity,
    extract_single_face_embedding,
    match_faces_to_person_boxes,
)

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
FACE_A_PATH = FIXTURES_DIR / "sample_face_a.jpg"
FACE_B_PATH = FIXTURES_DIR / "sample_face_b.jpg"


def _make_person_scene(face_img: np.ndarray, canvas_w: int = 480, canvas_h: int = 640) -> tuple[np.ndarray, tuple[float, float, float, float]]:
    """Place a portrait image inside the upper half of a synthetic person bounding box."""
    scene = np.full((canvas_h, canvas_w, 3), 230, dtype=np.uint8)
    fh, fw = face_img.shape[:2]
    x_offset = (canvas_w - fw) // 2
    y_offset = 40
    scene[y_offset : y_offset + fh, x_offset : x_offset + fw] = face_img
    # Person box spans from head (y=30) to feet (y=600), so face center is in upper 60%
    person_box = (float(x_offset - 20), 30.0, float(x_offset + fw + 20), 600.0)
    return scene, person_box


class TestFaceRecognition(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.face_a = cv2.imread(str(FACE_A_PATH))
        cls.face_b = cv2.imread(str(FACE_B_PATH))
        assert cls.face_a is not None, f"Missing fixture: {FACE_A_PATH}"
        assert cls.face_b is not None, f"Missing fixture: {FACE_B_PATH}"

        emb_a1 = extract_single_face_embedding(cls.face_a)
        # Slightly brightened and shifted crop for 2nd & 3rd enrollment samples
        face_a_bright = cv2.convertScaleAbs(cls.face_a, alpha=1.05, beta=6)
        emb_a2 = extract_single_face_embedding(face_a_bright)
        face_a_pad = cv2.copyMakeBorder(cls.face_a, 8, 8, 8, 8, cv2.BORDER_REPLICATE)
        emb_a3 = extract_single_face_embedding(face_a_pad)

        cls.enrolled_a = [
            np.array(emb_a1, dtype=np.float32).reshape(1, -1),
            np.array(emb_a2, dtype=np.float32).reshape(1, -1),
            np.array(emb_a3, dtype=np.float32).reshape(1, -1),
        ]
        cls.emb_a_list = [emb_a1, emb_a2, emb_a3]
        cls.emb_b_list = extract_single_face_embedding(cls.face_b)

    def test_constants(self) -> None:
        self.assertEqual(FACE_MATCH_THRESHOLD, 0.45)
        self.assertEqual(MIN_FACE_DET_SCORE, 0.85)
        self.assertEqual(MIN_FACE_PIXELS, 48)
        self.assertEqual(FACE_MARGIN_REQUIRED, 0.05)

    def test_enroll_pairwise_consistency(self) -> None:
        self.assertGreaterEqual(cosine_similarity(self.emb_a_list[0], self.emb_a_list[1]), 0.5)
        self.assertGreaterEqual(cosine_similarity(self.emb_a_list[0], self.emb_a_list[2]), 0.5)
        self.assertLess(cosine_similarity(self.emb_a_list[0], self.emb_b_list), 0.5)

    def test_same_face_gives_owner_and_other_face_gives_unknown(self) -> None:
        scene_a, box_a = _make_person_scene(self.face_a)
        status_a, score_a = match_faces_to_person_boxes(scene_a, [box_a], self.enrolled_a)[0]
        self.assertEqual(status_a, "owner")
        self.assertGreaterEqual(score_a, FACE_MATCH_THRESHOLD)

        scene_b, box_b = _make_person_scene(self.face_b)
        status_b, score_b = match_faces_to_person_boxes(scene_b, [box_b], self.enrolled_a)[0]
        self.assertEqual(status_b, "unknown")
        self.assertLess(score_b, FACE_MATCH_THRESHOLD)

    def test_single_box_assignment_picks_smallest_box_only(self) -> None:
        scene_a, small_box = _make_person_scene(self.face_a)
        large_box = (0.0, 0.0, 480.0, 640.0)
        results = match_faces_to_person_boxes(
            scene_a, [large_box, small_box], self.enrolled_a
        )
        self.assertEqual(results[0][0], "no_face")
        self.assertEqual(results[1][0], "owner")

    def test_face_outside_upper_60_percent_returns_no_face(self) -> None:
        scene = np.full((640, 480, 3), 230, dtype=np.uint8)
        fh, fw = self.face_a.shape[:2]
        # Place face near bottom of box (y=310..630 inside box y=20..630 -> >60% down)
        scene[310 : 310 + fh, 80 : 80 + fw] = self.face_a
        box = (60.0, 20.0, 420.0, 630.0)
        status, _ = match_faces_to_person_boxes(scene, [box], self.enrolled_a)[0]
        self.assertEqual(status, "no_face")

    def test_tiny_face_returns_no_face(self) -> None:
        tiny = cv2.resize(self.face_a, (36, 36))
        scene, box = _make_person_scene(tiny)
        status, _ = match_faces_to_person_boxes(scene, [box], self.enrolled_a)[0]
        self.assertEqual(status, "no_face")

    def test_failure_never_returns_owner(self) -> None:
        empty_img = np.zeros((10, 10, 3), dtype=np.uint8)
        status, score = match_faces_to_person_boxes(empty_img, [(0.0, 0.0, 10.0, 10.0)], self.enrolled_a)[0]
        self.assertEqual(status, "no_face")
        self.assertEqual(score, 0.0)


if __name__ == "__main__":
    unittest.main()
