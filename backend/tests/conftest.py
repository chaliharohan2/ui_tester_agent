import pytest

from backend.db import Database


@pytest.fixture
def db():
    return Database(":memory:")
