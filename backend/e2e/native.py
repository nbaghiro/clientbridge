"""Run the Maestro flows against a simulator or emulator wired to the run's services."""

import argparse
import asyncio
import base64
import fcntl
import hashlib
import hmac
import json
import os
import secrets
import shlex
import socket
import subprocess
import sys
import threading
import zipfile
from collections.abc import Callable, Coroutine, Iterator, Mapping
from contextlib import ExitStack, contextmanager
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import IO, Literal

import httpx

from clientbridge.core import clock
from e2e import tier
from e2e.carrier import fail_next
from e2e.model import taken
from e2e.recordings import keep_recordings, recorded_flows, recording
from e2e.results import (
    REQUIRED_CASES,
    validate_native_evidence,
)
from e2e.stack import Stack
from e2e.stripe_fake import FAKE_KEY, FAKE_WEBHOOK_SECRET, StandIn, fake_stripe, signature
from e2e.tier import ROOT
from e2e.webauthn import register_key

MOBILE = ROOT / "frontend" / "apps" / "mobile"


NATIVE_APP_ID = "ca.clientbridge.app.e2e"


# the e2e build has these hosts compiled in; the lane forwards them to the run's services
NATIVE_PORTS = {"api": 8794, "auth": 8795, "powersync": 8796}


# Maestro's own port to its device driver, fixed where a random pick can't meet an emulator socket
DRIVER_PORT = 8797


STORAGE_PORT = f"tcp:{tier.PORTS['s3']}"


NATIVE_BUILDS = {
    "ios": ROOT / ".scratchpad" / "native" / "ClientbridgeE2E.app",
    "android": ROOT / ".scratchpad" / "native" / "clientbridge-e2e.apk",
}


# the same app with the sandbox's publishable key compiled in, for flows that reach real Stripe
NATIVE_STRIPE_BUILDS = {
    "ios": ROOT / ".scratchpad" / "native" / "ClientbridgeE2E-stripe.app",
    "android": ROOT / ".scratchpad" / "native" / "clientbridge-e2e-stripe.apk",
}


ANDROID_HOME = Path(os.environ.get("ANDROID_HOME", Path.home() / "Library/Android/sdk"))


ADB = ANDROID_HOME / "platform-tools" / "adb"


def native_urls(platform: str) -> dict[str, str]:
    """What the e2e build compiles in; the emulator reaches the host at 10.0.2.2 unforwarded."""
    host = "10.0.2.2" if platform == "android" else "127.0.0.1"
    return {
        "APP_ID": NATIVE_APP_ID,
        "API_URL": f"http://{host}:{NATIVE_PORTS['api']}",
        "AUTH_URL": f"http://{host}:{NATIVE_PORTS['auth']}",
        "POWERSYNC_URL": f"http://{host}:{NATIVE_PORTS['powersync']}",
    }


class NativeDevice:
    """Installs the e2e build on a device the developer already started, and takes it off after."""

    def __init__(self, platform: Literal["ios", "android"], device: str) -> None:
        self.platform = platform
        self.device = device

    def run(self, *arguments: str, check: bool = True) -> str:
        command = (
            ["xcrun", "simctl", *arguments]
            if self.platform == "ios"
            else [str(ADB), "-s", self.device, *arguments]
        )
        result = subprocess.run(command, capture_output=True, text=True)
        if check and result.returncode:
            raise RuntimeError(f"{' '.join(command)} failed: {result.stderr.strip()}")
        return result.stdout

    def require_started(self) -> None:
        if self.platform == "ios":
            booted = json.loads(self.run("list", "devices", "booted", "-j"))["devices"]
            started = any(d["udid"] == self.device for ds in booted.values() for d in ds)
        else:
            started = self.run("get-state", check=False).strip() == "device"
        if not started:
            raise RuntimeError(f"start the {self.platform} device {self.device} before the lane")

    def push(self, message: Mapping[str, object]) -> None:
        """Delivers a message as Expo's push service has Apple or Google hand it to the phone."""
        title, body = str(message["title"]), str(message["body"])
        if self.platform == "ios":
            # Expo puts a push's data under "body" on iOS, beside the alert
            payload = {
                "aps": {"alert": {"title": title, "body": body}, "sound": message["sound"]},
                "body": message["data"],
            }
            result = subprocess.run(
                ["xcrun", "simctl", "push", self.device, NATIVE_APP_ID, "-"],
                input=json.dumps(payload).encode(),
                capture_output=True,
            )
            if result.returncode:
                raise RuntimeError(result.stderr.decode().strip())
            return
        channel = str(message["channelId"])
        extras = {
            "google.message_id": f"e2e-{secrets.token_hex(8)}",
            "google.original_priority": message["priority"],
            "google.delivered_priority": message["priority"],
            # gcm.n.* is the notification Google shows itself while the app is in the background
            "gcm.n.e": 1,
            "gcm.n.title": title,
            "gcm.n.body": body,
            "gcm.n.android_channel_id": channel,
            "title": title,
            "message": body,
            "body": json.dumps(message["data"]),
            "channelId": channel,
        }
        # as Google's services do, let the closed app start its service for a high-priority push
        self.run("shell", "cmd", "deviceidle", "tempwhitelist", "-d", "10000", NATIVE_APP_ID)
        # the emulator's Google services send this broadcast; only root may stand in for them
        command = [
            "am broadcast --include-stopped-packages -f 0x10000000",
            "-a com.google.android.c2dm.intent.RECEIVE",
            f"-n {NATIVE_APP_ID}/com.google.firebase.iid.FirebaseInstanceIdReceiver",
            *(f"--es {name} {shlex.quote(str(value))}" for name, value in extras.items()),
        ]
        answer = self.run("shell", f"su 0 {' '.join(command)}")
        if "Broadcast completed" not in answer:
            raise RuntimeError(answer.strip())

    def add_photo(self, name: str) -> None:
        """Adds a flow asset to the photo library; Maestro's addMedia refuses a HEIC."""
        asset = (MOBILE / "e2e" / "assets" / name).resolve()
        if asset.parent != (MOBILE / "e2e" / "assets").resolve() or not asset.is_file():
            raise ValueError(f"no flow asset named {name}")
        if self.platform == "ios":
            self.run("addmedia", self.device, str(asset))
            return
        # a fresh name and time, so the picker lists it first among photos earlier flows added
        target = f"/sdcard/Pictures/{asset.stem}-{secrets.token_hex(4)}{asset.suffix}"
        self.run("push", str(asset), target)
        self.run("shell", "touch", target)
        self.run(
            "shell",
            "am",
            "broadcast",
            "-a",
            "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
            "-d",
            f"file://{target}",
        )

    @contextmanager
    def installed(self, build: Path) -> Iterator[None]:
        self.require_started()
        if self.platform == "ios":
            # a stuck pasteboard daemon blocks every text field's focus, and so Maestro's typing
            self.run("spawn", self.device, "launchctl", "stop", "com.apple.pasteboard.pasted")
            self.run("uninstall", self.device, NATIVE_APP_ID, check=False)
            self.run("install", self.device, str(build))
        else:
            self.run("uninstall", NATIVE_APP_ID, check=False)
            self.run("install", str(build))
            # a presigned link names localhost, which on an emulator is the emulator itself
            self.run("reverse", STORAGE_PORT, STORAGE_PORT)
        try:
            yield
        finally:
            if self.platform == "ios":
                self.run("terminate", self.device, NATIVE_APP_ID, check=False)
                self.run("uninstall", self.device, NATIVE_APP_ID, check=False)
            else:
                self.run("reverse", "--remove", STORAGE_PORT, check=False)
                self.run("uninstall", NATIVE_APP_ID, check=False)


class NativeLink:
    """Forwards the build's fixed hosts to the run's services; cutting it takes the app offline."""

    def __init__(self, targets: dict[int, int]) -> None:
        self.targets = targets
        self.loop = asyncio.new_event_loop()
        self.servers: list[asyncio.Server] = []
        self.writers: set[asyncio.StreamWriter] = set()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)

    def call(self, work: Coroutine[object, object, None]) -> None:
        asyncio.run_coroutine_threadsafe(work, self.loop).result(timeout=30)

    async def pipe(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while data := await reader.read(65536):
                writer.write(data)
                await writer.drain()
        except ConnectionError:
            pass
        finally:
            writer.close()

    async def forward(
        self, target: int, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            upstream_reader, upstream = await asyncio.open_connection("127.0.0.1", target)
        except OSError:
            writer.close()
            return
        self.writers |= {writer, upstream}
        try:
            await asyncio.gather(self.pipe(reader, upstream), self.pipe(upstream_reader, writer))
        finally:
            self.writers -= {writer, upstream}

    async def listen(self) -> None:
        for port, target in self.targets.items():
            self.servers.append(
                await asyncio.start_server(partial(self.forward, target), "127.0.0.1", port)
            )

    async def cut(self) -> None:
        servers, self.servers = self.servers, []
        for server in servers:
            server.close()
        for writer in list(self.writers):
            writer.transport.abort()
        for server in servers:
            await server.wait_closed()

    def online(self) -> None:
        if not self.thread.is_alive():
            self.thread.start()
        if not self.servers:
            self.call(self.listen())

    def offline(self) -> None:
        self.call(self.cut())

    def close(self) -> None:
        if self.thread.is_alive():
            self.offline()
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.thread.join(timeout=10)


def totp(secret: str) -> str:
    """The authenticator code for a base32 secret now, which Maestro's scripts can't compute."""
    key = base64.b32decode(secret.strip().upper() + "=" * (-len(secret.strip()) % 8))
    counter = int(clock.wall().timestamp()) // 30
    digest = hmac.new(key, counter.to_bytes(8, "big"), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    return f"{(int.from_bytes(digest[offset : offset + 4], 'big') & 0x7FFFFFFF) % 1_000_000:06d}"


def security_key(body: bytes) -> None:
    """Gives the account in body a security key as its only second factor, as the web would."""
    account = json.loads(body)
    origin = tier.every_origin()[0]
    register_key(
        tier.environment()["AUTH_PUBLIC_URL"], origin, account["email"], account["password"]
    )


@contextmanager
def native_control(
    link: NativeLink, lane: Mapping[str, Callable[[bytes], bytes | None]], log: Path
) -> Iterator[str]:
    """A local endpoint a flow calls to go offline or online, for a code or a lane action."""

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            actions: dict[str, Callable[[], bytes | None]] = {
                "/offline": link.offline,
                "/online": link.online,
                "/totp": lambda: totp(body.decode()).encode(),
                "/key": lambda: security_key(body),
                **{path: partial(act, body) for path, act in lane.items()},
            }
            action = actions.get(self.path)
            try:
                if action is None:
                    raise LookupError(self.path)
                answer = action()
            except (LookupError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
                self.send_response(400)
                self.end_headers()
                self.wfile.write(str(error).encode())
                return
            with log.open("a") as record:
                record.write(f"{clock.wall().isoformat()} {self.path}\n")
            self.send_response(204 if answer is None else 200)
            self.end_headers()
            if answer is not None:
                self.wfile.write(answer)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)


@contextmanager
def native_ports_free() -> Iterator[None]:
    """One native stack at a time: its ports are fixed, and so is the device it drives."""
    tier.TIER.mkdir(parents=True, exist_ok=True)
    with (tier.TIER / "native.lock").open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("another native e2e run holds the native ports") from None
        for port in [*NATIVE_PORTS.values(), DRIVER_PORT]:
            with socket.socket() as sock:
                # a previous run's closed connections linger in TIME_WAIT; only a listener counts
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    sock.bind(("127.0.0.1", port))
                except OSError:
                    raise RuntimeError(f"port {port} is taken; the native lane needs it") from None
        yield


def build_native(platform: str, publishable_key: str = "") -> None:
    builds = NATIVE_STRIPE_BUILDS if publishable_key else NATIVE_BUILDS
    subprocess.run(
        [str(MOBILE / "scripts" / "e2e-build.sh"), platform, str(builds[platform])],
        env={
            **os.environ,
            "ANDROID_HOME": str(ANDROID_HOME),
            **native_urls(platform),
            "STRIPE_PUBLISHABLE_KEY": publishable_key,
        },
        check=True,
    )


def built_publishable_key(platform: str, build: Path) -> str:
    """The Stripe publishable key an e2e build has compiled in; empty when it has none."""
    if platform == "ios":
        raw = (build / "EXConstants.bundle" / "app.config").read_bytes()
    else:
        with zipfile.ZipFile(build) as apk:
            raw = apk.read("assets/app.config")
    extra = json.loads(raw).get("extra") or {}
    return str(extra.get("stripePublishableKey") or "")


def native_flows(tests: list[str]) -> list[str]:
    """The named flows, or every walkthrough in name order."""
    names = tests or sorted(flow.name for flow in (MOBILE / "e2e").glob("*.yaml"))
    # with several inputs, Maestro accepts a flow's media file only when an input contains it
    return [str(Path("e2e") / name) for name in [*names, "assets"]]


def maestro_command(
    stack: Stack, device: str, flows: list[str], report: Path, filters: list[str]
) -> list[str]:
    return [
        "maestro",
        "--device",
        device,
        "test",
        "--driver-host-port",
        str(DRIVER_PORT),
        *flows,
        "-e",
        f"APP_ID={NATIVE_APP_ID}",
        "-e",
        f"E2E_NAMESPACE={stack.namespace}",
        "-e",
        f"MAILPIT_URL={stack.env['MAILPIT_URL']}",
        "-e",
        f"AUTH_ADMIN_URL={stack.env['AUTH_ADMIN_URL']}",
        "-e",
        f"AUTH_URL={tier.environment()['AUTH_PUBLIC_URL']}",
        "-e",
        f"API_URL={stack.api}",
        *filters,
        "--format",
        "junit",
        "--output",
        str(report),
        "--test-output-dir",
        str(stack.directory / "native-artifacts"),
        "--debug-output",
        str(stack.directory / "native-debug"),
        "--flatten-debug-output",
    ]


def native_link(stack: Stack) -> NativeLink:
    return NativeLink(
        {
            NATIVE_PORTS["api"]: stack.api_port,
            NATIVE_PORTS["auth"]: tier.PORTS["auth"],
            NATIVE_PORTS["powersync"]: tier.PORTS["powersync"],
        }
    )


def run_native(
    stack: Stack, args: argparse.Namespace, processes: ExitStack, log: IO[bytes]
) -> None:
    build = NATIVE_BUILDS[args.platform]
    if not build.exists():
        raise RuntimeError(f"no e2e build at {build}; run with --build-native {args.platform}")
    stand_in: StandIn | None = None
    if args.fake_stripe:
        stand_in = processes.enter_context(fake_stripe(stack.directory / "stripe-fake.log"))
        stack.env.update(
            {
                "STRIPE_SECRET_KEY": FAKE_KEY,
                "STRIPE_API_BASE": stand_in.url,
                "STRIPE_WEBHOOK_SECRET": FAKE_WEBHOOK_SECRET,
            }
        )
    stack.start(processes, log, browser_fixtures=False)
    report = stack.directory / "native-results.xml"
    flows = native_flows(args.tests)
    if recording():
        flows = recorded_flows(flows, MOBILE, stack.directory / "native-flows")
    command = maestro_command(
        stack,
        args.device,
        flows,
        report,
        [
            # flows tagged stripe need the stand-in Stripe, and every other flow runs without one
            *(["--include-tags", "stripe"] if args.fake_stripe else ["--exclude-tags", "stripe"]),
        ],
    )
    device = NativeDevice(args.platform, args.device)
    link = native_link(stack)
    link.online()
    processes.callback(link.close)

    def push(body: bytes) -> None:
        device.push(json.loads(e2e_action("native-push", body.decode().split())))

    def e2e_action(name: str, argv: list[str]) -> bytes:
        return subprocess.run(
            [sys.executable, "-m", "e2e.actions", name, *argv],
            cwd=ROOT / "backend",
            env=stack.env,
            capture_output=True,
            check=True,
        ).stdout

    def text_in(body: bytes) -> None:
        # "--to <business> <phone> <words>" texts a business the flow opened, not the fixture
        words = body.decode()
        to: list[str] = []
        if words.startswith("--to "):
            _, business, words = words.split(" ", 2)
            to = ["--to", business]
        e2e_action("text-in", [*words.split(" ", 1), *to])

    def text_fault(body: bytes) -> None:
        phone, fault = body.decode().split()
        fail_next(Path(stack.env["E2E_CARRIER_FAULTS"]), phone, fault)

    def texting_number(body: bytes) -> None:
        e2e_action("texting-number", [body.decode()])

    def billing(body: bytes) -> None:
        e2e_action("billing", body.decode().split())

    def entitlement(body: bytes) -> None:
        e2e_action("entitlement", body.decode().split())

    def trial(body: bytes) -> None:
        business, email, hours = body.decode().split()
        e2e_action("trial-clock", [business, email, "--hours-left", hours])

    def plan(body: bytes) -> None:
        e2e_action("plan", body.decode().split())

    def deposit(body: bytes) -> None:
        e2e_action("card-paid", ["deposit", body.decode()])

    def payment_account(body: bytes) -> None:
        subprocess.run(
            [sys.executable, "-m", "e2e.actions", "payment-account", body.decode()],
            cwd=ROOT / "backend",
            env=stack.env,
            capture_output=True,
            check=True,
        )

    def authorized_bank(body: bytes) -> None:
        if stand_in is None:
            raise RuntimeError("the bank action needs the stand-in Stripe (--fake-stripe)")
        for payload in stand_in.authorize(body.decode()):
            sent = httpx.post(
                f"{stack.api}/webhooks/stripe",
                content=payload,
                headers={"Stripe-Signature": signature(payload)},
                timeout=30,
            )
            if sent.status_code != 200:
                raise RuntimeError(f"the API refused the stand-in event: {sent.text}")

    with (
        device.installed(build),
        native_control(
            link,
            {
                "/push": push,
                "/order-alert": lambda body: e2e_action("order-alert", [body.decode()]),
                "/account": payment_account,
                "/photo": lambda body: device.add_photo(body.decode()),
                "/bank": authorized_bank,
                "/billing": billing,
                "/entitlement": entitlement,
                "/deposit": deposit,
                "/trial": trial,
                "/plan": plan,
                "/notes": lambda body: e2e_action("notes", [body.decode()]),
                "/client-photo": lambda body: e2e_action("client-photo", body.decode().split()),
                "/tax-quarter": lambda body: e2e_action("tax-quarter", [body.decode()]),
                "/text-in": text_in,
                "/text-fault": text_fault,
                "/texting-number": texting_number,
                "/spend": lambda body: e2e_action("spend", body.decode().split()),
                "/check-in": lambda body: e2e_action("check-in", [body.decode()]),
                "/model-fault": lambda body: e2e_action("model-fault", shlex.split(body.decode())),
                "/faults-taken": lambda body: json.dumps(
                    {"taken": taken(Path(stack.env["E2E_MODEL_FAULTS"]), body.decode())}
                ).encode(),
                "/playbooks": lambda body: e2e_action("playbooks", shlex.split(body.decode())),
                "/invoice-overdue": lambda body: e2e_action(
                    "invoice-overdue", body.decode().split()
                ),
                "/assistant": lambda body: e2e_action("assistant", [body.decode()]),
            },
            stack.directory / "control.log",
        ) as control,
        (stack.directory / "native.log").open("wb") as native_log,
    ):
        command += ["-e", f"CONTROL_URL={control}"]
        process = subprocess.Popen(
            command, cwd=MOBILE, stdout=native_log, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            process.wait()
        finally:
            stack.stop_owned(process)
            keep_recordings(stack.directory)
    lane = "native-stripe" if args.fake_stripe else f"native-{args.platform}"
    required = [] if args.tests else REQUIRED_CASES[lane]
    validate_native_evidence(report.read_text(), required)


def run_stripe_flows(
    stack: Stack,
    platform: Literal["ios", "android"],
    device_id: str,
    tests: list[str],
    lane: Mapping[str, Callable[[bytes], bytes | None]],
) -> None:
    """The flows that reach real Stripe; the Stripe lane owns their credentials and cleanup."""
    build = NATIVE_STRIPE_BUILDS[platform]
    if not build.exists():
        raise RuntimeError(
            f"no e2e build at {build}; run python -m e2e.stripe native-build {platform}"
        )
    if built_publishable_key(platform, build) != stack.env["STRIPE_PUBLISHABLE_KEY"]:
        raise RuntimeError(f"{build} has another sandbox's publishable key; build it again")
    names = tests or sorted(flow.name for flow in (MOBILE / "e2e" / "stripe").glob("*.yaml"))
    flows = [str(Path("e2e") / "stripe" / name) for name in names]
    if recording():
        flows = recorded_flows(flows, MOBILE, stack.directory / "native-flows")
    report = stack.directory / "native-results.xml"
    command = maestro_command(stack, device_id, flows, report, [])
    device = NativeDevice(platform, device_id)
    link = native_link(stack)
    link.online()
    try:
        with (
            device.installed(build),
            native_control(link, lane, stack.directory / "control.log") as control,
            (stack.directory / "native.log").open("wb") as native_log,
        ):
            command += ["-e", f"CONTROL_URL={control}"]
            process = subprocess.Popen(
                command,
                cwd=MOBILE,
                stdout=native_log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            try:
                process.wait()
            finally:
                stack.stop_owned(process)
                keep_recordings(stack.directory)
    finally:
        link.close()
    validate_native_evidence(report.read_text(), [] if tests else REQUIRED_CASES["stripe-native"])
