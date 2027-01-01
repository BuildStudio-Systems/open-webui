"""Transactional released-source catalog. It confers no employee access."""

from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import json
import re
import time
from collections import deque
from contextvars import Context
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from open_webui.models.there import ThereOperation


class Conflict(Exception):
    pass


class SourceFailure(Exception):
    pass


class UnconfirmedPublication(SourceFailure):
    pass


class RecordedFailure(SourceFailure):
    pass


class _ReadAborted(SourceFailure):
    """Independent reader cancellation is inconclusive. Do not schedule a retry."""


class _ReadTimeout(TimeoutError):
    def __init__(self, slot):
        super().__init__('source_read_timeout')
        self.slot = slot


class NotDue(Exception):
    pass


SOURCE_READ_SECONDS = 5
MAX_HISTORY_GENERATIONS = 2048
MAX_HISTORY_REFERENCES = 250_000
VERIFIED_ROLLBACK_BLOCKED = object()
_reads = {}


# Interactive readers of the same registered software metadata share only
# in-flight work. Never share a user's proof, projection, query or audit.
_metadata_reads = {}


async def metadata(source, *, portfolio=False):
    loop = asyncio.get_running_loop()
    key = (loop, id(source), portfolio)
    pending = _metadata_reads.get(key)
    if pending is not None and pending[0].done():
        pending = None
    if pending is None:
        def read():
            if portfolio:
                from open_webui.there_integration.office_portfolio import _verified_sources

                return _verified_sources(source)
            return source.load()

        def finished(task):
            current = _metadata_reads.get(key)
            if current is not None and current[0] is task:
                del _metadata_reads[key]
            if not task.cancelled():
                task.exception()

        deadline = loop.time() + SOURCE_READ_SECONDS
        task = loop.create_task(asyncio.to_thread(read), context=Context())
        _metadata_reads[key] = (task, deadline)
        task.add_done_callback(finished, context=Context())
    else:
        task, deadline = pending
    # Cancelling one waiter must not cancel the shared thread or free its
    # slot. Joining a stalled read never resets the first caller's deadline.
    left = deadline - loop.time()
    if left <= 0:
        raise TimeoutError('metadata_read_busy')
    done, _ = await asyncio.wait({task}, timeout=left)
    if not done or loop.time() >= deadline:
        raise TimeoutError('metadata_read_timeout')
    if portfolio:
        # Editions are frozen. The projection and its lookup table are not.
        rows, editions_by_system = task.result()
        return deepcopy(rows), editions_by_system.copy()
    return task.result()


def check_cancellation():
    # A callback can catch CancelledError and return a normal value. Respect
    # a still-pending cancellation before accepting any such result.
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError


async def _load_source(system, load):
    """Bound lock occupancy without treating cancellation as a source failure.

    The registered loaders only read software metadata via asyncio.to_thread.
    Cancelling the awaiter does not stop that thread. Retain at most one read
    per system per loop until it really completes, discarding any late result.
    Never give this task a database session, request context or commit callback.
    """
    loop = asyncio.get_running_loop()
    key = (loop, system)
    pending = _reads.get(key)
    if pending is not None and not pending.task.done():
        # The thread can outlive a cancelled request or a revoked grant.
        # A retry while it drains must not consume an unrecorded key.
        if not pending.recorded_timeout:
            raise _ReadAborted('source_read_draining')
        raise TimeoutError('source_read_busy')

    def finished(task):
        if _reads.get(key) is slot:
            del _reads[key]
        if not task.cancelled():
            task.exception()  # Observe abandoned failures without logging source details.

    deadline = loop.time() + SOURCE_READ_SECONDS
    task = loop.create_task(load(), context=Context())
    slot = SimpleNamespace(task=task, recorded_timeout=False)
    _reads[key] = slot
    task.add_done_callback(finished, context=Context())
    done, _ = await asyncio.wait({task}, timeout=SOURCE_READ_SECONDS)
    check_cancellation()
    # asyncio.wait does not propagate child cancellation to its caller.
    # Discard even a value or error returned after the child caught it.
    # A separately cancelled read must not kill the multi-source worker.
    if task.cancelled() or task.cancelling():
        raise _ReadAborted('source_read_cancelled')
    if not done or loop.time() >= deadline:
        raise _ReadTimeout(slot)
    return task.result()


def table(name, *columns):
    return sa.table(
        'there_office_' + name,
        *(sa.column(column, sa.JSON) if column in {'manifest', 'delta'} else sa.column(column) for column in columns),
    )


head = table('head', 'system', 'generation', 'failures', 'retry_at', 'next_check', 'paused')
editions = table(
    'edition', 'system', 'generation', 'version', 'revision', 'registry', 'digest', 'manifest', 'delta', 'updated_at'
)
publications = table('publication', 'system', 'generation', 'operation_id', 'proof')
documents = table('document', 'system', 'item', 'digest', 'payload')


def fingerprint(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def edition_digest(system, version, revision, registry, manifest):
    return fingerprint(
        json.dumps(
            [system, version, revision, registry, sorted(manifest.items())],
            ensure_ascii=False,
            separators=(',', ':'),
        )
    )


def difference(before, after):
    retained = before.keys() & after.keys()
    return {
        'added': len(after) - len(retained),
        'removed': len(before) - len(retained),
        'changed': sum(after[key] != before[key] for key in retained),
    }


def _reviewed_date(value):
    if type(value) is not str or not re.fullmatch(r'[1-9][0-9]{7}', value):
        return False
    try:
        dt.date(int(value[:4]), int(value[4:6]), int(value[6:]))
        return True
    except ValueError:
        return False


def _valid_source_ids(row):
    historical = row.system in ('order', 'share', 'slot', 'web')
    if not historical and row.system != 'finance':
        return False
    return (
        type(row.version) is str
        and (_reviewed_date(row.version) if historical else re.fullmatch(r'[0-9]{1,12}', row.version))
        and type(row.revision) is str and re.fullmatch(r'[a-f0-9]{64}' if historical else r'[a-f0-9]{40}', row.revision)
        and type(row.registry) is str and re.fullmatch(r'[a-f0-9]{64}', row.registry)
    )


def _valid_manifest(manifest):
    return (
        type(manifest) is dict and 0 < len(manifest) <= 10000
        and all(
            type(key) is str and 0 < len(key) <= 256 and '\x00' not in key
            and type(value) is str and re.fullmatch('[a-f0-9]{64}', value)
            for key, value in manifest.items()
        )
    )


def validate(row):
    if (
        not _valid_source_ids(row)
        or type(row.updated_at) is not int
        or not 0 < row.updated_at <= 253402300799
        or not _valid_manifest(row.manifest)
        or type(row.delta) is not dict
        or row.delta.keys() != {'added', 'changed', 'removed'}
        or any(type(value) is not int or not 0 <= value <= 10000 for value in row.delta.values())
    ):
        raise SourceFailure('invalid_snapshot')
    if row.digest != edition_digest(row.system, row.version, row.revision, row.registry, row.manifest):
        raise SourceFailure('invalid_manifest')


def _publication_proof(edition, receipt):
    # A consistency binding, not an authorization or an external signature.
    return fingerprint(json.dumps([
        'office-publication-v1', edition.system, edition.generation, edition.digest,
        edition.updated_at, receipt.id, receipt.user_id, receipt.request_id, receipt.action,
        receipt.resource_id, receipt.created_at, receipt.updated_at,
    ], ensure_ascii=False, separators=(',', ':')))


def _check_publication(edition, receipt):
    if (
        receipt is None or receipt.state != 'succeeded' or receipt.error_code is not None
        or receipt.action not in ('office.catalog.sync', 'office.catalog.rollback')
        or receipt.resource_id != f'{edition.system}:{edition.generation - 1}'
        or not 0 < receipt.created_at <= edition.updated_at <= receipt.updated_at <= int(time.time())
        or receipt.proof != _publication_proof(edition, receipt)
    ):
        raise UnconfirmedPublication('unconfirmed_publication')


def publication_query():
    operations = ThereOperation.__table__
    return sa.select(publications, operations).select_from(
        publications.join(operations, publications.c.operation_id == operations.c.id)
    )


async def verify_publications(db, versions, *, lock=False, operation_id=None):
    if not versions:
        return
    system = versions[0].system
    query = publication_query().where(
        publications.c.system == system,
        publications.c.generation.in_([row.generation for row in versions]),
    )
    if operation_id is not None:
        query = query.where(publications.c.operation_id == operation_id)
    if lock:
        query = query.with_for_update(read=True)
    rows = (await db.execute(query)).all()
    receipts = {row.generation: row for row in rows}
    if len(receipts) != len(rows):
        raise UnconfirmedPublication('unconfirmed_publication')
    for row in versions:
        _check_publication(row, receipts.get(row.generation))
    return receipts


async def _publish(db, system, generation, audit):
    version = (await db.execute(sa.select(editions).where(
        editions.c.system == system, editions.c.generation == generation,
    ))).one()
    if not audit.created_at <= version.updated_at <= audit.updated_at:
        raise SourceFailure('invalid_publication_time')
    await db.execute(sa.insert(publications).values(
        system=system, generation=generation, operation_id=audit.id, proof=_publication_proof(version, audit),
    ))


def _transition(row, receipt, previous, target):
    if row.delta != difference(previous.manifest if previous is not None else {}, row.manifest):
        raise SourceFailure('invalid_difference')
    if previous is not None and row.digest == previous.digest:
        # A no-change sync never publishes a generation.
        raise UnconfirmedPublication('unconfirmed_publication')
    if receipt.action == 'office.catalog.rollback' and (
        target is None or previous is None or target.digest != row.digest or not same_release(target, previous)
    ):
        raise UnconfirmedPublication('unconfirmed_publication')


async def _transitions(db, system, first, last, *, lock=False, operation_id=None):
    """At most two transitions plus their inputs, in two reads independent of history depth."""
    if first < 1 or not first <= last <= first + 1:
        raise SourceFailure('invalid_generation')
    start = max(1, first - 2)
    query = sa.select(editions).where(
        editions.c.system == system, editions.c.generation.between(start, last),
    ).order_by(editions.c.generation)
    if lock:
        query = query.with_for_update(read=True)
    rows = (await db.execute(query)).all()
    if len(rows) != last - start + 1:
        raise SourceFailure('missing_snapshot')
    versions = {row.generation: row for row in rows}
    for number, row in enumerate(rows, start):
        if row.generation != number:
            raise SourceFailure('missing_snapshot')
        validate(row)
    receipts = await verify_publications(db, rows, lock=lock)
    if operation_id is not None and receipts[last].id != operation_id:
        raise UnconfirmedPublication('unconfirmed_publication')
    for generation in range(first, last + 1):
        _transition(
            versions[generation], receipts[generation], versions.get(generation - 1), versions.get(generation - 2),
        )
    return versions, receipts[last].proof


async def published_snapshot(db, system, generation, *, lock=False, operation_id=None):
    if not generation:
        return None, None
    versions, proof = await _transitions(db, system, generation, generation, lock=lock, operation_id=operation_id)
    return versions[generation], proof


async def snapshot(db, system, generation, *, lock=False, operation_id=None):
    row, _ = await published_snapshot(db, system, generation, lock=lock, operation_id=operation_id)
    return row


async def state(db, system, *, lock=False, check_read=None):
    query = sa.select(head).where(head.c.system == system)
    if lock:
        query = query.with_for_update(read=True)
    if check_read is not None:
        check_read()
    value = (await db.execute(query)).one_or_none()
    if check_read is not None:
        check_read()
    if value is None:
        raise SourceFailure('missing_head')
    # A rollback always appends a generation. A head behind the journal is
    # inconsistent even if it points to a valid, once-authorized edition.
    latest = await db.scalar(
        sa.select(sa.func.max(editions.c.generation)).where(editions.c.system == system)
    )
    if check_read is not None:
        check_read()
    if (latest is None and value.generation != 0) or (
        latest is not None and (latest <= 0 or latest != value.generation)
    ):
        raise SourceFailure('history_mismatch')
    if (
        not 0 <= value.generation <= 9007199254740991
        or not 0 <= value.next_check <= 253402300799
        or value.failures < 0
        or (value.retry_at is not None and not 0 < value.retry_at <= 253402300799)
        or (value.failures > 0) != (value.retry_at is not None)
        # A failed attempt sets both deadlines in one transaction. Do not
        # display, claim or sign a restored head with two different schedules.
        or (value.retry_at is not None and value.retry_at != value.next_check)
    ):
        raise SourceFailure('invalid_head')
    return value


async def recent(db, system, generation):
    """Fetch one extra manifest to verify the oldest visible difference."""
    if not generation:
        return []
    rows = (await db.execute(
        sa.select(editions)
        .where(editions.c.system == system, editions.c.generation.between(max(1, generation - 5), generation))
        .order_by(editions.c.generation.desc())
        .with_for_update(read=True)
    )).all()
    if len(rows) != min(generation, 6):
        raise SourceFailure('missing_history')
    for row in rows:
        validate(row)
    for offset, row in enumerate(rows[:5]):
        before = rows[offset + 1].manifest if row.generation > 1 else {}
        if row.delta != difference(before, row.manifest):
            raise SourceFailure('invalid_difference')
    return rows[:5]


async def _verified_history(db, system, generation):
    """Validate the one system's chain in order, with a bounded read/lock budget."""
    if generation > MAX_HISTORY_GENERATIONS:
        raise UnconfirmedPublication('history_limit')
    if not generation:
        return [], set(), 0
    operations = ThereOperation.__table__
    link = editions.join(publications, sa.and_(
        publications.c.system == editions.c.system,
        publications.c.generation == editions.c.generation,
    )).join(operations, publications.c.operation_id == operations.c.id)
    query = (
        sa.select(
            editions, publications.c.proof, operations.c.id, operations.c.user_id,
            operations.c.request_id, operations.c.action, operations.c.resource_id,
            operations.c.state, operations.c.error_code, operations.c.created_at,
            operations.c.updated_at.label('operation_updated_at'),
        )
        .select_from(link)
        .where(editions.c.system == system)
        .order_by(editions.c.generation)
        .limit(generation + 1)
        .with_for_update(read=True)
    )
    references = set()
    visible = deque(maxlen=5)
    total = seen = 0
    previous = restored = None
    rows = await db.stream(query)
    try:
        async for row in rows.yield_per(16):
            seen += 1
            if row.generation != seen or seen > generation:
                raise UnconfirmedPublication('unconfirmed_publication')
            validate(row)
            total += len(row.manifest)
            if total > MAX_HISTORY_REFERENCES:
                raise UnconfirmedPublication('history_limit')
            receipt = SimpleNamespace(
                id=row.id, user_id=row.user_id, request_id=row.request_id, action=row.action,
                resource_id=row.resource_id, state=row.state, error_code=row.error_code,
                created_at=row.created_at, updated_at=row.operation_updated_at, proof=row.proof,
            )
            _check_publication(row, receipt)
            _transition(row, receipt, previous, restored)
            references.update(row.manifest.items())
            visible.appendleft(row)
            restored, previous = previous, row
    finally:
        await rows.close()
    if seen != generation:
        raise UnconfirmedPublication('unconfirmed_publication')
    return list(visible), references, total


def same_release(row, source):
    return (
        (row.system, row.revision, row.registry) == (source.system, source.revision, source.registry)
        and (source.system != 'finance' or row.version == source.version)
    )


def _update_outcome(current, version, generation, latest):
    predecessor = generation < current.generation
    if current.failures:
        if predecessor or latest.state != 'failed':
            return None
        return 'failed' if latest.error_code in ('source_timeout', 'source_unavailable') else None
    if (
        current.paused and not predecessor and latest.action == 'office.catalog.rollback'
        and latest.state == 'failed' and latest.error_code == 'source_unavailable'
    ):
        return 'failed'
    if not version or latest.state != 'succeeded' or latest.error_code is not None:
        return None
    if latest.action == 'office.catalog.rollback':
        return 'restored' if current.generation >= 3 and predecessor and current.paused else None
    return None if current.paused else 'synced'


async def _last_update(db, system, current, version):
    """Read bounded, scoped receipts. Never expose an actor, key, or diagnostic."""
    audit = ThereOperation
    # A check without changes targets this generation. A sync or rollback
    # which created the generation targets its predecessor. Current wins even
    # if both committed during the same second.
    for generation in (current.generation, current.generation - 1):
        if generation < 0:
            break
        # When the current generation was created by a rollback, an
        # unchanged sync on its predecessor can have the same second.
        # Only the rollback can explain a clean, newly paused generation.
        restored = generation < current.generation and current.paused and not current.failures
        actions = ('office.catalog.rollback',) if restored else ('office.catalog.sync', 'office.catalog.rollback')
        # Collapse identical outcomes before taking the two newest groups.
        # Arbitrarily many successful no-op checks can share a second with a
        # failure. Limiting raw rows first could conceal the conflicting group.
        fields = (audit.updated_at, audit.state, audit.error_code, audit.action)
        row = (await db.execute(
            sa.select(*fields, sa.func.min(audit.created_at).label('first_start'),
                      sa.func.max(audit.created_at).label('last_start'))
            .where(audit.resource_id == f'{system}:{generation}', audit.action.in_(actions))
            .group_by(*fields)
            .order_by(audit.updated_at.desc())
            .limit(2)
        )).all()
        if not row:
            continue
        latest = row[0]
        when = latest.updated_at
        if not (0 < latest.first_start <= latest.last_start <= when <= min(int(time.time()), 253402300799)):
            return None
        if version and when < version.updated_at:
            return None
        if len(row) == 2 and row[1].updated_at == when:
            return None  # conflicting same-second results, no trusted ordering
        outcome = _update_outcome(current, version, generation, latest)
        if not outcome:
            return None
        return {'at': when, 'outcome': outcome}
    return None


def matches_head(current, details):
    # Compare the persisted schedule before schedule() hides disabled deadlines.
    return (
        current.generation == details['generation']
        and current.failures == details['failures']
        and current.next_check == details['next_check']
        and current.paused == details['paused']
    )


async def describe(db, source, *, offline=False):
    if db.get_bind().dialect.name != 'sqlite':
        return await _describe_once(db, source, offline=offline)
    # SQLite has no shared row lock. A successful no-op or a failed check
    # can move the schedule without creating a new edition. Keep the head
    # and its receipt together for Finance and the historical indexes.
    for _ in range(2):
        rollback, details = await _describe_once(db, source, offline=offline)
        current = await state(db, source.system)
        if matches_head(current, details):
            return rollback, details
    raise SourceFailure('catalog_head_changed')


async def _describe_once(db, source, *, offline):
    current = await state(db, source.system, lock=True)
    pending = {}
    try:
        versions, references, total = await _verified_history(db, source.system, current.generation)
    except SourceFailure as exc:
        # Report a damaged chain only if the visible history itself can be
        # decoded safely. Ordinary reads reuse the already verified window.
        versions = await recent(db, source.system, current.generation)
        if isinstance(exc, UnconfirmedPublication):
            pending['publication_unverified'] = True
        status = 'damaged'
    else:
        try:
            await _verify_history_documents(db, source.system, references)
        except SourceFailure:
            status = 'damaged'
        else:
            if current.failures:
                status = 'failed'
            elif versions:
                status = 'ready' if versions[0].digest == source.digest else 'stale'
            else:
                status = 'empty'
    version = versions[0] if versions else None
    rollback_eligible = (
        not offline and status != 'damaged' and len(versions) > 1
        and current.generation < MAX_HISTORY_GENERATIONS
        and total + len(versions[1].manifest) <= MAX_HISTORY_REFERENCES
        and versions[0].digest != versions[1].digest
        and same_release(versions[1], source) and same_release(versions[0], source)
    )
    # Compare the checked source to the active edition, independently of
    # the historical change that last produced this generation.
    receipt = None if status == 'damaged' else await _last_update(db, source.system, current, version)
    if receipt:
        pending['last_update'] = receipt
    if not offline and status in ('ready', 'stale', 'empty'):
        manifest = _source_manifest(source.system, source)
        pending['source_delta'] = difference(version.manifest if version else {}, manifest)
    return rollback_eligible, {
        **pending,
        'status': 'source_unavailable' if offline else status,
        'generation': current.generation,
        'previous_generation': current.generation - 1 if current.generation > 1 else None,
        'updated_at': version.updated_at if version else None,
        'retry_at': None if current.paused else current.retry_at,
        'failures': current.failures,
        'paused': current.paused,
        'next_check': current.next_check,
        'history': [
            {
                'generation': row.generation,
                'version': row.version,
                'updated_at': row.updated_at,
                'matches_source': (
                    not offline and status != 'damaged' and row.digest == source.digest
                ),
                **row.delta,
            }
            for row in versions
        ],
        **(version.delta if version else {'added': 0, 'changed': 0, 'removed': 0}),
    }


def schedule(details, enabled, now):
    """Project due times, never promise that a worker completed the check."""
    if details['paused'] or not enabled or details.get('publication_unverified'):
        details['automation'] = 'paused' if details['paused'] else 'off'
        details['next_check'] = details['retry_at'] = None
    elif details['retry_at'] is not None:
        details['automation'] = 'retry'
        details['next_check'] = details['retry_at']
    else:
        details['automation'] = 'scheduled'
        details['next_check'] = details['next_check'] or now


async def _existing(db, system, manifest, *, lock=False, check_read=None):
    found = {}
    # Bound statement size and fetch only exact versions referenced by the edition.
    pairs = sorted(manifest.items())
    for start in range(0, len(pairs), 250):
        query = sa.select(documents).where(
            documents.c.system == system,
            sa.tuple_(documents.c.item, documents.c.digest).in_(pairs[start : start + 250]),
        )
        if lock:
            query = query.with_for_update(read=True)
        if check_read is not None:
            check_read()
        result = await db.execute(query)
        if check_read is not None:
            check_read()
        for record in result:
            if type(record.payload) is not str or fingerprint(record.payload) != record.digest:
                raise SourceFailure('invalid_document')
            found[record.item] = record.digest
            # Buffered documents can fill a whole batch without yielding.
            if check_read is not None:
                check_read()
    return found


async def verify_documents(db, version, *, keys=None, lock=False, check_read=None):
    """Check the inventory on admin reads, and only authorized hits on employee reads."""
    manifest = version.manifest
    if keys is not None:
        if any(key not in manifest for key in keys):
            raise SourceFailure('unregistered_document')
        manifest = {key: manifest[key] for key in keys}
    if await _existing(db, version.system, manifest, lock=lock, check_read=check_read) != manifest:
        raise SourceFailure('missing_document')


async def _verify_history_documents(db, system, references, *, source=None, lock=False):
    """Read each exact version once and return omissions the checked source can supply."""
    records = sorted(references if source is None else references.union(source.items()))
    missing = set()
    postgres = db.get_bind().dialect.name == 'postgresql'
    payload = documents.c.payload
    if postgres:
        # Verify on the database server instead of transferring historical bodies.
        payload = sa.func.pg_catalog.encode(
            sa.func.pg_catalog.sha256(sa.func.pg_catalog.convert_to(payload, 'UTF8')), 'hex',
        )
    batch_size = 512 if postgres else 250
    for start in range(0, len(records), batch_size):
        batch = set(records[start : start + batch_size])
        query = sa.select(documents.c.item, documents.c.digest, payload.label('observed')).where(
            documents.c.system == system,
            sa.tuple_(documents.c.item, documents.c.digest).in_(sorted(batch)),
        )
        if lock:
            query = query.with_for_update(read=True)
        for row in await db.execute(query):
            actual = row.observed if postgres or type(row.observed) is not str else fingerprint(row.observed)
            if actual != row.digest:
                raise SourceFailure('invalid_document')
            batch.remove((row.item, row.digest))
        if any(source is None or source.get(item) != digest for item, digest in batch):
            raise SourceFailure('missing_document')
        missing.update(batch)
    return missing


def _source_manifest(system, source):
    """Use the same immutable, complete source for sync and rollback eligibility."""
    from integrations.knowledge_catalog.source import Document, Edition

    if (
        type(source) is not Edition
        or type(source.system) is not str
        or source.system != system
        or not _valid_source_ids(source)
        or type(source.digest) is not str
    ):
        raise SourceFailure('invalid_source_version')
    if (
        type(source.documents) is not tuple
        or not 0 < len(source.documents) <= 10000
        or any(
            type(entry) is not Document
            or type(entry.key) is not str
            or type(entry.data) is not str
            or '\x00' in entry.data
            for entry in source.documents
        )
    ):
        raise SourceFailure('invalid_documents')
    manifest = {entry.key: entry.digest for entry in source.documents}
    if (
        not _valid_manifest(manifest)
        or len(manifest) != len(source.documents)
        or source.digest != edition_digest(system, source.version, source.revision, source.registry, manifest)
    ):
        raise SourceFailure('invalid_source')
    if any(fingerprint(entry.data) != entry.digest for entry in source.documents):
        raise SourceFailure('invalid_document')
    return manifest


async def _prepare(db, system, source, current, rollback, history=None):
    manifest = _source_manifest(system, source)
    recent_versions, references, total = (
        history if history is not None else await _verified_history(db, system, current.generation)
    )
    if rollback:
        if current.generation <= 1:
            raise Conflict()
        previous = recent_versions[1]
        if previous.digest == recent_versions[0].digest:
            raise SourceFailure('invalid_rollback_pair')
        if not same_release(previous, source) or not same_release(recent_versions[0], source):
            raise Conflict()
        manifest = previous.manifest
        digest = previous.digest
    else:
        digest = source.digest
    old = recent_versions[0] if recent_versions else None
    generation = current.generation + 1
    missing = await _verify_history_documents(
        db, system, references, source=None if rollback else manifest, lock=True,
    )
    if (old is None or old.digest != digest) and (
        generation > MAX_HISTORY_GENERATIONS or total + len(manifest) > MAX_HISTORY_REFERENCES
    ):
        if rollback and not current.failures and old.digest == source.digest:
            return VERIFIED_ROLLBACK_BLOCKED
        raise SourceFailure('history_limit')
    if missing:
        await db.execute(sa.insert(documents), [
            dict(system=system, item=entry.key, digest=entry.digest, payload=entry.data)
            for entry in source.documents if (entry.key, entry.digest) in missing
        ])
    if old and old.digest == digest:
        return current.generation
    before = old.manifest if old else {}
    delta = difference(before, manifest)
    await db.execute(
        sa.insert(editions).values(
            system=system,
            generation=generation,
            version=previous.version if rollback else source.version,
            revision=source.revision,
            registry=source.registry,
            digest=digest,
            manifest=manifest,
            delta=delta,
            updated_at=int(time.time()),
        )
    )
    return generation


def _check_receipt_time(receipt):
    # The offline checkpoint rejects even an unbound no-op or failure with
    # impossible timing. Never commit or acknowledge such an operation.
    if (
        type(receipt.created_at) is not int or type(receipt.updated_at) is not int
        or not 0 < receipt.created_at <= receipt.updated_at <= min(int(time.time()), 253402300799)
    ):
        raise SourceFailure('unconfirmed_operation')


async def _verify_replay(db, system, expected, prior):
    """Check a successful retry against its local result without reloading any source."""
    current = await state(db, system, lock=True)
    if expected > current.generation:
        raise SourceFailure('unconfirmed_operation')
    link = (await db.execute(
        sa.select(publications.c.system, publications.c.generation)
        .where(publications.c.operation_id == prior.id)
        .with_for_update(read=True)
    )).one_or_none()
    rollback = prior.action == 'office.catalog.rollback'
    if link is not None and (link.system != system or link.generation != expected + 1):
        raise SourceFailure('unconfirmed_operation')
    # An unchanged sync has no publication of its own. Check its base
    # and (when present) the successor that bounds its receipt.
    last = min(expected + 1, current.generation)
    if link is None:
        if rollback or not expected:
            raise SourceFailure('unconfirmed_operation')
    elif link.generation != last:
        raise SourceFailure('unconfirmed_operation')
    versions, _ = await _transitions(
        db, system, max(1, expected), last, lock=True, operation_id=prior.id if link is not None else None,
    )
    if link is None and (
        prior.updated_at < versions[expected].updated_at
        or (expected < last and prior.updated_at > versions[last].updated_at)
    ):
        raise SourceFailure('unconfirmed_operation')
    result = versions[expected if link is None else last]
    await verify_documents(db, result, lock=True)


async def _confirm(check):
    check_cancellation()
    try:
        await check()
    finally:
        check_cancellation()


async def _claim(db, condition, actor, request_id, operation, system, expected, automatic, check):
    if automatic and db.get_bind().dialect.name == 'postgresql':
        # A competing manual writer must not stall the remaining systems in this pass.
        query = sa.select(head.c.system).where(condition).with_for_update(skip_locked=True)
        locked = await db.scalar(query) is not None
    else:
        result = await db.execute(sa.update(head).where(condition).values(generation=head.c.generation))
        locked = result.rowcount == 1
    prior = (
        await db.execute(
            sa.select(ThereOperation).where(ThereOperation.user_id == actor, ThereOperation.request_id == request_id)
        )
    ).scalar_one_or_none()
    if prior:
        matches = prior.action == operation and prior.resource_id == f'{system}:{expected}'
        # Keep a failed replay validation behind the same final authority check.
        if matches and prior.state == 'succeeded':
            try:
                await _verify_replay(db, system, expected, prior)
            except SourceFailure:
                await _confirm(check)
                raise
        await _confirm(check)
        if not matches:
            raise Conflict()
        _check_receipt_time(prior)
        if prior.state == 'failed' and prior.error_code in {'source_unavailable', 'source_timeout'}:
            raise RecordedFailure('previous_failure')
        if prior.state != 'succeeded' or prior.error_code is not None:
            raise SourceFailure('unconfirmed_operation')
        return False
    if not locked:
        if automatic:
            raise NotDue()
        raise Conflict()
    return True


async def _scheduled_history(db, system, current):
    # Hold the head and verified rows until commit. Reconciliation requires the
    # owner, so skip source reloads and repeated failure receipts in this case.
    try:
        return await _verified_history(db, system, current.generation)
    except UnconfirmedPublication as exc:
        raise NotDue() from exc
    except SourceFailure:
        # Preserve the normal failure receipt for other invalid history.
        return None


async def change(db, *, system, action, expected, request_id, actor, load, check, automatic=False):
    """The head, immutable version, documents and audit share the same DB commit."""
    if action not in {'sync', 'rollback'} or (automatic and action != 'sync'):
        raise Conflict()
    # A rollback needs both the current and a previous edition, even when
    # the source is offline. A failure here would pause valid sync work and
    # leave an impossible rollback in the recovery journal.
    if action == 'rollback' and expected < 2:
        raise Conflict()
    operation = 'office.catalog.' + action
    now = int(time.time())
    condition = (head.c.system == system) & (head.c.generation == expected)
    if automatic:
        condition &= (head.c.next_check <= now) & head.c.paused.is_(False)
    try:
        check_cancellation()
        if not await _claim(db, condition, actor, request_id, operation, system, expected, automatic, check):
            return 'duplicate'
        current = await state(db, system)
        history = await _scheduled_history(db, system, current) if automatic else None
        audit = ThereOperation(
            id=str(uuid4()),
            user_id=actor,
            request_id=request_id,
            resource_id=f'{system}:{expected}',
            action=operation,
            state='pending',
            created_at=now,
            updated_at=now,
        )
        db.add(audit)
        await db.flush()
        timed_out = None
        try:
            check_cancellation()
            source = await _load_source(system, load)
            async with db.begin_nested():
                generation = await _prepare(db, system, source, current, action == 'rollback', history)
        except _ReadAborted:
            await _confirm(check)
            raise
        except (SourceFailure, OSError, ValueError) as exc:
            if isinstance(exc, _ReadTimeout):
                timed_out = exc.slot
            failures = current.failures + 1
            retry = int(time.time()) + min(3600, 30 * (2 ** min(failures - 1, 7)))
            audit.state = 'failed'
            audit.error_code = 'source_timeout' if isinstance(exc, TimeoutError) else 'source_unavailable'
            await db.execute(
                sa.update(head)
                .where(condition)
                .values(
                    failures=failures,
                    retry_at=retry,
                    next_check=retry,
                    # A forward sync is never a retry of an unsuccessful rollback.
                    paused=current.paused or action == 'rollback',
                )
            )
        else:
            if generation is VERIFIED_ROLLBACK_BLOCKED:
                # Keep the verified rows locked through the final authority
                # check. The rejected rollback wrote no documents or edition.
                audit.state = 'failed'
                audit.error_code = 'source_unavailable'
                updates = dict(paused=True)
            else:
                audit.state = 'succeeded'
                updates = dict(
                    generation=generation, failures=0, retry_at=None,
                    next_check=int(time.time()) + 300, paused=action == 'rollback',
                )
            await db.execute(
                sa.update(head).where(condition).values(**updates)
            )
        audit.updated_at = int(time.time())
        if audit.state == 'succeeded' and generation != expected:
            await _publish(db, system, generation, audit)
        await _confirm(check)
        _check_receipt_time(audit)
        failure_code = audit.error_code
        await db.commit()
        # Preserve ordinary timeout backoff only for a committed failure.
        # A completed read may already have been replaced by a new task.
        if timed_out is not None:
            timed_out.recorded_timeout = True
        if failure_code:
            raise RecordedFailure(failure_code)
        return 'applied' if generation != expected else 'unchanged'
    except IntegrityError as exc:
        await db.rollback()
        raise Conflict() from exc
    finally:
        if db.in_transaction():
            await db.rollback()
