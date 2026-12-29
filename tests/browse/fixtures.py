"""Immutable starting queries shared by the record evaluator and table tests."""

from dataclasses import replace

from lenslet.browse.query import (
    BrowseFilterAst,
    BrowseFilterClause,
    BrowseQuerySpec,
    BuiltinSortSpec,
    CategoricalInFilter,
)

GALLERY = BrowseQuerySpec(path="/gallery", recursive=True, offset=0, limit=10)
GALLERY_BY_NAME = replace(GALLERY, sort=BuiltinSortSpec("name", "asc"))
TARGET_FILTER = CategoricalInFilter("source_column", ("target",))


def all_of(*clauses: BrowseFilterClause) -> BrowseFilterAst:
    return BrowseFilterAst(and_clauses=clauses)
