"""Database configuration and session management."""

import os

from sqlalchemy import create_engine
from sqlalchemy.engine import URL
from sqlalchemy.orm import declarative_base, sessionmaker

DEFAULT_DATABASE_URL = "postgresql://postgres:postgres@postgres:5432/routing_dispatch"
DATABASE_FIELDS = (
    "DATABASE_HOST",
    "DATABASE_PORT",
    "DATABASE_NAME",
    "DATABASE_USER",
    "DATABASE_PASSWORD",
)


def resolve_database_url() -> str | URL:
    """Prefer an explicit hosted URL; construct local Compose URLs without parsing secrets."""
    if "DATABASE_URL" in os.environ:
        configured_url = os.environ["DATABASE_URL"]
        if not configured_url:
            raise RuntimeError("DATABASE_URL must not be empty")
        return configured_url

    if not any(field in os.environ for field in DATABASE_FIELDS):
        return DEFAULT_DATABASE_URL

    missing = [field for field in DATABASE_FIELDS if not os.getenv(field)]
    if missing:
        raise RuntimeError(f"Incomplete database configuration: {', '.join(missing)}")

    try:
        port = int(os.environ["DATABASE_PORT"])
    except ValueError as exc:
        raise RuntimeError("DATABASE_PORT must be an integer") from exc
    if not 1 <= port <= 65535:
        raise RuntimeError("DATABASE_PORT must be between 1 and 65535")

    return URL.create(
        "postgresql+psycopg2",
        username=os.environ["DATABASE_USER"],
        password=os.environ["DATABASE_PASSWORD"],
        host=os.environ["DATABASE_HOST"],
        port=port,
        database=os.environ["DATABASE_NAME"],
    )


DATABASE_URL = resolve_database_url()

# Create SQLAlchemy engine
engine = create_engine(
    DATABASE_URL,
    echo=os.getenv("SQL_ECHO", "false").lower() == "true",
    pool_pre_ping=True,
)

# Create SessionLocal class
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# Create Base class for models
Base = declarative_base()


def get_db():
    """Get database session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
