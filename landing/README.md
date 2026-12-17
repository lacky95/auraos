# Landing page

A single, dependency-free `index.html` — the public page for AuraOS.

Open it directly (`xdg-open landing/index.html`) or serve the repo root:

```bash
python3 -m http.server 8080   # → http://localhost:8080/landing/
```

## Notes

- **Styling** uses the OS's own tokens: the scificn HUD silhouette
  (`--clip-corner-md`), the shell status-bar wordmark from
  `packages/shell/src/components/shell/StatusBar.astro`, and the **CYAN**
  palette from `packages/core/src/theme/ThemeManager.ts`. Keep them in sync by
  hand — the page is standalone on purpose and imports nothing.
- **Screenshot** is referenced as `../assets/aura-os.png` (the same file the
  README uses) rather than copied, so there is one source of truth. If this
  folder is ever deployed on its own, copy the asset in and change that path
  plus the `og:image` meta.
- **Text** tracks `VISION.md`. Update both together.
- Fonts come from Google Fonts; everything else is inline.

## Docs page (`docs/index.html`, served at `/docs/`)

- The landing's status bar on top (copied by hand, keep it in sync), and below
  it the published docs at `https://docs.aura.lakner.io` in a frame that fills
  the rest of the viewport. `/docs/#/docs/quick-start/` opens that docs page.
- The ground is `#04080a`, the docs' own `--aura-color-bg`, and the frame
  stays invisible until its first load, so nothing white flashes.
- **Deploy:** copy the whole `landing/` folder (with `docs/`) to the web root.
  The proxy in front of `aura.lakner.io` sets `default-src 'self'` with no
  `frame-src`, which blocks the frame: its CSP needs
  `frame-src https://docs.aura.lakner.io`. The docs host (GitHub Pages) sends
  no `X-Frame-Options` or `frame-ancestors`, so it allows the embedding.
