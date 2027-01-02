from __future__ import annotations

from collections import deque
from collections.abc import Callable, Hashable, Iterator
from contextlib import contextmanager
from typing import TypeVar

from fastapi import FastAPI, HTTPException, Query, Request, Response

from ...browse import query
from ...metrics import DerivedMetricCategoricalTerm, DerivedMetricNumericTerm, DerivedMetricSpec
from ...diagnostics import mark_request_handler_started, request_phase
from ...storage.base import BrowseStorage
from ...storage.table.query_coordinator import (
    AnalysisBusy,
    AnalysisDisconnected,
    AnalysisKind,
    AnalysisSuperseded,
)
from ...storage.table.query_engine import (
    TableFilterAnalysis,
    TableQueryStale,
)
from ...storage.table.storage import TableStorage
from ..browse import (
    RECURSIVE_WINDOW_MAX_LIMIT,
    ToItemFn,
    build_folder_facets,
    build_folder_facets_from_summary,
    build_folder_field_capabilities,
    build_folder_index,
    build_folder_query,
    build_folder_query_from_result,
    check_image_column,
    storage_from_request,
    table_snapshot_for_read,
)
from ..context import get_request_context
from .. import models
from ..paths import canonical_path


_CLIENT_SESSION_HEADER = "X-Lenslet-Client-Session"
_QUERY_REVISION_HEADER = "X-Lenslet-Query-Revision"
_MAX_CLIENT_SESSION_LENGTH = 128
_MAX_QUERY_REVISION = (1 << 63) - 1
_STALE_RETRIES = 3
T = TypeVar("T")


def _analysis_owner(request: Request) -> tuple[str, int]:
    session = request.headers.get(_CLIENT_SESSION_HEADER)
    raw_revision = request.headers.get(_QUERY_REVISION_HEADER)
    if session is None or raw_revision is None:
        raise HTTPException(400, "analysis ownership headers must be sent together")
    if (
        not session
        or len(session) > _MAX_CLIENT_SESSION_LENGTH
        or any(not 33 <= ord(character) <= 126 for character in session)
    ):
        raise HTTPException(400, "invalid analysis client session")
    try:
        revision = int(raw_revision)
    except ValueError as exc:
        raise HTTPException(400, "invalid query revision") from exc
    if str(revision) != raw_revision or not 0 <= revision <= _MAX_QUERY_REVISION:
        raise HTTPException(400, "invalid query revision")
    return session, revision


def _analysis_busy() -> HTTPException:
    return HTTPException(503, "analysis_busy", headers={"Retry-After": "1"})


def _analysis_superseded() -> HTTPException:
    return HTTPException(409, "analysis_superseded")


@contextmanager
def _folder_source(request: Request) -> Iterator[BrowseStorage]:
    storage = storage_from_request(request)
    if not isinstance(storage, TableStorage):
        yield storage
        return
    snapshot = table_snapshot_for_read(storage, request)
    yield snapshot
    if snapshot.source_generation is not storage.source_generation:
        check_image_column(storage, request)
        raise _analysis_superseded()


class _AnalysisRequest:
    """Use one client revision and disconnect probe across all stages of a request."""

    def __init__(self, request: Request) -> None:
        self.session, self.revision = _analysis_owner(request)
        self.coordinator = get_request_context(request).runtime.query_coordinator
        self.disconnected = request.is_disconnected

    async def acquire(
        self,
        kind: AnalysisKind,
        key: Hashable,
        operation: Callable[[Callable[[], bool]], T],
    ) -> T:
        try:
            lease = await self.coordinator.acquire(
                kind,
                key,
                operation,
                client_session=self.session,
                query_revision=self.revision,
                disconnected=self.disconnected,
            )
            return lease.value
        except AnalysisBusy as exc:
            raise _analysis_busy() from exc
        except AnalysisSuperseded as exc:
            raise _analysis_superseded() from exc

    async def generic(self, kind: str, token: str, operation: Callable[[], T]) -> T:
        try:
            return await self.acquire("generic", (kind, token), lambda _cancel: operation())
        except query.UnavailableSortMetric as exc:
            raise HTTPException(422, str(exc)) from exc

    async def table_filter(self, storage: TableStorage, spec: query.BrowseQuerySpec) -> TableFilterAnalysis:
        for _attempt in range(_STALE_RETRIES):
            try:
                key = storage.table_filter_key(spec)
                with request_phase("analysis"):
                    cached = await self.acquire(
                        "filter",
                        (storage.source_generation, key),
                        lambda cancel: storage.analyze_table_filter(spec, key, cancel),
                    )
                analysis = storage.refresh_table_filter(spec, cached)
                query.validate_sort_metrics(spec.sort, analysis.metric_keys)
                return analysis
            except TableQueryStale:
                continue
            except query.UnavailableSortMetric as exc:
                raise HTTPException(422, str(exc)) from exc
            except FileNotFoundError as exc:
                raise HTTPException(404, "folder not found") from exc
            except ValueError as exc:
                raise HTTPException(400, "invalid path") from exc
        raise _analysis_busy()


async def _coordinated_table_query(
    owner: _AnalysisRequest,
    storage: TableStorage,
    spec: query.BrowseQuerySpec,
    to_item: ToItemFn,
) -> models.BrowseQueryResponse:
    analysis = await owner.table_filter(storage, spec)
    key = storage.table_order_key(spec, analysis)
    with request_phase("ordering"):
        ordered = await owner.acquire(
            "order",
            (storage.source_generation, key),
            lambda cancel: storage.order_table_analysis(spec, analysis, key, cancel),
        )

    def project(_cancel: Callable[[], bool]) -> models.BrowseQueryResponse:
        result = storage.query_browse_scope_from_analysis(
            spec, analysis, ordered, convert=lambda row: to_item(storage, row),
        )
        return build_folder_query_from_result(storage, result, spec, to_item)

    projection_key = (
        "window",
        ordered.key,
        query.browse_query_request_token(spec),
        # Rating facets affect the dependency manifest even for identical rows.
        spec.facet_fields,
        id(analysis),
    )
    with request_phase("projection"):
        return await owner.acquire("request", projection_key, project)


async def _coordinated_facets(
    request: Request,
    spec: query.BrowseQuerySpec,
    to_item: ToItemFn,
) -> models.BrowseFacetsPayload:
    owner = _AnalysisRequest(request)
    with _folder_source(request) as storage:
        if not isinstance(storage, TableStorage):
            token = (
                query.browse_analysis_query_key(spec)
                if request.method == "GET"
                else query.browse_facet_request_token(spec)
            )
            return await owner.generic("facets", token, lambda: build_folder_facets(storage, spec, to_item))
        analysis = await owner.table_filter(storage, spec)
        facet_key = (query.browse_facet_request_token(spec), id(analysis))
        with request_phase("facet"):
            return await owner.acquire(
                "request",
                facet_key,
                lambda cancel: build_folder_facets_from_summary(
                    storage.facet_summary_for_query_from_analysis(spec, analysis, cancel=cancel),
                    spec,
                ),
            )


def _collect_folder_paths(storage: BrowseStorage) -> list[str]:
    queue: deque[str] = deque(["/"])
    seen: set[str] = set()

    while queue:
        path = canonical_path(queue.popleft())
        if path in seen:
            continue
        seen.add(path)
        try:
            index = storage.load_recursive_index(path)
        except FileNotFoundError:
            continue
        if index is None:
            continue
        for child_name in getattr(index, "dirs", []) or []:
            queue.append(storage.join(path, child_name))

    return sorted(seen, key=lambda value: (value != "/", value))


def _query_filter_clause(clause: models.BrowseQueryFilterClausePayload) -> query.BrowseFilterClause:
    match clause:
        case models.BrowseQueryStarsInClausePayload(starsIn=term):
            return query.StarsInFilter(tuple(term.values))
        case models.BrowseQueryStarsNotInClausePayload(starsNotIn=term):
            return query.StarsNotInFilter(tuple(term.values))
        case models.BrowseQueryNameContainsClausePayload(nameContains=term):
            return query.NameContainsFilter(term.value)
        case models.BrowseQueryNameNotContainsClausePayload(nameNotContains=term):
            return query.NameNotContainsFilter(term.value)
        case models.BrowseQueryNotesContainsClausePayload(notesContains=term):
            return query.NotesContainsFilter(term.value)
        case models.BrowseQueryNotesNotContainsClausePayload(notesNotContains=term):
            return query.NotesNotContainsFilter(term.value)
        case models.BrowseQueryUrlContainsClausePayload(urlContains=term):
            return query.UrlContainsFilter(term.value)
        case models.BrowseQueryUrlNotContainsClausePayload(urlNotContains=term):
            return query.UrlNotContainsFilter(term.value)
        case models.BrowseQueryDateRangeClausePayload(dateRange=term):
            return query.DateRangeFilter(term.from_, term.to)
        case models.BrowseQueryWidthCompareClausePayload(widthCompare=term):
            return query.WidthCompareFilter(term.op, term.value)
        case models.BrowseQueryHeightCompareClausePayload(heightCompare=term):
            return query.HeightCompareFilter(term.op, term.value)
        case models.BrowseQueryMetricMissingClausePayload(metricMissing=term):
            return query.MetricMissingFilter(term.key)
        case models.BrowseQueryMetricRangeClausePayload(metricRange=term):
            return query.MetricRangeFilter(term.key, term.min, term.max)
        case models.BrowseQueryCategoricalInClausePayload(categoricalIn=term):
            return query.CategoricalInFilter(term.key, tuple(term.values))
    raise TypeError(f"unsupported browse query filter clause: {clause!r}")


def _query_derived_metric_spec(
    payload: models.BrowseQueryDerivedMetricPayload | None,
) -> DerivedMetricSpec | None:
    if payload is None:
        return None
    return DerivedMetricSpec(
        id=payload.id,
        name=payload.name,
        intercept=payload.intercept,
        numeric_terms=tuple(
            DerivedMetricNumericTerm(term.key, term.weight, term.missing, term.z_normalize)
            for term in payload.numeric_terms
        ),
        categorical_terms=tuple(
            DerivedMetricCategoricalTerm(term.key, term.value, term.weight)
            for term in payload.categorical_terms
        ),
    )


def _query_spec_from_payload(body: models.BrowseQueryRequest) -> query.BrowseQuerySpec:
    then_by = tuple(query.SortTerm(term.kind, term.key, term.dir) for term in body.sort.then_by)
    sort = (
        query.MetricSortSpec(key=body.sort.key, direction=body.sort.dir, then_by=then_by)
        if isinstance(body.sort, models.BrowseQueryMetricSortPayload)
        else query.BuiltinSortSpec(key=body.sort.key, direction=body.sort.dir, then_by=then_by)
    )
    return query.BrowseQuerySpec(
        path=canonical_path(body.path),
        recursive=body.recursive,
        offset=body.offset,
        limit=body.limit,
        filters=query.BrowseFilterAst(
            and_clauses=tuple(_query_filter_clause(clause) for clause in body.filters.and_)
        ),
        sort=sort,
        text_query=body.text_query,
        random_seed=None if body.random_seed is None else str(body.random_seed),
        derived_metric=_query_derived_metric_spec(body.derived_metric),
        unsupported_metric_intent=body.unsupported_metric_intent,
        projection=query.BrowseWindowProjection(
            metric_keys=tuple(body.projection.metric_keys),
            categorical_keys=tuple(body.projection.categorical_keys),
        ),
        facet_fields=(
            query.BrowseFacetFields(
                include_ratings=body.facet_fields.include_ratings,
                metric_keys=tuple(body.facet_fields.metric_keys),
                categorical_keys=tuple(body.facet_fields.categorical_keys),
                histogram_domains=tuple(
                    (key, (domain.min, domain.max))
                    for key, domain in sorted(body.facet_fields.histogram_domains.items())
                ),
            )
            if body.facet_fields is not None
            else None
        ),
        anchor_path=canonical_path(body.anchor_path) if body.anchor_path is not None else None,
        anchor_before=body.anchor_before,
        anchor_value=body.anchor_value,
        window_paths=tuple(canonical_path(path) for path in body.window_paths or ()),
        order_check=tuple(
            query.OrderEdit(edit.index, canonical_path(edit.path), edit.insert)
            for edit in body.order_check or ()
        ),
    )


def register_folder_routes(
    app: FastAPI,
    to_item: ToItemFn,
) -> None:
    @app.exception_handler(AnalysisDisconnected)
    async def _analysis_disconnected(_request: Request, _exc: AnalysisDisconnected) -> Response:
        return Response(status_code=204)

    @app.get("/folders/fields", response_model=models.BrowseFieldCapabilitiesPayload)
    def get_folder_fields(
        request: Request,
        path: str = "/",
        recursive: bool = True,
    ) -> models.BrowseFieldCapabilitiesPayload:
        with _folder_source(request) as storage:
            return build_folder_field_capabilities(storage, path, recursive=recursive)

    @app.post("/folders/query", response_model=models.BrowseQueryResponse)
    async def post_folder_query(
        body: models.BrowseQueryRequest,
        request: Request,
    ) -> models.BrowseQueryResponse:
        mark_request_handler_started()
        spec = _query_spec_from_payload(body)
        owner = _AnalysisRequest(request)
        with _folder_source(request) as storage:
            if isinstance(storage, TableStorage):
                return await _coordinated_table_query(owner, storage, spec, to_item)
            return await owner.generic(
                "query", query.browse_query_request_token(spec), lambda: build_folder_query(storage, spec, to_item),
            )

    @app.get("/folders", response_model=models.BrowseFolderPayload)
    def get_folder(
        request: Request,
        path: str = "/",
        recursive: bool = False,
        count_only: bool = False,
        offset: int = Query(0, ge=0),
        limit: int | None = Query(None, gt=0, le=RECURSIVE_WINDOW_MAX_LIMIT),
    ) -> models.BrowseFolderPayload:
        context = get_request_context(request)
        with _folder_source(request) as storage:
            return build_folder_index(
                storage,
                path,
                to_item,
                recursive=recursive,
                count_only=count_only,
                offset=offset,
                limit=limit,
                browse_cache=context.recursive_browse_cache,
                hotpath_metrics=context.runtime.hotpath_metrics,
            )

    @app.get("/folders/paths", response_model=models.BrowseFolderPathsPayload)
    def get_folder_paths(request: Request) -> models.BrowseFolderPathsPayload:
        with _folder_source(request) as storage:
            return models.BrowseFolderPathsPayload(paths=_collect_folder_paths(storage))

    @app.post("/folders/facets", response_model=models.BrowseFacetsPayload)
    async def post_folder_facets(
        body: models.BrowseQueryRequest,
        request: Request,
    ) -> models.BrowseFacetsPayload:
        mark_request_handler_started()
        return await _coordinated_facets(request, _query_spec_from_payload(body), to_item)

    @app.get("/folders/facets", response_model=models.BrowseFacetsPayload)
    async def get_folder_facets(
        request: Request,
        path: str = "/",
        recursive: bool = True,
    ) -> models.BrowseFacetsPayload:
        mark_request_handler_started()
        spec = query.BrowseQuerySpec(
            path=canonical_path(path),
            recursive=recursive,
            offset=0,
            limit=1,
        )
        return await _coordinated_facets(request, spec, to_item)
