"""Check the build tree or extract a GitHub artifact into a fresh assets directory."""
import re
import shutil
import stat
import sys
import zipfile
from pathlib import Path

ASSET = re.compile(r"(?:(?:[\w-]+/)*(?:[\w.-]+\.(?:html|css|js|mjs|md|txt|png|svg|webp|woff2|ico|jpg|gif|mp4)|_headers|_redirects)|desktop/latest(?:-mac)?\.yml)", re.ASCII)


def check(name, size, mode):
    if (not ASSET.fullmatch(name) or name.startswith(".") or "/." in name
            or name.lower().endswith("_worker.js")
            or stat.S_IFMT(mode) not in (0, stat.S_IFREG)
            or size > 25 * 1024**2):
        raise SystemExit("Unexpected landing asset")


def validate(root, archive=None):
    if archive:
        # Never let a PR-controlled archive choose paths in the checkout.
        root.mkdir()
        with zipfile.ZipFile(archive) as z:
            if len(z.filelist) > 5000 or sum(f.file_size for f in z.filelist) > 100 * 1024**2:
                raise SystemExit("Oversized landing preview")
            for f in z.filelist:
                if f.is_dir():
                    continue
                check(f.filename, f.file_size, f.external_attr >> 16)
                dest = root / f.filename
                dest.parent.mkdir(parents=True, exist_ok=True)
                with z.open(f) as src, dest.open("xb") as out:
                    shutil.copyfileobj(src, out)
    else:
        for path in root.rglob("*"):
            if path.is_symlink() or not path.is_dir():
                info = path.lstat()
                check(path.relative_to(root).as_posix(), info.st_size, info.st_mode)
    if root.is_symlink() or not (root / "index.html").is_file():
        raise SystemExit("Missing landing page")


if __name__ == "__main__":
    validate(Path(sys.argv[1]), *sys.argv[2:])
