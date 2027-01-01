"""Owner-only catalog reopening. No transport, credential or online registration here."""

from dataclasses import dataclass
from secrets import token_hex

from open_webui.there_integration import office_recovery as recovery


@dataclass(frozen=True, slots=True, repr=False)
class Registration:
    """Pinned by the recovery owner, independently of both the dump and the custodian."""

    window: recovery.RecoveryWindow
    expected_sha256: str
    owner_domain: str
    verifier_domain: str
    custody_domain: str
    lease_id: str
    revision: int


@dataclass(frozen=True, slots=True, repr=False)
class Probe:
    """Opaque lookup and freshness challenge. Never send the expected decision to the reader."""

    run_id: str
    nonce: str
    stage: str


@dataclass(frozen=True, slots=True, repr=False)
class Confirmation:
    """Returned by the independently authenticated isolation authority, never the copy."""

    probe: Probe
    registration: Registration
    isolated: bool
    approved: bool


_STAGES = ("before_snapshot", "after_snapshot", "after_recheck")


def _valid(registration):
    if type(registration) is not Registration:
        return False
    domains = (registration.owner_domain, registration.verifier_domain, registration.custody_domain)
    return (
        all(recovery._hex(value, 32) for value in domains)
        and len(set(domains)) == 3
        and recovery._hex(registration.lease_id, 32)
        and recovery._hex(registration.expected_sha256)
        and type(registration.revision) is int
        and 0 < registration.revision <= 2**63 - 1
        and type(registration.window) is recovery.RecoveryWindow
        and recovery._hex(registration.window.run_id, 32)
        and registration.window.run_id != registration.lease_id
    )


def _matches(reply, challenge, registration):
    if (
        type(reply) is not Confirmation or reply.isolated is not True or reply.approved is not True
        or type(reply.probe) is not Probe
        or any(type(v) is not str for v in (reply.probe.run_id, reply.probe.nonce, reply.probe.stage))
        or reply.probe != challenge or not _valid(reply.registration)
    ):
        return False
    # Strictly validate numbers, bytes, clock and scope before comparing dataclasses.
    # Python equality alone accepts e.g. a floating point expiration or True as 1.
    recovery._authorize(reply.registration.window)
    return reply.registration == registration


async def verify_registered_copy(db, payload, signature, *, registration, read_current):
    """Read the same live lease three times. A pass is not a grant or a persisted receipt.

    The trusted host supplies an async reader for the registered independent authority.
    It must look up a current, non-reusable lease using only the run ID, bind each
    answer to the challenge and guarantee isolation for the entire verification.
    Each reopening has fresh probes, even for concurrent checks of the same copy.
    """
    if not _valid(registration) or not callable(read_current):
        raise recovery.index.SourceFailure("invalid_recovery_registration")
    stage = 0
    nonces = set()

    async def confirm(window, digest):
        nonlocal stage
        if window is not registration.window or digest != registration.expected_sha256 or stage >= len(_STAGES):
            return False
        nonce = token_hex(16)
        if not recovery._hex(nonce, 32) or nonce in nonces:
            return False
        nonces.add(nonce)
        probe = Probe(window.run_id, nonce, _STAGES[stage])
        reply = await read_current(probe)
        if not _matches(reply, probe, registration):
            return False
        stage += 1
        return True

    verified = await recovery.verify_copy(
        db, payload, signature, window=registration.window,
        expected_sha256=registration.expected_sha256, confirm_custody=confirm,
    )
    if verified is not True or stage != len(_STAGES):
        raise recovery.index.SourceFailure("unconfirmed_recovery_custody")
    return True
