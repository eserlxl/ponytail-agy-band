# Metrics & Pricing Rules

How `ponytail-agy-band` derives the tokens, turns, agent minutes, test status, cost and model label of each `agy` session row.

- **Tokens & Turns**: aggregates `input_tokens`, `cache_read_tokens`, and `output_tokens` across human-driven turns that receive a model response (skipping unanswered local inputs while counting slash-invoked agent turns) and sums any spawned child subagents (`invoke_subagent` / `swarm`) into the parent task.
- **Agent Minutes**: sums step deltas capped at a 30-minute idle threshold (`IDLE_MS`) while excluding time waiting on human input (`ask_question`).
- **Test Status**: tracks test commands (`node --test`, `pytest`, `npm test`, `cargo test`, etc., including async background completions) and flips status to `stale` if non-test source files are subsequently edited without re-running tests.
- **Cost Estimation**: when the active model is known (from `Model Selection` transcript updates or non-`"auto"` hook `modelName`), estimates API cost using public per-1M-token tariffs (loading Claude Code rates from installed Ponytail when present, plus Gemini `4 / 3.8 / 3.5 / 3.1 / 2.5` and phase-aware Orchestrator Carbon/Argon -> Hydrogen execution rates). When the model is unknown or `"auto"`, leaves `cost_usd` blank and labels the model `"Agy"`.
- **Hyphen-safe Model Labels**: Ponytail's Board frontend splits model strings on `-` and drops multi-character hyphenated words, so labels use spaces and middle dots (for example `Agy · Orchestrator (Carbon)`, `Agy · Gemini 3.8 Flash`, `Agy · Opus 5.5`).
