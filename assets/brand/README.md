# Stigmergy brand assets

**Mark:** Bent antennae. A round head with two elbowed antennae, drawn on a 64 × 64 grid.
**Palette:** Clay — mark `#F6EBDD` on tile `#B4532F`. This directory is the complete set.

## Files

| File                           | Size       | Shape                | Use                                               |
| ------------------------------ | ---------- | -------------------- | ------------------------------------------------- |
| `favicon.svg`                  | vector     | rounded tile         | Modern browsers' favicon                          |
| `favicon.ico`                  | 16, 32, 48 | rounded tile         | Legacy browsers, `/favicon.ico` fallback          |
| `favicon-16.png`, `-32`, `-48` | px         | rounded tile         | PNG favicons, docs sites                          |
| `icon-192.png`, `icon-512.png` | px         | rounded tile         | Web app manifest                                  |
| `apple-touch-icon.png`         | 180        | full-bleed square    | iOS home screen (iOS rounds the corners itself)   |
| `github-avatar.png`            | 500        | full-bleed square    | GitHub org/repo avatar (GitHub crops to a circle) |
| `social-1024.png`              | 1024       | full-bleed square    | App stores, social profiles, large previews       |
| `stigmergy-icon.svg`           | vector     | rounded tile (rx 14) | Master, rounded                                   |
| `stigmergy-icon-square.svg`    | vector     | full-bleed square    | Master, for platforms that apply their own mask   |

## `mark/` — the mark alone, no tile

- `stigmergy-mark.svg` uses `currentColor`, so it takes the text colour when inlined (nav bars, buttons, docs).
- `stigmergy-mark-black.svg` and `stigmergy-mark-white.svg` are fixed versions for tools that ignore `currentColor`.

## HTML

Copy these files to the site root, then:

```html
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
```

`manifest.webmanifest`:

```json
{
  "name": "Stigmergy",
  "icons": [
    { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png" }
  ],
  "theme_color": "#B4532F",
  "background_color": "#B4532F"
}
```

## Construction

- Canvas: 64 × 64. Tile corner radius: 14 (about 22%).
- Head: circle at (32, 41), radius 12.5.
- Antennae: 4.6 stroke, round caps and joins, `M27 31 L22 19 L13.5 15.5` and its mirror `M37 31 L42 19 L50.5 15.5`.
- Everything sits within about 25 units of the centre, so the circular GitHub crop never clips it.
- Clear space: keep at least 8 units (1/8 of the icon) clear around the tile.

## Don'ts

- Don't scale the mark below 16 px, or thin the strokes to make it "lighter". The 4.6 stroke is what keeps it legible in a browser tab.
- Don't put the coloured tile on a background of the same colour; use the mark alone instead.
- Don't add gradients, outlines or drop shadows.
