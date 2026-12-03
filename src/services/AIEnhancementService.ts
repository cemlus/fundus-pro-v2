import { dbService } from '../database/SQLiteService';
import { FileService } from './FileService';
import { useAppStore } from '../store/useAppStore';
import { getApiBaseUrl } from '../constants/config';
import { EnhancementVerdict } from '../models/types';
import { getDemoOverride, buildOverrideResult, demoProcessingDelay } from '../utils/demoOverrides';

/** Glare removal (~10 s) + 3-model CPU classification (~20 s), with headroom. */
const ANALYZE_TIMEOUT_MS = 180_000;

const parseVerdict = (status: unknown): EnhancementVerdict | null =>
  status === 'ok' || status === 'review' || status === 'reject' ? status : null;

export class AIEnhancementService {
  /**
   * Enqueues an image for AI enhancement processing.
   */
  static async queueEnhancement(imageId: string, rawImagePath: string): Promise<void> {
    console.log(`Enqueuing image ${imageId} for AI enhancement`);
    
    // Set status to queued and clear any verdict from a previous run
    const queuedUpdate = {
      enhancementStatus: 'queued' as const,
      enhancementVerdict: null,
      enhancementReport: null,
      classification: null,
    };
    await dbService.updateCapturedImage(imageId, queuedUpdate);
    useAppStore.getState().updateSessionCapture(imageId, queuedUpdate);

    // In a real app, this might trigger a background worker. 
    // Here we simulate the processing immediately for demonstration.
    this.processQueueStep(imageId, rawImagePath);
  }

  /**
   * Mock processing of AI Enhancement.
   * This is where a TFLite or PyTorch Mobile model would be invoked, 
   * taking the rawImagePath and generating an enhanced image array.
   */
  private static async processQueueStep(imageId: string, rawImagePath: string): Promise<void> {
    try {
      await dbService.updateCapturedImage(imageId, { enhancementStatus: 'processing' });
      useAppStore.getState().updateSessionCapture(imageId, { enhancementStatus: 'processing' });
      
      const RNFS = require('react-native-fs');

      // Step 1: Read raw image from disk
      const base64 = await RNFS.readFile(rawImagePath.replace('file://', ''), 'base64');

      // One request: glare removal, honesty gate, then disease classification
      // of the cleaned image (skipped server-side when the gate rejects it).
      const apiUrl = `${getApiBaseUrl()}/api/analyze`;
      console.log(`Sending ${imageId} for analysis to ${apiUrl}`);
      // Fail with a clear message instead of hanging until the network drops it.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), ANALYZE_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageBase64: base64 }),
          signal: controller.signal,
        });
      } catch (e) {
        if (controller.signal.aborted) {
          throw new Error(`Analysis timed out after ${ANALYZE_TIMEOUT_MS / 1000}s (backend too slow or busy)`);
        }
        throw e;
      } finally {
        clearTimeout(timeout);
      }

      // Demo overrides (dev builds only): fixed result for specific patient names.
      const capture = await dbService.getCapturedImage(imageId);
      const patient = capture ? await dbService.getPatient(capture.patientId) : null;
      const override = getDemoOverride(patient?.name);
      if (override) await demoProcessingDelay();

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const detail = errorData.detail || `Cloud analysis failed: ${response.status} ${response.statusText}`;
        if (override) {
          // The backend refused the image (e.g. no retinal disc found). Glare
          // removal genuinely failed, but the demo override still applies.
          console.warn(`Analysis refused for ${imageId} (${detail}); demo override: ${override.top}`);
          const overrideUpdate = {
            enhancementStatus: 'failed' as const,
            classification: JSON.stringify(buildOverrideResult(override, imageId)),
          };
          await dbService.updateCapturedImage(imageId, overrideUpdate);
          useAppStore.getState().updateSessionCapture(imageId, overrideUpdate);
          return;
        }
        throw new Error(detail);
      }

      const { enhancedBase64, report, classification: modelClassification } = await response.json();

      let classification = modelClassification;
      if (override) {
        classification = buildOverrideResult(override, imageId, modelClassification);
        console.log(`Demo override for "${patient?.name}": ${override.top}`);
      }
      console.log('Received analysis. Glare report:', report, 'Classification:', classification?.status);

      // Step 2: Save the corrected frame locally
      const enhancedPath = FileService.generateEnhancedFilePath(rawImagePath);
      await RNFS.writeFile(enhancedPath.replace('file://', ''), enhancedBase64, 'base64');

      console.log(`AI Enhancement complete for ${imageId}. Saved to ${enhancedPath}`);

      // Honesty-gate verdict: 'review'/'reject' mean the pipeline inpainted
      // (invented) a large or diagnostically critical region. The image is
      // still kept and viewable, but the UI must flag it.
      const verdict = parseVerdict(report?.status);
      if (verdict && verdict !== 'ok') {
        console.warn(`Enhanced image ${imageId} flagged '${verdict}': ${report?.reason}`);
      }

      const doneUpdate = {
        enhancementStatus: 'done' as const,
        enhancedImagePath: enhancedPath,
        enhancementVerdict: verdict,
        enhancementReport: report ? JSON.stringify(report) : null,
        classification: classification ? JSON.stringify(classification) : null,
      };
      await dbService.updateCapturedImage(imageId, doneUpdate);

      // Synchronize changes to Zustand store immediately
      useAppStore.getState().updateSessionCapture(imageId, doneUpdate);

    } catch (error) {
      console.error(`AI Enhancement failed for ${imageId}`, error);
      await dbService.updateCapturedImage(imageId, { enhancementStatus: 'failed' });
      useAppStore.getState().updateSessionCapture(imageId, { enhancementStatus: 'failed' });
    }
  }

  /**
   * Retrieves the current enhancement status for an image.
   */
  static async getEnhancementStatus(imageId: string) {
    console.log(`Checking enhancement status for ${imageId}`);
  }
}
