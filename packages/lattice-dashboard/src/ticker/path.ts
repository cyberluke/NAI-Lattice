/**
 * Filesystem path presentation (P0 addendum §5).
 *
 * The ticker always animates/copies/titles the complete original value. Static
 * fallback (ticker disabled or reduced motion) shows a recognizable root plus
 * meaningful trailing components so two different paths stay distinguishable.
 * This module never mutates or round-trips the path.
 */

export interface PathParts {
  /** Drive, UNC share or leading separator, including its trailing separator. */
  root: string;
  /** Path components without the root and without empty segments. */
  segments: string[];
  separator: '\\' | '/';
}

export interface ShortPathOptions {
  /** Trailing components kept after the ellipsis (default 3). */
  tailSegments?: number;
  ellipsis?: string;
  /** Keep the first component as the anchor (default true). */
  keepAnchor?: boolean;
}

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const UNC = /^\\\\[^\\/]+[\\/][^\\/]+[\\/]?/;

/** Splits Windows drive, UNC and POSIX paths; returns null for non-paths. */
export function splitPath(value: string): PathParts | null {
  if (value.length === 0) return null;

  const unc = UNC.exec(value);
  if (unc !== null) {
    const root = unc[0].endsWith('\\') ? unc[0] : `${unc[0]}\\`;
    const rest = value.slice(unc[0].length).replace(/\\/g, '/');
    return { root, segments: rest.split('/').filter((segment) => segment.length > 0), separator: '\\' };
  }

  if (WINDOWS_DRIVE.test(value)) {
    const separator = value[2] === '/' ? '/' : '\\';
    const rest = value.slice(3).replace(/[\\/]/g, '/');
    return {
      root: `${value.slice(0, 2)}${separator}`,
      segments: rest.split('/').filter((segment) => segment.length > 0),
      separator,
    };
  }

  if (value.startsWith('/')) {
    return {
      root: '/',
      segments: value.slice(1).split('/').filter((segment) => segment.length > 0),
      separator: '/',
    };
  }

  // Relative path: only abbreviate when it actually has separators, and treat
  // the first component as the recognizable anchor.
  if (value.includes('/') || value.includes('\\')) {
    const separator = value.includes('\\') ? '\\' : '/';
    const segments = value.split(/[\\/]/).filter((segment) => segment.length > 0);
    if (segments.length > 1) {
      return { root: '', segments, separator };
    }
  }

  return null;
}

/**
 * `C:\\Users\\lukes\\Lattice\\runtime\\0.1.4` -> `C:\\Users\\…\\Lattice\\runtime\\0.1.4`
 *
 * With a root and at least two components, the first component is kept as the
 * anchor and the last `tailSegments` are kept; the middle is replaced by an
 * ellipsis. Returns the original value when abbreviation would not save space.
 */
export function shortenPath(value: string, options: ShortPathOptions = {}): string {
  const parts = splitPath(value);
  if (parts === null) return value;

  const tailSegments = Math.max(1, Math.floor(options.tailSegments ?? 3));
  const ellipsis = options.ellipsis ?? '…';
  const { root, segments, separator } = parts;
  // A root-less relative path always keeps its first component; for absolute
  // paths the caller may prefer a compact drive/UNC root when width is tight.
  const hasAnchor = root.length === 0 || (options.keepAnchor ?? true);
  if (segments.length <= tailSegments + (hasAnchor ? 1 : 0)) return value;

  const anchor = hasAnchor ? `${segments[0]}${separator}` : '';
  const tail = segments.slice(-tailSegments).join(separator);
  const prefix = hasAnchor ? `${root}${anchor}` : root;
  return `${prefix}${ellipsis}${separator}${tail}`;
}
