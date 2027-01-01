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


async def publication_snapshot(db, edition, *, lock=False):
    """Keep the receipt internal. Generation and content alone cannot identify a restored publication."""
    head = await index.state(db, 'finance', lock=lock)
    snapshot, proof = await index.published_snapshot(db, 'finance', head.generation, lock=lock)
    if not snapshot or head.failures or snapshot.digest != edition.digest:
        raise index.SourceFailure('unconfirmed_index')
    return snapshot, (head.generation, proof)


async def publication(db, edition, *, lock=False, keys=()):
    snapshot, selected = await publication_snapshot(db, edition, lock=lock)
    if keys:
        await index.verify_documents(db, snapshot, keys=keys, lock=lock)
    return selected


async def active(db, edition, *, lock=False, keys=()):
    generation, _ = await publication(db, edition, lock=lock, keys=keys)
    return generation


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


async def locate(source, native, query, connect, check, finalize, *, read_proof, initial_rights):
    """A request reference is resolved by the trusted host, never by model arguments."""
    from integrations.finance.office_locator.authority import AuthorityRejected, record_local_audit
    from integrations.knowledge_catalog.finance_guides import prepare

    edition = await index.metadata(source)
    deployment = source.deployment_check(edition)
    await read_proof(deployment)
    async with connect() as db:
        selected = await publication(db, edition)
    recorder = DatabaseAudit(connect, selected[0])
    locator = source.locator(edition, recorder)
    expires = 0
    recheck = decision_hash = None

    def confirm(session, keys):
        nonlocal expires, recheck, decision_hash
        decision_hash = hashlib.sha256(session.decision_ref.encode()).hexdigest()
        expires = min(
            session.expires, session.received_at + 30, session.catalog_verified_at + 300,
            session.catalog_received_at + 300,
        )
        deployment.remaining()
        recheck = native.prepare_release(session, keys)
        return callable(recheck)

    def resolve():
        deployment.remaining()
        return native.request()

    result = await asyncio.to_thread(
        locator.locate,
        {'query': query},
        resolve,
        confirm_release=confirm,
    )
    # Commit an intent receipt before taking delivery locks. The guide
    # covers only the already released Finance pages. It never authorizes
    # a second lookup, a new grant, or a traversal of the API graph.
    pending = prepare(edition, result['hits'], initial_rights)
    if pending:
        now = time.time()
        event = {
            'schema_version': 1, 'event': 'finance_guide_prepared', 'status': 'prepared',
            'at': now, 'version': edition.version, 'catalog_digest': edition.registry,
            'decision_ref_sha256': decision_hash, 'hits': list(pending),
        }
        try:
            await asyncio.to_thread(record_local_audit, recorder, event, now)
        except AuthorityRejected:
            raise index.SourceFailure('guide_audit_unavailable') from None
    async with connect() as db:
        keys = tuple(hit['id'] for hit in result['hits'])
        if keys and not callable(recheck):
            return {'status': 'denied', 'hits': []}
        rights, _ = await check(db, edition, deployment, expected=selected, keys=keys)
        # Recheck the one existing receipt after the deployment and identity
        # waits, while the exact grant, edition and selected rows remain locked.
        await read_proof(deployment)
        web_deadline, final_rights = await finalize(
            deployment, recheck if keys else None,
            db=db, edition=edition, selected=selected, keys=keys,
        )
        rights &= final_rights
    if not native.valid():
        return {'status': 'denied', 'hits': []}
    deadline = min(native.deadline, web_deadline)
    if time.time() >= deadline:
        raise index.SourceFailure('expired_session')
    proof_left = deployment.remaining()
    if result['hits']:
        deadline = min(expires, deadline)
        remaining = int(min(deadline - time.time(), native.remaining(), proof_left) * 1000)
        if remaining < 1:
            raise index.SourceFailure('expired_session')
        if pending:
            for hit in result['hits']:
                key = hit['id']
                if key in pending and ('finance.guide.' + hit['entry'][2:], 'read') in rights:
                    hit['guide'] = pending[key]
        result['valid_for_ms'] = min(remaining, 30000)
    return result
