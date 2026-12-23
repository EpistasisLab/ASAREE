import { createContext, useContext } from 'react'
import type { DesignFactor } from '@/types/experiments'

export type ConnectorSlot =
  | 'model'
  | 'tool'
  | 'memory'
  | 'persona'
  | 'architectural_pattern'
  | 'skill'
  | 'dataset'
  | 'knowledge'
  | 'output_parser'
  | 'sub_agents'

// What each slot is CALLED in the UI, as opposed to the handle id it's
// stored under -- the multi-word ones would otherwise surface raw,
// snake_cased, in the tooltip/aria-label on their own "+" stub. Keep in
// sync with the captions AgentNode/CriticGateNode render next to each
// handle.
export const CONNECTOR_SLOT_LABELS: Record<ConnectorSlot, string> = {
  model: 'Model',
  tool: 'Tool',
  memory: 'Memory',
  persona: 'Persona',
  architectural_pattern: 'Architectural Pattern',
  skill: 'Skill',
  dataset: 'Dataset',
  knowledge: 'Knowledge',
  output_parser: 'Output Parser',
  sub_agents: 'Sub-Agents',
}

export interface ConnectorAddRequest {
  nodeId: string
  slot: ConnectorSlot
}

// The main pipeline handle's own add-and-wire request -- "agents can
// interact" (not a strict handoff), so this is plain edge with no handle
// id, in whichever direction the requesting stub sits: "outgoing" wires
// nodeId -> the new agent, "incoming" wires the new agent -> nodeId. Both
// are unrestricted fan-out/fan-in (no cap), unlike every named connector
// slot above.
export interface MainEdgeAddRequest {
  nodeId: string
  direction: 'incoming' | 'outgoing'
}

// InteractEdge's own "+" (hover toolbar on a plain main edge) -- splits an
// existing A->B edge into A->newAgent->B, same "always an Agent" scope as
// MainEdgeAddRequest.
export interface EdgeInsertRequest {
  edgeId: string
  source: string
  target: string
}

interface ProtocolCanvasActions {
  experimentLocked?: boolean
  // Opens the "+" side panel filtered to whatever node type(s) fill this
  // slot (today always exactly one per slot, but the panel-based flow
  // is deliberately a picker rather than instant-creating, so this
  // generalizes for free once a slot ever offers more than one kind of
  // node). Selecting one creates it near the requesting node, wires the
  // edge into the right handle, and opens its Inspector immediately.
  requestConnectorAdd: (request: ConnectorAddRequest) => void
  // Opens the consolidated factor dialog from a Skill node's hover toolbar.
  requestDatasetFactor?: (nodeId: string) => void
  requestAgentFactor?: (nodeId: string) => void
  requestKnowledgeFactor?: (nodeId: string) => void
  requestModelFactor?: (nodeId: string, levelIndex?: number) => void
  requestPatternFactor?: (nodeId: string) => void
  modelFactorForNode?: (nodeId: string) => DesignFactor | undefined
  requestSubAgentFactor?: (nodeId: string) => void
  requestScriptFactor?: (nodeId: string) => void
  requestToolFactor?: (nodeId: string) => void
  requestSkillFactor?: (nodeId: string) => void
  requestMemoryFactor?: (nodeId: string) => void
  requestPersonaFactor?: (nodeId: string) => void
  // Same idea for the main pipeline handle -- always creates and wires
  // another Agent node (see MainEdgeAddRequest's own comment).
  requestMainEdgeAdd: (request: MainEdgeAddRequest) => void
  // Same idea again, requested from an existing edge's own hover toolbar
  // (see EdgeInsertRequest's own comment).
  requestEdgeInsert: (request: EdgeInsertRequest) => void
  // The canvas's per-node Play icon (NodeHoverToolbar) -- runs one Agent
  // node in isolation via POST /protocols/{id}/nodes/{nodeId}/run. Only
  // ever called for a node with no upstream input (see AgentNode.tsx's own
  // canRunAlone computation); the backend re-validates this regardless.
  requestRunNode: (nodeId: string) => void
  // The node toolbar's factor action for nodes without their own: the
  // per-node picker, or OnOffFactorDialog for a Critic Gate or Output Parser.
  requestMakeFactor: (nodeId: string) => void
  requestEditFactor: (factorName: string) => void
  // Custom metric declarations live on the experiment rather than in canvas
  // node data. Nodes read these derived summaries for their badge and
  // inspector without polluting or autosaving the protocol graph.
  metricsForNode: (nodeId: string) => Array<{ id: string; name: string }>
  // The Agent inspector's "Convert to an Output Parser node" button, for an
  // agent still carrying the old `config.output_contract` field. One atomic
  // canvas edit -- create the parser node under the agent's Output Parser
  // connector, wire it, copy the contract over byte-for-byte, clear the field
  // -- so an interrupted conversion can't leave a graph with the contract in
  // two places at once (which the backend rejects outright).
  //
  // User-initiated and never automatic, unlike migrateLegacyGraph: that one
  // rewrites an invisible handle string on an edge the user drew themselves,
  // whereas this one MATERIALISES A NODE the user never placed, and autosave
  // would then persist it. A graph is a document; nothing edits it on the
  // user's behalf just because it was opened.
  convertLegacyOutputContract: (nodeId: string) => void
}

// Node renderers (AgentNode, CriticGateNode, ...) are deeply nested,
// self-contained components that otherwise only reach the canvas via
// useReactFlow() for their own node/edge mutations -- this context is the
// same idea, scoped to canvas-level UI state (which panel is open, which
// node is selected) that a plain node/edge mutation can't express.
const ProtocolCanvasContext = createContext<ProtocolCanvasActions | null>(null)

export function useProtocolCanvasActions(): ProtocolCanvasActions {
  const ctx = useContext(ProtocolCanvasContext)
  if (!ctx) throw new Error('useProtocolCanvasActions must be used within a ProtocolCanvas')
  return ctx
}

export const ProtocolCanvasActionsProvider = ProtocolCanvasContext.Provider
