"""Stdio bridge to the hosted Unofficial Kroger MCP server.

Speaks MCP over stdin/stdout to the local client (Claude Desktop, Claude Code, Cursor, an agent framework…) and
Streamable HTTP with OAuth to the server, passing JSON-RPC messages through unchanged. The first connection opens a
browser so the user can approve it and sign in on their store's own Kroger sign-in page. Tokens are stored under
~/.config/unofficial-kroger-mcp/ with owner-only permissions; delete that folder to sign out.

Unofficial: not affiliated with, endorsed by or sponsored by The Kroger Co.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import html
import json
import logging
import os
import sys
import webbrowser
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import anyio
import httpx2
from mcp.client.auth import OAuthClientProvider
from mcp.client.streamable_http import streamable_http_client
from mcp.server.stdio import stdio_server
from mcp.shared.auth import AuthorizationCodeResult, OAuthClientInformationFull, OAuthClientMetadata, OAuthToken
from mcp.shared.message import SessionMessage

from . import __version__

DEFAULT_URL = "https://grocery-mcp.josephcoz.com/mcp"
DEFAULT_PORT = 33418  # local sign-in callback; saved with the client registration so the redirect URI stays the same
SIGN_IN_TIMEOUT_S = 300

log = logging.getLogger("unofficial-kroger-mcp")


def config_dir() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "unofficial-kroger-mcp"


class FileStorage:
    """OAuth client registration and tokens for one server URL, in a JSON file only the user can read."""

    def __init__(self, path: Path, port: int) -> None:
        self.path = path
        self.port = port

    def load(self) -> dict[str, Any]:
        try:
            data = json.loads(self.path.read_text())
            return data if isinstance(data, dict) else {}
        except (FileNotFoundError, ValueError):
            return {}

    def save(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(data, f)
        os.replace(tmp, self.path)

    def forget_client(self) -> None:
        if self.path.exists():
            self.save({})

    async def get_tokens(self) -> OAuthToken | None:
        tokens = self.load().get("tokens")
        return OAuthToken.model_validate(tokens) if tokens else None

    async def set_tokens(self, tokens: OAuthToken) -> None:
        data = self.load()
        data["tokens"] = tokens.model_dump(mode="json", exclude_none=True)
        self.save(data)

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        info = self.load().get("client")
        return OAuthClientInformationFull.model_validate(info) if info else None

    async def set_client_info(self, client_info: OAuthClientInformationFull) -> None:
        data = self.load()
        data["client"] = client_info.model_dump(mode="json", exclude_none=True)
        data["port"] = self.port
        self.save(data)


class SignInCallback:
    """A one-shot local HTTP listener for the OAuth redirect (http://127.0.0.1:PORT/callback)."""

    def __init__(self, port: int) -> None:
        self.port = port
        self.server: asyncio.Server | None = None
        self.result: asyncio.Future[AuthorizationCodeResult] | None = None

    async def start(self) -> None:
        if self.server:
            self.server.close()
        self.result = asyncio.get_running_loop().create_future()
        try:
            self.server = await asyncio.start_server(self._handle, "127.0.0.1", self.port)
        except OSError as e:
            raise RuntimeError(
                f"Port {self.port} is busy, so sign-in can't finish. Run with --port <another port> to use a different one."
            ) from e

    async def wait(self) -> AuthorizationCodeResult:
        assert self.result is not None
        try:
            return await asyncio.wait_for(self.result, SIGN_IN_TIMEOUT_S)
        except asyncio.TimeoutError as e:
            raise RuntimeError("Sign-in timed out. Reconnect to try again.") from e
        finally:
            if self.server:
                self.server.close()
                self.server = None

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request_line = (await reader.readline()).decode("latin-1")
            while (await reader.readline()) not in (b"\r\n", b"\n", b""):
                pass  # skip headers
            parts = request_line.split()
            target = urlparse(parts[1] if len(parts) > 1 else "/")
            if target.path != "/callback" or self.result is None or self.result.done():
                await self._respond(writer, 404, "Not found.")
                return
            query = parse_qs(target.query)

            def first(key: str) -> str | None:
                return query.get(key, [None])[0]

            code = first("code")
            if code:
                self.result.set_result(AuthorizationCodeResult(code=code, state=first("state"), iss=first("iss")))
                await self._respond(writer, 200, "Signed in. You can close this tab and go back to your assistant.")
            else:
                reason = first("error_description") or first("error") or "no authorization code"
                self.result.set_exception(RuntimeError(f"Sign-in didn't finish: {reason}"))
                await self._respond(writer, 400, f"Sign-in didn't finish: {reason}")
        finally:
            writer.close()

    @staticmethod
    async def _respond(writer: asyncio.StreamWriter, status: int, message: str) -> None:
        body = (
            '<!doctype html><meta charset="utf-8"><title>Unofficial Kroger MCP</title>'
            f'<p style="font:16px system-ui;margin:3rem auto;max-width:30rem">{html.escape(message)}</p>'
        ).encode()
        reason = {200: "OK", 400: "Bad Request", 404: "Not Found"}[status]
        head = (
            f"HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
        ).encode()
        writer.write(head + body)
        await writer.drain()


def check_url(url: str) -> None:
    u = urlparse(url)
    local = u.hostname in ("localhost", "127.0.0.1", "::1")
    if u.scheme != "https" and not (local and u.scheme == "http"):
        raise SystemExit("unofficial-kroger-mcp: the server URL must use https (http is allowed only for localhost)")


async def run(url: str, port: int | None, open_browser: bool) -> None:
    storage_path = config_dir() / f"{hashlib.sha256(url.encode()).hexdigest()[:16]}.json"
    saved_port = FileStorage(storage_path, 0).load().get("port")
    storage = FileStorage(storage_path, port or saved_port or DEFAULT_PORT)
    if port and saved_port and port != saved_port:
        storage.forget_client()  # the old registration names the old redirect URI
    callback = SignInCallback(storage.port)

    async def on_redirect(authorization_url: str) -> None:
        await callback.start()
        print(f"unofficial-kroger-mcp: sign in to connect: {authorization_url}", file=sys.stderr, flush=True)
        if open_browser:
            await anyio.to_thread.run_sync(webbrowser.open, authorization_url)

    auth = OAuthClientProvider(
        server_url=url,
        client_metadata=OAuthClientMetadata(
            client_name="Unofficial Kroger MCP (Python bridge)",
            redirect_uris=[f"http://127.0.0.1:{storage.port}/callback"],
            grant_types=["authorization_code", "refresh_token"],
            response_types=["code"],
            token_endpoint_auth_method="none",
            software_id="unofficial-kroger-mcp-python",
            software_version=__version__,
        ),
        storage=storage,
        redirect_handler=on_redirect,
        callback_handler=callback.wait,
    )

    async def pump(source: Any, sink: Any, direction: str) -> None:
        async for item in source:
            if isinstance(item, Exception):
                log.warning("%s: dropped a message that could not be read: %s", direction, item)
                continue
            await sink.send(SessionMessage(item.message))

    timeout = httpx2.Timeout(30.0, read=300.0)
    async with httpx2.AsyncClient(auth=auth, timeout=timeout) as http:
        async with streamable_http_client(url, http_client=http) as (remote_in, remote_out):
            async with stdio_server() as (local_in, local_out):
                async with anyio.create_task_group() as tg:
                    tg.start_soon(pump, remote_in, local_out, "server to client")
                    await pump(local_in, remote_out, "client to server")
                    tg.cancel_scope.cancel()  # the client closed stdin: we're done
                # stdio_server waits for its stdout writer, which runs until this stream is closed.
                await local_out.aclose()


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="unofficial-kroger-mcp",
        description="Stdio bridge to the hosted Unofficial Kroger MCP server. Use it as an MCP server command.",
        epilog="Unofficial: not affiliated with, endorsed by or sponsored by The Kroger Co.",
    )
    parser.add_argument("--url", default=os.environ.get("UNOFFICIAL_KROGER_MCP_URL", DEFAULT_URL), help=f"server URL (default {DEFAULT_URL}; env UNOFFICIAL_KROGER_MCP_URL)")
    parser.add_argument("--port", type=int, help=f"local port for the sign-in callback (default {DEFAULT_PORT})")
    parser.add_argument("--no-browser", action="store_true", help="print the sign-in link instead of opening a browser")
    parser.add_argument("--debug", action="store_true", help="log connection and sign-in steps to stderr")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    args = parser.parse_args()

    logging.basicConfig(stream=sys.stderr, level=logging.DEBUG if args.debug else logging.WARNING, format="%(name)s: %(message)s")
    check_url(args.url)
    open_browser = not args.no_browser and os.environ.get("UNOFFICIAL_KROGER_MCP_NO_BROWSER") != "1"
    try:
        anyio.run(run, args.url, args.port, open_browser)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
