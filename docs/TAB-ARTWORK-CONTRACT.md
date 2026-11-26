# Graphical module titles — tab artwork contract (P1)

Status: **policy/design only**. This contract is independent of the frozen
0.1.7/0.1.7-c1 candidates. No signed extension package was modified.

## Artwork contract

- Asset type: PNG or WebP with alpha, or SVG.
- Nominal canvas: **640 × 128 px**, transparent background.
- Aspect ratio: 5:1; renderer preserves intrinsic ratio, caps by tab height and
  a configurable max width.
- Safe area: keep all glyphs/edges inside 8 px; no baked shadow or panel
  background.
- Light/dark variants: optional `default`, `light`, `dark`; renderer selects the
  matching theme and falls back to `default`.
- Integrity: the artwork path must be declared in `integrity.files` and the
  package must be signed; unverified artwork is never rendered.
- Accessibility: the module name remains the accessible label; artwork is
  decorative (`aria-hidden`) and the tab title is retained.
- Grouping: multiple modules from one vendor/product with the same artwork
  digest collapse into a labeled tab; versions of one module never duplicate the
  artwork.

## Compatibility matrix for the next authorized revision

| Producer | Artwork status | Notes |
|---|---|---|
| NAI SIGNAL packages | 640×128 transparent assets exist in the signed 1.0.1 packages | Keep frozen; next revision may regenerate only with a new package version |
| LUSI ENGINE 1.1.2 | Existing package art is a composite banner, not a 640×128 transparent wordmark | Needs owner-supplied transparent 640×128 art in a new signed version |
| Third-party vendors | `branding.tabArtwork` is optional; otherwise text title | Vendor must declare the path in integrity and sign; no remote fetch |

## Renderer rules (already implemented source)

`LatticeTab.vue` requires `integrity.verified && publisher.verified` before
rendering `branding.tabArtwork`; it sets `pointer-events: none`, preserves the
intrinsic ratio, uses the tab height token and falls back to text. Appearance
settings (`graphicalTitles`, scale, max width, gap) are host UI settings, not
package content.

## Non-goals

- Do not modify signed package bytes or re-seal an existing version.
- Do not fetch artwork from the network.
- Do not bake tab artwork into the host executable for third-party modules.
- Do not use the artwork as a substitute for the accessible module title.
