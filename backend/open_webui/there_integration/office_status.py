"""Optional read-only operations metadata. No credentials or inventory in responses."""

import asyncio
import contextvars
import time
from concurrent.futures import ThreadPoolExecutor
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


async def _read(provider, subject):
    # Avoid queuing requests or exhausting the shared Web worker pool if the
    # authority stalls. Cancellation cannot stop a synchronous call in flight.
    if not _SLOTS.acquire(blocking=False):
        return None
    try:
        future = _READERS.submit(contextvars.copy_context().run, provider.read, subject)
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


async def prepare(request, user):
    """Read a host-prepared summary only. No scans, refresh, or repair on a Web request."""
    resolver = getattr(request.app.state, 'office_operations', None)
    if not callable(resolver):
        return None
    subject = user.id
    try:
        from integrations.operations.management_status import OperationsStatus

        async with asyncio.timeout(1.5):
            provider = await resolver(request, user)
            if type(provider) is not OperationsStatus:
                return None
            generation = provider.generation()
            data = await _read(provider, subject)
            if provider.generation() is not generation:
                return None
        started = time.time()
        first = _validate(data, started)
        if first is None:
            return None
        initial_end = first.pop('expires_at')
    except Exception:
        return None

    return _confirmation(request, user, subject, resolver, provider, generation, first, initial_end, started)


def _confirmation(request, user, subject, resolver, provider, generation, first, initial_end, started):
    def still_current():
        return (
            resolver is getattr(request.app.state, 'office_operations', None)
            and user.id == subject
            and user.role == 'admin'
            and provider.generation() is generation
        )

    async def recheck():
        # Keep the exact registration, evidence and earliest expiry across the audit commit.
        try:
            async with asyncio.timeout(1.5):
                if not still_current() or await resolver(request, user) is not provider:
                    return None
                current = await _read(provider, subject)
            finished = time.time()
            second = _validate(current, finished)
            if second is None or finished < started or not still_current():
                return None
            deadline = min(initial_end, second.pop('expires_at'))
            if first != second:
                return None
            return first, finished, deadline, still_current
        except Exception:
            return None

    return recheck


def project(rechecked):
    if rechecked is None:
        return None
    values, finished, deadline, still_current = rechecked
    if not still_current():
        return None
    now = time.time()
    remaining = int((deadline - now) * 1000)
    if not finished <= now or not 0 < remaining <= 30000:
        return None
    return {**values, 'valid_for_ms': remaining}
