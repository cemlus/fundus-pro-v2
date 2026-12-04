export interface Patient {
  id: string;
  name: string;
  gender: string;
  dob: string; // ISO string
  createdAt: string; // ISO string
  patientId?: string; // Optional external ID
  notes?: string;
}

export interface Session {
  id: string;
  patientId: string;
  createdAt: string; // ISO string
  updatedAt: string; // ISO string
  notes?: string;
}

export type EyeSide = 'left' | 'right';
export type UploadStatus = 'not_queued' | 'queued' | 'uploaded' | 'failed';
export type EnhancementStatus = 'not_started' | 'queued' | 'processing' | 'done' | 'failed';

/**
 * Honesty-gate verdict from the deglare pipeline (backend report.status).
 * 'review' = large repair, 'reject' = glare too large / on the macula —
 * the enhanced image contains substantial inpainted (invented) retina.
 */
export type EnhancementVerdict = 'ok' | 'review' | 'reject';

/** Disease classes of the trained ensemble, in model output order. */
export const DISEASE_CLASSES = [
  'Diabetic Retinopathy',
  'Glaucoma',
  'Healthy',
  'Macular Scar',
  'Myopia',
] as const;
export type DiseaseClass = (typeof DISEASE_CLASSES)[number];

/** Result of the backend classifier (POST /api/analyze → classification). */
export interface ClassificationResult {
  /** done: predicted · skipped: glare rejected · unavailable: model not loaded · failed: error */
  status: 'done' | 'skipped' | 'unavailable' | 'failed';
  reason?: string;
  probs?: Record<DiseaseClass, number>;
  top?: DiseaseClass;
  topProb?: number;
  second?: DiseaseClass;
  margin?: number;
  /** Top probability below 0.60 (the notebook's LOW_CONF). */
  uncertain?: boolean;
  modelsAgree?: boolean;
  votes?: Record<string, DiseaseClass>;
  models?: string[];
  tta?: number;
  seconds?: number;
  /** Image passed the glare gate only as 'review' (large repair). */
  caution?: boolean;
}

export interface CaptureImage {
  id: string;
  sessionId: string;
  patientId: string;
  eyeSide: EyeSide;
  rawImagePath: string;
  enhancedImagePath?: string | null;
  captureTime: string; // ISO string
  uploadStatus: UploadStatus;
  enhancementStatus: EnhancementStatus;
  enhancementVerdict?: EnhancementVerdict | null;
  enhancementReport?: string | null; // JSON string of the backend glare report
  classification?: string | null; // JSON string of ClassificationResult
  qualityScore?: number;
  notes?: string;
  metadata?: string; // JSON string of camera metadata
}

export interface UploadQueueItem {
  id: string;
  imageId: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  retryCount: number;
  lastAttemptAt?: string;
  errorMessage?: string;
}
