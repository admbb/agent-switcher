import assert from "node:assert/strict";
import test from "node:test";
import { compactAccountLabel } from "../src/lib/accountLabel.ts";

test("remarks and custom names take priority over provider names and email", () => {
  const a = { id: "1", email: "alex@example.com", displayName: "Alex", remark: "  主力账号  " };
  assert.equal(compactAccountLabel(a), "主力账号");
  assert.equal(compactAccountLabel({ ...a, remark: " ", name: "开发 @ 工作" }), "开发 @ 工作");
  assert.equal(compactAccountLabel({ ...a, remark: null }), "Alex");
});

test("shorten full emails only, preserving aliases and the source account", () => {
  const a = { id: "1", email: "alex.dev+work@example.co.uk" };
  assert.equal(compactAccountLabel(a), "alex.dev+work");
  assert.equal(compactAccountLabel({ ...a, name: a.email }), "alex.dev+work");
  assert.equal(compactAccountLabel({ ...a, name: "@alex" }), "@alex");
  assert.equal(compactAccountLabel({ ...a, login: "octocat" }), "octocat");
  assert.equal(a.email, "alex.dev+work@example.co.uk");
  assert.equal(compactAccountLabel({ id: "1" }), "1");
});
