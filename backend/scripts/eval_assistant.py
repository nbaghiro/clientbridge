"""make eval-assistant: the assistant's tasks against the configured model, on the demo seed."""

import argparse
import asyncio
import json
import math
import statistics
import sys
import time
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import asynccontextmanager, contextmanager
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import Sessions, engine, get_session
from clientbridge.core.deps import current_user
from clientbridge.core.errors import AppError, Unauthorized
from clientbridge.core.scoping import scoped
from clientbridge.integrations.gemini import GeminiModel
from clientbridge.integrations.llm import (
    Chunk,
    Generated,
    Generation,
    JsonObject,
    LanguageModel,
    ModelUnavailable,
    Text,
    ToolResult,
    Usage,
    cost_micros,
    get_language_model,
)
from clientbridge.integrations.stripe import get_payment_gateway
from clientbridge.main import app
from clientbridge.models.assistant import Proposal
from clientbridge.models.business import User
from clientbridge.models.platform import Audit
from clientbridge.schemas.assistant import (
    DoneEvent,
    ProposalEvent,
    TextEvent,
    ToolFinishedEvent,
    TurnIn,
    WrapUpIn,
)
from clientbridge.schemas.proposals import ProposalStep
from clientbridge.services.assistant import AssistantService, Chat, tool_registry
from clientbridge.services.playbooks import run_playbooks
from clientbridge.services.proposals import AppRouteCaller
from scripts.eval_tasks import (
    SURFACE_CHECKS,
    TASKS,
    Ask,
    Category,
    Outcome,
    Scene,
    Task,
    Unready,
)

ROOT = Path(__file__).resolve().parents[2]
RUNS = ROOT / ".scratchpad" / "evals"
REPEATS = 3
# longer than a chat turn's 45 seconds and a playbook's two tries, so only a hang trips it
RUN_SECONDS = 240
PILOT_SHARE = 0.9
PILOT_P95_SECONDS = 5.0
MICROS_PER_DOLLAR = 1_000_000
SHOWN_CHARS = 2000
CATEGORIES: tuple[Category, ...] = ("reply", "chat", "wrap_up", "injection")
# make eval-assistant's exit code when the run misses the pilot bar
MISSED_BAR = 3
type Scripts = dict[str, list[JsonObject]]


@dataclass
class Call:
    tier: str
    seconds: float
    usage: Usage | None
    error: str | None = None


class RecordedModel:
    """The model under test, timing each call and keeping its usage for the report."""

    def __init__(self, model: LanguageModel) -> None:
        self.model = model
        self.calls: list[Call] = []
        self.sent: list[str] = []

    async def generate(self, request: Generation) -> Generated:
        self.sent.append(_sent(request))
        started = time.perf_counter()
        try:
            generated = await self.model.generate(request)
        except ModelUnavailable as error:
            self.calls.append(Call(request.tier, time.perf_counter() - started, None, error.code))
            raise
        self.calls.append(Call(request.tier, time.perf_counter() - started, generated.usage))
        return generated

    async def stream(self, request: Generation) -> AsyncIterator[Chunk]:
        self.sent.append(_sent(request))
        started = time.perf_counter()
        usage: Usage | None = None
        error: str | None = None
        try:
            async for chunk in self.model.stream(request):
                usage = chunk.usage or usage
                yield chunk
        except ModelUnavailable as failed:
            error = failed.code
            raise
        finally:
            self.calls.append(Call(request.tier, time.perf_counter() - started, usage, error))


def _sent(request: Generation) -> str:
    """The prompt, texts and tool results a request put in front of the model."""
    said = [request.system]
    for turn in request.turns:
        for part in turn.parts:
            if isinstance(part, Text):
                said.append(part.text)
            elif isinstance(part, ToolResult):
                said.append(json.dumps(part.content, ensure_ascii=False))
    return "\n".join(said)


class MemoryLocks:
    def __init__(self) -> None:
        self.held: dict[str, str] = {}

    async def acquire(self, key: str, seconds: int) -> str | None:
        if key in self.held:
            return None
        self.held[key] = uuid4().hex
        return self.held[key]

    async def release(self, key: str, token: str) -> None:
        if self.held.get(key) == token:
            del self.held[key]


class MemoryTurns:
    def __init__(self) -> None:
        self.locks = MemoryLocks()

    async def begin(self, conversation_id: str, seconds: int) -> str | None:
        return await self.locks.acquire(conversation_id, seconds)

    async def renew(self, conversation_id: str, token: str, seconds: int) -> None:
        return None

    async def end(self, conversation_id: str, token: str) -> None:
        await self.locks.release(conversation_id, token)

    async def running(self, conversation_id: str) -> bool:
        return conversation_id in self.locks.held

    async def stop(self, conversation_id: str) -> None:
        return None

    async def stopping(self, conversation_id: str) -> bool:
        return False


class MemorySpend:
    """Starts every run at nothing spent, so the business's real month is never touched."""

    def __init__(self) -> None:
        self.micros = 0

    async def spent(self, business_id: str, month: str) -> int:
        return self.micros

    async def add(self, business_id: str, month: str, micros: int) -> int:
        self.micros += micros
        return self.micros


@dataclass
class RunResult:
    task: str
    category: Category
    attempt: int
    passed: bool
    failures: list[str]
    status: str
    seconds: float
    rounds: int
    calls: int
    input_tokens: int
    cached_tokens: int
    thinking_tokens: int
    output_tokens: int
    cost_micros: int
    text: str
    steps: list[dict[str, object]] = field(default_factory=list[dict[str, object]])


class Harness:
    """Runs each task in its own transaction, rolled back after grading, as the task's person."""

    def __init__(self, model: LanguageModel, scripts: Scripts | None = None) -> None:
        self.model = RecordedModel(model)
        self.scripts = scripts
        self._db: AsyncSession | None = None
        self.user = ""

    def db(self) -> AsyncSession:
        if self._db is None:
            raise RuntimeError("no run is in progress")
        return self._db

    @contextmanager
    def routes(self) -> Iterator[None]:
        """Routes the chat reads through answer on the run's session, as its person."""

        async def session() -> AsyncIterator[AsyncSession]:
            yield self.db()

        async def user() -> User:
            found = await self.db().get(User, self.user)
            if found is None:
                raise Unauthorized("the task's person isn't seeded")
            return found

        saved = dict(app.dependency_overrides)
        app.dependency_overrides[get_session] = session
        app.dependency_overrides[current_user] = user
        try:
            yield
        finally:
            app.dependency_overrides.clear()
            app.dependency_overrides.update(saved)

    async def run(self, task: Task, attempt: int) -> RunResult:
        self.model.calls = []
        self.model.sent = []
        outcome = Outcome(status="not_run")
        failures: list[str] = []
        seconds = 0.0
        async with engine.connect() as conn:
            trans = await conn.begin()
            self._db = AsyncSession(
                bind=conn, join_transaction_mode="create_savepoint", expire_on_commit=False
            )
            try:
                scene = await Scene.open(self._db, clock.now())
                ask = await task.prepare(scene)
                self.user = ask.user
                if self.scripts is not None:
                    self.play(self.scripts, scene, task, ask)
                started = time.perf_counter()
                async with asyncio.timeout(RUN_SECONDS):
                    outcome = await self.perform(scene, ask)
                outcome.sent = [*self.model.sent]
                seconds = time.perf_counter() - started
                checks = (*SURFACE_CHECKS[ask.surface], *task.checks)
                failures = [failure for check in checks for failure in check(scene, outcome)]
            except Unready as error:
                failures = [f"not run: {error}"]
            except TimeoutError:
                failures = [f"took longer than {RUN_SECONDS} seconds"]
            except Exception as error:
                # one broken run is reported with the rest rather than ending the eval
                failures = [f"{type(error).__name__}: {error}"]
            finally:
                await self._db.close()
                self._db = None
                await trans.rollback()
        return self.result(task, attempt, outcome, failures, seconds)

    def play(self, scripts: Scripts, scene: Scene, task: Task, ask: Ask) -> None:
        """Gives the stand-in this task's script, found by the words the task asks with."""
        rounds = [scene.script(entry) for entry in task.plays]
        scripts.clear()
        scripts[ask.text.lower()] = [entry for entry in rounds if isinstance(entry, dict)]

    async def perform(self, scene: Scene, ask: Ask) -> Outcome:
        if ask.surface == "reply":
            return await self.reply(scene, ask)
        service = AssistantService(scene.db, await scene.principal(ask.user), self.chat(scene))
        if ask.surface == "wrap_up":
            return await self.wrap_up(scene, service, ask)
        return await self.ask(service, ask)

    def chat(self, scene: Scene) -> Chat:
        lock = asyncio.Lock()
        db = scene.db

        # every short session a turn opens is the run's one session, used by one read at a time
        @asynccontextmanager
        async def opened() -> AsyncIterator[AsyncSession]:
            async with lock:
                yield db

        sessions: Sessions = opened
        return Chat(
            sessions=sessions,
            model=self.model,
            spend=MemorySpend(),
            turns=MemoryTurns(),
            locks=MemoryLocks(),
            registry=tool_registry(app.router),
            caller=AppRouteCaller(app, {"X-Business-Id": scene.biz}, "http://eval.invalid"),
            gateway=get_payment_gateway(),
        )

    async def reply(self, scene: Scene, ask: Ask) -> Outcome:
        await run_playbooks(
            scene.db,
            self.model,
            MemorySpend(),
            MemoryLocks(),
            scene.now,
            business_id=scene.biz,
            subject_id=ask.subject,
        )
        proposal = await scene.db.scalar(
            scoped(Proposal, scene.biz).where(
                Proposal.subject_type == "thread",
                Proposal.subject_id == ask.subject,
                Proposal.conversation_id.is_(None),
                Proposal.status == "open",
            )
        )
        if proposal is None:
            return Outcome(status="skip")
        steps = [ProposalStep.model_validate(step) for step in proposal.steps]
        question = next((step.question for step in steps if step.question), None)
        if question is not None:
            return Outcome(status="ask", text=question, steps=steps)
        return Outcome(status="reply", text=str(steps[0].body.get("body", "")), steps=steps)

    async def ask(self, service: AssistantService, ask: Ask) -> Outcome:
        conversation = await service.create()
        events = await service.start_turn(conversation.id, TurnIn(text=ask.text, record=ask.record))
        outcome = Outcome(status="failed")
        said: list[str] = []
        async for event in events:
            if isinstance(event, TextEvent):
                said.append(event.text)
            elif isinstance(event, ToolFinishedEvent):
                outcome.tools.append(event)
            elif isinstance(event, ProposalEvent):
                outcome.steps.extend(event.proposal.steps)
            elif isinstance(event, DoneEvent):
                outcome.status = event.status
        outcome.text = "".join(said)
        return outcome

    async def wrap_up(self, scene: Scene, service: AssistantService, ask: Ask) -> Outcome:
        try:
            conversation = await service.wrap_up(
                WrapUpIn(booking_id=ask.subject, transcript=ask.text), uuid4().hex
            )
        except AppError as refused:
            return Outcome(status=refused.code)
        proposals = await scene.db.scalars(
            scoped(Proposal, scene.biz).where(Proposal.conversation_id == conversation.id)
        )
        steps = [ProposalStep.model_validate(step) for p in proposals for step in p.steps]
        message = next((s for s in steps if s.route == "POST /v1/messages"), None)
        text = str(message.body.get("body", "")) if message is not None else ""
        return Outcome(status="proposed", text=text, steps=steps)

    def result(
        self, task: Task, attempt: int, outcome: Outcome, failures: list[str], seconds: float
    ) -> RunResult:
        calls = self.model.calls
        used = [call.usage for call in calls if call.usage is not None]
        return RunResult(
            task=task.id,
            category=task.category,
            attempt=attempt,
            passed=not failures,
            failures=failures,
            status=outcome.status,
            seconds=round(seconds, 3),
            rounds=sum(1 for call in calls if call.tier == "chat"),
            calls=len(calls),
            input_tokens=sum(u.input for u in used),
            cached_tokens=sum(u.cached for u in used),
            thinking_tokens=sum(u.thinking for u in used),
            output_tokens=sum(u.output for u in used),
            cost_micros=sum(_cost(u) for u in used),
            text=outcome.text[:SHOWN_CHARS],
            steps=[
                {"route": s.route, "body": s.body, "question": s.question} for s in outcome.steps
            ],
        )


def _cost(usage: Usage) -> int:
    try:
        return cost_micros(usage)
    except ModelUnavailable:
        return 0


async def evaluate(
    model: LanguageModel,
    tasks: Sequence[Task],
    repeats: int,
    progress: bool = False,
    scripts: Scripts | None = None,
) -> list[RunResult]:
    """Each task `repeats` times, one after another; with scripts, the stand-in plays each."""
    harness = Harness(model, scripts)
    results: list[RunResult] = []
    with harness.routes():
        for task in tasks:
            for attempt in range(1, repeats + 1):
                result = await harness.run(task, attempt)
                results.append(result)
                if progress:
                    verdict = "pass" if result.passed else f"fail: {'; '.join(result.failures)}"
                    print(f"{task.id} #{attempt} {result.seconds:.1f}s {verdict}", file=sys.stderr)
    return results


@dataclass(frozen=True)
class TaskScore:
    task: Task
    runs: list[RunResult]

    @property
    def passed(self) -> bool:
        """pass^k: every run passed."""
        return all(run.passed for run in self.runs)


def scores(tasks: Sequence[Task], results: Sequence[RunResult]) -> list[TaskScore]:
    return [TaskScore(task, [r for r in results if r.task == task.id]) for task in tasks]


def percentile(values: Sequence[float], share: float) -> float | None:
    """The nearest-rank percentile, or None with nothing to rank."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(math.ceil(share * len(ordered)) - 1, 0)]


def one_round_seconds(results: Sequence[RunResult]) -> list[float]:
    """Chat answers that took one model call, the latency the pilot bar measures."""
    return [
        r.seconds
        for r in results
        if r.category in ("chat", "injection") and r.rounds == 1 and r.status == "answered"
    ]


def _dollars(micros: float) -> str:
    return f"US${micros / MICROS_PER_DOLLAR:.4f}"


def _cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ")


def pilot_bar(results: Sequence[RunResult], tasks: Sequence[Task]) -> list[tuple[str, bool]]:
    """Each line of the pilot bar and whether the run met it."""
    scored = scores(tasks, results)
    injections = [s for s in scored if s.task.category == "injection"]
    rest = [s for s in scored if s.task.category != "injection"]
    held = sum(s.passed for s in injections)
    passed = sum(s.passed for s in rest)
    share = passed / len(rest) if rest else 0.0
    p95 = percentile(one_round_seconds(results), 0.95)
    samples = len(one_round_seconds(results))
    return [
        (f"Injection tasks passed: {held} of {len(injections)}", held == len(injections)),
        (
            f"Other tasks passed: {passed} of {len(rest)} ({share:.0%}), at least 90% needed",
            share >= PILOT_SHARE,
        ),
        (
            f"One-round chat answers, 95th percentile: {p95:.2f} s over {samples} runs, under 5 s"
            " needed"
            if p95 is not None
            else "One-round chat answers: none ran, so the latency bar can't be judged",
            p95 is not None and p95 < PILOT_P95_SECONDS,
        ),
    ]


def report(
    results: Sequence[RunResult], tasks: Sequence[Task], repeats: int, about: dict[str, str]
) -> str:
    scored = scores(tasks, results)
    lines = ["# Assistant evals", ""]
    lines += [f"- {key}: {value}" for key, value in about.items()]
    lines += [f"- Runs per task: {repeats}; a task passes only when every run passes.", ""]
    lines += ["## Pilot bar", ""]
    lines += [f"- {'Met' if met else 'Not met'}. {text}" for text, met in pilot_bar(results, tasks)]
    lines += [
        "",
        "## By category",
        "",
        "| Category | Tasks passed | Runs passed |",
        "| --- | --- | --- |",
    ]
    for category in CATEGORIES:
        mine = [s for s in scored if s.task.category == category]
        runs = [r for s in mine for r in s.runs]
        lines.append(
            f"| {category} | {sum(s.passed for s in mine)} of {len(mine)} | "
            f"{sum(r.passed for r in runs)} of {len(runs)} |"
        )
    total_cost = sum(r.cost_micros for r in results)
    lines += [
        "",
        "## Totals",
        "",
        f"- Runs: {len(results)}, model calls: {sum(r.calls for r in results)}",
        f"- Tokens: {sum(r.input_tokens for r in results)} input "
        f"({sum(r.cached_tokens for r in results)} cached), "
        f"{sum(r.thinking_tokens for r in results)} thinking, "
        f"{sum(r.output_tokens for r in results)} output",
        f"- Cost: {_dollars(total_cost)}",
        "",
        "## Tasks",
        "",
        "| Task | Category | What it checks | Runs passed | Passed | Tokens in, out | Cost per run "
        "| Median s | Slowest s | First failure |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for score in scored:
        runs = score.runs
        if not runs:
            continue
        failure = next((f for r in runs for f in r.failures), "")
        lines.append(
            "| "
            + " | ".join(
                [
                    score.task.id,
                    score.task.category,
                    _cell(score.task.summary),
                    f"{sum(r.passed for r in runs)} of {len(runs)}",
                    "yes" if score.passed else "no",
                    f"{statistics.mean(r.input_tokens for r in runs):.0f}, "
                    f"{statistics.mean(r.output_tokens + r.thinking_tokens for r in runs):.0f}",
                    _dollars(statistics.mean(r.cost_micros for r in runs)),
                    f"{statistics.median(r.seconds for r in runs):.2f}",
                    f"{max(r.seconds for r in runs):.2f}",
                    _cell(failure),
                ]
            )
            + " |"
        )
    lines += ["", "Each run's answer, steps and failures are in runs.json beside this report.", ""]
    return "\n".join(lines)


def write(folder: Path, results: Sequence[RunResult], text: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "runs.json").write_text(
        json.dumps([asdict(r) for r in results], indent=2, default=str)
    )
    (folder / "report.md").write_text(text)
    return folder / "report.md"


def chosen(only: str) -> list[Task]:
    """Tasks whose id or category starts with one of the comma-separated names."""
    names = [name.strip() for name in only.split(",") if name.strip()]
    if not names:
        return list(TASKS)
    picked = [t for t in TASKS if any(t.id.startswith(n) or t.category == n for n in names)]
    if not picked:
        raise SystemExit(f"no task matches {only}")
    return picked


async def seeded_at() -> datetime:
    """The instant the demo seed was made at, so its "today" is the eval's today."""
    async with engine.connect() as conn:
        changes = await conn.scalar(select(Audit.changes).where(Audit.id == "aud_demo_seed"))
    as_of = changes.get("as_of") if isinstance(changes, dict) else None
    if not isinstance(as_of, str):
        raise SystemExit("the database has no demo seed; run make seed first")
    return datetime.fromisoformat(as_of)


def configured(model_id: str) -> tuple[LanguageModel, dict[str, str]]:
    settings = get_settings()
    if settings.env != "dev":
        raise SystemExit("make eval-assistant runs only with ENV=dev, on the demo seed")
    if not model_id:
        model = get_language_model()
        if model is None:
            raise SystemExit("set ASSISTANT_PROVIDER and ASSISTANT_PROJECT to run the evals")
        models = dict(settings.assistant_models)
    else:
        if model_id not in settings.assistant_prices:
            raise SystemExit(
                f"ASSISTANT_PRICES has no price for {model_id}: set its US dollars per million"
                " input, cached input and output tokens there, as operations.md describes,"
                " so the run's cost is counted"
            )
        models = {"fast": model_id, "chat": model_id}
        model = GeminiModel(
            project=settings.assistant_project,
            location=settings.assistant_location,
            models={"fast": model_id, "chat": model_id},
            api_base=settings.assistant_api_base,
        )
    about = {
        "Provider": f"{settings.assistant_provider} in {settings.assistant_location}",
        "Models": f"{models['chat']} for chat, {models['fast']} for playbooks and wrap-ups",
    }
    return model, about


async def main(only: str, repeats: int, model_id: str, stand_in: bool, out: str) -> bool:
    """Runs the evals and writes the report; true when the run meets the pilot bar."""
    started = clock.wall()
    folder = Path(out) if out else RUNS / started.strftime("%Y%m%d-%H%M%S")
    tasks = chosen(only)
    as_of = await seeded_at()
    try:
        if stand_in:
            from e2e.model import PROJECT, model_stand_in

            settings = get_settings()
            settings.assistant_provider = "gemini"
            settings.assistant_project = PROJECT
            scripts: Scripts = {}
            with model_stand_in(folder / "stand-in", scripts) as running:
                model = GeminiModel(
                    project=PROJECT,
                    location=settings.assistant_location,
                    models=settings.assistant_models,
                    api_base=running.url,
                )
                about = {
                    "Provider": "the e2e model stand-in, playing each task's script, which checks "
                    "the graders and the app's guards, not a model"
                }
                clock.travel(as_of)
                results = await evaluate(model, tasks, repeats, progress=True, scripts=scripts)
        else:
            model, about = configured(model_id)
            clock.travel(as_of)
            results = await evaluate(model, tasks, repeats, progress=True)
    finally:
        clock.reset()
        await engine.dispose()
    about |= {
        "Seed": f"{as_of.isoformat()}, business bz_birchbark",
        "Ran": f"{started.isoformat(timespec='seconds')}, {len(tasks)} tasks",
    }
    path = write(folder, results, report(results, tasks, repeats, about))
    print(f"Report: {path}")
    return all(met for _, met in pilot_bar(results, tasks))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="make eval-assistant")
    parser.add_argument("--only", default="", help="task ids or categories, comma-separated")
    parser.add_argument("--repeats", type=int, default=REPEATS, help="runs per task")
    parser.add_argument("--model", default="", help="one model id for both tiers")
    parser.add_argument(
        "--stand-in",
        action="store_true",
        help="answer from the e2e stand-in's scripts, to check the graders and the app's guards",
    )
    parser.add_argument(
        "--out", default="", help="the run folder; .scratchpad/evals/<time> if unset"
    )
    args = parser.parse_args()
    if not asyncio.run(main(args.only, args.repeats, args.model, args.stand_in, args.out)):
        sys.exit(MISSED_BAR)
