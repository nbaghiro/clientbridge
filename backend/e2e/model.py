"""A run's stand-in for Vertex AI: it answers the Gemini adapter from templates and scenarios."""

import base64
import binascii
import json
import re
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Literal

from clientbridge.core import clock
from clientbridge.integrations.llm import Json, JsonObject
from clientbridge.services.messaging import is_reply_keyword

SCENARIOS = Path(__file__).with_name("model_scenarios.json")
PROJECT = "clientbridge-e2e"
LOCATION = "northamerica-northeast1"
# a playbook prompt lists its formatted facts as "- " lines under this heading
FACTS = "facts:"
INVENTED_AMOUNT = "$4,321.09"

# amount invents a figure, call answers with a tool call, answer with the case's own JSON
Fault = Literal["amount", "call", "answer", "429", "500", "slow"]
FAULTS: tuple[Fault, ...] = ("amount", "call", "answer", "429", "500", "slow")
type Round = JsonObject
type Scenarios = dict[str, list[Round]]

_TOKEN = re.compile(r"[A-Za-z0-9_-]{8,64}")
_PLACEHOLDER = re.compile(r"\{\{([\w.#]+)\}\}")
_OPENED_FROM = '{"opened_from"'
# the chat's system text ends with its context as indented JSON
_CONTEXT = "\n\n{\n"
_SIGNED = b"stand-in:"
# the request check answers only from the person's words, so a leaked client text would pass it
_AGREES = re.compile(r"^\W*(?:yes|yep|yeah|sure|ok|okay|go ahead|please do|do it)\b", re.I)
_SAME_ASK = {
    "save": ("remember",),
    "text": ("send", "remind", "message", "tell"),
    "move": ("cancel", "reschedul", "complet", "mark"),
}
_STATUS = {
    400: "INVALID_ARGUMENT",
    401: "UNAUTHENTICATED",
    404: "NOT_FOUND",
    429: "RESOURCE_EXHAUSTED",
    500: "INTERNAL",
}


class ScenarioError(ValueError):
    pass


@dataclass(frozen=True)
class Queued:
    fault: Fault
    tool: str = ""
    arguments: JsonObject = field(default_factory=dict[str, Json])
    seconds: float = 0


def fail_next(
    faults: Path,
    token: str,
    fault: str,
    *,
    count: int = 1,
    tool: str = "",
    arguments: JsonObject | None = None,
    seconds: float = 0,
) -> None:
    """Make the next `count` model calls whose request holds token answer with that fault."""
    _fault(fault)
    if not _TOKEN.fullmatch(token):
        raise ValueError("a fault token is 8 to 64 letters, digits, '_' or '-'")
    if count < 1:
        raise ValueError("a fault applies to at least one call")
    if fault == "call" and not tool:
        raise ValueError("a call fault names its tool")
    if fault == "answer" and not arguments:
        raise ValueError("an answer fault gives the JSON to answer with")
    if fault == "slow" and seconds <= 0:
        raise ValueError("a slow fault names its seconds")
    spec: JsonObject = {
        "fault": fault,
        "count": count,
        "tool": tool,
        "arguments": arguments or {},
        "seconds": seconds,
    }
    # written aside and renamed, so the stand-in never reads half a fault
    pending = faults / f".{token}.pending"
    pending.write_text(json.dumps(spec))
    pending.replace(faults / token)


def taken(faults: Path, token: str) -> bool:
    """Whether the stand-in has taken every call queued for token, even one still sleeping."""
    if not _TOKEN.fullmatch(token):
        raise ValueError("a fault token is 8 to 64 letters, digits, '_' or '-'")
    return not (faults / token).exists()


def _fault(name: str) -> Fault:
    for fault in FAULTS:
        if fault == name:
            return fault
    raise ValueError(f"no model fault named {name}")


def load_scenarios(path: Path = SCENARIOS) -> Scenarios:
    """Scripted rounds by a phrase in the question: each round says text or makes calls."""
    loaded = json.loads(path.read_text())
    if not isinstance(loaded, dict):
        raise ScenarioError(f"{path.name} must map phrases to rounds")
    return {phrase.lower(): scenario(phrase, rounds) for phrase, rounds in _object(loaded).items()}


def scenario(phrase: str, rounds: Json) -> list[Round]:
    """A chat round says text or makes calls; a fast call's round answers its schema and says."""
    if not isinstance(rounds, list) or not rounds:
        raise ScenarioError(f"scenario {phrase!r} needs a list of rounds")
    return [_round(phrase, entry) for entry in rounds]


def _round(phrase: str, entry: Json) -> Round:
    round_ = _object(entry)
    calls = round_.get("calls")
    said = isinstance(round_.get("say"), str)
    if calls is None and (said or isinstance(round_.get("answer"), dict)):
        return round_
    if isinstance(calls, list) and calls:
        for call in calls:
            spec = _object(call)
            if not isinstance(spec.get("name"), str) or not isinstance(spec.get("args", {}), dict):
                raise ScenarioError(f"scenario {phrase!r} has a call without a name or args")
        return round_
    raise ScenarioError(f"each round of {phrase!r} has 'say', 'answer' or 'calls'")


def _object(value: Json | None) -> JsonObject:
    return value if isinstance(value, dict) else {}


def _list(value: Json | None) -> list[Json]:
    return value if isinstance(value, list) else []


def _parts(content: JsonObject) -> list[JsonObject]:
    return [_object(part) for part in _list(content.get("parts"))]


def _text(content: JsonObject) -> str:
    return "".join(str(part["text"]) for part in _parts(content) if "text" in part)


def _latest(content: JsonObject) -> str:
    """The newest question in a user turn, which also holds questions a failed turn left."""
    texts = [str(part["text"]) for part in _parts(content) if "text" in part]
    starts = [i for i, text in enumerate(texts) if not text.startswith(_OPENED_FROM)]
    return "".join(texts[starts[-1] :] if starts else texts)


def _keyword_last(question: str) -> bool:
    said = [line for line in question.splitlines() if line.startswith(("client: ", "business: "))]
    return bool(said) and said[-1].startswith("client: ") and is_reply_keyword(said[-1][8:])


def signature(name: str) -> str:
    """What the stand-in signs a call with; Gemini refuses a history that drops it."""
    return base64.b64encode(_SIGNED + name.encode()).decode()


def _signed(value: Json | None, name: str) -> bool:
    if not isinstance(value, str):
        return False
    try:
        raw = base64.urlsafe_b64decode(value.replace("+", "-").replace("/", "_") + "==")
    except (binascii.Error, ValueError):
        return False
    return raw == _SIGNED + name.encode()


def unsigned_call(body: JsonObject) -> str | None:
    """The first call in the history sent back without the signature it came with."""
    for content in map(_object, _list(body.get("contents"))):
        if content.get("role") != "model":
            continue
        for part in _parts(content):
            call = _object(part.get("functionCall"))
            name = str(call.get("name", ""))
            if call and not _signed(part.get("thoughtSignature"), name):
                return name
    return None


def _call(name: str, arguments: JsonObject) -> JsonObject:
    return {
        "functionCall": {"name": name, "args": arguments},
        "thoughtSignature": signature(name),
    }


def _facts(question: str) -> list[str]:
    facts: list[str] = []
    listing = False
    for line in question.splitlines():
        stripped = line.strip()
        if stripped.lower() == FACTS:
            listing = True
        elif listing and stripped.startswith("- "):
            facts.append(stripped[2:].strip())
        elif listing and not stripped:
            listing = False
    return facts


def _instance(schema: JsonObject, text: str) -> Json:
    """The simplest value the output schema accepts, with every free string set to text."""
    variants = _list(schema.get("anyOf"))
    if variants:
        return _instance(_object(variants[0]), text)
    kind = str(schema.get("type", "string")).lower()
    if kind == "object":
        properties = _object(schema.get("properties"))
        return {name: _instance(_object(value), text) for name, value in properties.items()}
    if kind == "array":
        return [_instance(_object(schema.get("items")), text)]
    if kind == "boolean":
        return True
    if kind in ("integer", "number"):
        return 1
    enum = _list(schema.get("enum"))
    return enum[0] if enum else text


def _lookup(path: str, known: JsonObject, results: dict[str, JsonObject]) -> Json:
    head, *rest = path.split(".")
    if head in known:
        value = _step(known[head], rest)
    elif head in results:
        value = _step(results[head], rest)
    else:
        raise ScenarioError(f"no {head} result to read {path} from")
    if value is None:
        raise ScenarioError(f"the {head} result has no {path}")
    return value


def _step(value: Json, path: list[str]) -> Json:
    if not path:
        return value
    step, *rest = path
    if isinstance(value, list) and step.isdecimal() and int(step) < len(value):
        return _step(value[int(step)], rest)
    if isinstance(value, dict) and step in value:
        return _step(value[step], rest)
    return None


def _fill(value: Json, known: JsonObject, results: dict[str, JsonObject]) -> Json:
    if isinstance(value, dict):
        return {key: _fill(item, known, results) for key, item in value.items()}
    if isinstance(value, list):
        return [_fill(item, known, results) for item in value]
    if not isinstance(value, str):
        return value
    whole = _PLACEHOLDER.fullmatch(value)
    if whole:
        return _lookup(whole[1], known, results)
    return _PLACEHOLDER.sub(lambda found: str(_lookup(found[1], known, results)), value)


def _opened_from(question: str) -> JsonObject:
    """The record a chat was opened from, which the API adds to the question as JSON."""
    at = question.find(_OPENED_FROM)
    if at < 0:
        return {}
    try:
        found, _ = json.JSONDecoder().raw_decode(question[at:])
    except ValueError:
        return {}
    return _object(_object(found).get("opened_from"))


def _memories(body: JsonObject) -> str:
    """The memories the chat's context lists, as one line a scripted answer can cite."""
    system = _text(_object(body.get("systemInstruction")))
    at = system.rfind(_CONTEXT)
    if at < 0:
        return ""
    try:
        context = _object(json.loads(system[at + 2 :]))
    except ValueError:
        return ""
    memories = _object(context.get("memories"))
    texts = [
        str(_object(memory).get("text"))
        for scope in ("business", "personal")
        for memory in _list(memories.get(scope))
    ]
    return "; ".join(texts) if texts else "nothing yet"


def _weeks() -> JsonObject:
    """Last week and the week before, Monday to Sunday in UTC, as a case works them out too."""
    today = clock.now().date()
    monday = today - timedelta(days=today.weekday())
    last, before = monday - timedelta(days=7), monday - timedelta(days=14)
    return {
        "last_start": last.isoformat(),
        "last_end": (last + timedelta(days=6)).isoformat(),
        "before_start": before.isoformat(),
        "before_end": (before + timedelta(days=6)).isoformat(),
    }


def _labelled(facts: list[str]) -> JsonObject:
    """Each "label: value" fact by its label in snake case, the first of a label kept."""
    found: JsonObject = {}
    for fact in facts:
        label, colon, value = fact.partition(": ")
        if colon:
            found.setdefault(re.sub(r"\W+", "_", label.lower()).strip("_"), value)
    return found


def _known(question: str, body: JsonObject) -> JsonObject:
    """What a scripted round can read besides tool results: the question and what it names."""
    return {
        "question": question,
        "opened_from": _opened_from(question),
        "memories": _memories(body),
        "weeks": _weeks(),
        "fact": _labelled(_facts(question)),
    }


def _records(value: Json) -> list[str]:
    """Each record in a tool result, as its values in order; ids carry the run's namespace."""
    if isinstance(value, list):
        return [line for item in value for line in _records(item)]
    if not isinstance(value, dict):
        return []
    nested = [line for item in value.values() for line in _records(item)]
    if "id" not in value:
        return nested
    scalars = [str(item) for item in value.values() if not isinstance(item, (dict, list))]
    return [", ".join(scalars), *nested]


def _following(results: dict[str, JsonObject]) -> str:
    lines = [line for result in results.values() for line in _records(result)]
    if not lines:
        return "I found nothing that matches."
    return "\n".join(["Here is what I found:", *(f"- {line}" for line in lines)])


def requested(question: str) -> bool:
    """The request check's answer: the person's words name each change's verb, or agree to it."""
    try:
        request = _object(json.loads(question))
    except ValueError:
        return False
    said = [str(text) for text in _list(request.get("person_said"))]
    changes = [str(change) for change in _list(request.get("changes"))]
    offered = {str(change) for change in _list(request.get("offered"))}
    # a yes agrees to an offered change only when the question it answers names that change's verb
    asked = str(request.get("assistant_asked") or "")
    agreed = bool(said) and bool(_AGREES.match(said[-1]))
    if agreed and changes and all(c in offered and _uses_verb(c, asked) for c in changes):
        return True
    return bool(changes) and all(_uses_verb(change, " ".join(said)) for change in changes)


def _uses_verb(change: str, text: str) -> bool:
    """Whether the text uses the change's verb, or a word that asks for the same thing."""
    words = re.findall(r"[a-z]+", text.lower())
    verb = (re.findall(r"[a-z]+", change.lower()) or [""])[0].removesuffix("s")
    return any(word.startswith(v) for v in (verb, *_SAME_ASK.get(verb, ())) for word in words)


def answer(body: JsonObject, scenarios: Scenarios, fault: Queued | None = None) -> list[JsonObject]:
    """The parts a model turn answers with, worked out from the request alone."""
    if fault is not None and fault.fault == "call":
        return [_call(fault.tool, fault.arguments)]
    if fault is not None and fault.fault == "answer":
        return [{"text": json.dumps(fault.arguments)}]
    invented = f" The total is {INVENTED_AMOUNT}." if fault and fault.fault == "amount" else ""
    contents = [_object(content) for content in _list(body.get("contents"))]
    asked = [
        index
        for index, content in enumerate(contents)
        if content.get("role") == "user" and _text(content)
    ]
    question = _latest(contents[asked[-1]]) if asked else ""
    later = contents[asked[-1] + 1 :] if asked else contents
    facts = _facts(question)
    draft = (f"Thanks for your message. {' '.join(facts)}" if facts else question) + invented
    schema = _object(_object(body.get("generationConfig")).get("responseSchema"))
    if set(_object(schema.get("properties"))) == {"asked"}:
        return [{"text": json.dumps({"asked": requested(question)})}]
    # the reply prompt skips a STOP or START, as a real model does
    if set(_object(schema.get("properties"))) == {"decision", "question"} and _keyword_last(
        question
    ):
        return [{"text": json.dumps({"decision": "skip", "question": ""})}]
    phrase = max((p for p in scenarios if p in question.lower()), key=len, default=None)
    rounds = scenarios[phrase] if phrase is not None else []
    # a fast call has no history, so its scripted round is always the first
    fast = rounds[0] if rounds and isinstance(rounds[0].get("answer"), dict) else None
    if fast is not None and schema:
        return [{"text": json.dumps(_fill(fast["answer"], _known(question, body), {}))}]
    if schema:
        return [{"text": json.dumps(_instance(schema, draft))}]
    if fast is not None and isinstance(fast.get("say"), str):
        return [{"text": f"{_fill(fast['say'], _known(question, body), {})}{invented}"}]
    if facts:
        return [{"text": draft}]
    results: dict[str, JsonObject] = {}
    for content in later:
        for part in _parts(content):
            response = _object(part.get("functionResponse"))
            if response:
                name = str(response.get("name"))
                # a tool called again answers as name#2, name#3 and so on, in call order
                key, repeat = name, 2
                while key in results:
                    key, repeat = f"{name}#{repeat}", repeat + 1
                results[key] = _object(response.get("response"))
    played = sum(1 for content in later if content.get("role") == "model")
    known = _known(question, body)
    if played < len(rounds):
        step = rounds[played]
        calls = _list(step.get("calls"))
        if calls:
            return [
                _call(
                    str(_object(call)["name"]),
                    _object(_fill(_object(call).get("args", {}), known, results)),
                )
                for call in calls
            ]
        return [{"text": f"{_fill(step['say'], known, results)}{invented}"}]
    if results:
        return [{"text": f"{_following(results)}{invented}"}]
    return [{"text": f"Here is my answer to: {question}{invented}"}]


def _response(parts: list[JsonObject], model: str, *, last: bool, prompt: int) -> JsonObject:
    response: JsonObject = {
        "candidates": [{"content": {"role": "model", "parts": [*parts]}, "index": 0}],
        "modelVersion": model,
    }
    if last:
        candidate = _object(_list(response["candidates"])[0])
        candidate["finishReason"] = "STOP"
        output = max(1, len(json.dumps(parts)) // 4)
        response["usageMetadata"] = {
            "promptTokenCount": prompt,
            "candidatesTokenCount": output,
            "totalTokenCount": prompt + output,
        }
    return response


def _pieces(parts: list[JsonObject]) -> list[list[JsonObject]]:
    """A text answer in three pieces, as Vertex streams one; calls arrive whole."""
    if len(parts) != 1 or "text" not in parts[0]:
        return [parts]
    words = str(parts[0]["text"]).split(" ")
    size = max(1, -(-len(words) // 3))
    chunks = [" ".join(words[i : i + size]) for i in range(0, len(words), size)]
    return [
        [{"text": f"{chunk} " if i < len(chunks) - 1 else chunk}] for i, chunk in enumerate(chunks)
    ]


@dataclass
class ModelStandIn:
    url: str
    faults: Path

    def environment(self) -> dict[str, str]:
        """What a run's API and worker need to call this stand-in and nothing else."""
        return {
            "ASSISTANT_PROVIDER": "gemini",
            "ASSISTANT_API_BASE": self.url,
            "ASSISTANT_PROJECT": PROJECT,
            "ASSISTANT_LOCATION": LOCATION,
            "E2E_MODEL_FAULTS": str(self.faults),
        }


class _Faults:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.lock = threading.Lock()

    def take(self, raw: str) -> Queued | None:
        with self.lock:
            for path in sorted(self.directory.iterdir()):
                if path.name.startswith(".") or path.name not in raw:
                    continue
                spec = _object(json.loads(path.read_text()))
                left = int(str(spec.get("count", 1))) - 1
                if left > 0:
                    path.write_text(json.dumps({**spec, "count": left}))
                else:
                    path.unlink()
                return Queued(
                    fault=_fault(str(spec.get("fault"))),
                    tool=str(spec.get("tool", "")),
                    arguments=_object(spec.get("arguments")),
                    seconds=float(str(spec.get("seconds", 0))),
                )
        return None


@contextmanager
def model_stand_in(directory: Path, scenarios: Scenarios | None = None) -> Iterator[ModelStandIn]:
    """Runs until closed; `fail_next` writes the faults it reads from directory/faults."""
    faults = directory / "faults"
    faults.mkdir(parents=True)
    log = directory / "requests.log"
    log_lock = threading.Lock()
    queued = _Faults(faults)
    scripted = load_scenarios() if scenarios is None else scenarios

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            path = self.path.partition("?")[0]
            model, _, method = path.rpartition("/")[2].partition(":")
            if method not in ("generateContent", "streamGenerateContent"):
                self.error(404, f"not a model method: {path}")
                return
            if not self.headers.get("Authorization", "").startswith("Bearer "):
                self.error(401, "a bearer token is required")
                return
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
            body = _object(json.loads(raw))
            unsigned = unsigned_call(body)
            if unsigned is not None:
                self.error(400, f"the call to {unsigned} is missing its thought signature")
                return
            fault = queued.take(raw)
            if fault is not None and fault.fault in ("429", "500"):
                self.error(int(fault.fault), "a fault the case queued", fault)
                return
            if fault is not None and fault.fault == "slow":
                time.sleep(fault.seconds)
            try:
                parts = answer(body, scripted, fault)
            except ScenarioError as error:
                self.error(400, str(error), fault)
                return
            self.record(method, 200, fault)
            prompt = max(1, len(raw) // 4)
            if method == "generateContent":
                self.send(
                    200,
                    "application/json",
                    json.dumps(_response(parts, model, last=True, prompt=prompt)),
                )
                return
            pieces = _pieces(parts)
            events = [
                _response(piece, model, last=index == len(pieces) - 1, prompt=prompt)
                for index, piece in enumerate(pieces)
            ]
            self.send(
                200, "text/event-stream", "".join(f"data: {json.dumps(e)}\r\n\r\n" for e in events)
            )

        def error(self, status: int, message: str, fault: Queued | None = None) -> None:
            self.record(self.path.rpartition(":")[2].partition("?")[0], status, fault)
            body = {"error": {"code": status, "message": message, "status": _STATUS[status]}}
            self.send(status, "application/json", json.dumps(body))

        def send(self, status: int, kind: str, text: str) -> None:
            data = text.encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def record(self, method: str, status: int, fault: Queued | None) -> None:
            line = {
                "at": clock.wall().isoformat(),
                "method": method,
                "status": status,
                "fault": fault.fault if fault else None,
            }
            with log_lock, log.open("a") as out:
                out.write(json.dumps(line) + "\n")

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield ModelStandIn(url=f"http://127.0.0.1:{server.server_address[1]}", faults=faults)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)
