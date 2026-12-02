"""Bounded, exact line comparisons for on-demand import review."""
from difflib import SequenceMatcher
from typing import Any

MAX_CHARACTERS = 200_000
MAX_LINES = 2_000


def comparison(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    def lines(text: str) -> list[str]:
        return text[:MAX_CHARACTERS].splitlines(keepends=True)[:MAX_LINES]

    left, right = lines(existing['prompt']), lines(incoming['prompt'])
    complete_left = ''.join(left) == existing['prompt']
    complete_right = ''.join(right) == incoming['prompt']

    def line(values: list[str], index: int, stop: int, complete: bool) -> dict[str, Any] | None:
        if index >= stop:
            return None
        return {'number': index + 1, 'text': values[index], 'no_final_newline':
                complete and index == len(values) - 1 and not values[index].endswith(('\r', '\n'))}

    rows = []
    for tag, a, b, c, d in SequenceMatcher(None, left, right, autojunk=True).get_opcodes():
        for offset in range(max(b - a, d - c)):
            old, new = a + offset, c + offset
            before = line(left, old, b, complete_left)
            after = line(right, new, d, complete_right)
            change = ('equal' if tag == 'equal' else 'added' if before is None
                      else 'removed' if after is None else 'changed')
            rows.append({'existing': before, 'incoming': after, 'change': change})
    return {
        'existing': {key: existing.get(key) for key in ('name', 'description', 'filename')},
        'incoming': {key: incoming.get(key) for key in ('name', 'description', 'filename')},
        'prompts_match': existing['prompt'] == incoming['prompt'], 'rows': rows,
        'truncated': not complete_left or not complete_right,
        'limits': {'characters': MAX_CHARACTERS, 'lines': MAX_LINES},
    }
