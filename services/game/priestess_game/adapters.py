from __future__ import annotations


class NotBuiltError(NotImplementedError):
    def __init__(self, part: str) -> None:
        super().__init__(f"{part} is not implemented yet (build phase D)")


class ArknightsScreen:
    def __init__(self) -> None:
        raise NotBuiltError("Arknights screen and input adapter")


class ArknightsStrategy:
    def __init__(self) -> None:
        raise NotBuiltError("Arknights strategy")
