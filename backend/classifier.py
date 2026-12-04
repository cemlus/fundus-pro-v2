"""
Fundus disease classifier: the trained 5-class ensemble from
ocular_disease_classifier_v2_deglared_test.ipynb, served on CPU.

Ported from the notebook's own inference code (cells [13] preprocessing,
[26] model definition, [53] load_ensemble / predict_detailed) so a photo goes
through exactly the pipeline the models were trained and evaluated with:

    circular crop -> CLAHE (L in LAB) -> aspect-preserving pad to 512
    -> per-model resize (384) -> ImageNet normalise
    -> TTA (none / hflip / vflip / hvflip) -> softmax(logits / T)
    -> weighted ensemble average

Weights live in backend/models/ (gitignored):
    checkpoints/<model>_best.pt     state_dict under "model"
    final_test_predictions.npz      keys, ensemble weights, temperatures

Env knobs:
    CLASSIFIER_MODELS_DIR   default: <this dir>/models
    CLASSIFIER_MODELS       comma list subset, e.g. "swinv2_base,maxvit_base"
    CLASSIFIER_TTA          "none" (default, 1 pass/model, ~20 s/image on a laptop CPU)
                            or "full" (4 flips/model as in the notebook, ~4x slower)
"""
from __future__ import annotations

import math
import os
import threading
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np

# ── Constants copied from the notebook's CFG ─────────────────────────────────
CLASS_NAMES = ["Diabetic Retinopathy", "Glaucoma", "Healthy", "Macular Scar", "Myopia"]
NUM_CLASSES = len(CLASS_NAMES)
CACHE_SIZE = 512                 # CFG["data"]["cache_size"]
CLAHE_CLIP = 2.0                 # CFG["preprocess"]["clahe_clip"]
TTA_FULL = ["none", "hflip", "vflip", "hvflip"]   # CFG["eval"]["tta"]
LOW_CONF = 0.60                  # notebook section 13: below this = "uncertain"
IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], np.float32)

MODEL_ZOO = {  # notebook MODEL_ZOO, only what inference needs
    "convnextv2_base": dict(timm_name="convnextv2_base.fcmae_ft_in22k_in1k_384", img_size=384),
    "swinv2_base": dict(timm_name="swinv2_base_window12to24_192to384.ms_in22k_ft_in1k", img_size=384),
    "maxvit_base": dict(timm_name="maxvit_base_tf_384.in21k_ft_in1k", img_size=384),
}
DEFAULT_KEYS = ["convnextv2_base", "swinv2_base", "maxvit_base"]


# ══════════════════════════════════════════════════════════════════════════════
# Preprocessing (notebook cell [13]) — RGB uint8 in, RGB uint8 out
# ══════════════════════════════════════════════════════════════════════════════
def circular_crop(image: np.ndarray, tol: int = 12) -> np.ndarray:
    """Crop to the bounding box of the retinal disc, dropping the dark surround."""
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    mask = gray > tol
    if mask.mean() < 0.02:
        return image
    rows, cols = np.any(mask, axis=1), np.any(mask, axis=0)
    y0, y1 = np.where(rows)[0][[0, -1]]
    x0, x1 = np.where(cols)[0][[0, -1]]
    out = image[y0:y1 + 1, x0:x1 + 1]
    return out if out.size else image


def apply_clahe(image: np.ndarray, clip: float = 2.0, grid: Tuple[int, int] = (8, 8)) -> np.ndarray:
    lab = cv2.cvtColor(image, cv2.COLOR_RGB2LAB)
    l, a, b = cv2.split(lab)
    l = cv2.createCLAHE(clipLimit=clip, tileGridSize=grid).apply(l)
    return cv2.cvtColor(cv2.merge([l, a, b]), cv2.COLOR_LAB2RGB)


def preprocess_fundus(image: np.ndarray) -> np.ndarray:
    # CFG["preprocess"]: circular_crop=True, ben_graham=False, clahe=True
    return apply_clahe(circular_crop(image), CLAHE_CLIP)


def square_pad_resize(image: np.ndarray, size: int) -> np.ndarray:
    """Resize the long side to `size` and pad to square, preserving aspect ratio."""
    h, w = image.shape[:2]
    s = size / max(h, w)
    nh, nw = int(round(h * s)), int(round(w * s))
    interp = cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC
    image = cv2.resize(image, (nw, nh), interpolation=interp)
    top, left = (size - nh) // 2, (size - nw) // 2
    canvas = np.zeros((size, size, 3), image.dtype)
    canvas[top:top + nh, left:left + nw] = image
    return canvas


def eval_transform(image: np.ndarray, size: int) -> np.ndarray:
    """Equivalent of the notebook's albumentations eval_transforms(size):
    Resize(size, size, INTER_AREA) -> Normalize(ImageNet) -> ToTensorV2 (CHW)."""
    x = cv2.resize(image, (size, size), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    x = (x - IMAGENET_MEAN) / IMAGENET_STD
    return np.ascontiguousarray(x.transpose(2, 0, 1))


# ══════════════════════════════════════════════════════════════════════════════
# Model definition (notebook cell [26]) — must match the checkpoints exactly
# ══════════════════════════════════════════════════════════════════════════════
def _build_model_classes():
    import timm
    import torch
    import torch.nn as nn

    class ECA(nn.Module):
        """Efficient Channel Attention over pooled (B, C) features."""
        def __init__(self, channels: int, gamma: int = 2, b: int = 1):
            super().__init__()
            t = int(abs((math.log2(channels) + b) / gamma))
            k = t if t % 2 else t + 1
            self.conv = nn.Conv1d(1, 1, kernel_size=k, padding=k // 2, bias=False)

        def forward(self, x):
            y = self.conv(x.unsqueeze(1)).squeeze(1)
            return x * torch.sigmoid(y)

    class FundusClassifier(nn.Module):
        """Pretrained backbone (pooled features) -> ECA -> dropout -> linear head."""
        def __init__(self, timm_name: str, num_classes: int, drop_path: float = 0.0,
                     drop_rate: float = 0.3, use_eca: bool = True):
            super().__init__()
            self.backbone = timm.create_model(timm_name, pretrained=False, num_classes=0,
                                              drop_path_rate=drop_path)
            self.n_feat = self.backbone.num_features
            self.eca = ECA(self.n_feat) if use_eca else nn.Identity()
            self.drop = nn.Dropout(drop_rate)
            self.head = nn.Linear(self.n_feat, num_classes)

        def forward(self, x):
            return self.head(self.drop(self.eca(self.backbone(x))))

    return FundusClassifier


def _clean_state_dict(sd: dict) -> dict:
    """Strip wrappers torch.compile / DataParallel add to parameter names."""
    out = {}
    for k, v in sd.items():
        for prefix in ("_orig_mod.", "module."):
            if k.startswith(prefix):
                k = k[len(prefix):]
        out[k] = v
    return out


# ══════════════════════════════════════════════════════════════════════════════
# Ensemble (notebook cell [53]: load_ensemble + predict_detailed)
# ══════════════════════════════════════════════════════════════════════════════
class EnsemblePredictor:
    def __init__(self, models_dir: Path, keys: Optional[List[str]] = None, tta: str = "none"):
        import torch
        import torch.nn.functional as F
        self._torch, self._F = torch, F

        ckpt_dir = models_dir / "checkpoints"
        npz = models_dir / "final_test_predictions.npz"
        if npz.exists():
            d = np.load(npz, allow_pickle=False)
            all_keys = [str(k) for k in d["keys"]]
            all_w = dict(zip(all_keys, np.asarray(d["weights"], dtype=np.float64)))
            all_t = dict(zip(all_keys, (float(t) for t in d["temps"])))
            self.weights_source = npz.name
        else:  # same fallback as the notebook: equal weights, T = 1
            all_keys = [k for k in DEFAULT_KEYS if (ckpt_dir / f"{k}_best.pt").exists()]
            all_w = {k: 1.0 for k in all_keys}
            all_t = {k: 1.0 for k in all_keys}
            self.weights_source = "equal (npz missing)"

        keys = [k for k in (keys or all_keys) if k in all_keys]
        if not keys:
            raise FileNotFoundError(f"no usable checkpoints under {ckpt_dir}")
        w = np.array([all_w[k] for k in keys], dtype=np.float64)
        self.keys = keys
        self.weights = w / w.sum()           # renormalise if a subset was chosen
        self.temps = {k: all_t[k] for k in keys}
        self.tta = TTA_FULL if tta == "full" else ["none"]

        FundusClassifier = _build_model_classes()
        self.models = {}
        for k in keys:
            ck = ckpt_dir / f"{k}_best.pt"
            if not ck.exists():
                raise FileNotFoundError(f"missing checkpoint: {ck}")
            # weights_only=False: the checkpoint also stores numpy metrics and a spec
            # dict (as in the notebook). These are the project's own trusted files.
            st = torch.load(ck, map_location="cpu", weights_only=False)
            m = FundusClassifier(MODEL_ZOO[k]["timm_name"], NUM_CLASSES)
            m.load_state_dict(_clean_state_dict(st["model"]))
            self.models[k] = m.eval()

    def predict(self, rgb: np.ndarray) -> Tuple[np.ndarray, Dict[str, np.ndarray]]:
        """RGB uint8 image -> (ensemble probs, {model: probs})."""
        torch, F = self._torch, self._F
        img = square_pad_resize(preprocess_fundus(rgb), CACHE_SIZE)
        per_model = {}
        with torch.inference_mode():
            for k in self.keys:
                x = torch.from_numpy(eval_transform(img, MODEL_ZOO[k]["img_size"])).unsqueeze(0)
                logits = 0
                for t in self.tta:
                    xi = x
                    if t in ("hflip", "hvflip"):
                        xi = torch.flip(xi, dims=[3])
                    if t in ("vflip", "hvflip"):
                        xi = torch.flip(xi, dims=[2])
                    logits = logits + self.models[k](xi).float()
                p = F.softmax(logits / len(self.tta) / self.temps[k], dim=-1)[0].numpy()
                per_model[k] = p
        ens = sum(w * per_model[k] for w, k in zip(self.weights, self.keys))
        return ens / ens.sum(), per_model


# ══════════════════════════════════════════════════════════════════════════════
# Service wrapper: background loading, thread-safe inference, JSON-ready output
# ══════════════════════════════════════════════════════════════════════════════
class ClassifierService:
    def __init__(self):
        self.models_dir = Path(os.environ.get(
            "CLASSIFIER_MODELS_DIR", Path(__file__).parent / "models"))
        keys_env = os.environ.get("CLASSIFIER_MODELS", "").strip()
        self.requested_keys = [k.strip() for k in keys_env.split(",") if k.strip()] or None
        self.tta_mode = os.environ.get("CLASSIFIER_TTA", "none").strip().lower()
        self.predictor: Optional[EnsemblePredictor] = None
        self.error: Optional[str] = None
        self.load_seconds: Optional[float] = None
        self._loaded = threading.Event()
        self._infer_lock = threading.Lock()   # one inference at a time: bounds RAM

    def start_loading(self) -> None:
        threading.Thread(target=self._load, name="classifier-load", daemon=True).start()

    def _load(self) -> None:
        t0 = time.time()
        try:
            self.predictor = EnsemblePredictor(self.models_dir, self.requested_keys, self.tta_mode)
            self.load_seconds = round(time.time() - t0, 1)
            print(f"[classifier] loaded {self.predictor.keys} in {self.load_seconds}s "
                  f"(weights: {self.predictor.weights_source}, tta={len(self.predictor.tta)})")
        except Exception as e:  # missing torch/timm/weights must not take the API down
            self.error = f"{type(e).__name__}: {e}"
            print(f"[classifier] unavailable — {self.error}")
        finally:
            self._loaded.set()

    def status(self) -> dict:
        if not self._loaded.is_set():
            return {"available": False, "state": "loading"}
        if self.predictor is None:
            return {"available": False, "state": "error", "reason": self.error}
        p = self.predictor
        return {
            "available": True, "state": "ready", "models": p.keys,
            "weights": {k: round(float(w), 4) for k, w in zip(p.keys, p.weights)},
            "weightsSource": p.weights_source, "tta": len(p.tta),
            "loadSeconds": self.load_seconds,
        }

    def classify(self, rgb: np.ndarray, wait_seconds: float = 180.0) -> dict:
        """Always returns a dict with a 'status' key; never raises."""
        if not self._loaded.wait(wait_seconds):
            return {"status": "unavailable", "reason": "classifier is still loading, try again shortly"}
        if self.predictor is None:
            return {"status": "unavailable", "reason": f"classifier not loaded ({self.error})"}
        try:
            t0 = time.time()
            with self._infer_lock:
                probs, per_model = self.predictor.predict(rgb)
            order = np.argsort(probs)[::-1]
            top, second = int(order[0]), int(order[1])
            votes = {k: CLASS_NAMES[int(np.argmax(p))] for k, p in per_model.items()}
            return {
                "status": "done",
                "probs": {c: round(float(p), 4) for c, p in zip(CLASS_NAMES, probs)},
                "top": CLASS_NAMES[top],
                "topProb": round(float(probs[top]), 4),
                "second": CLASS_NAMES[second],
                "margin": round(float(probs[top] - probs[second]), 4),
                "uncertain": bool(probs[top] < LOW_CONF),
                "modelsAgree": len(set(votes.values())) == 1,
                "votes": votes,
                "models": self.predictor.keys,
                "tta": len(self.predictor.tta),
                "seconds": round(time.time() - t0, 2),
            }
        except Exception as e:
            return {"status": "failed", "reason": f"{type(e).__name__}: {e}"}


classifier_service = ClassifierService()
