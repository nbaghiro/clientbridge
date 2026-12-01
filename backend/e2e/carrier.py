"""A run's phone carrier, between its API and Mailpit: it fails the texts a case names."""

import socket
import socketserver
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from typing import Literal, get_args

from clientbridge.core.phones import e164
from e2e import tier

# a deferred text is refused for now; a lost one is delivered and its confirmation never sent
Fault = Literal["defer", "lose"]


def fail_next(faults: Path, phone: str, fault: str) -> None:
    """Make the next text to phone fail that way, once."""
    if fault not in get_args(Fault):
        raise ValueError(f"no carrier fault named {fault}")
    number = e164(phone)
    if number is None:
        raise ValueError(f"{phone} is not a phone number")
    (faults / number.removeprefix("+")).write_text(fault)


def _reply(readline: Callable[[], bytes]) -> bytes:
    lines: list[bytes] = []
    while not lines or lines[-1][3:4] == b"-":
        lines.append(readline())
        if not lines[-1]:
            raise ConnectionError("Mailpit closed the connection")
    return b"".join(lines)


class _Session(socketserver.StreamRequestHandler):
    def __init__(
        self,
        request: socket.socket,
        address: tuple[str, int],
        server: socketserver.BaseServer,
        *,
        faults: Path,
    ) -> None:
        self.faults = faults
        super().__init__(request, address, server)

    def fault(self, recipient: bytes) -> str | None:
        # a text's mailbox is its number, so mail to any other address never matches a fault
        number = recipient.decode().partition("<")[2].partition("@")[0].partition("+")[0]
        if not number.isdecimal():
            return None
        try:
            fault = (self.faults / number).read_text()
            (self.faults / number).unlink()
        except FileNotFoundError:
            return None
        return fault

    def handle(self) -> None:
        with (
            socket.create_connection(("localhost", tier.PORTS["smtp"]), timeout=30) as hub,
            hub.makefile("rwb") as upstream,
        ):
            self.wfile.write(_reply(upstream.readline))
            lose = False
            for line in self.rfile:
                verb = line[:4].upper()
                fault = self.fault(line) if verb == b"RCPT" else None
                if fault == "defer":
                    self.wfile.write(b"451 try again later\r\n")
                    continue
                lose = lose or fault == "lose"
                upstream.write(line)
                upstream.flush()
                answer = _reply(upstream.readline)
                if verb == b"DATA" and answer.startswith(b"354"):
                    self.wfile.write(answer)
                    for part in self.rfile:
                        upstream.write(part)
                        if part == b".\r\n":
                            break
                    upstream.flush()
                    answer = _reply(upstream.readline)
                    if lose:
                        return
                self.wfile.write(answer)
                if verb == b"QUIT":
                    return


class _Server(socketserver.ThreadingTCPServer):
    daemon_threads = True


@contextmanager
def carrier(faults: Path) -> Iterator[str]:
    """Runs until closed and yields its SMTP URL; `fail_next` writes the faults it reads."""
    faults.mkdir()
    with _Server(("127.0.0.1", 0), partial(_Session, faults=faults)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"smtp://localhost:{server.server_address[1]}"
        finally:
            server.shutdown()
            thread.join(timeout=10)
