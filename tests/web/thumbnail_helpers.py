from threading import Event


class ThumbnailRequest:
    def __init__(self, disconnect: Event | None = None) -> None:
        self.disconnect = disconnect

    async def is_disconnected(self) -> bool:
        return self.disconnect is not None and self.disconnect.is_set()
