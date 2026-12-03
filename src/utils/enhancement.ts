import { CaptureImage, ClassificationResult } from '../models/types';

export const parseClassification = (capture: CaptureImage): ClassificationResult | null => {
  if (!capture.classification) return null;
  try {
    return JSON.parse(capture.classification);
  } catch {
    return null;
  }
};

export interface EnhancementBadge {
  status: string; // StatusBadge status key
  label?: string;
}

export interface GlareReport {
  status?: string;
  reason?: string;
  core_frac?: number;
  macula_frac?: number;
}

/**
 * Badge for a capture's enhancement state. A finished enhancement that the
 * deglare honesty gate flagged is NOT shown as a plain "Enhanced".
 */
export const getEnhancementBadge = (capture: CaptureImage): EnhancementBadge => {
  if (capture.enhancementStatus !== 'done') {
    return { status: capture.enhancementStatus };
  }
  if (capture.enhancementVerdict === 'reject') {
    return { status: 'low_quality', label: 'Glare Rejected' };
  }
  if (capture.enhancementVerdict === 'review') {
    return { status: 'glare', label: 'Needs Review' };
  }
  return { status: 'enhanced' };
};

export const parseGlareReport = (capture: CaptureImage): GlareReport | null => {
  if (!capture.enhancementReport) return null;
  try {
    return JSON.parse(capture.enhancementReport);
  } catch {
    return null;
  }
};

export const formatPercent = (frac?: number): string =>
  typeof frac === 'number' ? `${(frac * 100).toFixed(1)}%` : '—';
