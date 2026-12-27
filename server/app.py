"""Web server: the map, a live simulation per visitor, and what-if experiments."""
import asyncio
import json
import os
from contextlib import asynccontextmanager
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import engine
from .store import Store

CITY = engine.ROOT / "data" / "city.json"
BUILT = engine.ROOT / "web" / "dist"
MAX_LIVE = 4
EDGES = json.loads(CITY.read_text(encoding="utf8"))["edges"]


@asynccontextmanager
async def lifespan(app):
    await asyncio.to_thread(engine.build)
    app.state.store = Store(os.environ.get("METROPOLIS_DB", engine.ROOT / "metropolis.db"), EDGES)
    app.state.busy = asyncio.Lock()
    app.state.live = 0
    yield


app = FastAPI(title="METROPOLIS", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=2000)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "testserver"])


def same_site(connection):
    """Other websites open in the same browser must not be able to drive this server."""
    origin = connection.headers.get("origin")
    return origin is None or urlsplit(origin).netloc == connection.headers.get("host")


@app.middleware("http")
async def refuse_other_sites(request: Request, call_next):
    if request.method not in ("GET", "HEAD") and not same_site(request):
        return JSONResponse({"detail": "cross-site request refused"}, 403)
    return await call_next(request)


class Experiment(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    closed: list[int] = Field(default=[], max_length=300)
    demand: int = Field(default=20000, ge=500, le=25000)
    signals: Literal["fixed", "adaptive"] = "fixed"


class Command(BaseModel):
    do: Literal["close", "open", "signals", "speed", "demand"]
    value: float | str | list[int]


def check_roads(roads):
    if any(not 0 <= r < len(EDGES) for r in roads):
        raise HTTPException(422, "unknown road")


@app.get("/api/city")
def city():
    return FileResponse(CITY, media_type="application/json")


@app.get("/api/experiments")
def experiments():
    return app.state.store.all()


@app.get("/api/experiments/{key}")
def experiment(key: int):
    return app.state.store.get(key) or missing()


@app.delete("/api/experiments/{key}", status_code=204)
def delete(key: int):
    if not app.state.store.delete(key):
        missing()


def missing():
    raise HTTPException(404, "no such experiment")


@app.post("/api/experiments", status_code=201)
async def run_experiment(e: Experiment):
    closed = sorted(set(e.closed))
    check_roads(closed)
    if not closed and e.signals == "fixed":
        raise HTTPException(422, "Close a road or switch to adaptive signals first, so there is something to test.")
    if app.state.busy.locked():
        raise HTTPException(409, "Another experiment is still running.")
    async with app.state.busy:
        try:
            runs, flows = await asyncio.to_thread(engine.compare, closed, e.demand, e.signals)
        except ValueError as error:
            raise HTTPException(422, str(error))
        return await asyncio.to_thread(app.state.store.save, e.name, closed, e.demand, e.signals, runs, flows)


def engine_line(text):
    """Turn a browser message into one engine command, or None if it is not a valid one."""
    try:
        c = Command.model_validate_json(text)
        if c.do in ("close", "open"):
            if not isinstance(c.value, list) or not c.value:
                return None
            check_roads(c.value)
            return f"{c.do} {','.join(map(str, c.value))}\n"
        if c.do == "signals":
            return f"signals {c.value}\n" if c.value in ("fixed", "adaptive") else None
        return f"{c.do} {float(c.value):.3f}\n" if isinstance(c.value, (int, float)) else None
    except (ValidationError, HTTPException):
        return None


@app.websocket("/api/live")
async def live(socket: WebSocket, demand: int = Query(default=12000, ge=500, le=25000)):
    if not same_site(socket):
        return await socket.close(1008)
    await socket.accept()
    if app.state.live >= MAX_LIVE:
        return await socket.close(1013, "too many live views are open")
    app.state.live += 1
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            *engine.arguments("live", demand=demand), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=1 << 23)

        async def send():
            while line := await process.stdout.readline():
                await socket.send_text(line.decode())

        async def receive():
            while True:
                if line := engine_line(await socket.receive_text()):
                    process.stdin.write(line.encode())
                    await process.stdin.drain()

        tasks = [asyncio.create_task(send()), asyncio.create_task(receive())]
        finished, others = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in others:
            task.cancel()
        await asyncio.gather(*others, return_exceptions=True)
        for task in finished:
            if not isinstance(task.exception(), (WebSocketDisconnect, ConnectionError, RuntimeError, type(None))):
                raise task.exception()
    finally:
        app.state.live -= 1
        if process and process.returncode is None:
            process.kill()
            await process.wait()


if BUILT.exists():
    app.mount("/", StaticFiles(directory=BUILT, html=True))
