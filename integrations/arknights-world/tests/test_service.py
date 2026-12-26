import asyncio
import json
import unittest

from priestess_game.controller import Control, GameController
from priestess_game.service import EventPoster, GameService

from .test_controller import FakeGame


async def call(port, method, path, body=None):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    data = b"" if body is None else json.dumps(body).encode()
    writer.write(f"{method} {path} HTTP/1.1\r\ncontent-length: {len(data)}\r\n\r\n".encode() + data)
    await writer.drain()
    raw = await reader.read()
    writer.close()
    head, _, payload = raw.partition(b"\r\n\r\n")
    return int(head.split()[1]), json.loads(payload)


class ServiceRules(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.game = g = FakeGame()
        self.controller = GameController(
            g, g, g, g, max_observation_age_ms=2000, max_consecutive_failures=2, clock=lambda: g.now
        )
        self.service = GameService(self.controller, idle_delay=0.001)
        await self.service.start()
        self.port = self.service.port

    async def asyncTearDown(self):
        await self.service.close()

    async def test_control_reaches_the_controller_without_the_core(self):
        self.assertEqual(await call(self.port, "POST", "/control", {"command": "start"}), (200, {"control": "running"}))
        self.assertEqual(await call(self.port, "POST", "/control", {"command": "take_over"}), (200, {"control": "user"}))
        self.assertEqual(self.controller.control, Control.USER)
        status, body = await call(self.port, "POST", "/control", {"command": "resume"})
        self.assertEqual(status, 409)
        self.assertEqual((await call(self.port, "POST", "/control", {"command": "fly"}))[0], 409)
        self.assertEqual((await call(self.port, "POST", "/control", {"x": 1}))[0], 400)

    async def test_a_task_runs_in_the_background_and_reports_its_state(self):
        self.game.plan = ["move", "fight"]
        status, body = await call(self.port, "POST", "/tasks", {"taskId": "t1", "goal": "clear"})
        self.assertEqual((status, body["status"]), (200, "running"))
        for _ in range(200):
            status, body = await call(self.port, "GET", "/tasks/t1")
            if body["status"] != "running":
                break
            await asyncio.sleep(0.005)
        self.assertEqual(body, {"taskId": "t1", "status": "succeeded", "steps": 2, "detail": "finished the plan"})
        self.assertEqual((await call(self.port, "POST", "/tasks", {"taskId": "t1", "goal": "again"}))[0], 409)
        self.assertEqual((await call(self.port, "GET", "/tasks/none"))[0], 404)

    async def test_stop_ends_a_running_task(self):
        self.game.plan = [None] * 100000
        await call(self.port, "POST", "/tasks", {"taskId": "t1", "goal": "wait"})
        self.assertEqual((await call(self.port, "POST", "/tasks", {"taskId": "t2", "goal": "x"}))[0], 409)
        await call(self.port, "POST", "/control", {"command": "stop"})
        for _ in range(200):
            _, body = await call(self.port, "GET", "/tasks/t1")
            if body["status"] != "running":
                break
            await asyncio.sleep(0.005)
        self.assertEqual(body["status"], "cancelled")


class PosterRules(unittest.IsolatedAsyncioTestCase):
    async def test_events_reach_the_core_in_the_order_they_happened(self):
        received = []

        async def core(reader, writer):
            head = await reader.readuntil(b"\r\n\r\n")
            length = int(head.lower().split(b"content-length:")[1].split(b"\r\n")[0])
            received.append(json.loads(await reader.readexactly(length))["n"])
            if len(received) == 1:
                await asyncio.sleep(0.05)
            writer.write(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")
            await writer.drain()
            writer.close()

        server = await asyncio.start_server(core, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        poster = EventPoster(f"http://127.0.0.1:{port}")
        for n in range(5):
            poster({"n": n})
        await poster.drain()
        server.close()
        await server.wait_closed()
        self.assertEqual(received, [0, 1, 2, 3, 4])

    async def test_a_core_that_is_down_does_not_stop_the_game(self):
        poster = EventPoster("http://127.0.0.1:9", timeout=0.2)
        poster({"n": 1})
        await poster.drain()
