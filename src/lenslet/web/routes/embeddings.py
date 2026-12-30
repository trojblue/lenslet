"""Embeddings route registration for Lenslet."""

from __future__ import annotations

import math
from threading import Lock

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from ...embeddings.index import EmbeddingIndexError, EmbeddingManager
from ...storage.table import TableStorage
from ..browse import ToItemFn, check_image_column, ensure_image, table_snapshot_for_read
from ..context import get_request_context
from ..models import (
    EmbeddingRejectedPayload,
    EmbeddingSearchItem,
    EmbeddingSearchRequest,
    EmbeddingSearchResponse,
    EmbeddingSpecPayload,
    EmbeddingsResponse,
)
from ..responses import error_response, error_response_models
from ..paths import canonical_path


def _build_embeddings_payload(manager: EmbeddingManager) -> EmbeddingsResponse:
    return EmbeddingsResponse(
        embeddings=[EmbeddingSpecPayload.model_validate(spec, from_attributes=True) for spec in manager.available],
        rejected=[EmbeddingRejectedPayload.model_validate(spec, from_attributes=True) for spec in manager.rejected],
    )


def register_embedding_routes(
    app: FastAPI,
    manager: EmbeddingManager | None,
    to_item: ToItemFn,
) -> None:
    # FastAPI caches route callables. The manager owns the row map and a
    # bound storage method, so its lifetime must follow the gallery.
    app.state.embedding_manager = manager
    source_lock = Lock()

    @app.get("/embeddings", response_model=EmbeddingsResponse)
    def get_embeddings(request: Request) -> EmbeddingsResponse:
        manager = request.app.state.embedding_manager
        if manager is None:
            return EmbeddingsResponse()
        return _build_embeddings_payload(manager)

    @app.post(
        "/embeddings/search",
        response_model=EmbeddingSearchResponse,
        responses=error_response_models(400, 404, 409),
    )
    def search_embeddings(body: EmbeddingSearchRequest, request: Request) -> EmbeddingSearchResponse | JSONResponse:
        manager = request.app.state.embedding_manager
        if manager is None:
            return error_response(404, "embedding_search_unavailable", "embedding search unavailable")
        if not body.embedding:
            return error_response(400, "missing_embedding", "embedding is required")
        if manager.get_spec(body.embedding) is None:
            return error_response(404, "embedding_not_found", "embedding not found")
        top_k = body.top_k
        if top_k <= 0 or top_k > 1000:
            return error_response(400, "invalid_top_k", "top_k must be between 1 and 1000")
        if body.min_score is not None and not math.isfinite(body.min_score):
            return error_response(400, "invalid_min_score", "min_score must be a finite number")

        active = get_request_context(request).storage
        if not isinstance(active, TableStorage):
            return error_response(404, "embedding_search_unavailable", "embedding search unavailable")
        with source_lock:
            storage = table_snapshot_for_read(active, request)
            search = request.app.state.embedding_manager.for_source(storage.source_generation, storage.row_index_map)
            request.app.state.embedding_manager = search

        try:
            if body.query.kind == "path":
                path = canonical_path(body.query.path)
                ensure_image(storage, path)
                row_index = storage.row_index_for_path(path)
                if row_index is None:
                    return error_response(404, "query_path_not_found", "query path not found")
                matches = search.search_by_row_index(
                    body.embedding,
                    row_index=row_index,
                    top_k=top_k,
                    min_score=body.min_score,
                )
            else:
                matches = search.search_by_vector(
                    body.embedding,
                    vector_b64=body.query.vector_b64,
                    top_k=top_k,
                    min_score=body.min_score,
                )
        except HTTPException as exc:
            message = str(exc.detail)
            if exc.status_code == 404:
                return error_response(404, "query_path_not_found", message)
            return error_response(exc.status_code, "invalid_query_path", message)
        except EmbeddingIndexError as exc:
            return error_response(400, "invalid_embedding_query", str(exc))

        # Matches can span folders. Project only these rows with the same
        # permissions and live annotations as a regular gallery window.
        rows = storage.project_ranked_rows(tuple(match.row_index for match in matches))
        items = [
            EmbeddingSearchItem(
                **to_item(storage, row).model_dump(),
                row_index=match.row_index,
                score=match.score,
            )
            for match, row in zip(matches, rows, strict=True)
        ]
        if storage.source_generation is not active.source_generation:
            check_image_column(active, request)
            return error_response(409, "image_column_changed", "The image column changed. Run the search again.")
        return EmbeddingSearchResponse(embedding=body.embedding, items=items)
