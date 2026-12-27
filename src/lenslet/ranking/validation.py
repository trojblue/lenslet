from __future__ import annotations

from datetime import datetime, timezone

from pydantic import BaseModel, ConfigDict, Field, StrictInt, ValidationError, field_validator

from .dataset import RankingDataset
from .models import MAX_SAVE_SEQUENCE, RankingResultEntry


class RankingValidationError(ValueError):
    """Raised when ranking save payload validation fails."""


class RankingSavePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    instance_id: str
    final_ranks: list[list[str]] = Field(default_factory=list)
    rank_positions: list[StrictInt] | None = None
    started_at: str | None = None
    submitted_at: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)
    completed: bool | None = None
    save_seq: StrictInt = Field(default=1, ge=1, le=MAX_SAVE_SEQUENCE)

    @field_validator("instance_id", mode="before")
    @classmethod
    def _coerce_instance_id(cls, value: object) -> str:
        if value is None:
            raise ValueError("instance_id is required")
        text = str(value).strip()
        if not text:
            raise ValueError("instance_id cannot be empty")
        return text

    @field_validator("final_ranks")
    @classmethod
    def _validate_rank_groups(cls, groups: list[list[str]]) -> list[list[str]]:
        for idx, group in enumerate(groups):
            if not isinstance(group, list):
                raise ValueError(f"final_ranks[{idx}] must be an array")
            if not group:
                raise ValueError(f"final_ranks[{idx}] cannot be empty")
            for value in group:
                if not isinstance(value, str) or not value.strip():
                    raise ValueError(f"final_ranks[{idx}] contains an invalid image_id")
        return groups


def validate_save_payload(payload: object, dataset: RankingDataset) -> RankingResultEntry:
    if isinstance(payload, RankingSavePayload):
        body = payload
    else:
        if not isinstance(payload, dict):
            raise RankingValidationError("request body must be a JSON object")
        try:
            body = RankingSavePayload.model_validate(payload)
        except ValidationError as exc:
            raise RankingValidationError(_first_validation_error(exc)) from exc

    instance = dataset.get_instance(body.instance_id)
    if instance is None:
        raise RankingValidationError(f"unknown instance_id: {body.instance_id}")

    expected_ids = set(instance.image_ids)
    positions = body.rank_positions
    if positions is not None:
        if len(positions) != len(body.final_ranks):
            raise RankingValidationError("provide one rank position per group")
        previous = 0
        for position in positions:
            if not previous < position <= len(expected_ids):
                raise RankingValidationError("rank positions must increase within the available ranks")
            previous = position

    seen_ids: set[str] = set()
    for group_idx, group in enumerate(body.final_ranks):
        for image_id in group:
            if image_id not in expected_ids:
                raise RankingValidationError(
                    f"final_ranks[{group_idx}] includes unknown image_id: {image_id}",
                )
            if image_id in seen_ids:
                raise RankingValidationError(f"duplicate image_id in ranking payload: {image_id}")
            seen_ids.add(image_id)

    missing_ids = [image_id for image_id in instance.image_ids if image_id not in seen_ids]
    completed = body.completed if body.completed is not None else (not missing_ids)
    if completed and missing_ids:
        raise RankingValidationError(
            "completed ranking must include every image exactly once",
        )

    entry: RankingResultEntry = {
        "instance_id": instance.instance_id,
        "instance_index": instance.instance_index,
        "final_ranks": body.final_ranks,
        "completed": bool(completed),
        "save_seq": body.save_seq,
        "submitted_at": body.submitted_at or _utc_now_iso(),
    }
    if positions is not None:
        entry["rank_positions"] = positions
    if missing_ids:
        entry["missing_image_ids"] = missing_ids
    if body.started_at is not None:
        entry["started_at"] = body.started_at
    if body.duration_ms is not None:
        entry["duration_ms"] = body.duration_ms
    return entry


def derive_progress(
    dataset: RankingDataset,
    latest_entries_by_instance: dict[str, RankingResultEntry],
) -> dict[str, object]:
    completed_instance_ids: list[str] = []
    last_completed_index: int | None = None
    first_unfinished_index: int | None = None
    for instance in dataset.instances:
        entry = latest_entries_by_instance.get(instance.instance_id)
        if entry is not None and entry["completed"]:
            completed_instance_ids.append(instance.instance_id)
            last_completed_index = instance.instance_index
        elif first_unfinished_index is None:
            first_unfinished_index = instance.instance_index

    return {
        "completed_instance_ids": completed_instance_ids,
        "last_completed_instance_index": last_completed_index,
        "resume_instance_index": first_unfinished_index or 0,
        "total_instances": dataset.instance_count,
    }


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _first_validation_error(exc: ValidationError) -> str:
    first = exc.errors()[0] if exc.errors() else {"msg": "invalid request payload", "loc": ()}
    loc = ".".join(str(part) for part in first.get("loc", ()))
    msg = str(first.get("msg", "invalid request payload"))
    return f"{loc}: {msg}" if loc else msg
