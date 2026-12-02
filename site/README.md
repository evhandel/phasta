# Phasta website

Buildless HTML/CSS website for GitHub Pages at `/phasta/`.

- `index.html`: English landing page (default).
- `ru/index.html`: Russian landing page. Both pages contain their complete text in HTML; navigation and FAQ work without JavaScript.
- `landing.css`: landing-page styling, independent of the existing `style.css` used by support and policy pages.
- `config.js`: **the only place to set `appStoreUrl`**. Leave it empty until the actual Phasta Mac App Store URL is supplied. `landing.js` enables both download links when it contains a valid HTTPS `apps.apple.com` URL. Until then they have no `href`, announce their unavailable state to assistive technology and never navigate.
- `assets/`: optimized real demo screenshots, logo and self-hosted Red Hat fonts. Provenance is in `assets/README.md`; font license in `assets/fonts/OFL.txt`.

Existing `support/`, `privacy/` and `map-terms/` addresses and contents are retained. Relative asset and navigation URLs work at `/phasta/` and at a local server root. Metadata uses the existing canonical GitHub Pages address.

For a quick local preview, run `python3 -m http.server 4173 --directory site` from the repository root and open `http://localhost:4173/`. For deployment-path QA, mount the site directory at `/phasta/` in the local HTTP server. Check both languages, narrow screens, keyboard focus, no-JavaScript navigation and the empty/configured download states before publication.

Pushing to the configured GitHub Pages branch may publish automatically. Local preparation does not authorize a push or publication.
