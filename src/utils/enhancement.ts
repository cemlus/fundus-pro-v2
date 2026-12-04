import { CaptureImage, ClassificationResult } from '../models/types';

export const parseClassification = (capture: CaptureImage): ClassificationResult | null => {
  if (!capture.classification) return null;
  try {
    return JSON.parse(capture.classification);
  } catch {
    return null;
  }
};

export const formatPercent = (frac?: number): string =>
  typeof frac === 'number' ? `${(frac * 100).toFixed(1)}%` : '—';
