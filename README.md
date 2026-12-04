# In-Hand Ophthalmoscope — Fundus Pro

A low-cost retinal screening system built around an ordinary smartphone. A handheld indirect
ophthalmoscope (a 20D lens in a 3D-printed tube, with the phone's camera and torch) photographs the
back of a dilated eye. This app captures those photographs, removes glare and classifies each image
into one of five conditions: **Diabetic Retinopathy, Glaucoma, Healthy, Macular Scar and Myopia**.

## Purpose

Screening for diabetic retinopathy, glaucoma and other retinal disease needs a colour photograph of
the fundus. Tabletop fundus cameras cost tens of thousands of US dollars and are found mostly in
large eye hospitals, so in India much retinal disease is found only after some vision has already
been lost. Smartphone attachments bring the cost down but add glare, which can look like the very
lesions being screened for, and someone still has to read the pictures.

The goal of this project is a complete, low-cost screening pipeline that a non-specialist can use
where the patient is: a handheld device that takes readable fundus photographs, a glare-removal step
that does not invent retina that is not there, and an AI classifier that helps a doctor decide whether
to refer, all driven by an app that keeps working when the network does not.

> **Screening aid only.** The system shows probabilities for a doctor to review. It does not make a
> diagnosis, and the classifier has not been validated on smartphone photographs.

## Team

Capstone Project (CPG 2026-97), BE Computer Science and Engineering, Final Year,
Computer Science and Engineering Department, Thapar Institute of Engineering and Technology, Patiala.

| Roll No.  | Name              |
|-----------|-------------------|
| 102316004 | Aryan Thakur      |
| 102316091 | Sahil Kumar       |
| 102316102 | Prithvi Ahuja     |
| 102316106 | Chaitanya Chouhan |
| 102316117 | Siddhant Bhardwaj |

**Mentors**

- Dr. Deep Mann, Assistant Professor, CSED, TIET Patiala
- Dr. Vinay Arora, Associate Professor, CSED, TIET Patiala

## Tech stack

**Mobile app** (`src/`, `App.tsx`)

| Area | Technology |
|---|---|
| Framework | Expo SDK 58, React Native 0.88 (New Architecture), React 19.3, TypeScript |
| Build | EAS Build with `expo-dev-client` (development builds; not Expo Go) |
| Camera | `react-native-vision-camera` 5 (with `react-native-nitro-modules` / `react-native-nitro-image`) |
| Gallery import | `expo-image-picker`, `expo-image-manipulator` (converts HEIC/PNG/WebP to JPEG) |
| Local storage | `expo-sqlite` (patients, sessions, captures, upload queue), `react-native-fs` / `expo-file-system` for image files |
| State | `zustand` |
| Navigation | React Navigation 7 (native stack) |
| UI | `react-native-reanimated`, `react-native-gesture-handler`, custom design system in `src/components` and `src/theme` |
| Cloud sync | Supabase (`@supabase/supabase-js`): storage bucket `fundus-images` and `captures` table; `@react-native-community/netinfo` for connectivity |
| Export | `expo-media-library` (save an image to the phone gallery) |

**Backend** (`backend/`, `deglare_pipeline.py`)

| Area | Technology |
|---|---|
| API | Python 3.10, FastAPI, Uvicorn |
| Glare removal | OpenCV + NumPy (`deglare_pipeline.py`): physics-based deglaring with an "honesty gate" |
| Classifier | PyTorch (CPU) + `timm` 1.0.30: ensemble of ConvNeXt V2-Base, Swin V2-Base and MaxViT-Base at 384 px, each with an ECA attention head |

## How it works

```mermaid
flowchart LR
    A[Register patient] --> B[Start session<br/>choose eye OS/OD]
    B --> C1[Capture with camera]
    B --> C2[Import from gallery]
    C1 --> D[ingestCapture:<br/>save JPEG + SQLite row]
    C2 --> D
    D --> E[POST /api/analyze]
    E --> F[Deglare + honesty gate]
    F -->|reject| G[Not classified:<br/>recapture]
    F -->|ok / review| H[5-class ensemble]
    H --> I[Review screen:<br/>enhanced image + classification]
    I --> J[Optional: queue for<br/>Supabase sync / export]
```

### 1. Patients and sessions
`PatientDetailsScreen` registers a patient (name, gender, date of birth, optional MRN/ID, notes) in
SQLite. A blank MRN is stored as `NULL`, and a duplicate MRN is rejected instead of overwriting the
existing patient. A session is then opened for that patient on `SessionScreen`, where the operator
picks the eye (OS, left / OD, right).

### 2. Capture
Images enter the app in one of two ways, both handled by `src/services/CaptureService.ts`:

- **Camera** (`CameraScreen`): live VisionCamera preview with an alignment reticle, torch and zoom
  (up to 5×). The camera opens on the eye selected in the session.
- **Gallery import** (Session screen button or the camera dock): one photo picked with
  `expo-image-picker`. Images under 256 px on the short side are rejected and non-JPEG files are
  converted to JPEG. The original file is copied, never moved, and its name, size and EXIF capture
  time are recorded.

Both paths go through `ingestCapture()`, which saves the file under app storage, writes the capture
row to SQLite, adds it to the session in the Zustand store and queues it for analysis. Camera and
gallery images are therefore processed identically.

### 3. Analysis (`AIEnhancementService` → `POST /api/analyze`)
The app sends the image (base64) to the backend in a single request, with a 180 s timeout:

1. **Resize.** Images larger than 1600 px on the long side are downscaled first (`ANALYZE_MAX_SIDE`).
   Glare removal on a full 12 MP photo takes minutes, and the classifier works at 512 px anyway.
2. **Glare removal** (`deglare_pipeline.process_one`). The retina is found by colour (the one large
   orange region), stray-light haze is subtracted, glare spots that still contain detail are corrected
   using the dichromatic reflection model, and burnt-out spots are filled with Telea inpainting.
3. **Honesty gate.** Inpainting invents pixels, so if the filled area covers more than 8% of the
   retinal disc or more than 25% of the macular zone the image is marked `reject`, and a large but
   acceptable repair is marked `review`. Rejected images are **not classified**.
4. **Classification** (`backend/classifier.py`) of the cleaned image: circular crop → CLAHE on the L
   channel → pad to 512 px → resize to 384 px → ImageNet normalisation, then each of the three models
   gives temperature-scaled softmax probabilities, combined with the ensemble weights from
   `final_test_predictions.npz`. A top probability below 60% is flagged as uncertain.

The response contains the enhanced image, the glare report and the classification. The app saves
the enhanced image next to the original and stores the verdict, report and classification on the
capture.

### 4. Review
`ImageReviewScreen` switches between the RAW and AI-enhanced images (with rotate, flip and
centre-crop tools), the capture metadata, and an **AI Disease Classification** card with the most likely
condition, a probability bar for each of the five classes, and a Retry button. The session list shows
the top class next to each capture.

### 5. Sync and export
From the review screen a capture can be queued for cloud sync. `UploadService` processes the SQLite
upload queue when NetInfo reports a connection: it uploads the raw and enhanced images to the
Supabase `fundus-images` bucket and upserts the capture row into the `captures` table, retrying up to
3 times before marking it failed. Failed uploads can be retried from Settings. Images can also be
exported to the phone gallery.

### Backend API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/analyze` | Glare removal + classification. Body: `{ "imageBase64": "..." }`. Returns `enhancedBase64`, `report` and `classification`. |
| `POST` | `/api/enhance/glare` | Glare removal only (kept for older app builds). |
| `GET` | `/` | Health check, including classifier status (`loading` / `ready` / `error`). |

`classification.status` is `done`, `skipped` (glare rejected), `unavailable` (model not loaded) or
`failed`. The model loads in a background thread at startup (~30 s), so glare removal works
immediately and `/api/analyze` waits for the model if needed.

## Project structure

```
├── App.tsx, index.ts           App entry
├── app.json, eas.json          Expo and EAS build configuration
├── src/
│   ├── screens/                Splash, Home, PatientDetails, Session, Camera, ImageReview, Gallery, Settings
│   ├── services/               CaptureService, AIEnhancementService, UploadService, FileService,
│   │                           MediaLibraryService, SupabaseClient
│   ├── database/               SQLiteService (schema, migrations, queries)
│   ├── components/             Design-system components incl. ClassificationCard
│   ├── store/                  Zustand store
│   ├── models/                 Shared types
│   ├── constants/config.ts     Backend URL resolution
│   ├── navigation/, theme/, utils/
├── backend/
│   ├── main.py                 FastAPI app
│   ├── classifier.py           Ensemble loading and inference
│   ├── requirements.txt
│   └── models/                 Model weights (gitignored; see setup)
├── deglare_pipeline.py         Glare-removal pipeline (also usable as a batch CLI)
├── deglare_pipeline.ipynb      Glare-removal notebook
└── ocular_disease_classifier_v2_deglared_test.ipynb   Classifier training / evaluation notebook
```

## Setup

### Requirements

- Node.js and npm, and an [Expo](https://expo.dev) account with `eas-cli`
- An Android phone with a development build installed (the app uses native modules, so Expo Go cannot run it)
- Python 3.10 for the backend
- The trained weights archive `outputs_v2.zip`

### Backend

```bash
cd backend
python -m venv venv
venv\Scripts\activate                # Windows (source venv/bin/activate on macOS/Linux)
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements.txt
```

Extract these files from `outputs_v2.zip` into `backend/models/` (the `*_smoke_best.pt` checkpoint is
not used):

```
backend/models/
├── checkpoints/
│   ├── convnextv2_base_best.pt
│   ├── swinv2_base_best.pt
│   └── maxvit_base_best.pt
└── final_test_predictions.npz
```

Start the server (listens on all interfaces, port 8000):

```bash
npm run start:backend
# or: cd backend && venv\Scripts\python.exe -m uvicorn main:app --host 0.0.0.0 --port 8000
```

Wait for `[classifier] loaded [...]` in the log. On a laptop CPU, one image takes roughly 20 s to
classify, plus glare removal.

### Mobile app

```bash
npm install
eas build --profile development -p android   # once, and again after any native dependency change
npx expo start                               # then open the project in the development build
```

Create a `.env` file in the project root:

```bash
EXPO_PUBLIC_SUPABASE_URL=...
EXPO_PUBLIC_SUPABASE_ANON_KEY=...
# Optional: backend URL. Required for release builds or when Metro runs in --tunnel mode.
EXPO_PUBLIC_API_URL=http://<laptop-ip>:8000
```

In development the app finds the backend on its own: it uses the address of the laptop running Metro,
on port 8000. The phone and the laptop must be on the same network; some campus and office Wi-Fi
networks block device-to-device traffic, in which case a phone hotspot works.

### Configuration

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `EXPO_PUBLIC_API_URL` | app | Metro host `:8000` in dev | Backend base URL |
| `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` | app | — | Cloud sync |
| `ANALYZE_MAX_SIDE` | backend | `1600` | Downscale limit before deglaring (0 = off) |
| `CLASSIFIER_TTA` | backend | `none` | `full` = average 4 flipped views (about 4× slower) |
| `CLASSIFIER_MODELS` | backend | all three | Comma-separated subset, e.g. `swinv2_base,maxvit_base` |
| `CLASSIFIER_MODELS_DIR` | backend | `backend/models` | Location of the weights |

## Development notes

- Patient data lives only in the on-device SQLite database and app storage. Install new development
  builds **over** the existing app; uninstalling deletes all local data.
- `src/utils/demoOverrides.ts` replaces the model's classification with a fixed result for two demo
  patient names. It is active in development builds only (`__DEV__`); release builds always show the
  real model output.
