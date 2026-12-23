"""Request ID, access logging and security headers."""

from __future__ import annotations

import logging
import re
import time
import uuid

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.middleware.body_limit import RequestBodyLimitMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger("via_api.access")

_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}


class RequestContextMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        incoming = request.headers.get("x-request-id", "")
        request_id = incoming if _REQUEST_ID_RE.match(incoming) else uuid.uuid4().hex
        request.state.request_id = request_id
        start = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = (time.perf_counter() - start) * 1000
        response.headers["X-Request-ID"] = request_id
        for name, value in SECURITY_HEADERS.items():
            response.headers.setdefault(name, value)
        if request.url.path.startswith("/api/v1/"):
            response.headers.setdefault("Cache-Control", "no-store")
        logger.info(
            "%s %s %s %.1fms",
            request.method,
            request.url.path,
            response.status_code,
            elapsed_ms,
            extra={"request_id": request_id},
        )
        return response


_UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
CSRF_HEADER = "x-via-request"


class CSRFMiddleware(BaseHTTPMiddleware):
    """Reject cross-site state-changing requests.

    Browsers cannot attach custom headers to cross-site form posts or simple
    requests, and CORS blocks them for scripts from other origins. Requiring
    ``X-VIA-Request: 1`` on every unsafe ``/api/v1`` request therefore stops
    CSRF for cookie sessions (including login CSRF). Bearer-token clients are
    exempt: their credential is not sent automatically by a browser.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        if (
            request.method in _UNSAFE_METHODS
            and request.url.path.startswith("/api/v1/")
            and not request.headers.get("authorization", "").lower().startswith("bearer ")
            and request.headers.get(CSRF_HEADER) != "1"
        ):
            return JSONResponse(
                status_code=403,
                content={
                    "error": {
                        "code": "csrf_failed",
                        "message": "Missing X-VIA-Request header.",
                        "details": None,
                        "request_id": getattr(request.state, "request_id", None),
                    }
                },
            )
        return await call_next(request)


#: Multipart framing + form fields allowance on top of the file size limit.
MULTIPART_OVERHEAD = 1024 * 1024


class UploadSizeMiddleware(BaseHTTPMiddleware):
    """Reject oversized uploads before the body is read.

    FastAPI parses multipart bodies before the route runs, so the size check
    must happen here. The route re-checks the actual bytes read.
    """

    def __init__(self, app: ASGIApp, paths: set[str], max_bytes: int) -> None:
        super().__init__(app)
        self.paths = paths
        self.max_bytes = max_bytes

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        if request.method == "POST" and request.url.path in self.paths:
            length = request.headers.get("content-length")
            if length is None or not length.isdigit():
                return _error(request, 411, "length_required", "Uploads must include a Content-Length header.")
            if int(length) > self.max_bytes + MULTIPART_OVERHEAD:
                mb = self.max_bytes // (1024 * 1024)
                return _error(request, 413, "payload_too_large", f"The file is larger than the {mb} MB limit.")
        return await call_next(request)


#: The largest request that isn't an upload is a full Studio draft (services/drafts.py): 50,000 changes, about 10 MB.
MAX_BODY_BYTES = 16 * 1024 * 1024
#: Signing up, signing in and password resets take a few short fields, and anyone can call them.
MAX_AUTH_BODY_BYTES = 64 * 1024


class BodySizeMiddleware:
    """Reject request bodies far larger than anything VIA sends; uploads have their own limit, above.

    FastAPI reads and parses the body before the route checks the session, so this must happen here too.
    A body that states its size is refused unread, any other once the bytes that arrive pass the limit.
    Not a ``BaseHTTPMiddleware``: those can't watch the body on its way to the route without buffering it.
    """

    def __init__(self, app: ASGIApp, upload_paths: set[str]) -> None:
        self.app = app
        self.upload_paths = upload_paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in self.upload_paths:
            await self.app(scope, receive, send)
            return
        limit = MAX_AUTH_BODY_BYTES if scope["path"].startswith("/api/v1/auth/") else MAX_BODY_BYTES
        request = Request(scope)
        length = request.headers.get("content-length", "")
        # Starlette's own check answers in plain text, and too late for a route that reads no body.
        if length.isdecimal() and int(length) > limit:
            response = _error(request, 413, "payload_too_large", "The request is too large.")
            await response(scope, receive, send)
            return
        await RequestBodyLimitMiddleware(self.app, limit)(scope, receive, send)


def _error(request: Request, status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={
            "error": {
                "code": code,
                "message": message,
                "details": None,
                "request_id": getattr(request.state, "request_id", None),
            }
        },
    )
