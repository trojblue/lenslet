from __future__ import annotations

from pathlib import PurePosixPath

import pytest

from lenslet.terminal_banner import (
    banner_row,
    fit_terminal_text,
    server_banner,
    terminal_cell_width,
)

_TOP_BORDER = "\u250c" + ("\u2500" * 49) + "\u2510"


def test_banner_row_pads_full_server_url_to_box_width() -> None:
    row = banner_row("Server:", "http://127.0.0.1:7072")

    assert "http://127.0.0.1:7072" in row
    assert terminal_cell_width(row) == terminal_cell_width(_TOP_BORDER)


@pytest.mark.parametrize(
    ("label", "path", "visible"),
    [
        (
            "Target:",
            PurePosixPath("/projects/seasonal/review/Wildlife benchmark"),
            "…/review/Wildlife benchmark",
        ),
        ("Target:", "/a/very long parent containing spaces/雪山 #2/資料.parquet", "…/雪山 #2/資料.parquet"),
        ("Target:", "https://host.example/sets/set.parquet?sig=hidden", "…/host.example/sets/set.parquet"),
        (
            "Dataset:",
            r"C:\Pictures\Project with a long name\Final\photos.json",
            r"…\Final\photos.json",
        ),
        (
            "Results:",
            "/results/" + "wildlife_" * 7 + "v3.results.jsonl",
            "wildlife_wildlife…_v3.results.jsonl",
        ),
        ("Results:", "unknown", "unknown"),
    ],
)
def test_banner_row_keeps_distinguishing_path_components(
    label: str, path: object, visible: str,
) -> None:
    row = banner_row(label, path)

    assert visible in row
    assert terminal_cell_width(row) == terminal_cell_width(_TOP_BORDER)


def test_banner_row_accounts_for_wide_characters() -> None:
    row = banner_row("Label:", "score\U0001f50dabc")

    assert "score\U0001f50dabc" in row
    assert terminal_cell_width(row) == terminal_cell_width(_TOP_BORDER)


def test_narrow_values_keep_combining_marks_attached_and_within_the_cell_budget() -> None:
    text = "雪e\u0301山 / 湖e\u0301.jpg"
    for width in range(terminal_cell_width(text) + 1):
        fitted = fit_terminal_text(text, width)
        assert terminal_cell_width(fitted) == width
        assert "…\u0301" not in fitted
    assert fit_terminal_text(text, 1) == "…"
    assert fit_terminal_text(text, terminal_cell_width(text)) == text


def test_target_hides_remote_credentials_without_mistaking_local_punctuation_for_a_url() -> None:
    row = banner_row("Target:", "https://user:secret@host.test/group/a.parquet?key=private#token")
    assert "https://host.test/group/a.parquet" in row
    assert all(part not in row for part in ("user", "secret", "private", "token"))
    assert "secret" not in banner_row("Target:", "https://[invalid/a.parquet?key=secret")
    assert "/review/Trial #2? ✓" in banner_row("Target:", "/review/Trial #2? ✓")


def test_untrusted_filenames_cannot_overwrite_the_banner() -> None:
    row = banner_row("Dataset:", "photo\n\r\x1b[2J\u202e.json")
    assert row.isprintable()
    assert ".json" in row
    assert terminal_cell_width(row) == terminal_cell_width(_TOP_BORDER)


def test_server_banner_keeps_explicit_hosts_and_never_clips_an_ipv6_link() -> None:
    for host, expected in (("gallery.local", "gallery.local"), ("::1", "[::1]"), ("[::1]", "[::1]")):
        row, footer = server_banner(host, 7070)
        assert f"http://{expected}:7070" in row
        assert footer == ""

    host = "2001:db8:1234:5678:aaaa:bbbb:cccc:dddd"
    row, footer = server_banner(host, 7070)
    assert terminal_cell_width(row) == terminal_cell_width(_TOP_BORDER)
    assert "http://" not in row
    assert f"http://[{host}]:7070" in footer
