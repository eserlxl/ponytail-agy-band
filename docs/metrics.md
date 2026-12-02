# Metrics & Pricing Rules

How `ponytail-agy-band` derives the tokens, turns, agent minutes, test status, cost and model label of each `agy` session row.

- **Tokens & Turns**: aggregates `input_tokens`, `cache_read_tokens`, and `output_tokens` across human-driven turns that receive a model response (skipping unanswered local inputs while counting slash-invoked agent turns) and rolls up metrics from children spawned by `invoke_subagent` or addressed by `send_message` into the parent task.
- **Agent Minutes**: sums step deltas capped at a 30-minute idle threshold (`IDLE_MS`) while excluding time waiting on human input (`ask_question`).
- **Test Status**: tracks test commands (`node --test`, `pytest`, `npm test`, `cargo test`, etc., including async background completions) and flips status to `stale` if non-test source files are subsequently edited without re-running tests.
- **Cost Estimation**: when the active model is known (from `Model Selection` transcript updates or non-`"auto"` hook `modelName`), estimates API cost using public per-1M-token tariffs (loading Claude Code rates from installed Ponytail when present, plus Gemini `4 / 3.8 / 3.5 / 3.1 / 2.5` and phase-aware Orchestrator Carbon/Argon -> Hydrogen execution rates). The `cost_usd` field is filled only when every token-bearing step in the parent and its children has a known price, so a parent on `auto` whose own steps carry no tokens still shows its priced children's cost; otherwise `cost_usd` stays blank. An unknown or `"auto"` model is labelled `Agy`.
- **Hyphen-safe Model Labels**: Ponytail's Board frontend splits model strings on `-` and drops multi-character hyphenated words, so labels use spaces and middle dots (for example `Agy · Orchestrator (Carbon)`, `Agy · Gemini 3.8 Flash`, `Agy · Opus 5.5`).
