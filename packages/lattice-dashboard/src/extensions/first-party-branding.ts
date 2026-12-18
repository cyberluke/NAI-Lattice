/**
 * First-party visual identity for shipped extensions.
 *
 * NAI OS distributes these extensions as signed packages, so the package bytes
 * and their manifests must not be rewritten here. This module is the shell-side
 * canonical branding layer: it overrides only the display name, description and
 * tab artwork for first-party extension IDs. The extension remains verified by
 * its own signature; this file is not a package or integrity bypass.
 *
 * The artwork is used at its full aspect ratio. The `full` layout contains the
 * whole design and centers it in the tab, so the hero face and the module name
 * are never truncated.
 */

import hiveTabArtwork from '../assets/branding/hive-tab-artwork.png';
import lusiTabArtwork from '../assets/branding/lusi-tab-artwork.png';

export type FirstPartyArtworkLayout = 'full';

export interface FirstPartyBrandOverride {
  /** Canonical display name shown in the tab, catalog and panel title. */
  name?: string;
  /** Canonical catalog description; omit to keep the signed manifest copy. */
  description?: string;
  /** Full-aspect artwork rendered by the tab (and catalog art where used). */
  artworkUrl: string;
  layout: FirstPartyArtworkLayout;
}

const FIRST_PARTY_BRAND_OVERRIDES: Readonly<Record<string, FirstPartyBrandOverride>> = {
  'nai.cyberlukes-beehive.runtime': {
    name: "CyberLuke's BEEHIVE",
    description:
      "CyberLuke's BEEHIVE execution and optimization evidence from LUSI fabric telemetry: native operations, engine evidence, temporal windows and verbatim preprocessing fields.",
    artworkUrl: hiveTabArtwork,
    layout: 'full',
  },
  'nai.lusi.engine': {
    artworkUrl: lusiTabArtwork,
    layout: 'full',
  },
  'nai.lusi.aiops': {
    artworkUrl: lusiTabArtwork,
    layout: 'full',
  },
};

export function firstPartyBrandOverride(id: string | null | undefined): FirstPartyBrandOverride | undefined {
  if (id === null || id === undefined) return undefined;
  return FIRST_PARTY_BRAND_OVERRIDES[id];
}

export function firstPartyBrandName(id: string | null | undefined): string | undefined {
  return firstPartyBrandOverride(id)?.name;
}
