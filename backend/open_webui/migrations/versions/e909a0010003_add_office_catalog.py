"""Versioned, installation-wide released-source metadata. No business rows."""

import sqlalchemy as sa
from alembic import op

revision = 'e909a0010003'
down_revision = 'e909a0010002'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'there_office_audit',
        sa.Column('id', sa.String(48), primary_key=True),
        sa.Column('generation', sa.BigInteger(), nullable=False),
        sa.Column('event_sha256', sa.String(64), nullable=False),
        sa.Column('event', sa.JSON(), nullable=False),
        sa.Column('stored_at', sa.Float(), nullable=False),
    )
    op.create_table(
        'there_office_head',
        sa.Column('system', sa.String(48), primary_key=True),
        sa.Column('generation', sa.BigInteger(), nullable=False),
        sa.Column('failures', sa.Integer(), nullable=False),
        sa.Column('retry_at', sa.BigInteger()),
        sa.Column('next_check', sa.BigInteger(), nullable=False),
        sa.Column('paused', sa.Boolean(), nullable=False),
    )
    op.create_table(
        'there_office_document',
        sa.Column('system', sa.String(48), primary_key=True),
        sa.Column('item', sa.String(256), primary_key=True),
        sa.Column('digest', sa.String(64), primary_key=True),
        sa.Column('payload', sa.Text(), nullable=False),
    )
    op.create_table(
        'there_office_edition',
        sa.Column('system', sa.String(48), primary_key=True),
        sa.Column('generation', sa.BigInteger(), primary_key=True),
        sa.Column('version', sa.String(64), nullable=False),
        sa.Column('revision', sa.String(64), nullable=False),
        sa.Column('registry', sa.String(64), nullable=False),
        sa.Column('digest', sa.String(64), nullable=False),
        sa.Column('manifest', sa.JSON(), nullable=False),
        sa.Column('delta', sa.JSON(), nullable=False),
        sa.Column('updated_at', sa.BigInteger(), nullable=False),
    )
    op.execute(
        sa.text(
            'INSERT INTO there_office_head (system, generation, failures, next_check, paused) '
            "VALUES ('finance', 0, 0, 0, false)"
        )
    )


def downgrade():
    raise RuntimeError('Retain catalog history and operation receipts during application rollback')
