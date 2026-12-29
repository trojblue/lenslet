import pytest


@pytest.fixture
def anyio_backend() -> str:
    # The gallery's workers, queues and cancellation paths use asyncio primitives.
    return "asyncio"
