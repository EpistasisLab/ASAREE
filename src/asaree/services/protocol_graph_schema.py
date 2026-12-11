"""Canonical names for structural fields in persisted protocol graphs."""

from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from typing import Any

from asaree.services.dataset_row_inputs import normalize_dataset_input

_LEGACY_MODEL_NODE_TYPES = {
    "llm_anthropic": "model_anthropic",
    "llm_openai": "model_openai",
    "llm_azure_foundry": "model_azure_foundry",
    "llm_openrouter": "model_openrouter",
    "llm_local": "model_local",
}
_LEGACY_MODEL_HANDLES = frozenset({"ai", "llm"})


def _reason_act_override_config(override: Any) -> dict[str, Any] | None:
    if not isinstance(override, dict) or override.get("execution_pattern") not in (None, "reason_act"):
        return None
    params = override.get("pattern_params")
    config = params.get("reason_act") if isinstance(params, dict) else None
    return config if isinstance(config, dict) else None


def normalize_protocol_graph(graph: dict[str, Any], *, full_tool_results: bool = False) -> dict[str, Any]:
    """Return *graph* with legacy Model discriminators made canonical.

    Draft writes and new publications can also normalize Reason + Act tool
    results. Historical published graphs retain their saved observation format.
    """
    normalized = deepcopy(graph)
    nodes = normalized.get("nodes")
    if isinstance(nodes, list):
        for node in nodes:
            if not isinstance(node, dict):
                continue
            node_type = node.get("type")
            if isinstance(node_type, str) and node_type in _LEGACY_MODEL_NODE_TYPES:
                node["type"] = _LEGACY_MODEL_NODE_TYPES[node_type]
            data = node.get("data")
            if full_tool_results and isinstance(data, dict):
                config = data.get("config") if node_type == "pattern_reason_act" else (
                    _reason_act_override_config(data.get("pattern_override"))
                )
                if isinstance(config, dict) and "observation_format" in config:
                    config["observation_format"] = "raw"

    edges = normalized.get("edges")
    if isinstance(edges, list):
        for edge in edges:
            if not isinstance(edge, dict):
                continue
            for field in ("sourceHandle", "targetHandle"):
                if edge.get(field) in _LEGACY_MODEL_HANDLES:
                    edge[field] = "model"
    return normalized


def validate_full_tool_result_factors(graph: dict[str, Any], design_spec: dict[str, Any] | None) -> None:
    """Keep a new publication from varying the retired truncated-results setting."""
    pattern_factors = set()
    for node in graph.get("nodes") or []:
        data = node.get("data") if isinstance(node, dict) else None
        if not isinstance(data, dict):
            continue
        bindings = data.get("factor_bindings") or {}
        if node.get("type") == "pattern_reason_act" and "config.observation_format" in bindings:
            raise ValueError(
                f"Remove the tool result detail factor {bindings['config.observation_format']!r} before publishing."
            )
        if name := bindings.get("pattern_override"):
            pattern_factors.add(name)
    for factor in (design_spec or {}).get("factors") or []:
        name = factor.get("name")
        if name not in pattern_factors:
            continue
        for level in factor.get("levels") or []:
            config = _reason_act_override_config(level)
            if config is not None and config.get("observation_format", "raw") != "raw":
                raise ValueError(f"Resave the pattern factor {name!r} with full tool results before publishing.")


def functional_protocol_graph(graph: dict[str, Any]) -> dict[str, Any]:
    """Return the canonical execution-relevant definition of *graph*.

    Canvas layout and React Flow bookkeeping remain useful in the autosaved
    draft, but they do not change what production executes. Node ids are
    retained because prompt references and edges address them; edge ids are
    omitted because execution identifies an edge by its endpoints and handles.
    Sorting makes equivalent JSON arrays produce the same fingerprint.
    """
    normalized = normalize_protocol_graph(graph)
    nodes = normalized.get("nodes")
    edges = normalized.get("edges")

    functional_nodes = [
        {
            "id": node.get("id"),
            "type": node.get("type"),
            "data": deepcopy(node.get("data")),
        }
        for node in nodes or []
        if isinstance(node, dict)
    ]
    functional_edges = []
    for edge in edges or []:
        if not isinstance(edge, dict):
            continue
        functional_edge = {
            "source": edge.get("source"),
            "target": edge.get("target"),
            "sourceHandle": edge.get("sourceHandle"),
            "targetHandle": edge.get("targetHandle"),
        }
        data = edge.get("data")
        if isinstance(data, dict) and "dataset_input" in data:
            try:
                configured = normalize_dataset_input(data["dataset_input"])
            except ValueError:
                configured = None
            if configured is not None and configured.get("mode") != "whole_dataset":
                functional_edge["data"] = {"dataset_input": configured}
        functional_edges.append(functional_edge)

    def canonical_json(value: dict[str, Any]) -> str:
        return json.dumps(value, sort_keys=True, separators=(",", ":"))

    functional_nodes.sort(key=canonical_json)
    functional_edges.sort(key=canonical_json)
    return {"nodes": functional_nodes, "edges": functional_edges}


def functional_protocol_graph_hash(graph: dict[str, Any]) -> str:
    """Return a stable SHA-256 fingerprint of the functional canvas."""
    encoded = json.dumps(
        functional_protocol_graph(graph),
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(encoded).hexdigest()


__all__ = ["functional_protocol_graph", "functional_protocol_graph_hash", "normalize_protocol_graph"]
