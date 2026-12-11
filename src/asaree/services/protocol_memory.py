"""Working memory shared by the Agents wired to a Memory node in one Attempt.

All reads and writes use the ProtocolRun ID and Memory node ID together.
Each replicate, row execution, retry, and preview has its own ProtocolRun,
even when it reuses the same published graph and durable Agent identities.
"""

from __future__ import annotations

import uuid
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict, cast

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from asaree.models.database import get_session
from asaree.models.protocol_run import ProtocolRunMemory

MemoryPreset = Literal["short_summary", "summary"]
MEMORY_PRESETS: frozenset[MemoryPreset] = frozenset(("short_summary", "summary"))
MEMORY_BEHAVIOR_PATH = "config.behavior"
MEMORY_BEHAVIORS = frozenset(("scratchpad_only", "rolling_summary", "rolling_summary_and_sharing"))


class ContributionMetadata(TypedDict):
    output_tokens: int | None
    finish_reason: str | None


class SavedContribution(TypedDict):
    agent_run_id: str
    agent_label: str
    text: str
    metadata: NotRequired[ContributionMetadata]


class Contribution(SavedContribution):
    agent_node_id: str


class SavedMemory(TypedDict):
    node_id: str
    node_label: str
    connected_agent_labels: list[str]
    contributions: list[SavedContribution]


async def list_saved_memory(
    db: AsyncSession, attempt_id: uuid.UUID, node_labels: dict[str, str], *, graph: dict[str, Any],
) -> list[SavedMemory]:
    """Project saved contributions and connections for a verified Attempt."""
    rows = await db.scalars(
        select(ProtocolRunMemory)
        .where(ProtocolRunMemory.protocol_run_id == attempt_id)
        .order_by(ProtocolRunMemory.memory_node_id)
    )
    agent_ids = {
        node["id"] for node in graph.get("nodes") or []
        if isinstance(node, dict) and node.get("type") in ("agent", "sub_agent") and isinstance(node.get("id"), str)
    }
    connected: dict[str, dict[str, str]] = defaultdict(dict)
    for edge in graph.get("edges") or []:
        if not isinstance(edge, dict) or edge.get("targetHandle") != "memory":
            continue
        source, target = edge.get("source"), edge.get("target")
        if isinstance(source, str) and isinstance(target, str) and target in agent_ids:
            label = node_labels.get(target)
            connected[source][target] = label if label and label != target else "Agent"
    memories: list[SavedMemory] = []
    for row in rows:
        node_label = node_labels.get(row.memory_node_id)
        contributions: list[SavedContribution] = []
        for entry in cast("list[Contribution]", row.contributions):
            agent_node_id = entry["agent_node_id"]
            agent_label = node_labels.get(agent_node_id) or entry["agent_label"].strip()
            contribution: SavedContribution = {
                "agent_run_id": entry["agent_run_id"],
                "agent_label": agent_label if agent_label and agent_label != agent_node_id else "Agent",
                "text": entry["text"],
            }
            if "metadata" in entry:
                contribution["metadata"] = entry["metadata"]
            contributions.append(contribution)
        memories.append({
            "node_id": row.memory_node_id,
            "node_label": node_label if node_label and node_label != row.memory_node_id else "Memory",
            "connected_agent_labels": list(connected[row.memory_node_id].values()),
            "contributions": contributions,
        })
    return sorted(memories, key=lambda memory: memory["node_label"].casefold())


@dataclass(frozen=True)
class MemoryConnection:
    node_id: str
    preset: MemoryPreset
    share_contributions: bool = True


def resolve_memory(graph: dict[str, Any], agent_node_id: str) -> MemoryConnection | None:
    sources = {
        edge.get("source")
        for edge in graph.get("edges", [])
        if edge.get("target") == agent_node_id and edge.get("targetHandle") == "memory"
    }
    for node in graph.get("nodes", []):
        if node.get("id") not in sources or node.get("type") != "memory":
            continue
        data = node.get("data") or {}
        config = data.get("config") or {}
        preset = config.get("preset")
        if not isinstance(preset, str) or preset not in MEMORY_PRESETS:
            continue
        if MEMORY_BEHAVIOR_PATH in (data.get("factor_bindings") or {}):
            behavior = config.get("behavior")
            if not isinstance(behavior, str) or behavior not in MEMORY_BEHAVIORS:
                raise ValueError("Invalid Memory behavior level.")
            if behavior == "scratchpad_only":
                return None
            return MemoryConnection(node["id"], cast("MemoryPreset", preset), behavior == "rolling_summary_and_sharing")
        if config.get("enabled", True) is not False:
            return MemoryConnection(node["id"], cast("MemoryPreset", preset))
    return None


def memory_preview_factor_values(
    graph: dict[str, Any], selections: dict[str, bool | str] | None,
) -> dict[str, bool | str]:
    """Accept preview overrides only for Memory bindings on the selected publication."""
    if not selections:
        return {}
    connected = {edge["source"] for edge in graph.get("edges", []) if edge.get("targetHandle") == "memory"}
    allowed: dict[str, frozenset[bool | str]] = {}
    for node in graph.get("nodes", []):
        data = node.get("data") or {}
        if node["id"] not in connected or node.get("type") != "memory":
            continue
        if (data.get("config") or {}).get("preset") not in ("short_summary", "summary"):
            continue
        bindings = data.get("factor_bindings") or {}
        for path, values in (
            ("config.enabled", frozenset((False, True))),
            ("config.preset", MEMORY_PRESETS),
            (MEMORY_BEHAVIOR_PATH, MEMORY_BEHAVIORS),
        ):
            if name := bindings.get(path):
                allowed[name] = values
    for name, selection in selections.items():
        if selection not in allowed.get(name, frozenset()):
            raise ValueError(f"Invalid preview level for Memory factor {name!r}.")
    return selections


_staged: ContextVar[tuple[uuid.UUID, list[tuple[str, Contribution]]] | None] = ContextVar(
    "protocol_memory_staged", default=None,
)


@contextmanager
def stage_worker_memory(attempt_id: uuid.UUID) -> Iterator[list[tuple[str, Contribution]]]:
    """A parallel worker sees its nested peer's writes while siblings remain isolated."""
    contributions: list[tuple[str, Contribution]] = []
    token = _staged.set((attempt_id, contributions))
    try:
        yield contributions
    finally:
        _staged.reset(token)


async def initialize_memory(attempt_id: uuid.UUID, memory: MemoryConnection) -> None:
    async with get_session() as db:
        await db.execute(
            insert(ProtocolRunMemory).values(
                protocol_run_id=attempt_id, memory_node_id=memory.node_id, preset=memory.preset, contributions=[],
            ).on_conflict_do_nothing(index_elements=["protocol_run_id", "memory_node_id"]),
        )


def render_memory(contributions: list[Contribution]) -> str | None:
    """Render every visible contribution in publication order."""
    return "\n\n".join(
        f"- {entry['agent_label']}: {entry['text']}" for entry in contributions
    ) or None


async def read_memory(attempt_id: uuid.UUID, memory: MemoryConnection) -> str | None:
    async with get_session() as db:
        row = await db.get(ProtocolRunMemory, (attempt_id, memory.node_id))
        entries = cast("list[Contribution]", list(row.contributions)) if row else []
    staged = _staged.get()
    if staged is not None and staged[0] == attempt_id:
        entries.extend(entry for node_id, entry in staged[1] if node_id == memory.node_id)
    return render_memory(entries)


async def publish_memory(attempt_id: uuid.UUID, memory_node_id: str, contribution: Contribution) -> None:
    staged = _staged.get()
    if staged is not None and staged[0] == attempt_id:
        staged[1].append((memory_node_id, contribution))
    else:
        await commit_memory(attempt_id, [(memory_node_id, contribution)])


async def commit_memory(attempt_id: uuid.UUID, contributions: list[tuple[str, Contribution]]) -> None:
    if not contributions:
        return
    by_node = defaultdict(list)
    for node_id, contribution in contributions:
        by_node[node_id].append(contribution)
    async with get_session() as db:
        for node_id, entries in sorted(by_node.items()):
            row = (await db.execute(select(ProtocolRunMemory).where(
                ProtocolRunMemory.protocol_run_id == attempt_id, ProtocolRunMemory.memory_node_id == node_id,
            ).with_for_update())).scalar_one()
            existing = {entry["agent_run_id"]: entry for entry in row.contributions}
            for entry in entries:
                existing.setdefault(entry["agent_run_id"], dict(entry))
            row.contributions = list(existing.values())
