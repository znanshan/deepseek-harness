---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-07-question-reply-principal

English | [中文](2026-12-07-question-reply-principal.zh.md)

## Summary

Records the authenticated non-owner Peer principal on accepted continued-question user messages. Also acknowledges the already-present optional requestProof fields of the user and retry RPC sources, whose catalog was stale at the parent revision.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-question-reply-principal
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-session-auto-resume-source"
    after: "12ad15dd13a4d0943185f2aee39781db1028cdcad13819e741c0a1e5c66dbe7e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "90d77ed34edc5aeb408e048696aa822b8a68db25307e8373e3a276958da1bad1"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-session-auto-resume-source"
    after: "a33f9e8e704937755c12e43dd09b74fd3349df47126ac60c127df70454d9ca5d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "9bd304568283082f9a4000b634daf7202da011c3a83240c482e05f594ba62658"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

All additions are optional producer attribution in the existing V4 source slots. Historical messages lacking principal or requestProof remain readable and are not retroactively assigned a subject or proof. The Question projection still settles by callId and answer content; the new principal is not an approval, authorization or replay requirement. Older JSONL readers preserve the source and its JSON metadata without the producer, including both new and legacy shapes. No Session header, event kind, writer version or authorization semantics change.

<a id="verification"></a>
## Verification

On Win32 Node v24.22.3, the preceding candidate's compiled Gateway probe reproduced missing principal while its effect checks passed (exit 1). The successor source regression passed all 166 tests in six files; targeted TypeScript build passed. The independent parent persistence preview identified eight pre-existing optional requestProof paths; the successor preview additionally identified four principal paths. Actual old and new native JSONL writers and independent readers round-tripped four source variants in both directions under none and zstd; all 16 read histories retained their exact bytes and event contents without a UserQuestions producer. The compiled Gateway regression then recorded the expected principal while both refused effects still queued nothing.

<a id="dev-note"></a>
## Dev Note

None.
