"""VIA Studio: unsaved edits, kept per user and revision

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-22 09:43:03.550763+00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0012"
down_revision: str | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "design_drafts",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("design_id", sa.Uuid(), nullable=False),
        sa.Column("base_revision_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("version", sa.Uuid(), nullable=False),
        sa.Column("cursor", sa.Integer(), nullable=False),
        sa.Column("change_set_id", sa.Uuid(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("cursor >= 0", name=op.f("ck_design_drafts_cursor")),
        sa.ForeignKeyConstraint(
            ["base_revision_id"],
            ["design_revisions.id"],
            name=op.f("fk_design_drafts_base_revision_id_design_revisions"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["change_set_id"],
            ["change_sets.id"],
            name=op.f("fk_design_drafts_change_set_id_change_sets"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["design_id"], ["designs.id"], name=op.f("fk_design_drafts_design_id_designs"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["project_id"], ["projects.id"], name=op.f("fk_design_drafts_project_id_projects"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_design_drafts_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_design_drafts")),
        sa.UniqueConstraint("user_id", "base_revision_id", name=op.f("uq_design_drafts_user_id_base_revision_id")),
    )
    op.create_index(op.f("ix_design_drafts_design_id"), "design_drafts", ["design_id"], unique=False)
    op.create_index(op.f("ix_design_drafts_project_id"), "design_drafts", ["project_id"], unique=False)
    op.create_table(
        "draft_transactions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("draft_id", sa.Uuid(), nullable=False),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("label", sa.String(length=200), nullable=False),
        sa.Column("changes", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.ForeignKeyConstraint(
            ["draft_id"],
            ["design_drafts.id"],
            name=op.f("fk_draft_transactions_draft_id_design_drafts"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_draft_transactions")),
        sa.UniqueConstraint("draft_id", "ordinal", name=op.f("uq_draft_transactions_draft_id_ordinal")),
    )


def downgrade() -> None:
    op.drop_table("draft_transactions")
    op.drop_index(op.f("ix_design_drafts_project_id"), table_name="design_drafts")
    op.drop_index(op.f("ix_design_drafts_design_id"), table_name="design_drafts")
    op.drop_table("design_drafts")
