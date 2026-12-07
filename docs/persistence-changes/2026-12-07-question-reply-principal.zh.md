---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-07-question-reply-principal

[English](2026-12-07-question-reply-principal.md) | 中文

## 概述

在已接纳的 continued question user message 中记录已认证的非 owner Peer 主体。同时确认父修订已存在但目录尚未同步的 user 与 retry RPC 来源可选 requestProof 字段。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

全部新增项都是现有 V4 source 槽位中的可选生产者归责。缺少 principal 或 requestProof 的历史消息仍可读取，不追溯赋予主体或证明。Question 投影仍按 callId 和回答内容结算；新增 principal 不是审批、授权或重放前提。旧 JSONL Reader 在未装配生产者时仍保留原 source 与 JSON 元数据，包括新旧形状。Session Header、事件种类、Writer 版本及授权语义均不改变。

<a id="verification"></a>
## 验证

Win32 Node v24.22.3：前一候选的实际编译 Gateway 探针在效果准入通过时复现 principal 缺失（exit 1）；后继源码六文件 166 项通过，定向 TypeScript 编译通过。独立父修订持久预览确认八个既有 requestProof 可选路径，后继预览额外确认四个 principal 路径。旧、新原生 JSONL Writer 与独立 Reader 在 none、zstd 下双向往返四种 source，16 份读取历史的事件与物理 SHA 全部不变，未装配 UserQuestions 生产者。后继实际编译 Gateway 探针记录准确 principal，两个被拒绝效果仍均未入队。

<a id="dev-note"></a>
## 开发备注

无。
