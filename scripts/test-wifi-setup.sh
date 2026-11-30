#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Pure native tests; never scan, associate, open connections or request OS permissions.
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_dir"
if [ -d /Applications/Xcode.app/Contents/Developer ]; then export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"; fi
mkdir -p .cache/swift-modules
xcrun swiftc -swift-version 5 -target arm64-apple-macosx14.0 -module-cache-path .cache/swift-modules \
  -framework AppKit -framework CoreWLAN -framework CoreLocation -framework Network \
  macos/Phasta/WiFiSetup.swift macos/Phasta/LocalNetworkProbe.swift tests/WiFiSetupTests.swift -o .cache/WiFiSetupTests
.cache/WiFiSetupTests
