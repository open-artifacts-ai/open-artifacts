"""Inspect built iOS products, including the actual embedded share extension."""

import argparse
import plistlib
import subprocess
from pathlib import Path


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def check_export(bundle, info):
    subprocess.run(["codesign", "--verify", "--strict", str(bundle)], check=True)
    signed = plistlib.loads(subprocess.check_output(
        ["codesign", "-d", "--entitlements", ":-", str(bundle)]
    ))
    prefix = info.get("AppIdentifierPrefix", "")
    require(info.get("DTPlatformName") == "iphoneos", f"{bundle}: expected device export")
    require(prefix.endswith(".") and signed.get("application-identifier") ==
            prefix + info["CFBundleIdentifier"], f"{bundle}: wrong application identifier")
    require(not signed.get("get-task-allow"), f"{bundle}: debugging enabled")
    require("group.app.openartifacts.ios" in signed.get("com.apple.security.application-groups", []),
            f"{bundle}: missing workspace App Group")
    require(prefix + "app.openartifacts.shared" in signed.get("keychain-access-groups", []),
            f"{bundle}: missing shared Keychain group")
    if bundle.suffix == ".app":
        require(signed.get("aps-environment") == "production", "Expected production APNs")
        require(info.get("CFBundleIcons", {}).get("CFBundlePrimaryIcon"), "Missing primary app icon")


def check_bundle(bundle, identifier, args):
    info = plistlib.loads((bundle / "Info.plist").read_bytes())
    for key, value in {
        "CFBundleIdentifier": identifier,
        "CFBundleName": "Open Artifacts",
        "CFBundleShortVersionString": args.version,
        "CFBundleVersion": args.build,
    }.items():
        require(info.get(key) == value, f"{bundle}: expected {key} {value}")
    require((bundle / info["CFBundleExecutable"]).is_file(), f"{bundle}: missing executable")
    manifest = plistlib.loads((bundle / "PrivacyInfo.xcprivacy").read_bytes())
    require(any(entry["NSPrivacyAccessedAPIType"] == "NSPrivacyAccessedAPICategoryUserDefaults"
                and {"1C8F.1", "CA92.1"} <= set(entry["NSPrivacyAccessedAPITypeReasons"])
                for entry in manifest["NSPrivacyAccessedAPITypes"]),
            f"{bundle}: missing shared or local defaults reason")
    if args.exported:
        check_export(bundle, info)
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--build", required=True)
    parser.add_argument("--exported", action="store_true", help="verify distribution signatures and entitlements")
    args = parser.parse_args()
    app = check_bundle(args.app, "app.openartifacts.ios", args)
    share = check_bundle(args.app / "PlugIns/OpenArtifactsShare.appex", "app.openartifacts.ios.share", args)
    require(app.get("AppIdentifierPrefix") == share.get("AppIdentifierPrefix"), "Keychain prefixes differ")
    require(any("open-artifacts" in item["CFBundleURLSchemes"] for item in app["CFBundleURLTypes"]),
            "Missing sign-in callback")
    for key in ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"]:
        require(app.get(key, "").strip(), f"Missing {key}")
    extension = share["NSExtension"]
    require(extension["NSExtensionPointIdentifier"] == "com.apple.share-services" and
            extension["NSExtensionPrincipalClass"] == "OpenArtifactsShare.ShareViewController",
            "Incorrect share extension entry point")
    print(f"Checked app and embedded extension {args.version} ({args.build})")


if __name__ == "__main__":
    main()
