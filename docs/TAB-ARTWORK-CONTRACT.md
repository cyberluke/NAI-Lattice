# Graphical module titles — tab artwork contract (P1)

Status: **implemented**. The signed NAI SIGNAL 1.0.1 and LUSI 1.1.3 packages
carry verified tab artwork. Rendering is compact and configurable; original
asset bytes remain frozen.

## Artwork contract

- Asset type: PNG or WebP with alpha, or SVG.
- Nominal canvas: **640 × 128 px**, transparent background.
- Render box: **5:1** at a configurable height, default **20 px** (range
  **16–24 px**), so the default rendered box is **100 × 20 px**. The image uses
  `object-fit: contain`, preserving its intrinsic ratio inside that box; a
  non-5:1 source is letterboxed rather than stretched. Original asset bytes are
  never resized or rewritten.
- Wide-lockup exception: a source whose intrinsic ratio is between **2:1 and
  3.6:1** (for example LUSI 1.1.3's signed **479 × 192** artwork) is rendered
  as a full-width, bottom-anchored band with `object-fit: cover` and a minimum
  tab width of **300 px**. The renderer detects the ratio from the verified
  image's intrinsic size at runtime; it never resizes or rewrites the package
  bytes. The band keeps the wordmark legible instead of letterboxing it to half
  the compact box, and the tab remains operable because the accent, mark, label
  and close control sit above the artwork. Near-square and shorter icons stay
  contained so they are never cropped.
- First-party full-art override: for a verified first-party extension ID the
  shell may supply a full-aspect artwork with layout **`full`**. The renderer
  uses `object-fit: contain`, centers the whole design, and keeps the module
  name as a visible text label; nothing is cropped or truncated. Package bytes
  and signatures stay unchanged — this is a shell display identity, not a
  package edit.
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
| LUSI ENGINE 1.1.4 | The signed 479×192 artwork remains the package fallback; the shell's first-party override supplies the full LUSI lockup with `layout: full` | 1.1.4 keeps its existing bytes; a future 640×128 transparent wordmark is optional, not required for rendering |
| Third-party vendors | `branding.tabArtwork` is optional; otherwise text title | Vendor must declare the path in integrity and sign; no remote fetch |

## Renderer rules (already implemented source)

`LatticeTab.vue` requires `integrity.verified && publisher.verified` before
rendering `branding.tabArtwork`; it sets `pointer-events: none`, preserves the
intrinsic ratio inside the compact box, adds the `.nai-tab-artwork` image class,
and falls back to text. The height token is
`--nai-tab-artwork-height`; width is `calc(var(--nai-tab-artwork-height) * 5)`.
A verified image whose intrinsic ratio is below 3.6:1 switches the tab to the
full-width band class; the decision is derived from the image's natural size and
is exposed as `data-artwork-layout="full|band|mark"` for review and tests.
A first-party override is selected by the signed package id and uses the
shell's full-aspect artwork; the verified package artwork remains the fallback.
Appearance settings (`graphicalTitles`, `graphicalTitleHeightPx`, gap) are host
UI settings, not package content. The same renderer is used by visible tabs and
the Dockview `headerOverflow` rows.

## Non-goals

- Do not modify signed package bytes or re-seal an existing version.
- Do not fetch artwork from the network.
- Do not bake tab artwork into the host executable for third-party modules.
- Do not use the artwork as a substitute for the accessible module title.
