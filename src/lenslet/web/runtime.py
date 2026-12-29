from __future__ import annotations

import threading
from dataclasses import dataclass, field, replace

from fastapi import FastAPI

from .app.options import BrowseAppOptions
from .auth import get_mutation_policy
from .cache.thumbs import ThumbCache
from .hotpath import HotpathTelemetry
from .lifecycle import register_lifecycle_handlers
from .media import extra_jpeg_worker_count
from .preview import PreviewService
from .sync.events import EventBroker, IdempotencyCache
from .sync.persistence import LabelWriteBuffer
from .sync.presence import PresenceMetrics, PresenceTracker
from .source_monitor import TableSourceMonitor
from .thumbs import ThumbnailScheduler
from ..storage.base import BrowseAppStorage
from ..storage.table.query_coordinator import TableQueryCoordinator
from ..workspace import Workspace


@dataclass(frozen=True)
class AppRuntime:
    sidecar_lock: threading.Lock
    broker: EventBroker
    idempotency_cache: IdempotencyCache
    label_writer: LabelWriteBuffer
    presence: PresenceTracker
    presence_metrics: PresenceMetrics
    presence_prune_interval: float
    thumb_queue: ThumbnailScheduler
    thumb_cache: ThumbCache | None
    hotpath_metrics: HotpathTelemetry
    query_coordinator: TableQueryCoordinator
    table_source_monitor: TableSourceMonitor
    previews: PreviewService = field(default_factory=PreviewService)


def build_app_runtime(
    app: FastAPI,
    storage: BrowseAppStorage,
    workspace: Workspace,
    options: BrowseAppOptions,
    *,
    thumb_cache: ThumbCache | None,
    thumb_workers: int,
) -> AppRuntime:
    broker = EventBroker()
    idempotency_cache = IdempotencyCache()
    hotpath_metrics = HotpathTelemetry()
    # A read-only gallery may still have a writable thumbnail cache. Keep
    # its label reader from ever publishing a stale snapshot on shutdown.
    if get_mutation_policy(app).mode == "read_only":
        workspace = replace(workspace, can_write=False)
    label_writer = LabelWriteBuffer.open(
        workspace,
        storage,
        broker=broker,
        idempotency_cache=idempotency_cache,
    )
    register_lifecycle_handlers(app, startup=label_writer.start, shutdown=label_writer.close)
    presence = PresenceTracker(
        view_ttl=options.presence_view_ttl,
        edit_ttl=options.presence_edit_ttl,
    )
    thumb_queue = ThumbnailScheduler(
        max_workers=thumb_workers, extra_jpeg_workers=extra_jpeg_worker_count(),
    )
    register_lifecycle_handlers(app, startup=thumb_queue.start, shutdown=thumb_queue.close)
    query_coordinator = TableQueryCoordinator(on_analysis_event=hotpath_metrics.record_analysis)
    register_lifecycle_handlers(app, startup=query_coordinator.start, shutdown=query_coordinator.close)
    table_source_monitor = TableSourceMonitor(storage, broker)
    register_lifecycle_handlers(app, startup=table_source_monitor.start, shutdown=table_source_monitor.close)
    runtime = AppRuntime(
        sidecar_lock=threading.Lock(),
        broker=broker,
        idempotency_cache=idempotency_cache,
        label_writer=label_writer,
        presence=presence,
        presence_metrics=PresenceMetrics(),
        presence_prune_interval=options.presence_prune_interval,
        thumb_queue=thumb_queue,
        thumb_cache=thumb_cache,
        hotpath_metrics=hotpath_metrics,
        query_coordinator=query_coordinator,
        table_source_monitor=table_source_monitor,
    )
    register_lifecycle_handlers(app, shutdown=runtime.previews.close)
    return runtime
