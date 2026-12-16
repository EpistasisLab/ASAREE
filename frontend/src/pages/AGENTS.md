# Page instructions

Read [frontend instructions](../../AGENTS.md) before editing pages. For canvas/page
integration, also read [protocol instructions](../components/protocol/AGENTS.md).

## Experiments list

- `ExperimentsPage.tsx` is a container list: retain its responsive card/tile grid rather
  than converting it to a dense records table.
- Keep titles truncated and descriptions `line-clamp-3`; expose full text via `title`.
  Include compact metadata badges/date. Full descriptions belong in the opened experiment.
- Preserve search, design/progress filters, sorting, and pagination together: filter and
  sort before slicing pages, reset/clamp page selection when filters change, and distinguish
  unavailable progress from zero progress. Fetch maintained summaries for the visible page;
  a progress filter needs summaries for the full matching set before pagination. Avoid
  fetching full run evidence to render list metadata.
- Active and archived experiments live in separate tabs (`?view=archived`), never mixed in
  one grid. Search, filters, and sorting carry across tabs; tab counts are unfiltered totals.
  Call the reverse of Archive "Restore" in the UI.
- Permanent deletion is offered only on archived tiles, always through
  `DeleteExperimentDialog`: it states what is lost and what is kept, and requires typing the
  name when the experiment has runs or results.
- Archived experiments open read-only. `ProtocolCanvasPage` renders them with the saved-version
  views and never mounts the editable canvas or Design tab, which autosave. The API rejects
  edits, publishing, and runs until restored, and refuses to archive while runs are active.
- Summary strips must show real aggregates, such as scored progress; avoid repeating the
  list count or fields already shown on every tile.
- Preserve design-type icons, the glowing top accent strip, relative dates with exact-date
  hover text, short monospace IDs, faint watermark icons, and hover lift/glow/arrow effects.
  Icons and arrows follow the card accent as specified in the frontend instructions.
- Experiment navigation follows the linked protocol instructions; keep per-experiment
  content in the canvas panel/top bar.
