import { sharedFactorGroup, factorScopeLabel, type SharedFactorKind } from '@/lib/sharedFactors'
import { memoryBehaviorFactorPath, memoryFactorFields, memoryFactorPaths, type MemoryFactorPath } from '@/lib/memoryFactors'
import type { ProtocolGraph } from '@/types/protocols'
import type { Edge, Node } from '@xyflow/react'
import { levelTypeOf, type LevelType } from './factorLevels'
import type { DesignFactor } from '@/types/experiments'
import type { McpServer } from '@/types/mcpServers'
import { isPatternNode, patternFactorFields, PATTERN_FACTOR_PATH, patternFactorConflict } from './patternFactors'

export interface BindableFieldSpec {
  fieldPath: string
  label: string
  levelType: LevelType
}

export const agentFactorFields: BindableFieldSpec[] = [
  { fieldPath: 'active', label: 'This agent on/off', levelType: 'boolean' },
  { fieldPath: 'config.prompt', label: 'Prompt levels', levelType: 'text' },
  { fieldPath: 'config.system_prompt', label: 'System prompt levels', levelType: 'text' },
]

// The bundled system servers (see the backend's
// services/system_mcp_servers.py) that are hidden from every MCP Tool server
// picker -- they're still registered, still connected, and still usable by
// anything that already references them; they're just not offered as a fresh
// pick in the canvas.
//
// Two different reasons, same treatment. The six asaree-sklearn-* servers are
// the myocardial pipeline's stages -- deployment plumbing, not something to
// browse. `asaree-workspace` and `asaree-script` are hidden because adding
// either by hand is REDUNDANT: every agent with a Dataset connector wired
// already gets the workspace tools implicitly, and every agent with a Script
// node wired gets run_wired_script (the backend's WORKSPACE_AGENT_TOOLS /
// SCRIPT_AGENT_TOOLS and _resolve_dataset_tool_config /
// _resolve_script_tool_config), so a node for either is at best a no-op and at
// worst a second, divergent allow-list over the same tools.
const HIDDEN_SERVER_NAME_PREFIXES = ['asaree-sklearn-', 'asaree-workspace', 'asaree-script']

function isHiddenServerName(name: string): boolean {
  return HIDDEN_SERVER_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
}

// ...unless THIS canvas is already one of the pipelines built on them (the
// imported use cases with model factors), in which case hiding
// them stops being tidiness and becomes a trap: delete one of the six sklearn
// Tool nodes and there'd be no way to add it back.
//
// Derived from the graph rather than stored as a flag on the protocol, so
// there's nothing to set, migrate, or leave stale -- a canvas that wires one
// of these servers reveals them; a canvas that doesn't, doesn't.
//
// Matched on `server_name`, not `server_id`: the name is what an exported
// protocol JSON carries and what import_use_case.py's own `_localize` matches
// on, so this is already true of an imported graph before its ids have been
// rewritten to this deployment's.
//
// Revealing ALL of them (not just the ones this graph happens to reference) is
// deliberate: these servers are the stages of one pipeline, and a canvas
// holding the DC stage is exactly the canvas that might want to add the FS one.
// The same goes for the pre-modernization use-case graphs, which still wire
// asaree-workspace explicitly.
export function revealsHiddenMcpServers(nodes: Node[]): boolean {
  return nodes.some((n) => {
    const name = (n.data as { config?: { server_name?: string | null } })?.config?.server_name
    return typeof name === 'string' && isHiddenServerName(name)
  })
}

// The servers an MCP Tool node's Server select should offer -- shared by
// McpToolNodeInspector and FactorEditorDialog's tool_config level rows so
// both hide the same set. A currently-selected server is always kept, even
// if hidden: dropping it would render the picker blank and silently make an
// existing node's config uneditable.
//
// `revealHidden` is the caller's answer to revealsHiddenMcpServers for the
// canvas it's showing -- passed in rather than computed here because the two
// callers reach the nodes differently (the canvas has them in hand; DesignTab
// is a sibling of the ReactFlowProvider and reads them off the shared graph
// query).
export function selectableMcpServers(
  servers: McpServer[],
  currentServerId?: string | null,
  revealHidden = false,
): McpServer[] {
  if (revealHidden) return servers
  return servers.filter((s) => !isHiddenServerName(s.name) || s.id === currentServerId)
}

// Picking a server for an MCP Tool node's Tool connector -- shared by
// McpToolNodeInspector's own Server select and FactorEditorDialog's
// tool_config structured level editor, both of which need the same "which
// tools end up allow-listed when the server changes" decision. Keeps
// whichever of the PREVIOUS allow-list's tool names still exist on the
// newly picked server (e.g. re-selecting a server after importing a
// protocol JSON, where tool_names was already set but server_id was null --
// the intended allow-list should survive that reselection intact) -- only
// falls back to "every tool enabled" when nothing carries over, which is
// exactly the case for a genuinely fresh node (empty tool_names) or a
// switch to a server with no name overlap at all.
export function pickToolNamesForServer(previousToolNames: string[], availableToolNames: string[]): string[] {
  const carried = previousToolNames.filter((name) => availableToolNames.includes(name))
  return carried.length > 0 ? carried : availableToolNames
}

// Whether a node has at least one field (including a whole-node factor like
// pattern_override/model_config/tool_config/script_config, which is stored
// under factor_bindings the same way an ordinary field-path binding is --
// see bindableFieldsForNode's own comment) bound to an experimental factor.
// Every node component reads this straight off its own `data.factor_bindings`
// rather than needing anything threaded in from ProtocolCanvas.tsx.
export function hasBoundFactor(data: { factor_bindings?: Record<string, string> }): boolean {
  return boundFactorCount(data) > 0
}

// How many of them -- what NodeFactorBadge prints under its own glyph
// ("1 factor" / "3 factors"), so a node states outright how much of it varies
// across the design instead of only that something does. Same source of truth
// as hasBoundFactor above, which is now just this being non-zero.
export function boundFactorCount(data: { factor_bindings?: Record<string, string> }): number {
  return Object.keys(data.factor_bindings ?? {}).length
}

// The connector-type node families whose whole `config` (or, for Pattern, a
// synthetic `pattern_override`) can itself become a factor -- see each
// bindableFieldsForNode case below and the node-as-factor plan.
const MODEL_NODE_TYPES = new Set([
  'model_anthropic',
  'model_openai',
  'model_azure_foundry',
  'model_openrouter',
  'model_local',
])

// The Design tab's "Add factor" picker needs to know, for any node type,
// which fields are ever wrapped in a FactorBindableField "+" -- this is the
// single catalog both that picker and (implicitly) each node inspector's
// own FactorBindableField calls agree with, so the two never drift apart.
// Kept as a plain node-type switch rather than co-locating it inside each
// inspector component: the inspectors need live, capability-gated data
// (ModelNodeInspector's Temperature/Effort only show for models that support
// them) that isn't available outside that component's own query state, so
// this catalog deliberately lists every field a node type *could* ever
// bind, not only the ones currently visible on one specific node instance.
// Binding a field the current model doesn't support (e.g. Effort on a
// model without it) is harmless -- the value just isn't read.
//
// "active" (Agent only) isn't shown anywhere in AgentNodeInspector today --
// it's the canvas hover-toolbar's Power/PowerOff toggle instead -- but
// services.protocol_execution's apply_factor_bindings already applies a
// dotted path starting at the node's own `data` (not hardcoded to
// `data.config`), so `data.active` is already a real, working bindable
// field today with zero backend changes; only the frontend never offered
// a way to bind it until now.
//
// The whole-`config`/`pattern_override` entries below (model_config/
// tool_config/pattern) are how a NODE itself becomes a factor -- e.g. an
// Model node's levels can be entirely different provider+model+credential
// combinations, not just one scalar field varying inside an unchanging
// node. These are additive to (and mutually exclusive with, see
// unboundBindableFields) the ordinary per-field entries. Each also has its
// own inline "+" in its inspector (ModelNodeInspector's Credential row,
// McpToolNodeInspector's Server row -- both via FactorBindableField, which
// escalates straight to FactorEditorDialog for these 3 structured kinds),
// same as every other field; the Design tab's picker is just the other
// entry point onto the exact same binding.
export function bindableFieldsForNode(node: Node): BindableFieldSpec[] {
  switch (node.type) {
    case 'agent':
      return [...agentFactorFields, { fieldPath: 'pattern_override', label: 'Execution pattern', levelType: 'pattern' }]
    case 'sub_agent':
      return [
        // The run's own ask, and the field `{{...}}` references resolve in --
        // so a prompt factor's levels are how "does reference placement
        // matter?" becomes a runnable treatment. A level replaces the WHOLE
        // value, so each one has to carry its own reference; that's what
        // FactorEditorDialog's per-level picker is for.
        { fieldPath: 'config.prompt', label: 'Prompt', levelType: 'text' },
        { fieldPath: 'config.system_prompt', label: 'System prompt', levelType: 'text' },
        { fieldPath: 'active', label: 'Active', levelType: 'boolean' },
        // A synthetic field, not a real config value the frontend otherwise
        // reads -- see protocol_execution.py's _resolve_pattern_config,
        // which checks this before falling back to the wired connector
        // node. Lets a Pattern factor vary the node TYPE itself (Reason +
        // Act vs Single-Agent Baseline), which no ordinary field binding can
        // do since those are different node types with different config
        // shapes.
        { fieldPath: 'pattern_override', label: 'Execution pattern', levelType: 'pattern' },
      ]
    case 'critic_gate':
      return [{ fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' }]
    case 'model_anthropic':
    case 'model_openai':
    case 'model_azure_foundry':
    case 'model_openrouter':
    case 'model_local':
      return [
        { fieldPath: 'config.model', label: 'Model', levelType: 'string' },
        { fieldPath: 'config.temperature', label: 'Temperature', levelType: 'number' },
        { fieldPath: 'config.effort', label: 'Effort', levelType: 'string' },
        { fieldPath: 'config.max_tokens', label: 'Max tokens', levelType: 'number' },
        // The whole node as a factor -- levels are entirely different
        // provider+model+credential combinations. _resolve_model_config reads
        // a connected Model node's whole config verbatim (never the node's
        // xyflow `type`), so replacing it wholesale per cell already works
        // with zero backend changes.
        { fieldPath: 'config', label: 'Model levels', levelType: 'model_config' },
      ]
    case 'mcp_tool':
    case 'mcp_scikit_learn':
    case 'mcp_client_tool':
      return [
        { fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' },
        // The allow-list, and ONLY the allow-list -- the node's server stays
        // pinned across every level. This replaced the whole-config "Server &
        // tools" (tool_config) factor these node types used to offer, whose
        // levels were each a server + allow-list pair and so let a cell swap
        // the node onto a DIFFERENT server. Every MCP node is created by
        // picking one server in the MCP Servers browser and stands for that
        // server alone (see McpToolNodeInspector's header comment), and the
        // canvas node prints that server's name as its own summary, so a
        // per-cell reassignment would make the canvas lie about what half the
        // cells ran. An experiment comparing two servers uses two nodes. The
        // tool_config level type itself is kept in FactorEditorDialog so
        // experiments that already have such a factor still render.
        //
        // No backend change: _resolve_tool_config reads each wired node's
        // own (already factor-patched) config.tool_names and namespaces it
        // against the node's server_name. A level of [] contributes nothing,
        // which is "this server withheld for this cell" without also having
        // to bind config.enabled.
        { fieldPath: 'config.tool_names', label: 'Tools allowed', levelType: 'tool_names' },
      ]
    case 'memory':
      return memoryFactorPaths.map((fieldPath) => ({ fieldPath, ...memoryFactorFields[fieldPath] }))
    case 'output_parser':
      // Only `enabled`, not the field spec itself: "structured output vs.
      // prose" is a real treatment to compare (does asking for named values
      // change what the agent writes?), whereas varying the SHAPE across cells
      // would give each cell a different set of extracted values, which
      // nothing downstream could compare.
      return [{ fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' }]
    // Each pattern node type's OWN config fields -- distinct from the
    // agent's synthetic `pattern_override` above, which swaps the node TYPE
    // entirely. These vary a single param while keeping the same pattern
    // (e.g. how many iterations Reason+Act gets) -- already resolved
    // correctly with zero backend changes, since _resolve_pattern_config
    // reads the wired pattern node's own (already factor-patched) `data.config`
    // verbatim.
    case 'pattern_reason_act':
      return [
        { fieldPath: 'config.max_iterations', label: 'Max iterations', levelType: 'number' },
      ]
    case 'pattern_single_agent_baseline':
      return [
        { fieldPath: 'config.max_iterations', label: 'Max iterations', levelType: 'number' },
        { fieldPath: 'config.stop_on_first_success', label: 'Stop on first success', levelType: 'boolean' },
      ]
    case 'dataset':
      return [
        // Individual availability controls Dataset context and implicit tools.
        { fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' },
        // The whole node as a factor -- levels are entirely different
        // datasets. Keep this field for editing legacy bindings; new creation
        // uses factorCreationFields and the Dataset connector's levels.
        //
        // Unlike skill/okf_bundle above -- whose configs are also just
        // per-account pointers -- this one earns a structured level type
        // because the pointer is what the executor actually consumes:
        // _resolve_dataset_configs reads the (already factor-patched)
        // node config verbatim and seeds the cell's workspace from
        // `dataset_name`, so a substituted level needs no backend change.
        { fieldPath: 'config', label: 'Dataset', levelType: 'dataset_config' },
      ]
    case 'skill':
      // Connector choices are listed by factorCreationFields.
      return [{ fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' }]
    case 'okf_bundle':
    case 'okf_document':
      // Individual availability binds here; Knowledge connector choices are
      // listed by factorCreationFields and edited in the dedicated dialog.
      return [{ fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' }]
    case 'persona':
      // Retain discoverability of existing whole-config factors in Design.
      // New factors use the three dedicated connector choices below.
      return [{ fieldPath: 'config.enabled', label: 'This persona on/off', levelType: 'boolean' }, { fieldPath: 'config', label: 'Persona text (existing factors)', levelType: 'persona_text' }]
    case 'script':
      // Keep config discoverable for editing existing variant bindings.
      // New factors compare separate Script nodes through Script levels.
      return [{ fieldPath: 'config.enabled', label: 'Enabled', levelType: 'boolean' }, { fieldPath: 'config', label: 'Script variants (existing factors)', levelType: 'script_config' }]
    default:
      return []
  }
}

export interface UnboundField {
  pickerGroup?: { id: string; label: string; category: string; componentId: string; componentLabel: string }
  connectorFactor?: { kind: 'switch' | 'agent' | 'script' | 'tool' | 'persona' | 'skill' | 'sub_agent' | 'dataset' | 'knowledge' | 'model' | 'pattern' | 'memory'; nodeId: string; mode: LevelType; agentId?: string; memoryPath?: MemoryFactorPath }
  nodeId: string
  nodeLabel: string
  fieldPath: string
  fieldLabel: string
  levelType: LevelType
  // The field's own current value (e.g. an Agent's actual config.system_prompt
  // text) -- lets FactorEditorDialog's field-picker seed the first level the
  // same way FactorBindableField's own popover already does, matching
  // services.protocol_execution's own apply_factor_bindings, which resolves
  // a dotted path starting at the node's whole `data` object. For
  // `pattern_override` specifically (a synthetic field with no real current
  // value under `data`), this is instead derived from whichever pattern
  // node the agent currently has wired (see derivePatternOverrideCurrentValue).
  currentValue: unknown
  // Only set for a `tool_names` field -- the owning MCP node's pinned
  // server, so the level editor knows whose tools to offer. See
  // toolFactorServerId below for why the level value can't say this itself.
  serverId?: string | null
}

// The MCP server whose tool list a "Tools allowed" (tool_names) factor's
// levels should be picked from -- found by scanning for whichever node binds
// `config.tool_names` to this factor. Needed because a tool_names level is a
// BARE allow-list, not a server + list pair (the binding substitutes only
// `config.tool_names`, leaving `server_id` alone), so a level can't say which
// server's tools it's choosing among on its own. Returns null when nothing
// binds the factor -- e.g. the node was deleted, or the factor came in with
// an imported design_spec -- and FactorEditorDialog then shows the stored
// names verbatim rather than an empty toggle list that would look like "no
// tools selected".
export function toolFactorServerId(nodes: Node[], factorName: string): string | null {
  for (const node of nodes) {
    const data = node.data as { factor_bindings?: Record<string, string>; config?: { server_id?: string | null } }
    if (data?.factor_bindings?.['config.tool_names'] === factorName) return data.config?.server_id ?? null
  }
  return null
}

// The canvas field an existing factor is bound to, when exactly one node binds
// it -- what FactorEditorDialog needs to know whose upstream nodes a prompt
// level may reference. Same scan as toolFactorServerId above, but the answer
// has to be unambiguous: a factor bound on two nodes has two different sets of
// nodes running before it, and there is no single correct picker to show, so
// this returns null and the level stays a plain textarea.
export function factorBoundField(nodes: Node[], factorName: string): { nodeId: string; fieldPath: string } | null {
  let found: { nodeId: string; fieldPath: string } | null = null
  for (const node of nodes) {
    const bindings = (node.data as { factor_bindings?: Record<string, string> })?.factor_bindings ?? {}
    for (const [fieldPath, name] of Object.entries(bindings)) {
      if (name !== factorName) continue
      if (found) return null
      found = { nodeId: node.id, fieldPath }
    }
  }
  return found
}

// Resolve an existing factor through the same field/connector choices used
// for creation. Temporarily release only this factor's bindings in the lookup
// so bound fields are discoverable without modifying the live canvas.
export function factorEditorField(nodes: Node[], edges: Edge[], factor: DesignFactor): UnboundField | undefined {
  const bindings = new Set(nodes.flatMap((node) => Object.entries(node.data.factor_bindings as Record<string, string> ?? {})
    .filter(([, name]) => name === factor.name).map(([path]) => `${node.id}:${path}`)))
  const unbound = nodes.map((node) => ({ ...node, data: { ...node.data,
    factor_bindings: Object.fromEntries(Object.entries(node.data.factor_bindings as Record<string, string> ?? {})
      .filter(([, name]) => name !== factor.name)),
  } }))
  return factorCreationFields(unbound, edges, bindings).find((field) =>
    bindings.has(`${field.nodeId}:${field.fieldPath}`) && field.levelType === levelTypeOf(factor))
}

function getPath(data: Record<string, unknown>, dottedPath: string): unknown {
  let target: unknown = data
  for (const part of dottedPath.split('.')) {
    if (typeof target !== 'object' || target === null) return undefined
    target = (target as Record<string, unknown>)[part]
  }
  return target
}

// Mirrors protocol_execution.py's _EXECUTION_PATTERN_SLUGS -- the raw
// Motoro slug each pattern node type resolves to.
const PATTERN_SLUGS: Record<string, string> = {
  pattern_reason_act: 'reason_act',
  pattern_single_agent_baseline: 'single_agent_baseline',
}

// The agent's CURRENTLY wired pattern, reshaped exactly like
// _resolve_pattern_config's own return value -- so binding "Execution
// pattern" as a factor starts from "the pattern you already have, plus
// whatever alternates you want to try," same seeding principle as every
// other field.
function derivePatternOverrideCurrentValue(agentNode: Node, edges: Edge[], nodes: Node[]): unknown {
  const edge = edges.find((e) => e.target === agentNode.id && e.targetHandle === 'architectural_pattern')
  if (!edge) return undefined
  const patternNode = nodes.find((n) => n.id === edge.source)
  const slug = patternNode ? PATTERN_SLUGS[patternNode.type ?? ''] : undefined
  if (!patternNode || !slug) return undefined
  return { execution_pattern: slug, pattern_params: { [slug]: (patternNode.data as { config?: unknown })?.config ?? {} } }
}

function isConnectorNodeType(type: string | undefined): boolean {
  return (
    type === 'memory' ||
    type === 'output_parser' ||
    type === 'mcp_tool' ||
    type === 'mcp_scikit_learn' ||
    type === 'mcp_client_tool' ||
    type === 'dataset' ||
    type === 'skill' ||
    type === 'okf_bundle' ||
    type === 'okf_document' ||
    type === 'script' ||
    MODEL_NODE_TYPES.has(type ?? '') ||
    (type ?? '').startsWith('pattern_')
  )
}

// A connector node's own label alone doesn't say which agent it belongs to
// -- two different agents can each have a Model node labeled "Anthropic," and
// the factor dialog otherwise can't tell them apart. Traces from the
// connector node to whichever single agent/critic_gate it's wired into (via
// the matching connector edge) and prefixes the label with that agent's own
// -- falls back to the plain label when unwired or fanned out to more than
// one agent (the existing rare/ambiguous case). Agent/critic_gate nodes
// themselves need no tracing -- they ARE the agent, not a connector.
//
// Colon-joined ("<agent>:<node>") so the eventual factor name (see
// computeFactorName, which appends ":<field>" to this) reads as one
// consistent stored "<agent>:<node>:<field>" chain. Display boundaries use
// displayFactorName to show › without renaming bindings or workspace paths.
export function agentTracedLabel(node: Node, edges: Edge[], nodes: Node[]): string {
  const label = (node.data as { label?: string })?.label || node.type || 'Node'
  if (!isConnectorNodeType(node.type)) return label
  const targetIds = new Set(edges.filter((e) => e.source === node.id).map((e) => e.target))
  if (targetIds.size !== 1) return label
  const [targetId] = [...targetIds]
  const targetNode = nodes.find((n) => n.id === targetId)
  const targetLabel = (targetNode?.data as { label?: string })?.label || targetNode?.type
  return targetLabel ? `${targetLabel}:${label}` : label
}

// Every bindable field across the canvas that ISN'T already bound to a
// factor -- what the Design tab's "Add factor" picker lists. A field
// already bound just shows its "Factor: {name}" badge in the inspector
// instead of the "+" trigger, so it has nothing left to offer here either.
//
// Mutual exclusion: a node's whole `config` and any of its `config.*`
// sub-fields can never both be bound at once -- which one "wins" at
// substitution time would depend on factor_bindings iteration order, so
// this is prevented at the picker level entirely rather than relied on to
// "just work out." Once one side is bound, the other's entries are hidden
// here (the inspector's own already-bound field still shows its own
// "Factor: {name}" badge as normal; only the *unbound* opposite-side
// entries disappear from this picker).
export function unboundBindableFields(nodes: Node[], edges: Edge[]): UnboundField[] {
  const result: UnboundField[] = []
  for (const node of nodes) {
    if (['okf_bundle', 'okf_document'].includes(node.type ?? '') && edges.some((edge) => edge.source === node.id && edge.targetHandle === 'knowledge' && (nodes.find((target) => target.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.knowledge_selection)) continue
    if (node.type === 'persona' && edges.some((edge) => edge.source === node.id && edge.targetHandle === 'persona' && (nodes.find((target) => target.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.persona_selection)) continue
    if (node.type === 'skill' && edges.some((edge) => edge.source === node.id && edge.targetHandle === 'skill' && (nodes.find((target) => target.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.skill_selection)) continue
    if (node.type === 'dataset' && edges.some((edge) => edge.source === node.id && edge.targetHandle === 'dataset' && (nodes.find((target) => target.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.dataset_selection)) continue
    const bindings = (node.data as { factor_bindings?: Record<string, string> })?.factor_bindings ?? {}
    const label = agentTracedLabel(node, edges, nodes)
    const wholeConfigBound = !!bindings.config
    const configSubFieldBound = Object.keys(bindings).some((path) => path !== 'config' && path.startsWith('config.'))
    for (const field of bindableFieldsForNode(node)) {
      if (node.type === 'sub_agent' && field.fieldPath === 'active' && edges.some((edge) => edge.source === node.id && edge.targetHandle === 'sub_agents' && (nodes.find((owner) => owner.id === edge.target)?.data.factor_bindings as Record<string, string> | undefined)?.sub_agent_selection)) continue
      if (bindings[field.fieldPath]) continue
      if (field.fieldPath === 'config' && configSubFieldBound) continue
      if (field.fieldPath.startsWith('config.') && wholeConfigBound) continue
      const currentValue =
        field.fieldPath === 'pattern_override'
          ? derivePatternOverrideCurrentValue(node, edges, nodes)
          : getPath(node.data as Record<string, unknown>, field.fieldPath)
      result.push({
        nodeId: node.id,
        nodeLabel: label,
        fieldPath: field.fieldPath,
        fieldLabel: field.label,
        levelType: field.levelType,
        currentValue,
        serverId:
          field.levelType === 'tool_names'
            ? ((node.data as { config?: { server_id?: string | null } })?.config?.server_id ?? null)
            : undefined,
      })
    }
  }
  return result
}

/** Creation entries route connector choices through their dedicated factor dialogs. */
export const SWITCH_FACTOR_NODE_TYPES = new Set(['critic_gate', 'output_parser'])

export function factorCreationFields(nodes: Node[], edges: Edge[], editingBindings?: ReadonlySet<string>): UnboundField[] {
  const fields = unboundBindableFields(nodes, edges).filter((field) => {
    const node = nodes.find((candidate) => candidate.id === field.nodeId)
    const kind = node?.type
    if (kind === 'memory') {
      const bindings = node?.data.factor_bindings as Record<string, string> | undefined
      // Existing Memory behavior bindings keep their editor after the option is retired.
      if (field.fieldPath === memoryBehaviorFactorPath && !editingBindings?.has(`${field.nodeId}:${field.fieldPath}`)) return false
      return !memoryFactorPaths.some((path) => bindings?.[path])
    }
    return !['script', 'mcp_tool', 'mcp_scikit_learn', 'mcp_client_tool'].includes(kind ?? '') && kind !== 'persona' && kind !== 'skill' && kind !== 'dataset' && kind !== 'okf_bundle' && kind !== 'okf_document'
      && !(kind === 'sub_agent' && field.fieldPath === 'active')
      && !isPatternNode(kind) && field.fieldPath !== PATTERN_FACTOR_PATH
  })
  for (const field of fields) {
    if (nodes.some((node) => node.id === field.nodeId && node.type === 'memory')) {
      field.connectorFactor = { kind: 'memory', nodeId: field.nodeId, mode: field.levelType, memoryPath: field.fieldPath as MemoryFactorPath }
    }
  }
  for (const node of nodes.filter((node) => isPatternNode(node.type))) {
    const owners = nodes.filter((owner) => ['agent', 'sub_agent'].includes(owner.type ?? '') && edges.some((edge) => edge.source === node.id && edge.target === owner.id && edge.targetHandle === 'architectural_pattern'))
    for (const owner of owners.length ? owners : [undefined]) {
      for (const field of patternFactorFields(node.id, nodes, edges, owner?.id)) {
        if ((nodes.find((node) => node.id === field.nodeId)?.data.factor_bindings as Record<string, string> | undefined)?.[field.fieldPath]) continue
        if (patternFactorConflict(node.id, field.fieldPath, nodes, edges, owner?.id)) continue
        if (field.fieldPath !== PATTERN_FACTOR_PATH && fields.some((candidate) => candidate.nodeId === node.id && candidate.fieldPath === field.fieldPath)) continue
        fields.push({ nodeId: field.nodeId, nodeLabel: agentTracedLabel(node, edges, nodes), fieldPath: field.fieldPath, fieldLabel: field.label, levelType: field.levelType, currentValue: field.currentValue,
          connectorFactor: { kind: 'pattern', nodeId: node.id, mode: field.levelType, agentId: owner?.id } })
      }
    }
  }
  const connectorOwners = new Set<string>()
  for (const node of nodes.filter((node) => node.type === 'sub_agent')) {
    const owners = nodes.filter((owner) => owner.type === 'agent' && edges.some((edge) => edge.source === node.id && edge.target === owner.id && edge.targetHandle === 'sub_agents'))
    if (!(node.data.factor_bindings as Record<string, string> | undefined)?.active) fields.push({
      nodeId: node.id, nodeLabel: agentTracedLabel(node, edges, nodes), fieldPath: 'active',
      fieldLabel: 'This sub-agent on/off', levelType: 'boolean', currentValue: node.data.active ?? true,
      connectorFactor: { kind: 'sub_agent', nodeId: node.id, mode: 'boolean' },
    })
    for (const owner of owners) {
      const key = `${owner.id}:sub_agent`
      if (connectorOwners.has(key)) continue
      connectorOwners.add(key)
      for (const mode of ['selection', 'toggle'] as const) fields.push({
        nodeId: owner.id, nodeLabel: String(owner.data.label || 'Agent'), fieldPath: 'sub_agent_selection',
        fieldLabel: mode === 'selection' ? 'Sub-Agent levels' : 'All sub-agents on/off',
        levelType: `sub_agent_${mode}`, currentValue: undefined,
        connectorFactor: { kind: 'sub_agent', nodeId: node.id, mode: `sub_agent_${mode}`, agentId: owner.id },
      })
    }
  }
  for (const node of nodes) {
    if (!['script', 'mcp_tool', 'mcp_scikit_learn', 'mcp_client_tool', 'persona', 'skill', 'dataset', 'okf_bundle', 'okf_document'].includes(node.type ?? '')) continue
    const kind = (node.type === 'okf_bundle' || node.type === 'okf_document' ? 'knowledge' : ['mcp_tool', 'mcp_scikit_learn', 'mcp_client_tool'].includes(node.type ?? '') ? 'tool' : node.type) as 'script' | 'tool' | 'persona' | 'skill' | 'dataset' | 'knowledge'
    const handles = (kind === 'tool' || kind === 'script') ? ['tool'] : kind === 'persona' ? ['persona'] : kind === 'skill' ? ['skill'] : kind === 'knowledge' ? ['knowledge'] : ['dataset', 'resource', 'tool']
    const owners = nodes.filter((owner) => ['agent', 'sub_agent'].includes(owner.type ?? '') && edges.some((edge) => edge.source === node.id && edge.target === owner.id && handles.includes(edge.targetHandle ?? '')))
    if (!(node.data.factor_bindings as Record<string, string> | undefined)?.['config.enabled']) fields.push({
      nodeId: node.id, nodeLabel: agentTracedLabel(node, edges, nodes), fieldPath: 'config.enabled',
      fieldLabel: `This ${kind} on/off`, levelType: 'boolean', currentValue: undefined,
      connectorFactor: { kind, nodeId: node.id, mode: 'boolean' },
    })
    if (kind === 'tool' && !(node.data.factor_bindings as Record<string, string> | undefined)?.['config.tool_names']) fields.push({ nodeId: node.id, nodeLabel: agentTracedLabel(node, edges, nodes), fieldPath: 'config.tool_names', fieldLabel: 'Tools allowed', levelType: 'tool_names', currentValue: (node.data.config as { tool_names?: string[] })?.tool_names, connectorFactor: { kind, nodeId: node.id, mode: 'tool_names' } })
    for (const owner of owners) {
      const key = `${owner.id}:${kind}`
      if (connectorOwners.has(key)) continue
      connectorOwners.add(key)
      for (const mode of ['selection', 'toggle'] as const) {
        const levelType = `${kind}_${mode}` as LevelType
        fields.push({
          nodeId: owner.id, nodeLabel: String(owner.data.label || 'Agent'), fieldPath: `${kind}_selection`,
          fieldLabel: mode === 'selection' ? `${kind === 'script' ? 'Script' : kind === 'tool' ? 'Tool' : kind === 'persona' ? 'Persona' : kind === 'skill' ? 'Skill' : kind === 'knowledge' ? 'Knowledge' : 'Dataset'} levels` : `All ${kind === 'script' ? 'scripts' : kind === 'tool' ? 'tools' : kind === 'knowledge' ? 'knowledge' : `${kind}s`} on/off`,
          levelType, currentValue: undefined,
          connectorFactor: { kind, nodeId: node.id, mode: levelType, agentId: owner.id },
        })
      }
    }
  }
  for (const field of fields) {
    if (nodes.find((node) => node.id === field.nodeId)?.type === 'agent' && agentFactorFields.some((candidate) => candidate.fieldPath === field.fieldPath)) {
      field.connectorFactor = { kind: 'agent', nodeId: field.nodeId, mode: field.levelType }
    }
    if (MODEL_NODE_TYPES.has(nodes.find((node) => node.id === field.nodeId)?.type ?? '')) {
      field.connectorFactor = { kind: 'model', nodeId: field.nodeId, mode: field.levelType }
    }
    // A node whose only factor is its on/off switch (OnOffFactorDialog).
    if (SWITCH_FACTOR_NODE_TYPES.has(nodes.find((node) => node.id === field.nodeId)?.type ?? '') && field.fieldPath === 'config.enabled') {
      field.connectorFactor = { kind: 'switch', nodeId: field.nodeId, mode: 'boolean' }
    }
  }
  const graph = { nodes, edges } as unknown as ProtocolGraph
  const sharedChoices = new Set<string>()
  return fields.filter((field) => {
    const choice = field.connectorFactor
    if (!choice || !['persona', 'skill', 'dataset', 'knowledge', 'script', 'tool', 'sub_agent', 'pattern'].includes(choice.kind) || choice.mode === 'boolean' || choice.mode === 'tool_names' || choice.mode === 'script_config' || (choice.kind === 'pattern' && field.fieldPath !== PATTERN_FACTOR_PATH)) return true
    const group = sharedFactorGroup(graph, choice.nodeId, choice.kind as SharedFactorKind)
    const key = `${choice.kind}:${choice.mode}:${field.fieldPath}:${group.recipients.map((node) => node.id).sort().join(',')}`
    if (sharedChoices.has(key)) return false
    sharedChoices.add(key)
    return true
  }).map((field) => {
    const node = nodes.find((candidate) => candidate.id === field.nodeId)!
    // A switch factor is grouped under its own node, like a plain field.
    const kind = (field.connectorFactor?.kind === 'switch' ? undefined : field.connectorFactor?.kind) ?? node.type ?? 'node'
    const agentKinds = ['agent', 'sub_agent']
    const targets = nodes.filter((candidate) => agentKinds.includes(candidate.type ?? '') && edges.some((edge) =>
      edge.source === node.id && edge.target === candidate.id && (kind !== 'memory' || edge.targetHandle === 'memory')))
    const owner = field.connectorFactor?.kind === 'sub_agent' && field.connectorFactor.mode === 'boolean' ? targets.length === 1 ? targets[0] : undefined : agentKinds.includes(node.type ?? '') ? node : targets.length === 1 ? targets[0] : undefined
    const category = field.connectorFactor?.kind === 'script' ? 'Scripts' : field.connectorFactor?.kind === 'tool' ? 'Tools' : field.connectorFactor?.kind === 'sub_agent' ? 'Sub-Agents'
      : field.connectorFactor?.kind === 'persona' ? 'Personas'
      : field.connectorFactor?.kind === 'skill' ? 'Skills'
      : field.connectorFactor?.kind === 'dataset' ? 'Datasets'
      : field.connectorFactor?.kind === 'knowledge' ? 'Knowledge'
      : field.connectorFactor?.kind === 'model' ? 'Model'
      : field.connectorFactor?.kind === 'pattern' ? 'Pattern'
      : kind === 'agent' ? 'Agent'
      : agentKinds.includes(kind) ? 'Agent fields'
      : MODEL_NODE_TYPES.has(kind) ? 'Model'
      : kind.startsWith('pattern_') ? 'Pattern'
      : ({ skill: 'Skills', dataset: 'Datasets', mcp_tool: 'Tools', mcp_scikit_learn: 'Tools', mcp_client_tool: 'Tools', script: 'Tools', okf_bundle: 'Knowledge', okf_document: 'Knowledge', memory: 'Memory', output_parser: 'Output parser', critic_gate: 'Critic gate' } as Record<string, string>)[kind] ?? String(node.data.label || kind)
    const connectorChoice = field.connectorFactor && field.connectorFactor.kind !== 'agent' && field.connectorFactor.kind !== 'model' && field.connectorFactor.kind !== 'pattern' && field.connectorFactor.kind !== 'memory' && field.connectorFactor.mode !== 'boolean' && field.connectorFactor.mode !== 'tool_names' && field.connectorFactor.mode !== 'script_config'
    const sharedScope = field.connectorFactor && ['persona', 'skill', 'dataset', 'knowledge', 'script', 'tool', 'sub_agent', 'pattern'].includes(field.connectorFactor.kind)
      ? factorScopeLabel(graph, field.connectorFactor.nodeId, field.connectorFactor.kind as SharedFactorKind) : undefined
    const sharedRecipients = sharedScope && field.connectorFactor
      ? sharedFactorGroup(graph, field.connectorFactor.nodeId, field.connectorFactor.kind as SharedFactorKind).recipients.map((node) => node.id).sort() : []
    const sharedMemoryTargets = kind === 'memory' && targets.length > 1 ? targets : []
    const recipientIds = sharedMemoryTargets.length ? sharedMemoryTargets.map((target) => target.id).sort() : sharedRecipients
    const sharedScopeId = recipientIds.length === 1 ? recipientIds[0] : recipientIds.length ? `shared:${recipientIds.join(',')}` : undefined
    const sharedMemoryScope = sharedMemoryTargets.map((target) => String(target.data.label || target.id)).sort((a, b) => a.localeCompare(b)).join(', ')
    return {
      ...field,
      pickerGroup: {
        id: sharedScopeId ?? owner?.id ?? 'shared-unconnected',
        label: sharedScope || sharedMemoryScope || (owner ? String(owner.data.label || 'Agent') : 'Shared or unconnected components'),
        category,
        componentId: field.connectorFactor?.kind === 'pattern' ? field.connectorFactor.nodeId : connectorChoice ? `${field.nodeId}:${kind}` : node.id,
        componentLabel: field.connectorFactor?.kind === 'pattern' ? String(nodes.find((node) => node.id === field.connectorFactor?.nodeId)?.data.label || 'Pattern') : connectorChoice ? `${category} in this group` : String(node.data.label || kind),
      },
    }
  })
}

export function groupFactorCreationFields(fields: UnboundField[]) {
  type ComponentGroup = { id: string; label: string; fields: UnboundField[] }
  type ConnectorGroup = { label: string; components: Map<string, ComponentGroup> }
  const agents = new Map<string, { id: string; label: string; connectors: Map<string, ConnectorGroup> }>()
  for (const field of fields) {
    const group = field.pickerGroup ?? { id: 'fields', label: 'Canvas fields', category: 'Fields', componentId: field.nodeId, componentLabel: field.nodeLabel }
    if (!agents.has(group.id)) agents.set(group.id, { id: group.id, label: group.label, connectors: new Map() })
    const agent = agents.get(group.id)!
    if (!agent.connectors.has(group.category)) agent.connectors.set(group.category, { label: group.category, components: new Map() })
    const connector = agent.connectors.get(group.category)!
    if (!connector.components.has(group.componentId)) connector.components.set(group.componentId, { id: group.componentId, label: group.componentLabel, fields: [] })
    connector.components.get(group.componentId)!.fields.push(field)
  }
  return [...agents.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((agent) => ({ ...agent, connectors: [...agent.connectors.values()]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((connector) => ({ ...connector, components: [...connector.components.values()]
        .sort((a, b) => a.label.localeCompare(b.label))
        .map((component) => ({ ...component, fields: component.fields.sort((a, b) => a.fieldLabel.localeCompare(b.fieldLabel)) })) })) }))
}
