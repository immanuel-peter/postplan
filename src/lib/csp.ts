export const SECURITY_POLICY_VERSION = 3;

export function draftCsp(assetOrigin: string): string {
  return `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob: ${assetOrigin}; media-src 'self' data: blob: ${assetOrigin}; font-src data:; connect-src *; frame-ancestors 'none'`;
}

export const ASSET_DOCUMENT_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";

export const CURRENT_CACHE_CONTROL = "public, max-age=60, must-revalidate";
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
// Browsers keep renditions for a year; the CDN rechecks every minute so a deleted Asset's renditions stop being served.
export const RENDITION_CACHE_CONTROL = "public, max-age=31536000, s-maxage=60";

export function currentEtag(draftId: string, currentVersion: number): string {
  return `"${draftId}-${currentVersion}"`;
}

/** Draft HTML carries injected link-preview tags, so its ETag names both the bytes and the preview. */
export function documentEtag(tag: string, previewFingerprint: string): string {
  return `"${tag}.${previewFingerprint}"`;
}
