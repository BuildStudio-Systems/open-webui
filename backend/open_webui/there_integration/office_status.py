"""Optional read-only operations metadata. No credentials or inventory in responses."""

import asyncio
import contextvars
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, suppress
from threading import BoundedSemaphore

GRANT = ('operations.status', 'read')
_ENUMS = {
    'source_status': ('recent_snapshot', 'stale', 'missing', 'unverified'),
    'local_restore': ('consistent', 'unverified'),
    'asset_binding': ('confirmed', 'unverified'),
    'independent_restore': ('confirmed', 'unverified'),
    'audit_status': ('normal', 'warning', 'full', 'unverified'),
}
_FIELDS = {*_ENUMS, 'checked_at', 'oldest_observed_at', 'expires_at'}
_CAPACITY = 2
_READERS = ThreadPoolExecutor(max_workers=_CAPACITY, thread_name_prefix='office-status')
_SLOTS = BoundedSemaphore(_CAPACITY)


@asynccontextmanager
async def maintenance(app):
    """Own only a registered, enabled status lifecycle. The catalog works without it."""
    _caller_active()
    state = app.state
    source = getattr(state, 'office_source', None)
    if source is None or getattr(source, '_status_maintained', False):
        yield
        return
    # Claim the source before the first await. A nested lifecycle must not
    # invalidate the outer registration or close its worker during start.
    source._status_maintained = True
    try:
        async with _maintain_source(state, source):
            yield
    finally:
        source._status_maintained = False


@asynccontextmanager
async def _maintain_source(state, source):
    registry = getattr(state, 'office_operations_registry', None)
    # When a managed owner was requested, a failed start or an ambiguous
    # registration must not silently select a direct request callback.
    source.status_registration = None if registry is None else False
    if registry is None or getattr(state, 'office_operations', None) is not None:
        yield
        return
    try:
        from integrations.operations.status_registry import StatusRegistry
    except ImportError:
        StatusRegistry = None
    if type(registry) is not StatusRegistry:
        yield
        return

    bound = False
    cleanup_due = True
    try:
        with suppress(Exception):
            async with asyncio.timeout(4) as timer:
                ready = await registry.start()
            # A provider can finish after the deadline before the loop runs its
            # timeout callback, or absorb cancellation during cleanup.
            _caller_active()
            if (
                ready is True
                and registry.attached() is True
                and not timer.expired()
                and asyncio.get_running_loop().time() < timer.when()
                and getattr(source, 'status_registration', None) is False
                and getattr(state, 'office_source', None) is source
                and getattr(state, 'office_operations_registry', None) is registry
                and getattr(state, 'office_operations', None) is None
            ):
                source.status_registration = registry
                state.office_operations = registry
                bound = True
        if not bound:
            with suppress(Exception):
                async with asyncio.timeout(1):
                    await registry.close()
                cleanup_due = False
        _caller_active()
        yield
    finally:
        if bound and getattr(source, 'status_registration', None) is registry:
            source.status_registration = False
        if bound and getattr(state, 'office_operations', None) is registry:
            state.office_operations = None
        if cleanup_due:
            with suppress(Exception):
                async with asyncio.timeout(1):
                    await registry.close()
            _caller_active()


async def _read(provider, subject, *, isolated=False):
    # Avoid queuing requests or exhausting the shared Web worker pool if the
    # authority stalls. Cancellation cannot stop a synchronous call in flight.
    if not _SLOTS.acquire(blocking=False):
        return None
    try:
        context = contextvars.Context() if isolated else contextvars.copy_context()
        future = _READERS.submit(context.run, provider.read, subject)
    except BaseException:
        _SLOTS.release()
        raise
    future.add_done_callback(lambda _: _SLOTS.release())
    return await asyncio.wrap_future(future)


def _timestamp(value):
    return type(value) in (int, float) and 0 < value < 253402300800


def _validate(data, now):
    if type(data) is not dict or set(data) != _FIELDS:
        return None
    value = data.copy()
    if any(type(value[k]) is not str or value[k] not in choices for k, choices in _ENUMS.items()):
        return None
    checked, oldest, end = value['checked_at'], value['oldest_observed_at'], value['expires_at']
    if not (_timestamp(checked) and _timestamp(end) and checked <= now < end <= checked + 30):
        return None
    complete = value['source_status'] in ('recent_snapshot', 'stale')
    if complete:
        if not _timestamp(oldest) or oldest > checked or value['local_restore'] != 'consistent':
            return None
    elif oldest is not None or value['local_restore'] != 'unverified':
        return None
    if not complete and 'confirmed' in (value['asset_binding'], value['independent_restore']):
        return None
    return value


def _caller_active():
    if asyncio.current_task().cancelling():
        raise asyncio.CancelledError


class _StatusLease:
    """Never extend evidence lifetime over the audit commit or final Web checks."""

    def __init__(self):
        self.loop = asyncio.get_running_loop()
        self.last = 0
        self.offset = float('inf')
        self.end = float('inf')

    def check(self, timer=None):
        _caller_active()
        tick = self.loop.time()
        now = time.time()
        if not _timestamp(now) or now < self.last:
            raise ValueError('invalid_status_clock')
        if timer is not None and (timer.expired() or tick >= timer.when()):
            raise TimeoutError
        self.last = now
        # Use the earliest conversion from wall time to loop time. A paused
        # clock cannot renew a grant. A forward step can only shorten it.
        self.offset = min(self.offset, tick - now)
        if now >= self.end or tick >= self.offset + self.end:
            raise TimeoutError
        return now

    def timeout(self):
        self.check()
        return asyncio.timeout_at(min(self.loop.time() + 1.5, self.offset + self.end))

    def accept(self, data, timer):
        values = _validate(data, self.check(timer))
        if values is None:
            raise ValueError('invalid_status_evidence')
        self.end = min(self.end, values.pop('expires_at'))
        self.check(timer)
        return values

    def remaining_ms(self):
        now = self.check()
        return int(min(self.end - now, self.offset + self.end - self.loop.time()) * 1000)


async def prepare(request, user):
    """Read a host-prepared summary only. No scans, refresh, or repair on a Web request."""
    resolver = getattr(request.app.state, 'office_operations', None)
    if not callable(resolver):
        return None
    subject = user.id
    try:
        from integrations.operations.management_status import OperationsStatus
        from integrations.operations.status_registry import StatusRegistry

        source = getattr(request.app.state, 'office_source', None)
        managed = type(resolver) is StatusRegistry
        registration = resolver if managed else None
        if managed:
            from integrations.finance.office_locator.web_binding import WebLogin

            identity, deadline = request.state.office_session
            login = WebLogin(*identity, deadline)
            if login.id != subject or login.role != 'admin' or not login.valid(time.time()):
                return None

        async def resolve():
            if managed:
                return await resolver(login)
            return await resolver(request, user)

        async def read(provider):
            if managed:
                return await _read(provider, subject, isolated=True)
            return await _read(provider, subject)

        def registered():
            return (
                resolver is getattr(request.app.state, 'office_operations', None)
                and source is getattr(request.app.state, 'office_source', None)
                and getattr(source, 'status_registration', None) is registration
                and getattr(request.app.state, 'office_operations_registry', None) is registration
                and (
                    not managed or (
                        resolver.attached()
                        and request.state.office_session == (identity, deadline)
                        and login.valid(time.time())
                    )
                )
                and user.id == subject
                and user.role == 'admin'
            )

        if not registered():
            return None

        lease = _StatusLease()
        if managed:
            lease.end = login.expires_at
        async with lease.timeout() as timer:
            provider = await resolve()
            lease.check(timer)
            if type(provider) is not OperationsStatus or not registered():
                return None
            generation = provider.generation()

            def still_current():
                return (
                    registered() and provider.generation() is generation
                    and (not managed or resolver.current(login, provider))
                )

            lease.check(timer)
            first = lease.accept(await read(provider), timer)
            if not still_current():
                return None
            lease.check(timer)
    except Exception:
        _caller_active()
        return None

    async def recheck():
        # Keep the exact registration, evidence and earliest expiry across the audit commit.
        try:
            async with lease.timeout() as timer:
                if not still_current():
                    return None
                lease.check(timer)
                selected = await resolve()
                lease.check(timer)
                if selected is not provider or not still_current():
                    return None
                lease.check(timer)
                second = lease.accept(await read(provider), timer)
                if first != second or not still_current():
                    return None
                lease.check(timer)
                return first, lease, still_current, managed
        except Exception:
            _caller_active()
            return None

    return recheck


def needs_delivery_check(rechecked):
    return rechecked is not None and rechecked[3]


def project(rechecked, *, login_left=None):
    if rechecked is None:
        return None
    values, lease, still_current, _ = rechecked
    try:
        if not still_current():
            return None
        remaining = lease.remaining_ms()
        if login_left is not None:
            remaining = min(remaining, int(login_left * 1000))
    except Exception:
        _caller_active()
        return None
    if not 0 < remaining <= 30000:
        return None
    return {**values, 'valid_for_ms': remaining}
