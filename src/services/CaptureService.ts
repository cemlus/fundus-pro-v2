import { Alert } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { CaptureImage, EyeSide } from '../models/types';
import { dbService } from '../database/SQLiteService';
import { useAppStore } from '../store/useAppStore';
import { FileService } from './FileService';
import { AIEnhancementService } from './AIEnhancementService';

export type CaptureSource = 'camera' | 'gallery';

export interface IngestOptions {
  /** Local path or file:// URI of the image to ingest. */
  sourcePath: string;
  /** 'move' for camera temp files; 'copy' for gallery imports (never touch the original). */
  transfer: 'move' | 'copy';
  sessionId: string;
  patientId: string;
  eyeSide: EyeSide;
  /** Source-specific metadata; common patient/session fields are added here. */
  metadata: Record<string, unknown> & { source: CaptureSource };
}

const MIN_IMPORT_SIDE_PX = 256;

/**
 * Single entry point for every new image, whatever its source. Camera captures
 * and gallery imports both go through here, so the downstream pipeline
 * (storage, DB, enhancement — and classification later) stays identical.
 */
export async function ingestCapture(opts: IngestOptions): Promise<CaptureImage> {
  const { sourcePath, transfer, sessionId, patientId, eyeSide } = opts;
  const finalPath = FileService.generateRawFilePath(sessionId, eyeSide);

  const ok =
    transfer === 'copy'
      ? await FileService.copyFileToPermanentStorage(sourcePath, finalPath)
      : await FileService.moveFileToPermanentStorage(sourcePath.replace('file://', ''), finalPath);
  if (!ok) {
    throw new Error('Failed to save the image to app storage.');
  }

  const captureTime = new Date().toISOString();
  const currentPatient = useAppStore.getState().currentPatient;
  const metadata = {
    patientId,
    patientName: currentPatient?.name || 'Unknown',
    patientDob: currentPatient?.dob || '',
    patientGender: currentPatient?.gender || '',
    sessionId,
    eyeSide,
    captureTime,
    ...opts.metadata,
  };

  const capture: CaptureImage = {
    id: `img_${Date.now()}`,
    sessionId,
    patientId,
    eyeSide,
    rawImagePath: finalPath,
    captureTime,
    uploadStatus: 'not_queued',
    enhancementStatus: 'not_started',
    metadata: JSON.stringify(metadata),
  };

  await dbService.addCapturedImage(capture);
  useAppStore.getState().addSessionCapture(capture);

  // Fire-and-forget, same as before: status updates flow through DB + store.
  AIEnhancementService.queueEnhancement(capture.id, finalPath);

  return capture;
}

const isJpeg = (asset: ImagePicker.ImagePickerAsset): boolean => {
  if (asset.mimeType) return asset.mimeType.toLowerCase() === 'image/jpeg';
  return /\.jpe?g$/i.test(asset.fileName ?? asset.uri);
};

const exifString = (exif: Record<string, any> | null | undefined, key: string): string | null => {
  const v = exif?.[key] ?? exif?.['{Exif}']?.[key] ?? exif?.['{TIFF}']?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/**
 * Opens the system photo picker for one image and ingests it into the session.
 * Returns null if the user cancels or the image is rejected (already alerted).
 */
export async function importFromGallery(params: {
  sessionId: string;
  patientId: string;
  eyeSide: EyeSide;
}): Promise<CaptureImage | null> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: false,
    quality: 1,
    exif: true,
  });
  if (result.canceled || !result.assets?.length) return null;

  const asset = result.assets[0];

  if (Math.min(asset.width, asset.height) < MIN_IMPORT_SIDE_PX) {
    Alert.alert(
      'Image Too Small',
      `This image is ${asset.width}×${asset.height}px. Fundus images need at least ${MIN_IMPORT_SIDE_PX}px on the short side for enhancement and analysis.`
    );
    return null;
  }

  // The backend decodes with OpenCV, which cannot read HEIC; normalise
  // anything that isn't already JPEG (HEIC, PNG, WebP, ...) to a JPEG.
  let sourceUri = asset.uri;
  let convertedFrom: string | null = null;
  if (!isJpeg(asset)) {
    const rendered = await ImageManipulator.manipulate(asset.uri).renderAsync();
    const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 1 });
    sourceUri = saved.uri;
    convertedFrom = asset.mimeType ?? 'unknown';
  }

  const make = exifString(asset.exif, 'Make');
  const model = exifString(asset.exif, 'Model');

  return ingestCapture({
    sourcePath: sourceUri,
    transfer: 'copy',
    sessionId: params.sessionId,
    patientId: params.patientId,
    eyeSide: params.eyeSide,
    metadata: {
      source: 'gallery',
      originalFileName: asset.fileName ?? null,
      originalWidth: asset.width,
      originalHeight: asset.height,
      originalMimeType: asset.mimeType ?? null,
      convertedToJpegFrom: convertedFrom,
      originalTakenAt: exifString(asset.exif, 'DateTimeOriginal'),
      deviceModel: [make, model].filter(Boolean).join(' ') || 'Imported image',
      importedAt: new Date().toISOString(),
    },
  });
}
