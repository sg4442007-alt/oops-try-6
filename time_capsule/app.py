"""
Flask + Supabase WSGI entrypoint for ChronoVault (Digital Time Capsule).

Serves the ChronoVault static web app from ./docs (with _static_bundle.py as a
serverless fallback), loads Supabase credentials from .env / environment
variables, and exposes /api/health and /api/config.
"""

from __future__ import annotations

import mimetypes
import os
from pathlib import Path
from urllib.parse import unquote

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, make_response
from supabase import Client, create_client

from _static_bundle import STATIC_FILES


load_dotenv()

SUPABASE_URL: str = os.environ.get("SUPABASE_URL", "").strip()
SUPABASE_PUBLISHABLE_KEY: str = os.environ.get(
    "SUPABASE_PUBLISHABLE_KEY", ""
).strip()

supabase: Client | None = (
    create_client(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
    if SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY
    else None
)

app = Flask(__name__)

DOCS_DIRS: tuple[Path, ...] = (
    (Path(__file__).resolve().parent / "docs").resolve(),
    (Path.cwd() / "docs").resolve(),
)

EXPLICIT_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
}


def _guess_content_type(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext in EXPLICIT_MIME_TYPES:
        return EXPLICIT_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(file_path))
    return guessed or "application/octet-stream"


def _normalize_asset_name(raw_path: str) -> str:
    clean_path = unquote(raw_path).lstrip("/")
    if not clean_path or clean_path in {"index.html", "app.py"}:
        return "index.html"
    return clean_path


def _load_static_asset(raw_path: str) -> tuple[bytes, str] | None:
    """Resolve an asset safely from ./docs on disk, or fallback to _static_bundle."""
    asset_name = _normalize_asset_name(raw_path)

    for docs_dir in DOCS_DIRS:
        if not docs_dir.is_dir():
            continue
        candidate = (docs_dir / asset_name).resolve()
        if candidate.is_relative_to(docs_dir) and candidate.is_file():
            return candidate.read_bytes(), _guess_content_type(candidate)

    if "/" not in asset_name and "\\" not in asset_name and asset_name in STATIC_FILES:
        content = STATIC_FILES[asset_name].encode("utf-8")
        return content, _guess_content_type(Path(asset_name))

    return None


@app.get("/api/health")
def health() -> Response:
    """Health check endpoint."""
    return jsonify(
        {
            "status": "ok",
            "app": "ChronoVault",
            "supabase_configured": supabase is not None,
        }
    )


@app.get("/api/config")
def public_config() -> Response:
    """Expose public Supabase project URL and publishable key to the browser UI."""
    return jsonify(
        {
            "supabaseUrl": SUPABASE_URL,
            "supabasePublishableKey": SUPABASE_PUBLISHABLE_KEY,
        }
    )


@app.route("/", defaults={"asset_path": ""}, methods=["GET", "HEAD"])
@app.route("/<path:asset_path>", methods=["GET", "HEAD"])
def serve_frontend(asset_path: str) -> Response:
    """Serve ChronoVault static frontend files."""
    resolved = _load_static_asset(asset_path)
    if resolved is None:
        return Response("Not Found", status=404, mimetype="text/plain")

    data, content_type = resolved
    response = make_response(data)
    response.headers["Content-Type"] = content_type
    response.headers["Content-Length"] = str(len(data))
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    app.run(host=host, port=port, debug=True)
