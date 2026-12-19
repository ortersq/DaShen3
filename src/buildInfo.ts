export interface AppBuildInfo {
  /** Semantic release version from package.json. */
  version: string;
  /** Exact git commit the frontend was built from. */
  commitFull: string;
  /** Short commit hash shown in the UI; suffixed with -dirty for local builds. */
  commitShort: string;
  /** Commit timestamp in ISO 8601 form. */
  commitTimeIso: string;
  /** Commit timestamp rendered in Beijing time (UTC+8). */
  lastModified: string;
  /** Wall-clock time when this frontend bundle was built. */
  builtAt: string;
  dirty: boolean;
}

declare const __APP_BUILD_INFO__: AppBuildInfo;

export const APP_BUILD_INFO: AppBuildInfo = __APP_BUILD_INFO__;
