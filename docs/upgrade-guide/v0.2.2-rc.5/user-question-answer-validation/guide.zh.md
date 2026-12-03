---
kind: upgrade-guide
description: 用户问答的回答必须符合原问题与已提供的选项。
---

# 用户问答的回答校验

[English](guide.md) | 中文

## 变更

`ctx.userQuestions.ask()` 与延期问题的 Remote 方法 `userQuestions/answer` 以 `BAD_ANSWER` 拒绝非法回答批次。不再接受未提供的选项、重复标签或普通单选题的多个选项。固定审批要求恰好选择一个已提供的操作，且不得附带自由文本。既有 Session 记录不变。

## 迁移

1. SDK 或自定义回答方应为每个原问题 ID 返回恰好一个回答项。选项标签应来自原问题；单选题的自由文本使用 `custom`，并将 `selected` 留空。
2. 普通跳过项保留为空 `selected` 且没有 `custom` 的回答项。多选题可以同时包含标签与自由文本。计划审查的反馈可附在单个选项之外，是否批准仍由计划调用方判断。
3. 将 `BAD_ANSWER` 作为提交被拒绝处理，而不是批准；对于仍处于 continued 的问题，提交合法回答。
