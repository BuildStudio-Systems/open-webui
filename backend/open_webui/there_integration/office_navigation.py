"""Short-lived Finance lookup bound to the active THERE index and request."""

import asyncio
import hashlib
import json
import time
from uuid import uuid4

import sqlalchemy as sa

from open_webui.there_integration import office_index as index

audit = sa.table(
    'there_office_audit',
    sa.column('id'),
    sa.column('generation'),
    sa.column('event_sha256'),
    sa.column('event', sa.JSON),
    sa.column('stored_at'),
)


async def active(db, edition, *, lock=False, keys=()):
    head = await index.state(db, 'finance', lock=lock)
    snapshot = await index.snapshot(db, 'finance', head.generation, lock=lock)
    if not snapshot or head.failures or snapshot.digest != edition.digest:
        raise index.SourceFailure('unconfirmed_index')
    if keys:
        await index.verify_documents(db, snapshot, keys=keys, lock=lock)
    return head.generation


class DatabaseAudit:
    """Run only from a worker thread. Hand out receipts after the main DB commits."""

    def __init__(self, connect, generation):
        self.connect = connect
        self.generation = generation
        self.loop = asyncio.get_running_loop()

    async def persist(self, event, digest, reference, generation):
        async with self.connect() as db:
            now = time.time()
            await db.execute(
                sa.insert(audit).values(
                    id=reference,
                    generation=generation,
                    event_sha256=digest,
                    event=event,
                    stored_at=now,
                )
            )
            await db.commit()
            return now

    def record(self, event):
        payload = json.dumps(event, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode()
        digest = hashlib.sha256(payload).hexdigest()
        reference = 'audit-' + uuid4().hex
        task = asyncio.run_coroutine_threadsafe(self.persist(event, digest, reference, self.generation), self.loop)
        try:
            stored = task.result(timeout=1.5)
        except TimeoutError:
            task.cancel()
            raise
        return {'audit_ref': reference, 'event_sha256': digest, 'stored_at': stored, 'durable': True}


async def locate(source, native, query, connect, check, finalize):
    """A request reference is resolved by the trusted host, never by model arguments."""
    edition = await asyncio.to_thread(source.load)
    initial_deadline = await asyncio.to_thread(source.deployment_deadline, edition)
    async with connect() as db:
        generation = await active(db, edition)
    recorder = DatabaseAudit(connect, generation)
    locator = source.locator(edition, recorder)
    expires = 0
    recheck = None

    def confirm(session, keys):
        nonlocal expires, recheck
        expires = min(
            session.expires, session.received_at + 30, session.catalog_verified_at + 300,
            session.catalog_received_at + 300,
        )
        recheck = native.prepare_release(session, keys)
        return callable(recheck)

    result = await asyncio.to_thread(
        locator.locate,
        {'query': query},
        native.request,
        confirm_release=confirm,
    )
    async with connect() as db:
        keys = tuple(hit['id'] for hit in result['hits'])
        if generation != await active(db, edition, lock=True, keys=keys):
            raise index.SourceFailure('index_changed')
        await check(db)
        if keys:
            # Changes in Finance can race the final Web access check. Never release
            # twice. Verify the existing receipt while the selected rows are locked.
            try:
                verified = callable(recheck) and await asyncio.to_thread(recheck) is True
            except Exception:
                verified = False
            if not verified:
                return {'status': 'denied', 'hits': []}
        # The deployment can change while the owner rechecks the session and receipt.
        final_deadline = await asyncio.to_thread(source.deployment_deadline, edition)
        web_deadline = await finalize()
    if result['hits']:
        if not native.valid():
            return {'status': 'denied', 'hits': []}
        deadline = min(expires, initial_deadline, final_deadline, native.deadline, web_deadline)
        remaining = int((deadline - time.time()) * 1000)
        if remaining < 1:
            raise index.SourceFailure('expired_session')
        result['valid_for_ms'] = min(remaining, 30000)
    return result
