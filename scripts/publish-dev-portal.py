"""Publish immutable static artifacts using the temporary DEV publisher identity."""
import base64
import hashlib
import mimetypes
from pathlib import Path
import re
import subprocess
import sys

BUCKET = "matraca-dev-portal-767479119152"
ROOT = Path("dist/client")


def aws(*arguments):
    return subprocess.run(["aws", *arguments], text=True, capture_output=True, check=False)


def publish(path, prefix):
    relative = path.relative_to(ROOT).as_posix()
    if path.is_symlink():
        raise SystemExit("O build estático contém um link simbólico.")
    key = f"{prefix}/{relative}"
    fingerprint = base64.b64encode(hashlib.sha256(path.read_bytes()).digest()).decode("ascii")
    mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
    cache = "no-cache" if relative == "index.html" else "public,max-age=31536000,immutable"
    outcome = aws(
        "s3api", "put-object", "--bucket", BUCKET, "--key", key, "--body", str(path),
        "--if-none-match", "*", "--checksum-sha256", fingerprint, "--content-type", mime,
        "--cache-control", cache,
    )
    if outcome.returncode == 0:
        return
    if "PreconditionFailed" in outcome.stderr:
        existing = aws(
            "s3api", "head-object", "--bucket", BUCKET, "--key", key, "--checksum-mode", "ENABLED",
            "--query", "ChecksumSHA256", "--output", "text",
        )
        if existing.returncode == 0 and existing.stdout.strip() == fingerprint:
            return
    raise SystemExit(f"Falha ao conferir ou publicar o artefato {relative}.")


if len(sys.argv) != 2 or not re.fullmatch(r"[a-f0-9]{40}", sys.argv[1]) or not (ROOT / "index.html").is_file():
    raise SystemExit("Informe o commit do build estático DEV.")

identity = aws("sts", "get-caller-identity", "--query", "Account", "--output", "text")
if identity.returncode != 0 or identity.stdout.strip() != "767479119152":
    raise SystemExit("A publicação exige a identidade AWS da DEV.")

for file in sorted(ROOT.rglob("*")):
    if file.is_file():
        publish(file, f"artifacts/{sys.argv[1]}")
