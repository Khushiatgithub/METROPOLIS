import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from server import engine  # noqa: E402


@pytest.fixture(scope="session", autouse=True)
def built():
    engine.build()
