import asyncio
import inspect
import threading

from .cards import Card
from .chat import Agent, Agents, Chat
from .client import Herald


class _Blocking:
    """Blocking view of an async object: coroutines run on the client's loop thread, async generators
    become iterators, and cards, chats and agents it returns are wrapped the same way."""

    def __init__(self, target, run):
        self._target, self._run = target, run

    def _wrap(self, value):
        return _Blocking(value, self._run) if isinstance(value, (Card, Chat, Agent, Agents)) else value

    def _iterate(self, generator):
        try:
            while True:
                try:
                    yield self._wrap(self._run(anext(generator)))
                except StopAsyncIteration:
                    return
        finally:
            self._run(generator.aclose())

    def __getattr__(self, name):
        value = getattr(self._target, name)
        if inspect.iscoroutinefunction(value):
            return lambda *args, **kwargs: self._wrap(self._run(value(*args, **kwargs)))
        if inspect.isasyncgenfunction(value):
            return lambda *args, **kwargs: self._iterate(value(*args, **kwargs))
        return self._wrap(value)


class SyncHerald(_Blocking):
    """Blocking `Herald`: the same methods, run on a private event loop thread. Call `close()` or use `with`."""

    def __init__(self, *args, **kwargs):
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="herald", daemon=True)
        self._thread.start()

        async def make():
            return Herald(*args, **kwargs)

        super().__init__(None, lambda coroutine: asyncio.run_coroutine_threadsafe(coroutine, self._loop).result())
        self._target = self._run(make())

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        if self._loop.is_closed():
            return
        self._run(self._target.close())
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join()
        self._loop.close()
