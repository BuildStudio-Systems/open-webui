"""THERE catalog administration. Employee navigation requires separate Finance authority."""

import asyncio
import hashlib
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import AsyncExitStack, asynccontextmanager
from contextvars import Context
from threading import BoundedSemaphore
from time import monotonic
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from open_webui import studio_identity as studio
from open_webui.internal.db import get_async_db
from open_webui.models.access_grants import AccessGrant
from open_webui.models.there import ThereOperation
from open_webui.there_integration import office_index as index
from open_webui.there_integration import office_navigation, office_portfolio, office_status
from open_webui.utils.auth import get_verified_user, get_verified_user_by_token
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

log = logging.getLogger(__name__)
SYSTEM = 'finance'
AUTOMATIC = 'service:there-office-sync'
PROOF_READ_SECONDS = 1.5
EMPLOYEE_READ_SECONDS = 8
_PROOF_READERS = ThreadPoolExecutor(max_workers=2, thread_name_prefix='office-release')
_PROOF_SLOTS = BoundedSemaphore(2)


class ChangeForm(BaseModel):
    model_config = ConfigDict(extra='forbid')
    expected_generation: int = Field(strict=True, ge=0, le=9_007_199_254_740_991)


class LocateForm(BaseModel):
    model_config = ConfigDict(extra='forbid')
    query: str = Field(strict=True, min_length=1, max_length=256)


def reject(status):
    raise HTTPException(status, 'Catalog unavailable', headers={'Cache-Control': 'no-store'})


async def private(response: Response):
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Vary'] = 'Authorization, Cookie'


class OfficeRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handle(request):
            try:
                return await original(request)
            except RequestValidationError:
                # FastAPI otherwise includes raw input in its validation response.
                reject(422)

        return handle


router = APIRouter(prefix='/office', dependencies=[Depends(private)], route_class=OfficeRoute)


async def grants(db, subject, *, lock=False):
    from integrations.knowledge_catalog.finance_guides import RIGHTS

    query = select(AccessGrant.resource_id, AccessGrant.permission).where(
        AccessGrant.resource_type == 'there_office',
        AccessGrant.principal_type == 'user',
        AccessGrant.principal_id == subject,
        AccessGrant.resource_id.in_([
            'finance.inventory', 'finance.sync', 'finance.rollback', 'portfolio.inventory', 'finance.locate',
            office_status.GRANT[0], *office_portfolio.RESOURCES, *RIGHTS,
        ]),
    )
    if lock:
        # A grant under review defers only its own scheduled update. Human
        # requests retain the blocking check. A skipped row grants nothing.
        query = query.with_for_update(read=True, skip_locked=subject == AUTOMATIC)
    return set((await db.execute(query)).tuples())


def login_reference(provider, proof):
    # The private directory can match the authenticated login without receiving
    # the bearer, raw JTI, cookies or the original request. Never accept this as auth.
    return hashlib.sha256(('there.office.login.v1\0' + provider + '\0' + proof).encode()).hexdigest()


def session_time(request):
    # Never let an intermediate clock regression extend this request's lease.
    # Wall-clock readings are local to this request, not shared across users.
    now = time.time()
    previous = getattr(request.state, 'office_checked_at', now)
    if type(now) not in (int, float) or not 0 < previous <= now < 2**53:
        reject(403)
    tick = monotonic()
    last, effective = getattr(request.state, 'office_clock', (tick, now))
    if not last <= tick:
        reject(403)
    effective = max(now, effective + (tick - last))
    request.state.office_checked_at = now
    request.state.office_clock = (tick, effective)
    session = getattr(request.state, 'office_session', None)
    if session is not None and effective >= session[1]:
        reject(403)
    return now


def remember_session(request, identity, deadline):
    # Short-lived request state only. Never persist the token or identity in the response.
    if type(deadline) is not int or not session_time(request) < deadline < 2**53:
        reject(403)
    if request.state.office_clock[1] >= deadline:
        reject(403)
    current = (identity, deadline)
    if getattr(request.state, 'office_session', current) != current:
        reject(403)
    request.state.office_session = current
    return deadline


def check_deadline(request):
    now = session_time(request)
    # Return only the remaining display interval in wall-clock coordinates.
    # The exact owner deadline stays unchanged for identity comparisons.
    return now + (request.state.office_session[1] - request.state.office_clock[1])


async def systems_session(request, user, token):
    if studio.APP != 'there':
        reject(503)
    try:
        identity = await studio.check(token, fresh=True)
    except HTTPException as exc:
        reject(exc.status_code if exc.status_code in (401, 403) else 503)
    if (
        studio.APP != 'there' or not studio.ENABLED or type(identity) is not dict
        or identity.get('external_id') != user.id or identity.get('role') != user.role
        or type(identity.get('id')) is not str or not 0 < len(identity['id'].strip()) <= 256
    ):
        reject(403)
    identity_key = ('systems', identity['id'], user.id, user.role, login_reference('systems', token))
    return remember_session(request, identity_key, identity.get('expires_at'))


async def current_user(request, user):
    session_time(request)
    if not getattr(request.app.state, 'office_source', None):
        reject(404)
    bearer = request.headers.get('authorization', '')
    token = bearer[7:] if bearer.lower().startswith('bearer ') else ''
    if (
        user.role not in ('admin', 'user')
        or len(request.headers.getlist('authorization')) != 1
        or not token
        or token.startswith('sk-')
        or 'x-api-key' in request.headers
        or user.id in ('*', AUTOMATIC)
    ):
        reject(403)
    if studio.ENABLED:
        return await systems_session(request, user, token)
    else:
        from open_webui.utils.auth import decode_token

        # Native Web logout writes an expiring JTI to Redis. Without that
        # store a valid signature alone cannot establish current authority.
        redis = getattr(request.app.state, 'redis', None)
        if not redis:
            reject(503)
        claims = decode_token(token)
        if (
            type(claims) is not dict or type(claims.get('jti')) is not str or not claims['jti']
            or type(claims.get('iat')) is not int or type(claims.get('exp')) is not int
            or not claims['iat'] <= session_time(request) < claims['exp']
        ):
            reject(403)
        live = await get_verified_user_by_token(token, redis)
        if live is None or live.id != user.id or live.role != user.role:
            reject(403)
        identity_key = ('native', user.id, user.id, user.role, login_reference('native', claims['jti']))
        return remember_session(request, identity_key, claims['exp'])


async def authorized(request, user, db, action=None, *, lock=False, system=SYSTEM):
    if user.role != 'admin':
        reject(403)
    await current_user(request, user)
    rights = await grants(db, user.id, lock=lock)
    check_deadline(request)
    if ('finance.inventory', 'read') not in rights:
        reject(403)
    if system != SYSTEM and (system not in office_portfolio.SYSTEMS or office_portfolio.INVENTORY not in rights):
        reject(403)
    if action and update_right(system, action) not in rights:
        reject(403)
    return rights


async def employee_access(request, user, db, *, lock=False):
    await current_user(request, user)
    rights = await grants(db, user.id, lock=lock)
    if ('finance.locate', 'read') not in rights:
        reject(403)
    check_deadline(request)
    return frozenset(rights)


async def read_binding(binding, request, user, *, previous=None):
    from integrations.finance.office_locator.web_binding import WebLogin

    identity, deadline = request.state.office_session
    login = WebLogin(*identity, deadline)
    if (login.id, login.role) != (user.id, user.role):
        reject(403)
    try:
        return await binding(login, previous=previous)
    except HTTPException as error:
        reject(403 if error.status_code in (401, 403, 404) else 503)
    except Exception:
        # Never expose private binding diagnostics, even when the owner is unavailable.
        reject(503)


def employee_providers(request):
    binding = getattr(request.app.state, 'office_binding', None)
    source = getattr(request.app.state, 'office_source', None)
    release_owner = getattr(request.app.state, 'office_attest', None)
    attestation = getattr(source, 'attest', None)
    if not callable(binding):
        reject(404)
    # A direct adapter may lack these fields. Removing a field from a
    # registered adapter must never turn it into an implicit direct one.
    absent = object()
    linked = getattr(source, 'linked_provider', absent)
    owner = getattr(source, 'release_owner', absent)
    directory = getattr(request.app.state, 'office_directory', absent)
    registration = getattr(request.app.state, 'office_registration', absent)
    if linked is not absent and linked is not binding:
        reject(403)
    if owner is not absent and owner is not release_owner:
        reject(403)

    def require_providers():
        if (
            source is None or source is not getattr(request.app.state, 'office_source', None)
            or binding is not getattr(request.app.state, 'office_binding', None)
            or getattr(source, 'linked_provider', absent) is not linked
            or getattr(source, 'release_owner', absent) is not owner
            or getattr(request.app.state, 'office_directory', absent) is not directory
            or getattr(request.app.state, 'office_registration', absent) is not registration
        ):
            reject(403)
        if (
            getattr(request.app.state, 'office_attest', None) is not release_owner
            or getattr(source, 'attest', None) is not attestation
        ):
            reject(503)

    return binding, require_providers


def require_timely_read(wait):
    # A reader may catch cancellation or finish before the timer callback
    # gets a chance to run. Neither case makes a late identity current.
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError
    if wait.expired() or asyncio.get_running_loop().time() >= wait.when():
        reject(503)


async def session_after_proof(request, user):
    # Release attestation can block independently of Web logout or role changes.
    # Recheck the same login under the existing delivery deadline and locks.
    try:
        async with asyncio.timeout(PROOF_READ_SECONDS) as wait:
            await current_user(request, user)
        require_timely_read(wait)
    except TimeoutError:
        reject(503)


async def employee_context(request, user):
    binding, require_providers = employee_providers(request)
    async with get_async_db() as db:
        initial = await employee_access(request, user, db)
    from integrations.finance.office_locator.web_binding import BoundNavigation, FinanceBindingProvider

    if type(binding) is not FinanceBindingProvider:
        reject(403)
    require_providers()
    try:
        native = BoundNavigation(await read_binding(binding, request, user), user.id, user.role)
    except ValueError:
        reject(403)
    require_providers()

    async def revalidate(db, edition, deployment, *, expected=None, keys=()):
        # Keep the writer's head-before-grant lock order. An invalid head
        # must not reveal index state to a newly revoked login.
        try:
            snapshot, selected = await office_navigation.publication_snapshot(db, edition, lock=True)
        except index.SourceFailure:
            await employee_access(request, user, db, lock=True)
            raise
        deployment.remaining()
        rights = await employee_access(request, user, db, lock=True)
        require_providers()
        if not native.valid():
            reject(403)
        if expected is not None and expected != selected:
            raise index.SourceFailure('index_changed')
        deployment.remaining()
        try:
            async with asyncio.timeout(native.remaining()) as wait:
                candidate = await read_binding(binding, request, user, previous=native)
        except TimeoutError:
            reject(403)
        if wait.expired() or not native.refresh(candidate):
            reject(403)
        require_providers()
        if keys:
            deployment.remaining()
            await index.verify_documents(db, snapshot, keys=keys, lock=True)
            require_providers()
        deployment.remaining()
        return initial & rights, selected

    async def finalize(deployment, receipt=None, *, db, edition, selected, keys=()):
        # Reconfirm Finance after slow Web and directory checks, then refuse
        # any Web logout or provider replacement during the Finance wait.
        await current_user(request, user)
        require_providers()
        deployment.remaining()
        if not await native.confirm_assignment(receipt):
            reject(403)
        await current_user(request, user)
        require_providers()
        # The release owner may withdraw the version during either identity
        # wait. Keep this lookup inside the selected generation and grant locks.
        deadline = await confirm_deployment(deployment)
        require_providers()
        await session_after_proof(request, user)
        require_providers()
        deployment.remaining()
        check_deadline(request)
        if not await native.finish():
            reject(403)
        require_providers()
        # Finance may have blocked on receipt confirmation or withdrawal
        # delivery. Check the exact Web login again, without issuing a new decision.
        deployment.remaining()
        check_deadline(request)
        await session_after_proof(request, user)
        require_providers()
        deployment.remaining()
        check_deadline(request)
        if not await native.after_login():
            reject(403)
        require_providers()
        rights = initial
        if db.get_bind().dialect.name == 'sqlite':
            # Authorize first, then verify only the previously released hits
            # in the same fresh snapshot. No owner waits inside this read.
            async with sqlite_delivery_snapshot() as latest:
                rights = initial & await grants(latest, user.id)
                if ('finance.locate', 'read') not in rights:
                    reject(403)
                if selected != await office_navigation.publication(latest, edition, keys=keys):
                    reject(503)
            require_providers()
        return min(deadline, check_deadline(request)), rights

    return native, revalidate, finalize, initial, require_providers


@router.get('/navigation')
async def navigation(request: Request, user=Depends(get_verified_user)):
    """Availability only. No Finance route, lease or identity is returned here."""
    try:
        async with asyncio.timeout(EMPLOYEE_READ_SECONDS) as wait:
            native, revalidate, finalize, _, require_providers = await employee_context(request, user)
            source = request.app.state.office_source
            edition = await index.metadata(source)
            deployment = source.deployment_check(edition)
            await confirm_deployment(deployment)
            async with get_async_db() as db:
                _, selected = await revalidate(db, edition, deployment)
                await confirm_deployment(deployment)
                final, _ = await finalize(deployment, db=db, edition=edition, selected=selected)
            check_deadline(request)
            if session_time(request) >= min(final, native.deadline):
                reject(503)
            if not native.valid():
                reject(403)
            deployment.remaining()
        require_timely_read(wait)
        require_providers()
        return {'available': True}
    except (OSError, ValueError, SQLAlchemyError, index.SourceFailure):
        reject(503)


@router.post('/locate')
async def locate(request: Request, form: LocateForm, user=Depends(get_verified_user)):
    try:
        async with asyncio.timeout(EMPLOYEE_READ_SECONDS) as wait:
            # The trusted middleware maps this request to its native Finance session.
            native, revalidate, finalize, initial, require_providers = await employee_context(request, user)
            result = await office_navigation.locate(
                request.app.state.office_source,
                native,
                form.query,
                get_async_db,
                revalidate,
                finalize,
                read_proof=confirm_deployment, initial_rights=initial,
            )
        require_timely_read(wait)
        require_providers()
    except (OSError, ValueError, SQLAlchemyError, index.SourceFailure):
        reject(503)
    if result['status'] == 'denied':
        reject(403)
    check_deadline(request)
    if result['hits']:
        left = int((request.state.office_session[1] - request.state.office_clock[1]) * 1000)
        if left < 1:
            reject(403)
        result['valid_for_ms'] = min(left, result['valid_for_ms'])
    return result


def record_read(db, subject, resource, action, now):
    db.add(
        ThereOperation(
            id=str(uuid4()),
            user_id=subject,
            request_id=str(uuid4()),
            resource_id=resource,
            action=action,
            state='prepared',
            created_at=now,
            updated_at=now,
        )
    )


def update_right(system, action):
    if system == SYSTEM:
        return ('finance.' + action, 'write')
    return office_portfolio.right(system, action)


async def load_edition(source, system):
    if system == SYSTEM:
        return await asyncio.to_thread(source.load)
    return await asyncio.to_thread(office_portfolio.load, system)


def project_optional(projection, rights, reviewed, rechecked, automatic, now, login_left):
    # A cached inventory must never provide either optional projection.
    projection.pop('reviewed_systems', None)
    projection.pop('operations', None)
    # Keep each nine-field score compatible with a previously loaded client.
    projection.pop('search_languages', None)
    breakdown = {}
    for name in ('validation', 'role_validation', 'workflow_validation', 'holdout_validation'):
        metric = projection.get(name)
        if metric and 'languages' in metric:
            breakdown[name] = metric.pop('languages')
    if breakdown:
        projection['search_languages'] = breakdown
    if office_portfolio.INVENTORY in rights and reviewed:
        projection['reviewed_systems'] = office_portfolio.project(reviewed, rights, automatic, now)
    if office_status.GRANT in rights and rechecked:
        summary = office_status.project(rechecked, login_left=login_left)
        if summary:
            projection['operations'] = summary


async def automation_grants(request, db):
    if getattr(request.app.state, 'office_automatic', False) is True:
        return await grants(db, AUTOMATIC, lock=True)
    return set()


async def confirm_deployment(recheck):
    # Isolate all synchronous release reads, including the first one. Some
    # hold delivery locks. Never queue behind a stall or reuse a late result.
    if not _PROOF_SLOTS.acquire(blocking=False):
        reject(503)
    try:
        future = _PROOF_READERS.submit(Context().run, recheck)
    except BaseException:
        _PROOF_SLOTS.release()
        raise
    future.add_done_callback(lambda _: _PROOF_SLOTS.release())
    try:
        async with asyncio.timeout(PROOF_READ_SECONDS) as wait:
            result = await asyncio.wrap_future(future)
        require_timely_read(wait)
        return result
    except TimeoutError:
        reject(503)


@asynccontextmanager
async def sqlite_delivery_snapshot():
    # SQLite ignores FOR SHARE. Use one new read snapshot after all remote
    # waits. Keep it only for local reads, with no external calls or writes.
    async with get_async_db() as latest:
        connection = await latest.connection()
        if not await connection.run_sync(lambda c: c.connection.driver_connection.in_transaction):
            await connection.exec_driver_sql('BEGIN')
        yield latest


async def sqlite_delivery(user, rights, automatic, details, reviewed):
    async with sqlite_delivery_snapshot() as latest:
        rights &= await grants(latest, user.id)
        if ('finance.inventory', 'read') not in rights:
            reject(403)
        if automatic:
            automatic &= await grants(latest, AUTOMATIC)
        if not index.matches_head(await index.state(latest, SYSTEM), details):
            reject(503)
        visible = []
        if office_portfolio.INVENTORY in rights:
            for row, observation in reviewed:
                if observation is not None:
                    try:
                        head = await index.state(latest, row['system'])
                        same = index.matches_head(head, observation[1])
                    except index.SourceFailure:
                        same = False
                    if not same:
                        row = {k: v for k, v in row.items() if k != 'historical_links'}
                        observation = None
                visible.append((row, observation))
        return rights, automatic, visible


@router.get('/catalog')
async def catalog(request: Request, user=Depends(get_verified_user)):
    try:
        async with get_async_db() as db:
            initial = await authorized(request, user, db)
            source = request.app.state.office_source
            owner = getattr(request.app.state, 'office_attest', None)
            offline = False
            recheck_deployment = finalize = None
            try:
                edition = await index.metadata(source)
                projection, recheck_deployment, finalize = await confirm_deployment(
                    lambda: source.prepare_inventory(edition)
                )
            except (OSError, ValueError):
                edition, projection = source.last_inventory()
                offline = True
            extra = office_portfolio.INVENTORY
            check_ops = None
            if office_status.GRANT in initial:
                check_ops = await office_status.prepare(request, user)
            rights = initial & await authorized(request, user, db, lock=True)
            now = int(session_time(request))
            automatic = await automation_grants(request, db)
            audit_ops = check_ops and office_status.GRANT in rights
            if audit_ops:
                record_read(db, user.id, office_status.GRANT[0], 'office.operations.status.read', now)
            record_read(db, user.id, SYSTEM, 'office.catalog.read', now)
            await db.commit()
            rechecked = await check_ops() if audit_ops else None
            # The audit commit releases every row lock. Only observe index
            # generations in the delivery transaction (heads before grants).
            # A concurrent restore may have removed links or paused a worker.
            if source is not getattr(request.app.state, 'office_source', None):
                reject(403)
            rollback_eligible, details = await index.describe(db, edition, offline=offline)
            reviewed = await office_portfolio.prepare(db, source) if extra in rights else []
            rights &= await authorized(request, user, db, lock=True)
            automatic &= await automation_grants(request, db)
            # The last proof follows the index and login waits. When an owner
            # could have been called, also fence logout during that proof.
            if recheck_deployment and projection.get('source_deployment_status') == 'source_version_confirmed':
                await confirm_deployment(recheck_deployment)
                await session_after_proof(request, user)
            # A managed asset or recovery owner can withdraw independently
            # while the index, Web grants and deployment proof are checked.
            # Keep the same audited sample and reject changes in either direction.
            if office_status.GRANT in rights and office_status.needs_delivery_check(rechecked):
                check_deadline(request)
                rechecked = await check_ops()
                await session_after_proof(request, user)
            if db.get_bind().dialect.name == 'sqlite':
                rights, automatic, reviewed = await sqlite_delivery(user, rights, automatic, details, reviewed)
        # Closing the outer session can wait for a rollback or the connection
        # pool. Project the audited read snapshot only after that last await.
        # Do not renew evidence, query the database or call a provider here.
        if getattr(request.app.state, 'office_automatic', False) is not True:
            automatic = set()
        now = int(session_time(request))
        if source is not getattr(request.app.state, 'office_source', None):
            reject(403)
        index.schedule(details, ('finance.sync', 'write') in automatic, now)
        if finalize:
            finalize()
        if (
            projection.get('source_deployment_status') == 'source_version_confirmed'
            and (
                getattr(request.app.state, 'office_attest', None) is not owner
                or getattr(source, 'release_owner', None) is not owner
            )
        ):
            projection.update(source_deployment_status='unavailable', source_verified_at=None)
            projection.pop('source_valid_for_ms', None)
        check_deadline(request)
        login_left = request.state.office_session[1] - request.state.office_clock[1]
        project_optional(projection, rights, reviewed, rechecked, automatic, now, login_left)
        # Bound the entire display, even when the optional status and
        # release proof are absent. Never return a session identifier.
        session_time(request)
        display_ms = min(180_000, int(
            (request.state.office_session[1] - request.state.office_clock[1]) * 1000
        ))
        if display_ms < 1:
            reject(403)
        if 'source_valid_for_ms' in projection:
            projection['source_valid_for_ms'] = min(display_ms, projection['source_valid_for_ms'])
        if 'operations' in projection:
            summary = projection['operations']
            summary['valid_for_ms'] = min(display_ms, summary['valid_for_ms'])
        permissions = {
            'sync': not details.get('publication_unverified') and ('finance.sync', 'write') in rights,
            'rollback': rollback_eligible and ('finance.rollback', 'write') in rights,
        }
        return {
            **projection,
            'session_valid_for_ms': display_ms,
            'index': details,
            'permissions': permissions,
            'access': {
                'inventory': True,
                'portfolio': extra in rights,
                **permissions,
                'business_data': False,
                'execute': False,
            },
        }
    except (OSError, ValueError, SQLAlchemyError, index.SourceFailure):
        reject(503)


async def change(request, user, form, request_id, action, system=SYSTEM):
    try:
        async with get_async_db() as db:
            try:
                await authorized(request, user, db, action, system=system)
            finally:
                index.check_cancellation()
            source = request.app.state.office_source

            async def check():
                await authorized(request, user, db, action, lock=True, system=system)
                if source is not getattr(request.app.state, 'office_source', None):
                    reject(403)

            result = await index.change(
                db,
                system=system,
                action=action,
                expected=form.expected_generation,
                request_id=str(request_id),
                actor=user.id,
                check=check,
                load=lambda: load_edition(source, system),
            )
            return {'status': result}
    except index.Conflict:
        reject(409)
    except index.RecordedFailure:
        raise HTTPException(422, 'catalog_update_failed', headers={'Cache-Control': 'no-store'}) from None
    except (SQLAlchemyError, index.SourceFailure):
        reject(503)


@router.post('/catalog/sync')
async def sync(request: Request, form: ChangeForm, idempotency_key: UUID = Header(), user=Depends(get_verified_user)):
    return await change(request, user, form, idempotency_key, 'sync')


@router.post('/catalog/rollback')
async def rollback(
    request: Request, form: ChangeForm, idempotency_key: UUID = Header(), user=Depends(get_verified_user)
):
    return await change(request, user, form, idempotency_key, 'rollback')


@router.post('/catalog/{system}/{action}')
async def historical_change(
    request: Request, system: str, action: str, form: ChangeForm,
    idempotency_key: UUID = Header(), user=Depends(get_verified_user),
):
    if system not in office_portfolio.SYSTEMS or action not in ('sync', 'rollback'):
        reject(404)
    return await change(request, user, form, idempotency_key, action, system)


def worker_current(app, source):
    return (
        app is None or (
            getattr(app.state, 'office_automatic', False) is True
            and source is not None and getattr(app.state, 'office_source', None) is source
        )
    )


async def tick(source, system=SYSTEM, *, app=None):
    if not worker_current(app, source):
        raise index.NotDue()
    if system != SYSTEM and system not in office_portfolio.SYSTEMS:
        raise index.NotDue()
    async with get_async_db() as db:

        async def check():
            if update_right(system, 'sync') not in await grants(db, AUTOMATIC, lock=True):
                raise index.NotDue()
            if not worker_current(app, source):
                raise index.NotDue()

        current = await index.state(db, system)
        if current.paused or current.next_check > time.time():
            return
        # Lock the head before any grant during the transaction. The first
        # permission check is optimistic and must be repeated before commit.
        if update_right(system, 'sync') not in await grants(db, AUTOMATIC):
            raise index.NotDue()
        return await index.change(
            db,
            system=system,
            action='sync',
            expected=current.generation,
            automatic=True,
            request_id=str(uuid4()),
            actor=AUTOMATIC,
            check=check,
            load=lambda: load_edition(source, system),
        )


async def check_due(source, *, app=None):
    for system in (SYSTEM, *office_portfolio.SYSTEMS):
        if not worker_current(app, source):
            break
        try:
            await tick(source, system, app=app)
        except index.NotDue:
            pass
        except Exception:
            log.warning('Office catalog sync deferred')
        # Even if a grant callback consumed cancellation and denied the
        # request, do not start another system or enter the sleep loop.
        index.check_cancellation()


async def synchronize(app, source):
    while worker_current(app, source):
        await check_due(source, app=app)
        if worker_current(app, source):
            await asyncio.sleep(30)


async def register_catalog(app, root, stack):
    from integrations.finance.office_locator.linked_session import LinkedSessions
    from integrations.knowledge_catalog.source import FinanceSource

    owner = getattr(app.state, 'office_attest', None)
    retired = False

    def release_current():
        if (
            retired or source is not getattr(app.state, 'office_source', None)
            or getattr(source, 'release_owner', None) is not owner
        ):
            raise ValueError('detached release reader')
        return owner is getattr(app.state, 'office_attest', None)

    def attest():
        if not release_current():
            return None
        evidence = owner()
        return evidence if release_current() else None

    source = FinanceSource(root, attest=attest if callable(owner) else None)
    source.release_owner = owner
    # Block late direct adapters while awaiting the withdrawal listener.
    source.linked_provider = None
    app.state.office_source = source
    directory = getattr(app.state, 'office_directory', None)
    managed = None

    def detach():
        nonlocal retired
        if retired:
            return
        retired = True
        if managed is not None and getattr(app.state, 'office_binding', None) is managed:
            app.state.office_binding = None
        if getattr(app.state, 'office_source', None) is source:
            app.state.office_source = None
            app.state.office_automatic = False

    stack.callback(detach)

    registration = getattr(app.state, 'office_registration', None)
    external = directory
    if registration is not None:
        from integrations.finance.office_locator.withdrawals import managed_directory

        directory = await stack.enter_async_context(managed_directory(app.state, registration, owner))
        # The first callback covers a failed listener entry. This one runs
        # before listener shutdown if a later startup step raises or is cancelled.
        stack.callback(detach)
        if asyncio.current_task().cancelling():
            raise asyncio.CancelledError
        if getattr(app.state, 'office_source', None) is not source:
            return source, detach
        if directory is None:
            log.warning('Office locator disabled because withdrawal feed was not established')

    def registered():
        return (
            not retired
            and getattr(app.state, 'office_directory', None) is external
            and getattr(app.state, 'office_registration', None) is registration
            and getattr(app.state, 'office_binding', None) is managed
            and getattr(app.state, 'office_source', None) is source
            and getattr(app.state, 'office_attest', None) is owner
            # LinkedSessions calls this before reading the directory and
            # after each native wait, including its final withdrawal drain.
            # A source can be detached without replacing app.state itself.
            and getattr(source, 'linked_provider', None) is managed
            and getattr(source, 'release_owner', None) is owner
            and getattr(source, 'attest', None) is attest
        )

    if directory is not None:
        if type(directory) is not LinkedSessions or getattr(app.state, 'office_binding', None) is not None:
            # An ambiguous employee locator must not disable the rest of Web.
            log.warning('Office locator disabled due to conflicting directory registration')
        elif callable(owner):
            managed = directory.provider(registered)
            app.state.office_binding = managed
    # Freeze the absence of a directory too. Late registration cannot
    # substitute a request-only resolver for the two owner checks.
    source.linked_provider = managed
    return source, detach


@asynccontextmanager
async def catalog_lifespan(app):
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError
    state = app.state
    if getattr(state, '_office_lifespan', False):
        raise RuntimeError('Office catalog already has an owner')
    async with AsyncExitStack() as stack:
        state._office_lifespan = True
        stack.callback(setattr, state, '_office_lifespan', False)
        state.office_source = None
        state.office_automatic = False
        root = os.environ.get('THERE_OFFICE_CATALOG_ROOT')
        if not root:
            yield
            return

        source, detach = await register_catalog(app, root, stack)
        if getattr(state, 'office_source', None) is not source:
            yield
            return
        async with office_status.maintenance(app):
            if asyncio.current_task().cancelling():
                raise asyncio.CancelledError
            task = None
            if (
                getattr(state, 'office_source', None) is source
                and os.environ.get('THERE_OFFICE_AUTO_SYNC') == '1'
            ):
                state.office_automatic = True
                task = asyncio.create_task(synchronize(app, source))

                def stopped(_task):
                    if getattr(state, 'office_source', None) is source:
                        state.office_automatic = False

                task.add_done_callback(stopped)
            try:
                yield
            finally:
                # Retire before awaiting worker or listener shutdown.
                detach()
                if task:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
