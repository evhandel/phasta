# Phasta: local builds and a future public release

The current deliverable is an Apple Silicon, locally ad-hoc-signed application
and DMG. See [LOCAL_APP.md](LOCAL_APP.md) for use and
[the repository README](../README.md) for a clean checkout setup.
Generated acceptance evidence stays in the ignored `reports/` directory.

For the first Mac App Store release, use the living
[publication checklist](MAC_APP_STORE_CHECKLIST.md). It tracks licensing,
Sandbox, store packaging, product readiness, App Review, and release verification.
The Developer ID/notarization workflow below is for distribution outside the
store; it does not replace the Mac App Store workflow.

Normal local build:

```sh
./scripts/build-macos.sh --arch arm64
./scripts/make-dmg.sh
```

ArcGIS imagery uses a deliberately distributable, basemap-only API key. The
build reads `LAPSCOPE_ARCGIS_CONFIG` or `.cache/private/arcgis.json` (ignored,
mode 0600), selects only `arcgis_api_key`, and packages it as `arcgis.json`.
No key value belongs in source, documentation or logs. The app injects this
configuration into its authenticated local viewer; standalone HTML exports
never read it. A build without a credential retains offline trajectories and
shows a clear message if satellite is selected. To rotate an expired key,
replace the private configuration and rebuild. The distributed key is
extractable from the app; restrict its privileges and monitor ArcGIS usage.

The Phasta icon is generated before PyInstaller packaging and supplied to the
runtime bundle as well as the native app, so Finder and the Dock use the same
icon. The packaged app has no generic `icon-windowed.icns`.

The build script runs the Python, Node and native Wi-Fi suites, packages the Python runtime,
compiles AppKit/WKWebView, signs nested code before the outer app and verifies
the result. It needs the pinned `.venv-build`, Node, and configured Xcode tools.
These tools are development dependencies; users of the app do not need them.
The canonical output is `dist/Phasta.app`; the DMG script packages it by default.
It is a symlink to a verified bundle in `dist/release.*/Phasta.app`, published
only after signing and the native self-test succeed. Each build has its own
directory so an open development copy keeps reading its original runtime.
The obsolete `Phasta-latest.app` symlink is removed after a successful build.
If `dist/Phasta.app` is an old physical bundle that is still running, quit it
before rebuilding; the script refuses to replace that running copy.
Old release directories are local artifacts, excluded from Git. Remove them
only after closing apps launched from them and retain the current symlink target.

For native interface checks, launch the bundle executable with
`LAPSCOPE_DATA_DIR` pointing to an isolated test library, `--ui-smoke-script`
pointing to a script in `scripts/`, and `--ui-smoke-output` to an output prefix.
The harness saves checks, page text and a WKWebView PNG snapshot. Optional
`--ui-smoke-size 640 850` sets the content viewport for responsive checks
(only when `--ui-smoke-output` is supplied); `--ui-smoke-path` selects the initial
local page. Never use the working library for scripts that change data.

The native Wi-Fi checks can also run independently with
`./scripts/test-wifi-setup.sh`. They exercise pure/injected behavior without
requesting Location permission, scanning networks or associating with a network.
The shell links CoreWLAN and CoreLocation, and its generated Info.plist includes
the Location purpose strings described in [WIFI_SETUP.md](WIFI_SETUP.md).

Packaged backend acceptance, using isolated test libraries and the nine existing
local recordings:

```sh
.venv-build/bin/python scripts/verify-macos.py
```

The verifier leaves evidence in `reports/macos-acceptance-results.json` and an
isolated `.cache/macos-acceptance-*` directory. It intentionally kills only
processes it creates to exercise crash recovery. It does not contact a MyChron.

## Developer ID and notarization

The following is an explicit **future release workflow**. It has not been run
with a Developer account. It uploads the requested artifact to Apple's Notary
service and attaches the accepted ticket in place. A configured Developer ID
Application identity and a Keychain profile are prerequisites; passwords and
private keys must not be placed in the repository or command arguments.

Configure credentials once using the interactive Apple command:

```sh
xcrun notarytool store-credentials 'lapscope-notary'
```

Build and validate first, then sign with the actual identity from Keychain:

```sh
./scripts/sign-macos.sh --app dist/Phasta.app \
  --identity 'Developer ID Application: YOUR NAME (TEAMID)'
./scripts/notarize-macos.sh --app dist/Phasta.app \
  --keychain-profile lapscope-notary
```

This script rejects ad-hoc signatures and apps without Hardened Runtime before
uploading. It records the structured submission response and only staples after
an explicit `Accepted` status. It validates the ticket and stops at any error.
Credentials are read from Keychain. Submission evidence remains under
`dist/notarization/`; the temporary upload ZIP is removed.

Only after the application has its ticket, package that application in the DMG:

```sh
./scripts/make-dmg.sh --app dist/Phasta.app
codesign --sign 'Developer ID Application: YOUR NAME (TEAMID)' --timestamp \
  dist/Phasta-arm64.dmg
./scripts/notarize-macos.sh --dmg dist/Phasta-arm64.dmg \
  --keychain-profile lapscope-notary
```

Do not rebuild or re-sign the app between its accepted submission and DMG
creation. App and DMG are submitted separately so each receives a ticket.
Signing and stapling the DMG changes its bytes: the final authoritative SHA-256
and byte count are written in the successful DMG submission's `artifact.json`.
`Phasta-build-manifest.json` describes the image before subsequent release
signing/stapling; regenerate final distribution metadata before publication.

The current `make-dmg.sh` labels its build manifest as an ad-hoc local build.
For a public release, update this metadata to describe the actual identity and
final notarized artifact. No Developer ID success is implied by local signing.

Before publication, validate the downloaded/quarantined DMG and app on a clean
Mac, including offline Gatekeeper behavior, the oldest supported macOS,
Local Network permissions and hardware transfers. Include corresponding source,
build scripts and bundled license notices as required by the project's GPL
distribution model. macOS 14 is presently a binary deployment floor, not a
tested compatibility promise; Intel is not included.
