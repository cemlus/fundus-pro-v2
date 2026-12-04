import { NativeModules } from 'react-native';

/** Port the FastAPI backend listens on (`npm run start:backend`). */
const BACKEND_PORT = 8000;

/** Last-resort LAN address of the dev laptop, used only if nothing else resolves. */
const FALLBACK_API_BASE_URL = `http://172.17.13.100:${BACKEND_PORT}`;

/**
 * Base URL of the enhancement / classification backend, in priority order:
 * 1. EXPO_PUBLIC_API_URL (baked in at build time) — set this for a hosted
 *    backend and for release/APK builds, e.g. https://api.example.com
 * 2. In development: the laptop running Metro, on the backend port. The phone
 *    already reaches Metro there, so it reaches the backend too.
 * 3. A fixed LAN fallback.
 */
export function getApiBaseUrl(): string {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, '');

  if (__DEV__) {
    const host = getDevServerHost();
    if (host) return `http://${host}:${BACKEND_PORT}`;
    console.warn(`Could not detect the Metro host; using fallback ${FALLBACK_API_BASE_URL}`);
  }

  return FALLBACK_API_BASE_URL;
}

/**
 * Host (IP or name) of the Metro dev server the bundle was loaded from.
 * New Architecture (bridgeless) exposes SourceCode as a TurboModule whose
 * scriptURL is only available via getConstants() — reading `.scriptURL`
 * directly returns undefined there, which silently sent requests to the
 * stale fallback IP.
 */
function getDevServerHost(): string | null {
  const SourceCode = NativeModules.SourceCode;
  let scriptURL: string | undefined;
  try {
    scriptURL = SourceCode?.getConstants?.().scriptURL ?? SourceCode?.scriptURL;
  } catch {
    scriptURL = SourceCode?.scriptURL;
  }
  const host = scriptURL?.split('://')[1]?.split(/[:/?]/)[0];
  return host && host !== 'localhost' && host !== '127.0.0.1' ? host : null;
}
