---
kind: upgrade-guide
description: User-question answers must match the offered questions and choices.
---

# User-question answer validation

English | [中文](guide.zh.md)

## Change

`ctx.userQuestions.ask()` and the continued-question `userQuestions/answer` Remote method reject invalid answer batches with `BAD_ANSWER`. Answering no longer accepts selections that were not offered, duplicate labels, or multiple choices for an ordinary single-select question. Fixed approvals require one offered action with no custom text. Existing Session records are unchanged.

## Migration

1. In SDK or custom answerers, return exactly one item per original question ID. Copy selected labels from the question's options; use `custom` and an empty `selected` array for a free-text single-select answer.
2. Preserve an ordinary skipped question as an item with empty `selected` and no `custom`. A multi-select question may include both labels and custom text. Plan-review feedback may accompany a single choice; the plan caller still determines consent.
3. Handle `BAD_ANSWER` as a rejected submission, not consent. Submit a valid answer for a question that remains continued.
