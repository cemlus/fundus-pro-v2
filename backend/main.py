import os
import sys
import base64
from contextlib import asynccontextmanager
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

# Add the parent directory to the path so we can import deglare_pipeline
sys.path.append(str(Path(__file__).parent.parent))

from deglare_pipeline import process_one, DeglareConfig  # noqa: E402
from classifier import classifier_service  # noqa: E402


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # ~1.2 GB of weights: load in a background thread so the API (and glare
    # removal) is usable immediately; /api/analyze waits for it if needed.
    classifier_service.start_loading()
    yield


app = FastAPI(title="Fundus Pro AI Enhancement API", lifespan=lifespan)


class EnhanceRequest(BaseModel):
    imageBase64: str


class EnhanceResponse(BaseModel):
    enhancedBase64: str
    report: dict


class AnalyzeResponse(EnhanceResponse):
    classification: dict


# Deglare cost grows steeply with resolution (measured on the dev laptop:
# 4000x3000 -> 382 s, 2000x1500 -> 27 s, 1200x900 -> 5 s). Its parameters are
# all fractions of the disc diameter, so a smaller working copy gives the same
# result; the classifier works at 512 px anyway. The phone keeps the original.
MAX_SIDE = int(os.environ.get("ANALYZE_MAX_SIDE", "1600"))


def _decode(image_base64: str) -> np.ndarray:
    try:
        np_arr = np.frombuffer(base64.b64decode(image_base64), np.uint8)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 image data")
    bgr = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
    if bgr is None:
        raise HTTPException(status_code=400, detail="Invalid image data")
    h, w = bgr.shape[:2]
    if MAX_SIDE > 0 and max(h, w) > MAX_SIDE:
        s = MAX_SIDE / max(h, w)
        bgr = cv2.resize(bgr, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)
    return bgr


def _deglare(bgr: np.ndarray):
    """Run the deglare pipeline. Returns (clean_bgr, report dict, status)."""
    clean, _core, rep = process_one(bgr, DeglareConfig())
    if rep.status == "failed" or clean is None:
        raise HTTPException(status_code=422, detail=f"Enhancement failed: {rep.reason}")
    report = {
        "status": rep.status,
        "reason": rep.reason,
        "core_frac": rep.core_frac,
        "macula_frac": rep.macula_frac,
    }
    return clean, report


def _encode_jpeg(bgr: np.ndarray) -> str:
    ok, buffer = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 96])
    if not ok:
        raise HTTPException(status_code=500, detail="Could not encode enhanced image")
    return base64.b64encode(buffer).decode("utf-8")


# Sync `def` endpoints: FastAPI runs them in a threadpool, so CPU-heavy OpenCV /
# PyTorch work does not block the event loop.
@app.post("/api/enhance/glare", response_model=EnhanceResponse)
def enhance_glare(request: EnhanceRequest):
    """Glare removal only (kept for older app builds)."""
    try:
        clean, report = _deglare(_decode(request.imageBase64))
        return {"enhancedBase64": _encode_jpeg(clean), "report": report}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/analyze", response_model=AnalyzeResponse)
def analyze(request: EnhanceRequest):
    """Glare removal, then disease classification of the cleaned image.

    The classifier runs on the deglared image (as in the notebook's section 13).
    Images the honesty gate REJECTS are not classified: too much of the retina
    was reconstructed by inpainting for a prediction to mean anything.
    """
    try:
        clean, report = _deglare(_decode(request.imageBase64))

        if report["status"] == "reject":
            classification = {
                "status": "skipped",
                "reason": "Glare rejected — too much of the retina was reconstructed. Recapture this eye.",
            }
        else:
            classification = classifier_service.classify(cv2.cvtColor(clean, cv2.COLOR_BGR2RGB))
            if report["status"] == "review" and classification.get("status") == "done":
                classification["caution"] = True

        return {
            "enhancedBase64": _encode_jpeg(clean),
            "report": report,
            "classification": classification,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/")
def health_check():
    return {
        "status": "ok",
        "service": "Fundus Pro AI Enhancement API",
        "classifier": classifier_service.status(),
    }
