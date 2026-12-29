from __future__ import annotations

from fastapi import FastAPI, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from ..browse import read_storage_from_request
from ..export.response import export_comparison_response
from ..models import ExportComparisonRequest
from ..responses import error_response, error_response_models


def _request_validation_error_detail(exc: RequestValidationError) -> str:
    first = exc.errors()[0] if exc.errors() else {"msg": "invalid request payload", "loc": ()}
    loc = [str(part) for part in first.get("loc", ()) if part != "body"]
    msg = str(first.get("msg", "invalid request payload"))
    return f"{'.'.join(loc)}: {msg}" if loc else msg


async def _export_request_validation_error_handler(
    request: Request,
    exc: RequestValidationError,
) -> Response:
    if request.url.path != "/export-comparison":
        # A JSON number such as 1e309 parses as infinity. FastAPI's default
        # validation response echoes the input, which JSON cannot encode.
        nonfinite = [
            {"type": error["type"], "loc": error["loc"], "msg": error["msg"]}
            for error in exc.errors()
            if error["type"] == "finite_number" and isinstance(error.get("input"), float)
        ]
        if nonfinite:
            return JSONResponse(status_code=422, content={"detail": nonfinite})
        return await request_validation_exception_handler(request, exc)
    first = exc.errors()[0] if exc.errors() else {}
    if first.get("type") == "json_invalid":
        return error_response(400, "invalid_json", "request body must be valid JSON")
    return error_response(400, "invalid_request", _request_validation_error_detail(exc))


def register_export_routes(app: FastAPI) -> None:
    app.add_exception_handler(RequestValidationError, _export_request_validation_error_handler)

    @app.post(
        "/export-comparison",
        responses={
            200: {
                "description": "Rendered comparison image.",
                "content": {
                    "image/png": {"schema": {"type": "string", "format": "binary"}},
                    "image/gif": {"schema": {"type": "string", "format": "binary"}},
                },
            },
            **error_response_models(400, 404, 415, 422),
        },
        response_class=Response,
    )
    def export_comparison(body: ExportComparisonRequest, request: Request) -> Response:
        return export_comparison_response(read_storage_from_request(request), body)
