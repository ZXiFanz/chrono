"""Reject inconsistent Chrono release versions before assembling any packages."""
import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / "tauri-viewer"
RUST = UI / "src-tauri"
PACKAGING = ROOT / "packaging"


def text(path):
    return path.read_text(encoding="utf-8-sig")


def verify(with_label=False):
    version = json.loads(text(RUST / "tauri.conf.json"))["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:\+[1-9]\d*)?", version):
        raise SystemExit(f"Invalid tauri.conf.json version: {version}")

    npm = json.loads(text(UI / "package-lock.json"))
    cargo = tomllib.loads(text(RUST / "Cargo.lock"))["package"]
    versions = {
        "package.json": json.loads(text(UI / "package.json"))["version"],
        "package-lock.json": npm["version"],
        "package-lock.json (root)": npm["packages"][""]["version"],
        "Cargo.toml": tomllib.loads(text(RUST / "Cargo.toml"))["package"]["version"],
    }
    errors = [name for name, value in versions.items() if value != version]
    if [p["version"] for p in cargo if p["name"] == "chrono-viewer"] != [version]:
        errors.append("Cargo.lock")
    # Cargo and Tauri encode the fourth Windows component as SemVer build metadata.
    version = version.replace("+", ".")
    labels = re.findall(r'class="set-ver">\s*v([\d.]+(?:-RC[1-9]\d*)?)\s*·', text(UI / "index.html"))
    label = labels[0] if len(labels) == 1 else ""
    if label.partition("-")[0] != version:
        errors.append("index.html")
    if re.findall(r'''^VERSION\s*=\s*['"]v([\d.]+(?:-RC[1-9]\d*)?)['"]''', text(PACKAGING / "chrono_setup.py"), re.M) != [label]:
        errors.append("chrono_setup.py")
    for name in ("chrono-tracker.version.txt", "Chrono-Setup.version.txt"):
        data = re.sub(r"\s+", "", text(PACKAGING / name))
        numeric = version.replace(".", ",") + (",0" if version.count(".") == 2 else "")
        for key in ("filevers", "prodvers"):
            if re.findall(rf"{key}=\(([\d,]+)\)", data) != [numeric]:
                errors.append(f"{name} {key}")
        for key in ("FileVersion", "ProductVersion"):
            if re.findall(rf"StringStruct\('{key}','([\d.]+)'\)", data) != [version]:
                errors.append(f"{name} {key}")
    if errors:
        raise SystemExit(f"Expected Chrono {version} in: " + ", ".join(errors))
    return label if with_label else version


if __name__ == "__main__":
    print(verify(with_label="--label" in sys.argv))
