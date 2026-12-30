"""Empty, individually scoped history for reviewed software metadata only."""

import sqlalchemy as sa
from alembic import op

revision = 'e909a0010004'
down_revision = 'e909a0010003'
branch_labels = None
depends_on = None


def upgrade():
    # Existing tables are additive. A conflicting head requires operator review.
    op.execute(
        sa.text(
            'INSERT INTO there_office_head (system, generation, failures, next_check, paused) VALUES '
            "('order', 0, 0, 0, false), ('share', 0, 0, 0, false), "
            "('slot', 0, 0, 0, false), ('web', 0, 0, 0, false)"
        )
    )


def downgrade():
    raise RuntimeError('Keep independent office history and receipts on application rollback')
