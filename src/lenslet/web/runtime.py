from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, field

from .app.options import BrowseAppOptions
from .cache.thumbs import ThumbCache
from .hotpath import HotpathTelemetry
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
    storage: BrowseAppStorage,
    workspace: Workspace,
    options: BrowseAppOptions,
    *,
    current_storage: Callable[[], BrowseAppStorage],
    thumb_cache: ThumbCache | None,
    thumb_workers: int,
) -> AppRuntime:
    broker = EventBroker()
    idempotency_cache = IdempotencyCache()
    hotpath_metrics = HotpathTelemetry()
    label_writer = LabelWriteBuffer.open(
        workspace,
        storage,
        broker=broker,
        idempotency_cache=idempotency_cache,
    )
    presence = PresenceTracker(
        view_ttl=options.presence_view_ttl,
        edit_ttl=options.presence_edit_ttl,
    )
    thumb_queue = ThumbnailScheduler(
        max_workers=thumb_workers, extra_jpeg_workers=extra_jpeg_worker_count(),
    )
    return AppRuntime(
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
        query_coordinator=TableQueryCoordinator(on_analysis_event=hotpath_metrics.record_analysis),
        table_source_monitor=TableSourceMonitor(current_storage, broker),
    )
