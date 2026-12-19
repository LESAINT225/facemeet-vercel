"""Service facial sans état : il ne stocke rien, ne connaît ni la base ni les utilisateurs.
 POST /v1/photo   {image_url}  -> visages (embeddings 512-d) + miniature JPEG (base64)
 POST /v1/selfie  {image_b64}  -> embedding du visage principal
Protégé par la clé X-Service-Key. image_url doit pointer vers un hôte de ALLOWED_HOSTS (anti-SSRF)."""
import base64
import hmac
import io
import os
import threading
from urllib.parse import urlparse

import httpx
import numpy as np
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps
from pydantic import BaseModel

import faces

Image.MAX_IMAGE_PIXELS = 150_000_000
SERVICE_KEY = os.environ.get("FACE_SERVICE_KEY", "")
ALLOWED_HOSTS = {h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip()}
ALLOW_HTTP = os.environ.get("ALLOW_HTTP", "0") == "1"  # tests locaux uniquement
MAX_DOWNLOAD = 60 * 1024 * 1024

if len(SERVICE_KEY) < 16:
    raise SystemExit("FACE_SERVICE_KEY (16 caractères minimum) est obligatoire")
if not ALLOWED_HOSTS:
    raise SystemExit("ALLOWED_HOSTS est obligatoire (ex: abcdefgh.supabase.co)")

app = FastAPI(title="FaceMeet face service", docs_url=None, redoc_url=None, openapi_url=None)
threading.Thread(target=faces.warmup, daemon=True).start()


def auth(key: str | None):
    if not key or not hmac.compare_digest(key.encode(), SERVICE_KEY.encode()):
        raise HTTPException(401, "clé de service invalide")


def to_bgr(im: Image.Image) -> np.ndarray:
    return np.asarray(im)[:, :, ::-1].copy()


@app.get("/healthz")
def healthz():
    return {"ok": True, "model_loaded": faces._app is not None}


class PhotoIn(BaseModel):
    image_url: str


@app.post("/v1/photo")
def photo(body: PhotoIn, x_service_key: str | None = Header(default=None)):
    auth(x_service_key)
    u = urlparse(body.image_url)
    if (u.scheme != "https" and not (ALLOW_HTTP and u.scheme == "http")) or (u.hostname or "").lower() not in ALLOWED_HOSTS:
        raise HTTPException(400, "URL non autorisée")
    buf = io.BytesIO()
    with httpx.Client(timeout=40, follow_redirects=False) as c, c.stream("GET", body.image_url) as r:
        if r.status_code != 200:
            raise HTTPException(502, f"téléchargement impossible ({r.status_code})")
        for chunk in r.iter_bytes(1 << 20):
            buf.write(chunk)
            if buf.tell() > MAX_DOWNLOAD:
                raise HTTPException(413, "image trop volumineuse")
    try:
        with Image.open(io.BytesIO(buf.getvalue())) as im:
            if im.format not in ("JPEG", "PNG", "WEBP"):
                raise ValueError
            im = ImageOps.exif_transpose(im).convert("RGB")
    except Exception:
        raise HTTPException(415, "image illisible ou format non supporté")
    w, h = im.size
    th = im.copy(); th.thumbnail((900, 900))
    tb = io.BytesIO(); th.save(tb, "JPEG", quality=82)
    det = im.copy(); det.thumbnail((2200, 2200))
    found = faces.extract(to_bgr(det))
    return {"width": w, "height": h, "thumb_b64": base64.b64encode(tb.getvalue()).decode(),
            "faces": [{"embedding": [round(float(x), 6) for x in f["embedding"]], "bbox": f["bbox"], "score": f["score"]}
                      for f in found]}


class SelfieIn(BaseModel):
    image_b64: str


@app.post("/v1/selfie")
def selfie(body: SelfieIn, x_service_key: str | None = Header(default=None)):
    auth(x_service_key)
    try:
        raw = base64.b64decode(body.image_b64.split(",")[-1], validate=False)
        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((1280, 1280))
    except Exception:
        return JSONResponse({"code": "bad_image"}, status_code=422)
    try:
        emb = faces.selfie_embedding(to_bgr(im))
    except faces.NoFace:
        return JSONResponse({"code": "no_face"}, status_code=422)
    except faces.MultipleFaces:
        return JSONResponse({"code": "multiple_faces"}, status_code=422)
    except faces.LowQuality:
        return JSONResponse({"code": "low_quality"}, status_code=422)
    return {"embedding": [round(float(x), 6) for x in emb]}
