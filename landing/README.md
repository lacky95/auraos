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

## Shared navigation

Every landing page (`index.html`, `docs/`, `roadmap/`, `store/`) has the same
status bar: the AURAOS wordmark (home), then Start, Store, Docs, Roadmap, Apache 2.0,
the Pre-alpha chip and GitHub. The page you are on is marked with
`aria-current="page"`. Below 720px only Start, Roadmap, the current page and
the chip stay; below 480px Start goes too (the wordmark links home), except on
the home page. The markup and its CSS are copied by hand into each page: change
all four together.

## Framed pages: Docs (`/docs/`), Roadmap (`/roadmap/`), Store (`/store/`)

- Each one is the shared status bar on top and, below it, a published site in
  a frame that fills the rest of the viewport:
  - `docs/` frames `https://docs.aura.lakner.io` (GitHub Pages).
  - `roadmap/` frames `https://auraos-roadmap.lukas-lakner95.chatgpt.site`.
  - `store/` frames `https://nexus.aura.lakner.io` (GitHub Pages, repo
    `lacky95/auraos-store`).
- A hash deep link opens a path of the framed site, e.g.
  `/docs/#/docs/quick-start/`. Only paths on that site's origin are accepted.
  The store routes by hash itself, so `/store/#/connect` passes the hash on.
- The roadmap and the store draw a status bar of their own. Their frames have
  the class `tucked`, which slides them 29px (that bar's height) up under ours,
  so only one bar shows. If either site drops or resizes its bar, change or
  remove `tucked` on that page.
- The ground is `#04080a`, the framed sites' own background, and the frame
  stays invisible until its first load, so nothing white flashes.
- No framed site sends `X-Frame-Options` or a `frame-ancestors` CSP, so all
  three allow the embedding (checked 2026-12-17).

## Deploy

Copy the whole `landing/` folder (with `docs/`, `roadmap/` and `store/`) to the web
root of `aura.lakner.io`, next to `assets/aura-os.png`. The proxy in front of it
sets `default-src 'self'` with no `frame-src`, which blocks the frames. Its
CSP needs:

```
frame-src https://docs.aura.lakner.io https://auraos-roadmap.lukas-lakner95.chatgpt.site https://nexus.aura.lakner.io
```
