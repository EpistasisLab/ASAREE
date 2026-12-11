"""Validation of the bridge between declared factors and a protocol graph."""

from __future__ import annotations

from typing import Any

from asaree.services.dataset_factors import validate_dataset_factor_structure
from asaree.services.knowledge_factors import validate_knowledge_factor_structure
from asaree.services.persona_factors import validate_persona_factor_structure
from asaree.services.protocol_memory import MEMORY_BEHAVIOR_PATH, MEMORY_BEHAVIORS, MEMORY_PRESETS
from asaree.services.script_factors import validate_script_factor_structure, validate_tool_step_script_factors
from asaree.services.shared_factors import validate_shared_factor_groups
from asaree.services.skill_factors import validate_skill_factor_structure
from asaree.services.sub_agent_factors import validate_sub_agent_factor_structure
from asaree.services.tool_factors import validate_tool_factor_structure

_MISSING = object()


def _path_value(root: dict[str, Any], dotted_path: str) -> Any:
    value: Any = root
    for part in dotted_path.split("."):
        if not isinstance(value, dict) or part not in value:
            return _MISSING
        value = value[part]
    return value


def unbound_factor_names(design_spec: dict[str, Any] | None, graph: dict[str, Any]) -> list[str]:
    declared = [str(f.get("name") or "").strip() for f in (design_spec or {}).get("factors") or []]
    bound = {
        str(name)
        for node in graph.get("nodes") or []
        for name in ((node.get("data") or {}).get("factor_bindings") or {}).values()
    }
    return [name for name in declared if name and name not in bound]


def validate_factor_bindings(
    design_spec: dict[str, Any] | None, graph: dict[str, Any], *, complete_skills: bool = True
) -> None:
    validate_shared_factor_groups(graph, 'pattern')
    validate_sub_agent_factor_structure(design_spec, graph, complete=complete_skills)
    validate_script_factor_structure(design_spec, graph, complete=complete_skills)
    validate_tool_step_script_factors(design_spec, graph)
    validate_tool_factor_structure(design_spec, graph, complete=complete_skills)
    validate_skill_factor_structure(design_spec, graph, complete=complete_skills)
    validate_persona_factor_structure(design_spec, graph, complete=complete_skills)
    validate_knowledge_factor_structure(design_spec, graph, complete=complete_skills)
    validate_dataset_factor_structure(design_spec, graph, complete=complete_skills)
    missing = unbound_factor_names(design_spec, graph)
    if missing:
        labels = ", ".join(repr(name) for name in missing)
        raise ValueError(f"Rebind or remove unbound experimental factor(s): {labels}.")

    factors = {
        str(factor.get("name") or "").strip(): factor
        for factor in (design_spec or {}).get("factors") or []
        if str(factor.get("name") or "").strip()
    }
    for node in graph.get("nodes") or []:
        data = node.get("data") or {}
        label = str(data.get("label") or node.get("type") or node.get("id") or "node")
        bindings = data.get("factor_bindings") or {}
        if node.get("type") == "memory" and MEMORY_BEHAVIOR_PATH in bindings:
            if "config.enabled" in bindings or "config.preset" in bindings:
                raise ValueError(f"{label!r} must use Memory behavior as its only Memory factor.")
            if (data.get("config") or {}).get("preset") not in ("short_summary", "summary"):
                raise ValueError(f"{label!r} needs a fixed summary preset for its Memory behavior factor.")
        if (
            node.get("type") == "memory" and "config.preset" in bindings
            and ("config.enabled" in bindings or (data.get("config") or {}).get("enabled") is False)
        ):
            raise ValueError(f"{label!r} must be enabled in every cell when using a Memory levels factor.")
        for field_path, raw_factor_name in bindings.items():
            factor_name = str(raw_factor_name).strip()
            factor = factors.get(factor_name)
            if factor is None:
                raise ValueError(
                    f"{label!r} field {field_path!r} is bound to undeclared factor {factor_name!r}. "
                    "Remove the stale binding or restore the factor."
                )
            published_value = _path_value(data, str(field_path))
            if published_value is _MISSING:
                raise ValueError(
                    f"{label!r} field {field_path!r}, bound to factor {factor_name!r}, no longer exists on the "
                    "published canvas. Remove the stale binding or restore the field."
                )
            levels = factor.get("levels") or []
            level_type = factor.get("level_type") or "string"
            if node.get("type") == "memory" and field_path == MEMORY_BEHAVIOR_PATH and (
                level_type != "string" or len(levels) != 3 or not all(isinstance(level, str) for level in levels)
                or set(levels) != MEMORY_BEHAVIORS
            ):
                raise ValueError(f"{label!r} must use all three Memory behavior levels exactly once.")
            if node.get("type") == "memory" and field_path == "config.preset":
                if level_type != "string" or len(levels) != 2 or not all(isinstance(level, str) for level in levels):
                    raise ValueError(f"{label!r} must use Short summary and Summary as its Memory levels.")
                if set(levels) != MEMORY_PRESETS:
                    raise ValueError(f"{label!r} must use Short summary and Summary as its Memory levels.")
            # Mirrors the frontend's isBooleanFactor: legacy factors predate
            # level_type, and either ordering of the two booleans is boolean.
            legacy_boolean = (
                "level_type" not in factor and len(levels) == 2 and all(isinstance(level, bool) for level in levels)
            )
            if (
                level_type not in {
                    "boolean", "sub_agent_selection", "sub_agent_toggle",
                    "script_selection", "script_toggle", "tool_selection", "tool_toggle",
                    "skill_selection", "skill_toggle", "persona_selection", "persona_toggle",
                    "dataset_selection", "dataset_toggle",
                    "knowledge_selection", "knowledge_toggle",
                }
                and not legacy_boolean
                and (not levels or published_value != levels[0])
            ):
                raise ValueError(
                    f"{label!r} field {field_path!r} is bound to factor {factor_name!r}, but its published value "
                    "does not match the first (canvas baseline) level. Update the factor levels and regenerate "
                    "the design, or "
                    "remove the binding before publishing or running."
                )


__all__ = ["unbound_factor_names", "validate_factor_bindings"]
