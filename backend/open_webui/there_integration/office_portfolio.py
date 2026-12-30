"""Historical software metadata, never an employee or a production data source."""

import asyncio

from open_webui.there_integration import office_index as index

SYSTEMS = ('order', 'share', 'slot', 'web')
INVENTORY = ('portfolio.inventory', 'read')
RESOURCES = tuple(f'portfolio.{name}.{action}' for name in SYSTEMS for action in ('sync', 'rollback'))


def right(system, action):
    return (f'portfolio.{system}.{action}', 'write')


def load(system, rows=None):
    from integrations.knowledge_catalog.portfolio import history_edition

    if system not in SYSTEMS:
        raise index.SourceFailure('unreviewed_system')
    return history_edition(system, rows=rows)


def _verified_sources(source):
    from integrations.knowledge_catalog.portfolio import checked_summaries

    rows = checked_summaries(source.reviewed_systems())
    verified = {}
    for system in SYSTEMS:
        try:
            verified[system] = load(system, rows)
        except (ValueError, OSError, index.SourceFailure):
            continue
    # No row obtained from an unverified summary may reach the projection.
    return [row for row in rows if row['system'] in verified], verified


async def prepare(db, source):
    """Read each historical head in a fixed order before locking any grant."""
    try:
        rows, sources = await asyncio.to_thread(_verified_sources, source)
    except (ValueError, OSError, TypeError, RecursionError):
        return []
    observations = {}
    for system in sources:
        try:
            rollback, details = await index.describe(db, sources[system])
            observations[system] = (rollback, details)
        except index.SourceFailure:
            # Invalid history does not prevent other systems from being reviewed.
            continue
    return [(row, observations.get(row['system'])) for row in rows]


def project(reviewed, rights, automatic, now):
    result = []
    for summary, observation in reviewed:
        row = summary.copy()
        result.append(row)
        if observation is not None:
            system = row['system']
            rollback, details = observation
            index.schedule(details, right(system, 'sync') in automatic, now)
            row['index'] = details
            row['permissions'] = {
                'sync': right(system, 'sync') in rights,
                'rollback': rollback and details['status'] != 'damaged' and right(system, 'rollback') in rights,
            }
    return result
