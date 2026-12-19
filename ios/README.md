# Trovan Driver • iOS 17+

The SwiftUI shell loads the signed-in driver web workspace. It does not inject a preview flag or use a local HTTP fallback.

| Configuration | Packaged entry |
| --- | --- |
| Debug | https://customer-stage.trytrovan.com/driver |
| Release | https://app.trytrovan.com/driver |

The customer Worker manifest owns these hosts. Verify DNS, Access and authentication before testing on a device. A build is not evidence that either service is online. For a protected, release-mode rehearsal, override **TROVAN_DRIVER_HOST=customer-stage.trytrovan.com** at build time and use a dedicated test device. Never distribute that test build. No URL or secret must be entered at launch. Release ignores scheme/environment overrides. Debug accepts only the exact staging URL if TROVAN_DRIVER_URL is set; remove stale scheme entries. Invalid destinations stop instead of falling back to a different fleet.

## Local verification

Open TrovanDriver.xcodeproj in Xcode. Keep project.yml, the checked-in project and Info.plist synchronized. Run these commands from the repository root with Xcode selected. Use a fresh output path for each run.

```sh
driverQA=$(mktemp -d)
xcodebuild -quiet -project ios/TrovanDriver.xcodeproj -scheme TrovanDriver -configuration Release -destination 'generic/platform=iOS' -derivedDataPath "$driverQA" CODE_SIGNING_ALLOWED=NO build
swiftc ios/TrovanDriver/DriverWorkspace.swift ios/Tests/DriverWorkspaceChecks.swift -o "$driverQA/check-release"
"$driverQA/check-release" "$driverQA/Build/Products/Release-iphoneos/Trovan Driver.app/Info.plist"
xcodebuild -quiet -project ios/TrovanDriver.xcodeproj -scheme TrovanDriver -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath "$driverQA" CODE_SIGNING_ALLOWED=NO build
swiftc -D DEBUG ios/TrovanDriver/DriverWorkspace.swift ios/Tests/DriverWorkspaceChecks.swift -o "$driverQA/check-debug"
"$driverQA/check-debug" "$driverQA/Build/Products/Debug-iphonesimulator/Trovan Driver.app/Info.plist"
```

For the protected rehearsal, test the actual **Release** archive settings separately from Debug. Use a fresh output directory, an isolated test device and no signing or installation in this check:

```sh
stageQA=$(mktemp -d)
xcodebuild -quiet -project ios/TrovanDriver.xcodeproj -scheme TrovanDriver -configuration Release -destination 'generic/platform=iOS' -derivedDataPath "$stageQA" TROVAN_DRIVER_HOST=customer-stage.trytrovan.com CODE_SIGNING_ALLOWED=NO build
swiftc -D STAGING_REHEARSAL ios/TrovanDriver/DriverWorkspace.swift ios/Tests/DriverWorkspaceChecks.swift -o "$stageQA/check-stage"
"$stageQA/check-stage" "$stageQA/Build/Products/Release-iphoneos/Trovan Driver.app/Info.plist"
```

The flag is only for the checker, not the app. This build uses the same bundle ID as the live client. Do not install over an existing driver installation.

## Separate physical-device gate

Use a signed staging build, a protected synthetic tenant and a linked test driver. Do not test with a live fleet. Launch from the home screen without Xcode. Check Access, login, WorkOS callback, return to driver manifest, logout and revoked-session behavior. No duplicate callback exchange or forced return to the manifest mid-login. Check retry after loss of connectivity.

On an active run, verify foreground location grant, denial and recovery; no tracking before consent or after stop. Capture a proof photo using the file picker, cancel once, retry, attach a signature, exercise offline replay and confirm the same proof after a fresh dispatcher login. No background location, microphone or broad Photo Library entitlement is requested. Confirm orientation and file capture on hardware. If the identity provider disallows embedded login, stop and review a system authentication session; do not bypass the restriction.
