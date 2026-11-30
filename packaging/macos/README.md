# macOS packaging

Build from the repository root with `./scripts/build-macos.sh --arch arm64`.
The canonical application is `dist/Phasta.app`; `./scripts/make-dmg.sh` packages
it as `dist/Phasta-arm64.dmg`. Build products are not checked into Git.

The build freezes the backend with `backend.spec`, compiles the AppKit/WKWebView
shell in `macos/Phasta/`, signs nested code, and verifies the completed bundle.
The runtime and dependencies are included; users do not need Python or Node.
The default signature is local ad-hoc, without notarization.
`version.json` holds the marketing version and the last build number uploaded
to App Store Connect; `PrivacyInfo.xcprivacy` is copied to `Contents/Resources`.

See [clean checkout setup](../../README.md),
[release and acceptance commands](../../docs/MACOS_RELEASE.md), and
[application use](../../docs/LOCAL_APP.md).
