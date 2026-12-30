"""Transactional released-source catalog. It confers no employee access."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import time
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from open_webui.models.there import ThereOperation


class Conflict(Exception):
    pass


class SourceFailure(Exception):
    pass


class RecordedFailure(SourceFailure):
    pass


class NotDue(Exception):
    pass


def table(name, *columns):
    return sa.table(
        'there_office_' + name,
        *(sa.column(column, sa.JSON) if column in {'manifest', 'delta'} else sa.column(column) for column in columns),
    )


head = table('head', 'system', 'generation', 'failures', 'retry_at', 'next_check', 'paused')
editions = table(
    'edition', 'system', 'generation', 'version', 'revision', 'registry', 'digest', 'manifest', 'delta', 'updated_at'
)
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
    return {
        'added': len(after.keys() - before.keys()),
        'removed': len(before.keys() - after.keys()),
        'changed': sum(after[key] != before[key] for key in before.keys() & after.keys()),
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


async def snapshot(db, system, generation, *, lock=False):
    if not generation:
        return None
    query = sa.select(editions).where(editions.c.system == system, editions.c.generation == generation)
    if lock:
        query = query.with_for_update(read=True)
    row = (await db.execute(query)).one_or_none()
    if row is None:
        raise SourceFailure('missing_snapshot')
    validate(row)
    return row


async def state(db, system, *, lock=False):
    query = sa.select(head).where(head.c.system == system)
    if lock:
        query = query.with_for_update(read=True)
    value = (await db.execute(query)).one_or_none()
    if value is None:
        raise SourceFailure('missing_head')
    # A rollback always appends a generation. A head behind the journal is
    # inconsistent even if it points to a valid, once-authorized edition.
    latest = await db.scalar(
        sa.select(sa.func.max(editions.c.generation)).where(editions.c.system == system)
    )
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


def same_release(row, source):
    return (
        (row.system, row.revision, row.registry) == (source.system, source.revision, source.registry)
        and (source.system != 'finance' or row.version == source.version)
    )


async def describe(db, source, *, offline=False):
    current = await state(db, source.system, lock=True)
    versions = await recent(db, source.system, current.generation)
    version = versions[0] if versions else None
    status = 'empty'
    if current.failures:
        status = 'failed'
    elif version:
        status = 'ready' if version.digest == source.digest else 'stale'
    if version:
        try:
            await verify_documents(db, version)
        except SourceFailure:
            status = 'damaged'
    rollback_eligible = (
        not offline and len(versions) > 1 and same_release(versions[1], source)
        and (source.system == 'finance' or same_release(versions[0], source))
    )
    if rollback_eligible:
        try:
            await verify_documents(db, versions[1])
        except SourceFailure:
            # Reject a damaged target before offering it. The write path still
            # verifies the entire previous manifest under locks at commit time.
            rollback_eligible = False
    return rollback_eligible, {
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
                'matches_source': not offline and row.digest == source.digest,
                **row.delta,
            }
            for row in versions
        ],
        **(version.delta if version else {'added': 0, 'changed': 0, 'removed': 0}),
    }


def schedule(details, enabled, now):
    """Project due times, never promise that a worker completed the check."""
    if details['paused'] or not enabled:
        details['automation'] = 'paused' if details['paused'] else 'off'
        details['next_check'] = details['retry_at'] = None
    elif details['retry_at'] is not None:
        details['automation'] = 'retry'
        details['next_check'] = details['retry_at']
    else:
        details['automation'] = 'scheduled'
        details['next_check'] = details['next_check'] or now


async def _existing(db, system, manifest, *, lock=False):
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
        result = await db.execute(query)
        for record in result:
            if type(record.payload) is not str or fingerprint(record.payload) != record.digest:
                raise SourceFailure('invalid_document')
            found[record.item] = record.digest
    return found


async def verify_documents(db, version, *, keys=None, lock=False):
    """Check the inventory on admin reads, and only authorized hits on employee reads."""
    manifest = version.manifest
    if keys is not None:
        if any(key not in manifest for key in keys):
            raise SourceFailure('unregistered_document')
        manifest = {key: manifest[key] for key in keys}
    if await _existing(db, version.system, manifest, lock=lock) != manifest:
        raise SourceFailure('missing_document')


async def _ingest(db, system, source):
    if not 0 < len(source.documents) <= 10000 or any(
        type(entry.key) is not str or type(entry.data) is not str for entry in source.documents
    ):
        raise SourceFailure('invalid_documents')
    manifest = {entry.key: entry.digest for entry in source.documents}
    if (
        not _valid_manifest(manifest)
        or len(manifest) != len(source.documents)
        or source.system != system
        or source.digest != edition_digest(system, source.version, source.revision, source.registry, manifest)
    ):
        raise SourceFailure('invalid_source')
    found = await _existing(db, system, manifest, lock=True)
    missing = []
    for entry in source.documents:
        if fingerprint(entry.data) != entry.digest:
            raise SourceFailure('invalid_document')
        if entry.key not in found:
            missing.append(dict(system=system, item=entry.key, digest=entry.digest, payload=entry.data))
    if missing:
        await db.execute(sa.insert(documents), missing)
    return manifest


async def _prepare(db, system, source, current, rollback):
    if not _valid_source_ids(source):
        raise SourceFailure('invalid_source_version')
    recent_versions = await recent(db, system, current.generation)
    if rollback:
        if current.generation <= 1:
            raise Conflict()
        previous = recent_versions[1]
        if not same_release(previous, source):
            raise Conflict()
        manifest = previous.manifest
        digest = previous.digest
        if system != 'finance':
            if not same_release(recent_versions[0], source):
                raise Conflict()
            await verify_documents(db, recent_versions[0], lock=True)
        await verify_documents(db, previous, lock=True)
    else:
        manifest = await _ingest(db, system, source)
        digest = source.digest
    old = recent_versions[0] if recent_versions else None
    if old and old.digest == digest:
        return current.generation
    before = old.manifest if old else {}
    delta = difference(before, manifest)
    generation = current.generation + 1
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


async def _claim(db, condition, actor, request_id, operation, scope, automatic):
    locked = await db.execute(sa.update(head).where(condition).values(generation=head.c.generation))
    prior = (
        await db.execute(
            sa.select(ThereOperation).where(ThereOperation.user_id == actor, ThereOperation.request_id == request_id)
        )
    ).scalar_one_or_none()
    if prior:
        if prior.action != operation or prior.resource_id != scope:
            raise Conflict()
        if prior.state != 'succeeded':
            raise RecordedFailure('previous_failure')
        return False
    if locked.rowcount != 1:
        if automatic:
            raise NotDue()
        raise Conflict()
    return True


async def change(db, *, system, action, expected, request_id, actor, load, check, automatic=False):
    """The head, immutable version, documents and audit share the same DB commit."""
    if action not in {'sync', 'rollback'} or (automatic and action != 'sync'):
        raise Conflict()
    operation = 'office.catalog.' + action
    scope = f'{system}:{expected}'
    now = int(time.time())
    condition = (head.c.system == system) & (head.c.generation == expected)
    if automatic:
        condition &= (head.c.next_check <= now) & head.c.paused.is_(False)
    try:
        if not await _claim(db, condition, actor, request_id, operation, scope, automatic):
            await check()
            return 'duplicate'
        current = await state(db, system)
        audit = ThereOperation(
            id=str(uuid4()),
            user_id=actor,
            request_id=request_id,
            resource_id=scope,
            action=operation,
            state='pending',
            created_at=now,
            updated_at=now,
        )
        db.add(audit)
        await db.flush()
        try:
            source = await load()
            if source.system != system:
                raise SourceFailure('wrong_system')
            async with db.begin_nested():
                generation = await _prepare(db, system, source, current, action == 'rollback')
        except (SourceFailure, OSError, ValueError):
            failures = current.failures + 1
            retry = int(time.time()) + min(3600, 30 * (2 ** min(failures - 1, 7)))
            audit.state, audit.error_code = 'failed', 'source_unavailable'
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
            audit.state = 'succeeded'
            await db.execute(
                sa.update(head)
                .where(condition)
                .values(
                    generation=generation,
                    failures=0,
                    retry_at=None,
                    next_check=int(time.time()) + 300,
                    paused=action == 'rollback',
                )
            )
        audit.updated_at = int(time.time())
        await check()
        failed = audit.state == 'failed'
        await db.commit()
        if failed:
            raise RecordedFailure('source_unavailable')
        return 'applied' if generation != expected else 'unchanged'
    except IntegrityError as exc:
        await db.rollback()
        raise Conflict() from exc
    finally:
        if db.in_transaction():
            await db.rollback()
