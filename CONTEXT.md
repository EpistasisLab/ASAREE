# ASAREE

ASAREE runs factorial experiments over agent protocols: a user declares factors,
metrics, and an agent protocol graph on a canvas; the harness executes every
factor-combination cell and compares the recorded outcomes.

## Language

### Datasets

**Dataset source**:
The immutable original input identified by one registered dataset. Whole-dataset and per-row execution consume the same source.
_Avoid_: Editable dataset content

**Dataset split**:
An immutable train/test partition pair associated with a dataset source, together with the available provenance of its creation.
_Avoid_: Overwritable train/test files

**Current split**:
A dataset's optional default split selection for future use. Changing it does not change a published version's pinned inputs.
_Avoid_: The dataset's only split

### Experiments

**Experiment**:
A factorial study comparing agent protocol conditions. Owns the design declaration, the protocol canvas, and all runs.
_Avoid_: Project, study, trial

**Experiment version**:
A published snapshot of an experiment's canvas, design settings, and measurement configuration. Runs and results belong to the version that produced them; subsequent edits form the experiment's draft.
_Avoid_: Canvas version, independent design/publication versions

**Factor**:
A declared experimental variable with discrete levels, bound to at least one canvas field before cells can run.
_Avoid_: Parameter, variable

**Cell**:
One unique factor combination together with all its planned replicates.
_Avoid_: Condition, treatment (accepted in prose, never in code)

**Replicate**:
One execution unit planned under a cell. A row-mode parent Replicate owns one Row execution per original row; counts of pending/run/scored are replicate counts, never cell or row counts. Rows are neither factors nor extra stochastic replicates.

**Row execution**:
One complete protocol execution for a (cell, original dataset row, replicate) tuple.

**Comparison metric**:
A metric selected to compare outcomes. Selecting it does not designate an experiment-wide winner or make other measurements less valid.
_Avoid_: Primary metric, main metric

**Design revision**:
An immutable snapshot of the generated design. The current design is the one revision with `superseded_at IS NULL`.
_Avoid_: Design version

### Metrics

**Measurement plan**:
The experiment's declared set of metrics, their producers, and the bindings that provide each producer's inputs.
_Avoid_: Metric list, evaluation config

**Metric**:
A scalar experimental outcome that can be observed per replicate and aggregated across a cell.
_Avoid_: Measurement, score, result field

**Built-in metric**:
A metric whose definition and producer ASAREE supplies as one supported capability.
_Avoid_: Catalog metric, preset metric

**Custom metric**:
An experiment-owned metric whose definition or producer configuration is supplied by the user.
_Avoid_: User metric, freeform metric

**Metric producer**:
The declared mechanism that observes a metric from a completed replicate. A producer may emit several metrics and evaluation artifacts from one evaluation.
_Avoid_: Calculator, metric tool, extraction rule

**Runtime producer**:
A metric producer that observes execution facts recorded by the harness, such as cost, tokens, duration, or tool calls.
_Avoid_: Telemetry metric, process metric

**Deterministic evaluator**:
A metric producer that applies a reproducible evaluation procedure to declared run outputs and reference inputs.
_Avoid_: Score agent, metric script

**Model judge**:
A metric producer that applies a declared rubric to run output using a selected language model.
_Avoid_: Critic, evaluator agent

**Reported metric**:
A display/export-only custom metric containing either a configured Agent's completed
final output or the opaque result of its last matching Script or MCP tool call. ASAREE
never invokes the source to produce it, validates no result type, and leaves the value
absent when the Agent did not complete or call the configured tool.
_Avoid_: Agent metric, parsed metric

**Metric observation**:
One producer's outcome for one metric on one replicate, including whether it was measured, unavailable, failed, timed out, cancelled, or not applicable.
_Avoid_: Metric value, score record

**Evaluation artifact**:
A structured diagnostic such as a confusion matrix, calibration curve, or per-class report that accompanies observations but is not ranked or aggregated as a metric.
_Avoid_: Array metric, report metric

**Legacy value**:
A historical raw value outside the canonical aggregatable metric contract whose original producer was not recorded. It stays visible with `legacy.unknown` provenance but is not ranked; ASAREE never infers its producer from a display name, prompt, or tool call.
_Avoid_: Inferred observation, promoted score

**Context metric**:
A metric an Agent inspector includes in that agent's system prompt as evaluation guidance; it never exposes a future observation.
_Avoid_: Prompt metric

### Protocols

**Model**:
The configured language model an Agent or Critic Gate uses to produce or review output.
_Avoid_: AI, LLM (when naming the protocol role)

**Model connection**:
The required relationship assigning exactly one Model to an Agent or Critic Gate.
_Avoid_: AI connection, LLM connection

### Runs

**Protocol canvas**:
The draft editable graph. Production runs never read it directly.
_Avoid_: Workflow, pipeline

**Published revision**:
The immutable published snapshot a run executes; for an experiment it includes the canvas and experiment settings together.
_Avoid_: Protocol version

**Execution release**:
The software identity recorded on an experiment version. In a hosted deployment, it
identifies the immutable worker image that prepares attempts, executes protocols, and
produces measurements. An accepted submission stays on that release until its work
finishes, including attempts still being prepared when a newer release opens.

**Gated pair**:
An agent node with its critic gate. `approved` and `revisions_used` are recorded on the worker's node-run.
_Avoid_: Reviewer, supervisor

**Attempt**:
One ProtocolRun under either a whole-dataset Replicate or a stable row slot; later attempts supersede earlier ones but every attempt's own facts stay immutable. A run may also retain a nullable dataset-row snapshot when no row slot exists, as for previews.
