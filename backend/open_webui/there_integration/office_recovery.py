"""Offline PostgreSQL catalog verification. Never called by a Web request or scheduler."""

import hashlib
import json
from dataclasses import dataclass

import sqlalchemy as sa

from open_webui.models.access_grants import AccessGrant
from open_webui.models.there import ThereOperation
from open_webui.there_integration import office_index as index
from open_webui.there_integration.office_navigation import audit

SYSTEMS = ('finance', 'order', 'share', 'slot', 'web')


@dataclass(frozen=True, repr=False)
class Checkpoint:
    """Internal comparison only. Independent custody and currency must be supplied by the owner."""

    digest: str
    generations: tuple[int, ...]
    documents: int
    receipts: int
    lookup_events: int


def _encode(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, ensure_ascii=False, separators=(',', ':')).encode()


def _include(stream, kind, row):
    stream.update(_encode([kind, list(row)]))
    stream.update(b'\n')


async def _history(db, stream, heads):
    table = index.editions
    generations = dict.fromkeys(SYSTEMS, 0)
    previous = {}
    rows = await db.stream(sa.select(table).order_by(table.c.system, table.c.generation))
    async for row in rows.yield_per(20):
        index.validate(row)
        name = row.system
        if (
            name not in generations or row.generation != generations[name] + 1
            or row.delta != index.difference(previous.get(name, {}), row.manifest)
        ):
            raise index.SourceFailure('inconsistent_catalog_history')
        await index.verify_documents(db, row)
        generations[name] = row.generation
        previous[name] = row.manifest
        _include(stream, 'edition', row)
    if generations != heads:
        raise index.SourceFailure('inconsistent_catalog_heads')


async def _documents(db, stream):
    table = index.documents
    rows = await db.stream(sa.select(table).order_by(table.c.system, table.c.item, table.c.digest))
    count = 0
    async for row in rows.yield_per(100):
        if (
            row.system not in SYSTEMS or type(row.payload) is not str
            or index.fingerprint(row.payload) != row.digest
        ):
            raise index.SourceFailure('invalid_catalog_document')
        _include(stream, 'document', row)
        count += 1
    return count


async def _receipts(db, stream, generation):
    table = ThereOperation.__table__
    rows = await db.stream(sa.select(table).where(table.c.action.like('office.%')).order_by(table.c.id))
    receipts = 0
    async for row in rows.yield_per(100):
        _include(stream, 'operation', row)
        receipts += 1
    events = 0
    rows = await db.stream(sa.select(audit).order_by(audit.c.id))
    async for row in rows.yield_per(100):
        if not 0 < row.generation <= generation or hashlib.sha256(_encode(row.event)).hexdigest() != row.event_sha256:
            raise index.SourceFailure('invalid_catalog_audit')
        _include(stream, 'event', row)
        events += 1
    return receipts, events


async def _checkpoint(db, *, restored):
    """Use a dedicated clean session on a quiesced source or isolated restored copy."""
    if db.in_transaction() or db.get_bind().dialect.name != 'postgresql':
        raise index.SourceFailure('dedicated_postgresql_session_required')
    stream = hashlib.sha256(b'there-office-checkpoint-v1\n')
    async with db.begin():
        await db.execute(sa.text('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'))
        if restored and await db.scalar(
            sa.select(sa.exists().where(AccessGrant.resource_type == 'there_office'))
        ):
            raise index.SourceFailure('restored_catalog_grants')
        rows = (await db.execute(sa.select(index.head).order_by(index.head.c.system).limit(6))).all()
        if tuple(row.system for row in rows) != SYSTEMS:
            raise index.SourceFailure('unexpected_catalog_heads')
        heads = {}
        for row in rows:
            await index.state(db, row.system)
            heads[row.system] = row.generation
            _include(stream, 'head', row)
        await _history(db, stream, heads)
        documents = await _documents(db, stream)
        receipts, events = await _receipts(db, stream, heads['finance'])
    return Checkpoint(stream.hexdigest(), tuple(heads.values()), documents, receipts, events)


async def checkpoint(db):
    """Collect a source checkpoint for independent storage before the controlled dump."""
    return await _checkpoint(db, restored=False)


async def verify_copy(db, independent):
    """The caller obtains the expected checkpoint out of band. This never enables access."""
    if type(independent) is not Checkpoint or await _checkpoint(db, restored=True) != independent:
        raise index.SourceFailure('catalog_copy_mismatch')
    return True
