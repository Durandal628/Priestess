from __future__ import annotations

import asyncio
import json
import urllib.request
from typing import Any

from .controller import GameController, Task

MAX_BODY_BYTES = 100_000
REASONS = {200: "OK", 400: "Bad Request", 404: "Not Found", 409: "Conflict", 500: "Internal Server Error"}


class EventPoster:
    def __init__(self, core_url: str, timeout: float = 2.0) -> None:
        self._url = core_url.rstrip("/") + "/events"
        self._timeout = timeout
        self._last: asyncio.Task[None] | None = None

    def _post(self, event: dict[str, Any]) -> None:
        request = urllib.request.Request(
            self._url, data=json.dumps(event).encode("utf-8"), headers={"content-type": "application/json"},
            method="POST",
        )
        try:
            urllib.request.urlopen(request, timeout=self._timeout).close()
        except OSError:
            pass

    async def _after(self, previous: asyncio.Task[None] | None, event: dict[str, Any]) -> None:
        if previous is not None:
            await asyncio.gather(previous, return_exceptions=True)
        await asyncio.to_thread(self._post, event)

    def __call__(self, event: dict[str, Any]) -> None:
        self._last = asyncio.get_running_loop().create_task(self._after(self._last, event))

    async def drain(self) -> None:
        if self._last is not None:
            await asyncio.gather(self._last, return_exceptions=True)


class GameService:
    def __init__(self, controller: GameController, *, idle_delay: float = 0.2) -> None:
        self._controller = controller
        self._idle_delay = idle_delay
        self._running: asyncio.Task[Any] | None = None
        self._server: asyncio.Server | None = None

    @property
    def port(self) -> int:
        assert self._server is not None
        return self._server.sockets[0].getsockname()[1]

    async def start(self, port: int = 0) -> None:
        self._server = await asyncio.start_server(self._serve, "127.0.0.1", port)

    async def close(self) -> None:
        self._controller.stop()
        if self._running is not None:
            self._running.cancel()
            await asyncio.gather(self._running, return_exceptions=True)
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    def handle(self, method: str, path: str, body: Any) -> tuple[int, dict[str, Any]]:
        if method == "GET" and path == "/health":
            return 200, {"ok": True, "control": self._controller.control.value}
        if method == "POST" and path == "/control":
            if not isinstance(body, dict) or set(body) != {"command"}:
                return 400, {"error": "expected {command}"}
            try:
                control = self._controller.command(str(body["command"]))
            except ValueError as error:
                return 409, {"error": str(error)}
            return 200, {"control": control.value}
        if method == "POST" and path == "/tasks":
            if not isinstance(body, dict) or not body.get("taskId") or not body.get("goal"):
                return 400, {"error": "expected {taskId, goal}"}
            if self._running is not None and not self._running.done():
                return 409, {"error": "another task is running"}
            if self._controller.task(str(body["taskId"])) is not None:
                return 409, {"error": "this taskId was already used"}
            task = Task(str(body["taskId"]), str(body["goal"]))
            self._running = asyncio.get_running_loop().create_task(
                self._controller.run_task(task, idle_delay=self._idle_delay)
            )
            return 200, {"taskId": task.task_id, "status": "running", "steps": 0, "detail": ""}
        if method == "GET" and path.startswith("/tasks/"):
            state = self._controller.task(path.removeprefix("/tasks/"))
            return (200, state.to_json()) if state else (404, {"error": "no such task"})
        return 404, {"error": "not found"}

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        status, payload = 400, {"error": "bad request"}
        try:
            method, path, _ = (await reader.readline()).decode("latin-1").split(" ", 2)
            length = 0
            while (line := (await reader.readline()).decode("latin-1").strip()):
                name, _, value = line.partition(":")
                if name.lower() == "content-length":
                    length = int(value)
            if length > MAX_BODY_BYTES:
                raise ValueError("body too large")
            body = json.loads(await reader.readexactly(length)) if length else None
            status, payload = self.handle(method, path, body)
        except (ValueError, asyncio.IncompleteReadError):
            pass
        except Exception as error:
            status, payload = 500, {"error": str(error)}
        data = json.dumps(payload).encode("utf-8")
        head = f"HTTP/1.1 {status} {REASONS[status]}\r\ncontent-type: application/json\r\ncontent-length: {len(data)}\r\nconnection: close\r\n\r\n"
        writer.write(head.encode("latin-1") + data)
        await writer.drain()
        writer.close()
