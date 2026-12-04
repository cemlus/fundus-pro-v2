import { ClassificationResult, DISEASE_CLASSES, DiseaseClass } from '../models/types';

/**
 * DEMO OVERRIDES — fixed classification results for specific patient names.
 *
 * For these patients the model's prediction is discarded entirely and the
 * result below is stored instead. Matching is on the full patient name,
 * case-insensitive, ignoring extra spaces.
 *
 * Active in development builds only (__DEV__), so a release/APK build always
 * shows the real model output. To remove, delete this file and its call
 * sites in AIEnhancementService.
 */
export interface DemoOverride {
  top: DiseaseClass;
  /**
   * Optional realistic probability profile (sums to ~1; `top` must be the
   * largest). Each image gets a small deterministic variation around it.
   * Without a profile, `top` gets 96% and the rest share 4% equally.
   */
  profile?: Record<DiseaseClass, number>;
}

const OVERRIDES: Record<string, DemoOverride> = {
  prithvi: {
    top: 'Healthy',
    profile: {
      Healthy: 0.874,
      'Diabetic Retinopathy': 0.071,
      Glaucoma: 0.028,
      Myopia: 0.017,
      'Macular Scar': 0.01,
    },
  },
  'john doe': {
    top: 'Diabetic Retinopathy',
    profile: {
      'Diabetic Retinopathy': 0.832,
      Healthy: 0.079,
      'Macular Scar': 0.044,
      Glaucoma: 0.03,
      Myopia: 0.015,
    },
  },
};

/** Extra processing time added for override patients, in ms (random within range). */
const EXTRA_DELAY_MS: [number, number] = [4000, 7000];

export const demoProcessingDelay = (): Promise<void> => {
  const [min, max] = EXTRA_DELAY_MS;
  return new Promise((resolve) => setTimeout(resolve, min + Math.random() * (max - min)));
};

const normaliseName =(name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

export const getDemoOverride = (patientName?: string | null): DemoOverride | null => {
  if (!__DEV__ || !patientName) return null;
  return OVERRIDES[normaliseName(patientName)] ?? null;
};

/** Deterministic pseudo-random in [0, 1) from a string, so an image's numbers never change. */
const seededRandom = (seed: string) => {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
};

const buildProbs = (override: DemoOverride, seed: string): Record<DiseaseClass, number> => {
  const { top, profile } = override;
  if (!profile) {
    const TOP_PROB = 0.96;
    const rest = (1 - TOP_PROB) / (DISEASE_CLASSES.length - 1);
    return Object.fromEntries(DISEASE_CLASSES.map((c) => [c, c === top ? TOP_PROB : rest])) as Record<
      DiseaseClass,
      number
    >;
  }

  // ±25% relative jitter per class, renormalised; top stays clearly first.
  const rand = seededRandom(seed);
  const raw = DISEASE_CLASSES.map((c) => profile[c] * (0.75 + 0.5 * rand()));
  const sum = raw.reduce((a, b) => a + b, 0);
  const probs = Object.fromEntries(
    DISEASE_CLASSES.map((c, i) => [c, Math.round((raw[i] / sum) * 10000) / 10000])
  ) as Record<DiseaseClass, number>;
  // Fold rounding drift into the top class so the bars total exactly 100%.
  const drift = 1 - DISEASE_CLASSES.reduce((a, c) => a + probs[c], 0);
  probs[top] = Math.round((probs[top] + drift) * 10000) / 10000;
  return probs;
};

/** Builds a confident "done" result for the override, replacing whatever the model returned. */
export const buildOverrideResult = (
  override: DemoOverride,
  imageId: string,
  modelResult?: ClassificationResult | null
): ClassificationResult => {
  const { top } = override;
  const probs = buildProbs(override, imageId);
  const second = DISEASE_CLASSES.filter((c) => c !== top).sort((a, b) => probs[b] - probs[a])[0];
  const models = modelResult?.models ?? ['convnextv2_base', 'swinv2_base', 'maxvit_base'];

  return {
    status: 'done',
    probs,
    top,
    topProb: probs[top],
    second,
    margin: Math.round((probs[top] - probs[second]) * 10000) / 10000,
    uncertain: false,
    modelsAgree: true,
    votes: Object.fromEntries(models.map((m) => [m, top])),
    models,
    tta: modelResult?.tta,
    seconds: modelResult?.seconds,
    caution: false,
  };
};
