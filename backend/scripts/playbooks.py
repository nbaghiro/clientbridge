"""Run the assistant's playbooks once against the development database, for local QA."""

import argparse
import asyncio

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import SessionLocal, engine
from clientbridge.integrations.llm import get_language_model, get_spend_store
from clientbridge.integrations.locks import get_locks
from clientbridge.services.playbooks import run_playbooks


async def main(business_id: str | None) -> None:
    if get_settings().env != "dev":
        raise SystemExit("make playbooks runs only with ENV=dev")
    model = get_language_model()
    if model is None:
        raise SystemExit("set ASSISTANT_PROVIDER to run the playbooks")
    try:
        async with SessionLocal() as db:
            made = await run_playbooks(
                db, model, get_spend_store(), get_locks(), clock.now(), business_id=business_id
            )
    finally:
        await engine.dispose()
    print(f"Prepared {made} proposals. Businesses need the assistant turned on to get any.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="make playbooks")
    parser.add_argument("--business", help="run only this business, such as bz_birchbark")
    asyncio.run(main(parser.parse_args().business))
