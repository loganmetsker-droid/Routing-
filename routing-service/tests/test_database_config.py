"""Database connection configuration for local Compose and hosted deployments."""

import pytest
from sqlalchemy import create_engine
from sqlalchemy.engine import URL, make_url

from app.database import resolve_database_url


def test_split_fields_preserve_uri_punctuation_in_password(monkeypatch):
    password = "part/with@colon:percent%query?hash#"
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("DATABASE_HOST", "postgres")
    monkeypatch.setenv("DATABASE_PORT", "5432")
    monkeypatch.setenv("DATABASE_NAME", "routing_dispatch")
    monkeypatch.setenv("DATABASE_USER", "postgres")
    monkeypatch.setenv("DATABASE_PASSWORD", password)

    url = resolve_database_url()
    assert isinstance(url, URL)
    assert make_url(url.render_as_string(hide_password=False)).password == password
    engine = create_engine(url)
    try:
        assert engine.url.password == password
        assert engine.url.host == "postgres"
        assert engine.url.database == "routing_dispatch"
    finally:
        engine.dispose()


def test_explicit_database_url_keeps_hosted_precedence(monkeypatch):
    hosted_url = "postgresql://hosted:secret@hosted-db:5432/trovan_staging"
    monkeypatch.setenv("ROUTING_SERVICE_ENV", "production")
    monkeypatch.setenv("DATABASE_URL", hosted_url)
    monkeypatch.setenv("DATABASE_HOST", "postgres")
    monkeypatch.setenv("DATABASE_PASSWORD", "local-only")

    assert resolve_database_url() == hosted_url


@pytest.mark.parametrize("password", [None, ""])
def test_incomplete_split_configuration_fails_closed(monkeypatch, password):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("DATABASE_HOST", "postgres")
    monkeypatch.setenv("DATABASE_PORT", "5432")
    monkeypatch.setenv("DATABASE_NAME", "routing_dispatch")
    monkeypatch.setenv("DATABASE_USER", "postgres")
    if password is None:
        monkeypatch.delenv("DATABASE_PASSWORD", raising=False)
    else:
        monkeypatch.setenv("DATABASE_PASSWORD", password)

    with pytest.raises(RuntimeError, match="DATABASE_PASSWORD"):
        resolve_database_url()
