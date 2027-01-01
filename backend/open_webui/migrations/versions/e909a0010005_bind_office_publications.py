"""Link each new catalog generation to the exact operation that created it.

Historical timestamps cannot establish that link. No automatic backfill.
"""
import sqlalchemy as sa
from alembic import op

revision = 'e909a0010005'
down_revision = 'e909a0010004'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'there_office_publication',
        sa.Column('system', sa.String(48), primary_key=True),
        sa.Column('generation', sa.BigInteger(), primary_key=True),
        sa.Column('operation_id', sa.Text(), nullable=False, unique=True),
        sa.Column('proof', sa.String(64), nullable=False),
        sa.ForeignKeyConstraint(
            ['system', 'generation'], ['there_office_edition.system', 'there_office_edition.generation']
        ),
        sa.ForeignKeyConstraint(['operation_id'], ['there_operation.id']),
        sa.CheckConstraint('generation > 0 AND length(proof) = 64', name='ck_there_office_publication'),
    )


def downgrade():
    raise RuntimeError('Preserve catalog publication evidence on application rollback')
