"""NOT IMPLEMENTED (phase D): the connections to the real game and to the core."""

from __future__ import annotations


class NotBuiltError(NotImplementedError):
    def __init__(self, part: str) -> None:
        super().__init__(f"{part} is not implemented yet (build phase D)")


class ArknightsScreen:
    """Will observe, execute and verify against your own game client."""

    def __init__(self) -> None:
        raise NotBuiltError("Arknights screen and input adapter")


class AgentProposer:
    """Will ask the one character agent in the core for the next action, so no second mind plays."""

    def __init__(self) -> None:
        raise NotBuiltError("agent-driven game proposer")
