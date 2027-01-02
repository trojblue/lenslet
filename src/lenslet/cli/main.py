"""Thin argv dispatcher for the Lenslet CLI."""

from __future__ import annotations

import sys

from .common import CliError


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    try:
        if args and args[0] == "rank":
            from .rank import _run_rank

            _run_rank(args[1:])
            return

        from .browse_args import _parse_browse_args_or_exit

        options = _parse_browse_args_or_exit(args)
        from .browse import _run_browse

        _run_browse(options)
    except CliError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
