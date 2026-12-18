/**
 * Tab branding resolution.
 *
 * The manifest owns the artwork; the shell only decides which verified variant
 * fits the current tab background. Nothing here mutates the workspace, the
 * iframe or the Dockview lifecycle: a tab either has a wordmark or falls back
 * to its textual title.
 */
import type { ExtensionManifest } from './manifest';
import { extensionAssetUrl } from './protocol';
import { parseHex } from '../theme/saigon';

/** Structural subset of `ExtensionModuleDescriptor` needed for branding. */
export interface BrandableModule {
  id: string;
  version: string;
  name: string;
  manifest: ExtensionManifest | null;
  integrity: { verified: boolean };
  publisher: { verified: boolean };
}

export interface ResolvedTabArtwork {
  path: string;
  url: string;
  /** Vendor + artwork digest; modules sharing a wordmark share this key. */
  groupKey: string;
}

/** True when the effective tab surface is dark enough for `dark` artwork. */
export function isDarkBackground(hex: string): boolean {
  const rgb = parseHex(hex);
  if (rgb === null) return true;
  const luminance = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
  return luminance < 0.5;
}

/**
 * Picks the artwork variant for the current background. The preferred variant
 * wins; otherwise the neutral `default`, then the opposite variant, is used.
 */
export function resolveTabArtworkPath(
  manifest: ExtensionManifest | null | undefined,
  darkBackground: boolean,
): string | null {
  const artwork = manifest?.branding?.tabArtwork;
  if (artwork === undefined) return null;
  return darkBackground
    ? (artwork.dark ?? artwork.default ?? artwork.light ?? null)
    : (artwork.light ?? artwork.default ?? artwork.dark ?? null);
}

/**
 * Stable group key for a product wordmark. Packages are self-contained, so the
 * same brand artwork is copied into each module; the digest is what identifies
 * the product family without inventing a second product registry.
 */
export function tabArtworkGroupKey(manifest: ExtensionManifest | null | undefined): string | null {
  const artwork = manifest?.branding?.tabArtwork;
  if (artwork === undefined) return null;
  for (const path of [artwork.default, artwork.dark, artwork.light]) {
    if (path === undefined) continue;
    const digest = manifest?.integrity.files[path];
    if (digest !== undefined) return `${manifest?.vendor.id ?? ''}:${digest}`;
  }
  return null;
}

/**
 * Verified artwork for a module, or `null`. Both properties must be true: the
 * catalog marked the files intact and the publisher signature valid.
 */
export function verifiedTabArtwork(
  module: BrandableModule | undefined,
  darkBackground: boolean,
): ResolvedTabArtwork | null {
  if (module === undefined || module.manifest === null) return null;
  if (!module.integrity.verified || !module.publisher.verified) return null;
  const path = resolveTabArtworkPath(module.manifest, darkBackground);
  if (path === null || !(path in module.manifest.integrity.files)) return null;
  const groupKey = tabArtworkGroupKey(module.manifest);
  if (groupKey === null) return null;
  return {
    path,
    url: extensionAssetUrl(module.id, module.version, path),
    groupKey,
  };
}

/**
 * Renderer layout for verified tab artwork.
 *
 * The signed package bytes are never changed. Assets drawn as a compact
 * wordmark on the nominal 5:1 canvas stay contained in the compact box. A
 * source with a lockup-shaped intrinsic ratio (between 2:1 and 3.6:1, e.g.
 * LUSI's 479×192 artwork) would letterbox to roughly half the box width and
 * read as a tiny logo; those sources are rendered as a bottom-anchored,
 * full-width band instead. Square/short icons stay on the contained path so
 * they are never cropped, and normal 5:1 wordmarks stay compact.
 */
export const TAB_ARTWORK_BAND_MIN_ASPECT = 2;
export const TAB_ARTWORK_BAND_MAX_ASPECT = 3.6;
export type TabArtworkLayout = 'mark' | 'band';

export function tabArtworkLayout(width: number, height: number): TabArtworkLayout {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'mark';
  }
  const aspect = width / height;
  return aspect >= TAB_ARTWORK_BAND_MIN_ASPECT && aspect < TAB_ARTWORK_BAND_MAX_ASPECT
    ? 'band'
    : 'mark';
}

/**
 * Compact module identifier shown beside a product wordmark when the product
 * ships several modules. The shared leading words ("SIGNAL", "Acme") are
 * removed; an open-panel suffix such as `· A` is preserved.
 */
export function compactTabLabel(
  title: string,
  manifestName: string,
  siblingNames: readonly string[],
): string | null {
  if (siblingNames.length < 2) return null;
  const words = manifestName.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  let common = words.length;
  for (const sibling of siblingNames) {
    const other = sibling.trim().split(/\s+/).filter(Boolean);
    let shared = 0;
    while (
      shared < common &&
      shared < other.length &&
      other[shared]?.toLowerCase() === words[shared]?.toLowerCase()
    ) {
      shared += 1;
    }
    common = shared;
    if (common === 0) break;
  }
  const compact = common > 0 ? words.slice(common).join(' ').trim() : '';
  const base = compact.length > 0 ? compact : manifestName.trim();
  const suffix = title.startsWith(manifestName) ? title.slice(manifestName.length) : '';
  return `${base}${suffix}`.trim();
}
