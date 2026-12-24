"""a name for a revision, and what KiCad found when it opened the file

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-24 08:45:00.000000+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("design_revisions", sa.Column("kicad", postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.add_column("design_revisions", sa.Column("name", sa.String(length=120), nullable=True))


def downgrade() -> None:
    op.drop_column("design_revisions", "name")
    op.drop_column("design_revisions", "kicad")
