"""Argument parsing and normalization for the browse CLI command."""

from __future__ import annotations

import argparse
import sys
from dataclasses import dataclass, replace

from ..storage.image_media import DEFAULT_THUMB_CACHE_MIB, DEFAULT_THUMB_QUALITY, DEFAULT_THUMB_SIZE


@dataclass(frozen=True, slots=True)
class ThumbnailPreparation:
    limit: int
    folder: str
    offset: int
    remote_limit: int


@dataclass(frozen=True, slots=True)
class BrowseCliArgs:
    directory: str
    host: str
    port: int | None
    thumb_size: int
    thumb_quality: int
    source_column: str | None
    path_column: str | None
    base_dir: str | None
    dimension_cache: str
    cache_dimensions: bool
    skip_dimension_probe: bool
    thumb_cache_mib: int
    og_preview: bool
    reload: bool
    no_write: bool
    trust_remote_paths: bool
    embedding_column: list[str] | None
    embedding_metric: list[str] | None
    embed: bool
    batch_size: int
    parquet_batch_size: int
    num_workers: int
    embedding_preload: bool
    embedding_cache: bool
    embedding_cache_dir: str | None
    verbose: bool
    share: bool
    allow_remote_writes: bool
    preparation: ThumbnailPreparation | None = None

    @classmethod
    def from_namespace(cls, args: argparse.Namespace) -> "BrowseCliArgs":
        return cls(
            directory=str(args.directory),
            host=str(args.host),
            port=args.port,
            thumb_size=int(args.thumb_size),
            thumb_quality=int(args.thumb_quality),
            source_column=args.source_column,
            path_column=args.path_column,
            base_dir=args.base_dir,
            dimension_cache=str(args.dimension_cache),
            cache_dimensions=str(args.dimension_cache) == "source",
            skip_dimension_probe=bool(args.skip_dimension_probe),
            thumb_cache_mib=args.thumb_cache_mib,
            og_preview=bool(args.og_preview),
            reload=bool(args.reload),
            no_write=bool(args.no_write),
            trust_remote_paths=bool(args.trust_remote_paths),
            embedding_column=list(args.embedding_column) if args.embedding_column else None,
            embedding_metric=list(args.embedding_metric) if args.embedding_metric else None,
            embed=bool(args.embed),
            batch_size=int(args.batch_size),
            parquet_batch_size=int(args.parquet_batch_size),
            num_workers=int(args.num_workers),
            embedding_preload=bool(args.embedding_preload),
            embedding_cache=bool(args.embedding_cache),
            embedding_cache_dir=args.embedding_cache_dir,
            verbose=bool(args.verbose),
            share=bool(args.share),
            allow_remote_writes=bool(args.allow_remote_writes),
            preparation=ThumbnailPreparation(
                args.prepare_thumbnails, args.folder or "/", args.offset or 0, args.remote_limit or 0,
            ) if args.prepare_thumbnails is not None else None,
        )


def _build_browse_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="lenslet",
        description="Lenslet - Lightweight image gallery server",
        epilog="Example: lenslet ~/Pictures --port 7070",
    )
    parser.set_defaults(cache_dimensions=False)
    parser.add_argument(
        "directory",
        type=str,
        nargs="?",
        help="Directory containing images, a Parquet table, or an HF dataset (org/dataset) to serve",
    )
    parser.add_argument(
        "-p", "--port",
        type=int,
        default=None,
        help="Port to listen on (default: 7070; auto-increment if in use)",
    )
    parser.add_argument(
        "-H", "--host",
        type=str,
        default="127.0.0.1",
        help="Host to bind to (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--thumb-size",
        type=int,
        default=DEFAULT_THUMB_SIZE,
        help="Thumbnail short edge size in pixels (default: %(default)s)",
    )
    parser.add_argument(
        "--thumb-quality",
        type=int,
        default=DEFAULT_THUMB_QUALITY,
        help="Thumbnail WebP quality 1-100 (default: %(default)s)",
    )
    parser.add_argument(
        "--source-column",
        type=str,
        default=None,
        help="Column to load images from in table mode (items.parquet or .parquet file)",
    )
    parser.add_argument(
        "--path-column",
        type=str,
        default=None,
        help="Column to use as Lenslet logical paths in table mode",
    )
    parser.add_argument(
        "--base-dir",
        type=str,
        default=None,
        help="Base directory for resolving relative paths in table mode",
    )
    parser.add_argument(
        "--dimension-cache",
        choices=("workspace", "source", "none"),
        default="workspace",
        help="Where to cache probed width/height dimensions (default: workspace)",
    )
    parser.add_argument(
        "--write-source-dimensions",
        action="store_const",
        const="source",
        dest="dimension_cache",
        help="Opt in to writing probed width/height dimensions back into the source Parquet",
    )
    parser.add_argument(
        "--no-cache-dimensions",
        action="store_const",
        const="none",
        dest="dimension_cache",
        help="Disable workspace dimension cache writes and source dimension writes",
    )
    parser.add_argument(
        "--probe-dimensions",
        action="store_false",
        dest="skip_dimension_probe",
        default=True,
        help="Probe missing image dimensions during table load",
    )
    cache = parser.add_mutually_exclusive_group()
    cache.add_argument(
        "--thumb-cache-mib",
        type=int,
        default=DEFAULT_THUMB_CACHE_MIB,
        metavar="N",
        help="Disk budget per workspace for thumbnails in MiB (default: %(default)s, 0 disables)",
    )
    cache.add_argument(
        "--no-thumb-cache",
        action="store_const",
        const=0,
        dest="thumb_cache_mib",
        help="Disable the thumbnail disk cache",
    )
    prepare = parser.add_argument_group("Offline thumbnail preparation")
    prepare.add_argument(
        "--prepare-thumbnails", type=int, metavar="N",
        help="Prepare up to N rows in Date added order, newest first, then exit",
    )
    prepare.add_argument(
        "--folder", metavar="PATH", help="Gallery folder and its descendants (default: /)",
    )
    prepare.add_argument(
        "--offset", type=int, metavar="N", help="Rows to skip before preparing (default: 0)",
    )
    prepare.add_argument(
        "--remote-limit", type=int, metavar="N",
        help="Permit up to N HTTP or S3 rows (default: 0). Each may download an entire original.",
    )
    parser.add_argument(
        "--no-og-preview",
        action="store_false",
        dest="og_preview",
        default=True,
        help="Disable dataset-based social preview image",
    )
    parser.add_argument(
        "--reload",
        action="store_true",
        help="Enable auto-reload for development",
    )
    parser.add_argument(
        "--no-write",
        action="store_true",
        help="Use a temp workspace under the system temp directory (keeps the source dataset read-only)",
    )
    parser.add_argument(
        "--trust-remote-paths",
        action="store_true",
        help=(
            "Allow remote parquet/HF tables to read local filesystem paths from their source column. "
            "Security-sensitive; only use remote datasets you trust."
        ),
    )
    parser.add_argument(
        "--embedding-column",
        action="append",
        default=None,
        help="Embedding column name (repeatable, comma-separated allowed)",
    )
    parser.add_argument(
        "--embedding-metric",
        action="append",
        default=None,
        help="Embedding metric override in NAME:METRIC form (repeatable)",
    )
    parser.add_argument(
        "--embed",
        action="store_true",
        help="Run CPU embedding inference on a parquet file before launch",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=32,
        help="Embedding inference batch size (used with --embed)",
    )
    parser.add_argument(
        "--parquet-batch-size",
        type=int,
        default=256,
        help="Rows per parquet batch when embedding (used with --embed)",
    )
    parser.add_argument(
        "--num-workers",
        type=int,
        default=8,
        help="Parallel image loading workers (used with --embed)",
    )
    parser.add_argument(
        "--embedding-preload",
        action="store_true",
        help="Preload embedding indexes on startup",
    )
    parser.add_argument(
        "--no-embedding-cache",
        action="store_false",
        dest="embedding_cache",
        default=True,
        help="Disable embedding cache",
    )
    parser.add_argument(
        "--embedding-cache-dir",
        type=str,
        default=None,
        help="Override embedding cache directory",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Show detailed server logs",
    )
    parser.add_argument(
        "--share",
        action="store_true",
        help="Create a public share URL via cloudflared",
    )
    parser.add_argument(
        "--allow-remote-writes",
        action="store_true",
        help="Allow anyone who can reach the server to modify workspace data",
    )
    parser.add_argument(
        "-v", "--version",
        action="store_true",
        help="Show version and exit",
    )
    return parser


def _parse_browse_args_or_exit(argv: list[str] | None) -> BrowseCliArgs:
    parser = _build_browse_parser()
    args = parser.parse_args(argv)

    if args.version:
        from ..version import get_version

        print(f"lenslet {get_version()}")
        sys.exit(0)

    if not args.directory:
        parser.print_help()
        sys.exit(1)

    if args.thumb_cache_mib < 0:
        parser.error("--thumb-cache-mib must be zero or greater")
    _validate_preparation(parser, args)
    return BrowseCliArgs.from_namespace(args)


def _validate_preparation(parser: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    if args.prepare_thumbnails is None:
        if any(value is not None for value in (args.folder, args.offset, args.remote_limit)):
            parser.error("--folder, --offset and --remote-limit require --prepare-thumbnails")
        return
    if args.prepare_thumbnails <= 0 or (args.offset or 0) < 0:
        parser.error("Use a positive --prepare-thumbnails count and a nonnegative --offset")
    if not 0 <= (args.remote_limit or 0) <= args.prepare_thumbnails:
        parser.error("--remote-limit must be between zero and the --prepare-thumbnails count")
    if not args.thumb_cache_mib:
        parser.error("--prepare-thumbnails requires a positive --thumb-cache-mib budget")
    if args.thumb_size < 1 or not 1 <= args.thumb_quality <= 100:
        parser.error("Use a positive --thumb-size and --thumb-quality between 1 and 100")
    if (
        args.port is not None or args.host != "127.0.0.1" or args.share or args.reload
        or args.allow_remote_writes or args.trust_remote_paths
    ):
        parser.error("--prepare-thumbnails runs offline. Remove server and sharing options")
    if args.embed or args.embedding_preload or not args.skip_dimension_probe or args.dimension_cache == "source":
        parser.error("--prepare-thumbnails cannot run embedding, dimension probes or source writes")


def _normalize_browse_args(args: BrowseCliArgs) -> BrowseCliArgs:
    if args.no_write and args.dimension_cache == "source":
        print("[lenslet] --no-write uses a temp workspace dimension cache instead of writing source Parquet.")
        return replace(args, dimension_cache="workspace", cache_dimensions=False)
    return args
