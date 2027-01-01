"""Offline PostgreSQL catalog verification. Never called by a Web request or scheduler."""

import asyncio
import hashlib
import json
import re
import time
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass

import sqlalchemy as sa
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from open_webui.models.access_grants import AccessGrant
from open_webui.models.there import ThereOperation
from open_webui.there_integration import office_index as index
from open_webui.there_integration.office_navigation import audit

SYSTEMS = ('finance', 'order', 'share', 'slot', 'web')
FORMAT = 'there-office-logical-copy-v3'
MAX_LIFETIME = 900
MAX_BYTES = 8192


@dataclass(frozen=True, slots=True)
class Publication:
    system: str
    generation: int
    digest: str
    updated_at: int


@dataclass(frozen=True, repr=False)
class RecoveryWindow:
    """Get this authorization and verification key from a trusted owner, never from the copy.

    The externally approved release digest covers [FORMAT, generations, releases]
    in canonical JSON. Each release is the active version, revision, registry and
    edition digest, or null for a known empty generation. Do not learn it from
    the received payload. The registration must be current for each reopening.
    """

    run_id: str
    release_sha256: str
    source_cluster: str
    target_cluster: str
    issued_at: int
    expires_at: int
    public_key: bytes


def _encode(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, ensure_ascii=False, separators=(',', ':')).encode()


def _hex(value, length=64):
    return type(value) is str and re.fullmatch('[0-9a-f]{' + str(length) + '}', value)


def _authorize(window):
    if (
        type(window) is not RecoveryWindow
        or not _hex(window.run_id, 32)
        or not all(_hex(v) for v in (window.source_cluster, window.target_cluster, window.release_sha256))
        or window.source_cluster == window.target_cluster
        or type(window.public_key) is not bytes
        or len(window.public_key) != 32
        or type(window.issued_at) is not int
        or type(window.expires_at) is not int
        or not 0 < window.issued_at < window.expires_at <= 253402300799
        or window.expires_at - window.issued_at > MAX_LIFETIME
    ):
        raise index.SourceFailure('invalid_recovery_window')
    now = time.time()
    if type(now) not in (int, float) or not window.issued_at <= now < window.expires_at:
        raise index.SourceFailure('inactive_recovery_window')
    return now


class _RecoveryRead:
    """One owner window across the original snapshot, pool waits and fresh transaction."""

    def __init__(self, window):
        self.window = window
        self.loop = asyncio.get_running_loop()
        start = self.loop.time()
        self.last = _authorize(window)
        self.timer = asyncio.timeout_at(start + (window.expires_at - self.last))

    def check(self):
        # Let the enclosing timeout translate its own cancellation on exit.
        # If the caller also cancelled, preserve that request across expiry.
        if asyncio.current_task().cancelling() > int(self.timer.expired()):
            raise asyncio.CancelledError
        tick = self.loop.time()
        now = _authorize(self.window)
        remaining = self.window.expires_at - now
        until = min(self.timer.when(), tick + remaining)
        if now < self.last or self.timer.expired() or self.loop.time() >= until:
            raise index.SourceFailure('inactive_recovery_window')
        if until < self.timer.when():
            self.timer.reschedule(until)
        self.last = now
        return until

    @asynccontextmanager
    async def active(self):
        try:
            async with self.timer:
                self.check()
                yield
                self.check()
        except TimeoutError:
            if not self.timer.expired():
                raise
            raise index.SourceFailure('inactive_recovery_window') from None


async def cluster_id(db):
    """Opaque PG cluster identity. Missing read access must fail closed, never grant it here."""
    identifier = await db.scalar(sa.text('SELECT system_identifier::text FROM pg_catalog.pg_control_system()'))
    if type(identifier) is not str or not re.fullmatch('[1-9][0-9]{0,19}', identifier):
        raise index.SourceFailure('missing_cluster_identity')
    return index.fingerprint('there-office-pg:' + identifier)


async def _require_ungranted(db, run):
    # A verifier seeing only a filtered subset cannot attest the absence of grants.
    run.check()
    filtered = await db.scalar(sa.text("SELECT pg_catalog.row_security_active('access_grant'::regclass)"))
    run.check()
    if filtered is not False:
        raise index.SourceFailure('unverified_catalog_grants')
    granted = await db.scalar(sa.select(sa.exists().where(AccessGrant.resource_type == 'there_office')))
    run.check()
    if granted is not False:
        raise index.SourceFailure('restored_catalog_grants')


async def _scope(db):
    values = (await db.execute(sa.text('SELECT pg_catalog.current_database(), pg_catalog.current_schema()'))).one()
    if not all(type(value) is str and value for value in values):
        raise index.SourceFailure('missing_catalog_scope')
    return tuple(values)


async def _relations(db):
    """All seven catalog relations must resolve to the intended durable tables."""
    names = sorted(t.name for t in (
        index.head, index.editions, index.documents, index.publications, audit,
        ThereOperation.__table__, AccessGrant.__table__
    ))
    rows = (await db.execute(sa.text("""
        SELECT c.relname, c.oid, c.relfilenode
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = pg_catalog.current_schema() AND c.relname = ANY(CAST(:names AS text[]))
           AND c.relkind = 'r' AND c.relpersistence = 'p'
           AND pg_catalog.pg_table_is_visible(c.oid)
           AND NOT pg_catalog.row_security_active(c.oid)
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid)
    """), {'names': names})).all()
    if sorted(row[0] for row in rows) != names:
        raise index.SourceFailure('unverified_catalog_tables')
    # Local comparison only. Physical relation identities must not appear in the receipt.
    return tuple(sorted(map(tuple, rows)))


def _include(stream, kind, row):
    stream.update(_encode([kind, list(row)]))
    stream.update(b'\n')


async def _close_cursor(rows):
    # SQLAlchemy closes server cursors asynchronously. If a buffered row
    # observed cancel() before the next await, that await can itself be
    # cancelled. Complete the close before leaving the read-only transaction.
    cleanup = asyncio.create_task(rows.close())
    cancelled = False
    while not cleanup.done():
        try:
            await asyncio.shield(cleanup)
        except asyncio.CancelledError:
            cancelled = True
    cleanup.result()
    if cancelled:
        raise asyncio.CancelledError


@asynccontextmanager
async def _scan(db, statement, run, count=100):
    """Check buffered rows too. A full batch can complete without yielding to the event loop."""
    run.check()
    rows = await db.stream(statement)

    async def checked():
        run.check()
        async for row in rows.yield_per(count):
            run.check()
            yield row
            run.check()

    try:
        yield checked()
    finally:
        await _close_cursor(rows)
    run.check()


async def _history(db, stream, heads, run):
    table = index.editions
    generations = dict.fromkeys(SYSTEMS, 0)
    previous = {}
    releases = dict.fromkeys(SYSTEMS)
    query = sa.select(table).order_by(table.c.system, table.c.generation)
    async with _scan(db, query, run, 20) as rows:
        async for row in rows:
            index.validate(row)
            name = row.system
            if (
                name not in generations
                or type(row.generation) is not int
                or row.generation != generations[name] + 1
                or row.delta != index.difference(previous.get(name, {}), row.manifest)
                or (releases[name] is not None and releases[name]['digest'] == row.digest)
            ):
                raise index.SourceFailure('inconsistent_catalog_history')
            await index.verify_documents(db, row, check_read=run.check)
            generations[name] = row.generation
            releases[name] = dict(version=row.version, revision=row.revision, registry=row.registry, digest=row.digest)
            previous[name] = row.manifest
            _include(stream, 'edition', row)
    if generations != heads:
        raise index.SourceFailure('inconsistent_catalog_heads')
    return releases


async def _documents(db, stream, run):
    table = index.documents
    count = 0
    query = sa.select(table).order_by(table.c.system, table.c.item, table.c.digest)
    async with _scan(db, query, run, 100) as rows:
        async for row in rows:
            if row.system not in SYSTEMS or type(row.payload) is not str or index.fingerprint(row.payload) != row.digest:
                raise index.SourceFailure('invalid_catalog_document')
            _include(stream, 'document', row)
            count += 1
    return count


def _valid_operation(row, heads):
    if not (0 < row.created_at <= row.updated_at <= min(int(time.time()), 253402300799)):
        return False
    if not row.user_id or not row.request_id or not row.id:
        return False
    reads = {'office.catalog.read': 'finance', 'office.operations.status.read': 'operations.status'}
    if row.action in reads:
        return row.resource_id == reads[row.action] and row.state == 'prepared' and row.error_code is None
    if row.action not in ('office.catalog.sync', 'office.catalog.rollback'):
        return False
    scope = re.fullmatch(r'([a-z]+):(0|[1-9][0-9]{0,15})', row.resource_id or '')
    if not scope or int(scope[2]) > heads.get(scope[1], -1):
        return False
    if row.action == 'office.catalog.rollback':
        if int(scope[2]) < 2 or row.user_id == 'service:there-office-sync':
            return False
        if row.state == 'succeeded' and int(scope[2]) == heads[scope[1]]:
            return False
    if row.state == 'failed':
        return row.error_code in ('source_timeout', 'source_unavailable')
    return row.state == 'succeeded' and row.error_code is None


async def _require_rollback_history(db, table):
    # A successful rollback must create a new edition equal to the one
    # immediately before its input, never just point the head backwards.
    selected = index.editions.alias('selected')
    base = index.editions.alias('base')
    result = index.editions.alias('result')
    scope = base.c.system + sa.literal(':') + sa.cast(base.c.generation, sa.Text)
    valid = sa.exists().where(
        scope == table.c.resource_id,
        index.publications.c.operation_id == table.c.id,
        index.publications.c.system == result.c.system,
        index.publications.c.generation == result.c.generation,
        selected.c.system == base.c.system, result.c.system == base.c.system,
        selected.c.generation == base.c.generation - 1,
        result.c.generation == base.c.generation + 1,
        selected.c.digest != base.c.digest, selected.c.digest == result.c.digest,
        selected.c.revision == base.c.revision, selected.c.registry == base.c.registry,
        sa.or_(base.c.system != 'finance', selected.c.version == base.c.version),
        table.c.created_at <= result.c.updated_at, table.c.updated_at >= result.c.updated_at,
    ).correlate(table)
    invalid = sa.exists().where(
        table.c.action == 'office.catalog.rollback', table.c.state == 'succeeded', ~valid,
    )
    if await db.scalar(sa.select(invalid)) is not False:
        raise index.SourceFailure('invalid_catalog_operation')


async def _publications(db, stream, heads, run):
    # Join by the exact operation, never by timestamp. Stream the history
    # in key order and check that neither side has extra or missing rows.
    links = index.publications.c
    editions = index.editions.c
    query = index.publication_query().add_columns(
        editions.digest, editions.updated_at.label('published_at'),
    ).where(
        links.system == editions.system, links.generation == editions.generation,
    ).order_by(links.system, links.generation)
    seen = dict.fromkeys(SYSTEMS, 0)
    async with _scan(db, query, run) as rows:
        async for row in rows:
            if row.system not in seen or row.generation != seen[row.system] + 1:
                raise index.SourceFailure('invalid_catalog_operation')
            edition = Publication(row.system, row.generation, row.digest, row.published_at)
            try:
                index._check_publication(edition, row)
            except index.SourceFailure:
                raise index.SourceFailure('invalid_catalog_operation') from None
            seen[row.system] += 1
            _include(stream, 'publication', (row.system, row.generation, row.operation_id, row.proof))
    count = sum(heads.values())
    if seen != heads or await db.scalar(sa.select(sa.func.count()).select_from(index.publications)) != count:
        raise index.SourceFailure('invalid_catalog_operation')
    return count


async def _receipts(db, stream, heads, run):
    table = ThereOperation.__table__
    receipts = 0
    query = sa.select(table).where(table.c.action.like('office.%')).order_by(table.c.id)
    async with _scan(db, query, run, 100) as rows:
        async for row in rows:
            if not _valid_operation(row, heads):
                raise index.SourceFailure('invalid_catalog_operation')
            _include(stream, 'operation', row)
            receipts += 1
    await _require_rollback_history(db, table)
    events = 0
    query = sa.select(audit).order_by(audit.c.id)
    async with _scan(db, query, run, 100) as rows:
        async for row in rows:
            if (
                type(row.generation) is not int
                or not 0 < row.generation <= heads['finance']
                or hashlib.sha256(_encode(row.event)).hexdigest() != row.event_sha256
            ):
                raise index.SourceFailure('invalid_catalog_audit')
            _include(stream, 'event', row)
            events += 1
    return receipts, events


async def _read_heads(db, run):
    """The five heads include retry/pause state, even without a new generation."""
    run.check()
    rows = (await db.execute(sa.select(index.head).order_by(index.head.c.system).limit(6))).all()
    run.check()
    if tuple(row.system for row in rows) != SYSTEMS:
        raise index.SourceFailure('unexpected_catalog_heads')
    for row in rows:
        if (
            type(row.generation) is not int
            or type(row.paused) is not bool
            or type(row.failures) is not int
            or type(row.next_check) is not int
            or (row.retry_at is not None and type(row.retry_at) is not int)
        ):
            raise index.SourceFailure('invalid_head')
    return rows


def _head_state(rows):
    return tuple(
        (r.system, r.generation, r.failures, r.retry_at, r.next_check, r.paused)
        for r in rows
    )


async def _checkpoint(db, run, *, restored):
    """Use a dedicated clean session on a quiesced source or isolated restored copy."""
    if db.in_transaction() or db.get_bind().dialect.name != 'postgresql':
        raise index.SourceFailure('dedicated_postgresql_session_required')
    window = run.window
    run.check()
    stream = hashlib.sha256(FORMAT.encode() + b'\n')
    async with db.begin():
        run.check()
        await db.execute(sa.text('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'))
        run.check()
        if await cluster_id(db) != (window.target_cluster if restored else window.source_cluster):
            raise index.SourceFailure('wrong_recovery_cluster')
        # The two clusters must also agree on the logical database and schema.
        run.check()
        database = await _scope(db)
        run.check()
        scope = (database, await _relations(db))
        run.check()
        _include(stream, 'scope', scope[0])
        if restored:
            await _require_ungranted(db, run)
        rows = await _read_heads(db, run)
        heads = {}
        for row in rows:
            await index.state(db, row.system, check_read=run.check)
            heads[row.system] = row.generation
            _include(stream, 'head', row)
        run.check()
        releases = await _history(db, stream, heads, run)
        run.check()
        if hashlib.sha256(_encode([FORMAT, heads, releases])).hexdigest() != window.release_sha256:
            raise index.SourceFailure('unexpected_recovery_release')
        documents = await _documents(db, stream, run)
        run.check()
        receipts, events = await _receipts(db, stream, heads, run)
        run.check()
        publications = await _publications(db, stream, heads, run)
    run.check()
    context = asdict(window)
    del context['public_key']
    return (scope, _head_state(rows)), _encode(
        {
            'format': FORMAT,
            'window': context,
            'digest': stream.hexdigest(),
            'generations': heads,
            'releases': releases,
            'documents': documents,
            'receipts': receipts,
            'publications': publications,
            'lookup_events': events,
        }
    )


async def checkpoint(db, window):
    """Submit the canonical bytes for owner review, detached signing and external digest storage."""
    run = _RecoveryRead(window)
    async with run.active():
        _, payload = await _checkpoint(db, run, restored=False)
    return payload


async def _confirm_custody(confirm, run, expected_sha256):
    """The independent custodian must still hold the exact approved copy and isolation lease."""
    limit = run.check()
    if not callable(confirm):
        raise index.SourceFailure('missing_recovery_custody')
    deadline = min(limit, run.loop.time() + 2)
    try:
        async with asyncio.timeout_at(deadline) as wait:
            confirmed = await confirm(run.window, expected_sha256)
    except Exception:
        run.check()
        raise index.SourceFailure('unavailable_recovery_custody') from None
    run.check()
    if confirmed is not True or wait.expired() or run.loop.time() >= deadline:
        raise index.SourceFailure('unconfirmed_recovery_custody')


async def verify_copy(db, payload, signature, *, window, expected_sha256, confirm_custody=None):
    """Reopen an isolated copy. The owner supplies the current window and digest out of band.

    Never parse supplied JSON or trust embedded identities. Exact canonical bytes also
    reject duplicate/extra fields, non-finite numbers, and bool/int/float substitution.
    A pass is point-in-time evidence only. No authorization is issued or persisted.
    """
    run = _RecoveryRead(window)
    if (
        type(payload) is not bytes
        or not 0 < len(payload) <= MAX_BYTES
        or type(signature) is not bytes
        or len(signature) != 64
        or not _hex(expected_sha256)
        or hashlib.sha256(payload).hexdigest() != expected_sha256
    ):
        raise index.SourceFailure('invalid_recovery_evidence')
    try:
        Ed25519PublicKey.from_public_bytes(window.public_key).verify(signature, payload)
    except (ValueError, InvalidSignature):
        raise index.SourceFailure('invalid_recovery_signature') from None
    async with run.active():
        await _confirm_custody(confirm_custody, run, expected_sha256)
        scope, actual = await _checkpoint(db, run, restored=True)
        if actual != payload:
            raise index.SourceFailure('catalog_copy_mismatch')
        await _confirm_custody(confirm_custody, run, expected_sha256)
        await _verify_target(db, run, scope)
        await _confirm_custody(confirm_custody, run, expected_sha256)
        # The final authority wait runs without a database transaction.
        # Recheck identity, schedule and grants after it, under the original
        # deadline. Do not reissue a challenge or rescan the full history.
        await _verify_target(db, run, scope)
    return True


async def _verify_target(db, run, snapshot):
    scope, heads = snapshot
    # The previous snapshot cannot see a grant added while scanning documents.
    # Use a fresh transaction and repeat the target check after pool checkout.
    async with db.begin():
        run.check()
        await db.execute(sa.text('SET TRANSACTION READ ONLY'))
        run.check()
        if await cluster_id(db) != run.window.target_cluster:
            raise index.SourceFailure('wrong_recovery_cluster')
        run.check()
        database = await _scope(db)
        run.check()
        if (database, await _relations(db)) != scope:
            raise index.SourceFailure('recovery_scope_changed')
        if _head_state(await _read_heads(db, run)) != heads:
            raise index.SourceFailure('recovery_heads_changed')
        await _require_ungranted(db, run)
