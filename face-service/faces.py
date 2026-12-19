"""Détection de visages + embeddings ArcFace (InsightFace buffalo_l). Sans état."""
import os
import threading

import numpy as np

DET_SIZE = int(os.environ.get("DET_SIZE", "960"))
_app = None
_load_lock = threading.Lock()
_infer_lock = threading.Lock()  # une inférence à la fois (CPU)


class NoFace(Exception): ...
class MultipleFaces(Exception): ...
class LowQuality(Exception): ...


def _model():
    global _app
    if _app is None:
        with _load_lock:
            if _app is None:
                from insightface.app import FaceAnalysis
                app = FaceAnalysis(name="buffalo_l", providers=["CPUExecutionProvider"],
                                   allowed_modules=["detection", "recognition"])
                app.prepare(ctx_id=-1, det_size=(DET_SIZE, DET_SIZE))
                _app = app
    return _app


def warmup():
    _model()


def _run(img_bgr):
    with _infer_lock:
        return _model().get(img_bgr)


def extract(img_bgr, min_score=0.5, min_px=24):
    h, w = img_bgr.shape[:2]
    out = []
    for f in _run(img_bgr):
        x1, y1, x2, y2 = [float(v) for v in f.bbox]
        if f.det_score < min_score or (x2 - x1) < min_px:
            continue
        out.append({"embedding": f.normed_embedding.astype(np.float32),
                    "bbox": [round(x1 / w, 4), round(y1 / h, 4), round(x2 / w, 4), round(y2 / h, 4)],
                    "score": float(f.det_score)})
    return out


def selfie_embedding(img_bgr):
    faces = _run(img_bgr)
    if not faces:
        raise NoFace()
    area = lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1])  # noqa: E731
    faces = sorted(faces, key=area, reverse=True)
    best = faces[0]
    if len(faces) > 1 and area(faces[1]) > 0.45 * area(best):
        raise MultipleFaces()
    if best.det_score < 0.6 or (best.bbox[2] - best.bbox[0]) < 80:
        raise LowQuality()
    return best.normed_embedding.astype(np.float32)
