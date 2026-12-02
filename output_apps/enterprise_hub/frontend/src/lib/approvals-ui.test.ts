import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  buildRuleBody,
  canShowDecide,
  pendingCount,
  resourceTypeLabel,
  statusLabel,
  stepProgress,
  validateRuleForm,
} from "./approvals-ui.ts";

test("status and resource labels are Persian; unknown resource types pass through", () => {
  assert.equal(statusLabel("PENDING"), "در انتظار تأیید");
  assert.equal(resourceTypeLabel("policy_change"), "تغییر قاعدهٔ حفاظتی");
  assert.equal(resourceTypeLabel("invoice"), "invoice");
  assert.equal(resourceTypeLabel("custom_x"), "custom_x");
});

test("stepProgress only shows a step while pending", () => {
  assert.match(stepProgress({ status: "PENDING", currentStep: 2, totalSteps: 3 }), /2.*3/);
  assert.equal(stepProgress({ status: "APPROVED", currentStep: 3, totalSteps: 3 }), "-");
});

test("canShowDecide hides the buttons from the requester and for finished requests", () => {
  assert.equal(canShowDecide({ status: "PENDING", requestedBy: "u1" }, "u2"), true);
  assert.equal(canShowDecide({ status: "PENDING", requestedBy: "u1" }, "u1"), false);
  assert.equal(canShowDecide({ status: "APPROVED", requestedBy: "u1" }, "u2"), false);
  assert.equal(canShowDecide({ status: "PENDING", requestedBy: "u1" }, null), false);
});

test("pendingCount counts only pending requests", () => {
  assert.equal(pendingCount([{ status: "PENDING" }, { status: "APPROVED" }, { status: "PENDING" }]), 2);
  assert.equal(pendingCount([]), 0);
});

test("validateRuleForm checks required fields, integers and the min/max order", () => {
  const ok = { resourceType: "invoice", stepOrder: "1", minAmountMinor: "0", maxAmountMinor: "1000", approverRole: "accountant" };
  assert.equal(validateRuleForm(ok), null);
  assert.ok(validateRuleForm({ ...ok, resourceType: " " }));
  assert.ok(validateRuleForm({ ...ok, stepOrder: "0" }));
  assert.ok(validateRuleForm({ ...ok, approverRole: "" }));
  assert.ok(validateRuleForm({ ...ok, minAmountMinor: "1.234" }));
  assert.ok(validateRuleForm({ ...ok, minAmountMinor: "2000" }));
  assert.equal(validateRuleForm({ ...ok, maxAmountMinor: "" }), null);
});

test("rule amounts are typed in rial and sent as minor units", () => {
  const body = buildRuleBody({ resourceType: "invoice", stepOrder: "1", minAmountMinor: "۱٬۰۰۰.5", maxAmountMinor: "", approverRole: "admin" });
  assert.equal(body.minAmountMinor, "100050");
});

test("buildRuleBody omits empty amounts and converts the step to a number", () => {
  assert.deepEqual(
    buildRuleBody({ resourceType: " invoice ", stepOrder: "2", minAmountMinor: "", maxAmountMinor: "500", approverRole: "admin" }),
    { resourceType: "invoice", stepOrder: 2, maxAmountMinor: "50000", approverRole: "admin" },
  );
});
