import assert from "node:assert/strict";
import test from "node:test";
import {
  createKnowledgeGate,
  KNOWLEDGE_REQUESTED_MARK,
  messageText,
  withoutKnowledgeMark,
} from "./knowledge-gate.mjs";

test("lookup runs until the session is switched off", () => {
  const gate = createKnowledgeGate();
  assert.equal(gate.refusal("s", "knowledge_search", {}), undefined);
  gate.setMode("s", "off");
  for (const tool of ["knowledge_search", "knowledge_read", "document_search", "document_read"]) {
    assert.match(gate.refusal("s", tool, {}), /knowledge_disabled/);
  }
  assert.equal(gate.refusal("s", "read", { path: "a.md" }), undefined);
  assert.equal(gate.refusal("other", "knowledge_search", {}), undefined);
});

test("the CLI is not a way around it", () => {
  const gate = createKnowledgeGate();
  gate.setMode("s", "off");
  assert.ok(gate.refusal("s", "bash", { command: "amuxd knowledge search 年假" }));
  assert.ok(gate.refusal("s", "bash", { command: "amuxd knowledge documents read x" }));
  assert.equal(gate.refusal("s", "bash", { command: "amuxd knowledge propose --title x" }), undefined);
});

test("@知识库 opens it for one turn", () => {
  const gate = createKnowledgeGate();
  gate.setMode("s", "off");
  gate.onUserMessage("s", `年假怎么请\n\n${KNOWLEDGE_REQUESTED_MARK} The user asked`);
  assert.equal(gate.refusal("s", "knowledge_search", {}), undefined);
  gate.onUserMessage("s", "谢谢");
  assert.ok(gate.refusal("s", "knowledge_search", {}));
});

test("a message steered into a running turn counts too", () => {
  const gate = createKnowledgeGate();
  gate.setMode("s", "off");
  gate.onUserMessage("s", "写个总结");
  const steered = {
    role: "user",
    content: [
      { type: "text", text: `查年假\n\n${KNOWLEDGE_REQUESTED_MARK} x` },
      { type: "image", data: "" },
    ],
  };
  gate.onUserMessage("s", messageText(steered));
  assert.equal(gate.refusal("s", "knowledge_search", {}), undefined);
  gate.onUserMessage("s", messageText({ role: "user", content: "算了" }));
  assert.ok(gate.refusal("s", "knowledge_search", {}));
});

test("an unknown mode does not switch a session back on", () => {
  const gate = createKnowledgeGate();
  gate.setMode("s", "off");
  gate.setMode("s", null);
  assert.equal(gate.isOff("s"), true);
});

test("the marker is stripped for titles", () => {
  assert.equal(withoutKnowledgeMark(`年假\n\n${KNOWLEDGE_REQUESTED_MARK} x`), "年假");
  assert.equal(withoutKnowledgeMark("年假"), "年假");
});
