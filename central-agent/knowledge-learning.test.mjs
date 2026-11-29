import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeVerifiedKnowledge, saveVerifiedKnowledge, searchVerifiedKnowledge, approvePendingKnowledge } from "./knowledge-learning.mjs";

const valid = {
  title: "Cloudflare Worker authentication fix",
  problem: "Owner-only route returned an unauthorized response.",
  solution: "Validate the owner session before reading private knowledge.",
  sources: [{ title: "Cloudflare Workers docs", url: "https://developers.cloudflare.com/workers/" }],
  testsPassed: true,
  testSummary: "Focused unit tests passed.",
  testEvidence: ["node --test central-agent/knowledge-learning.test.mjs: PASS"],
  confidence: 0.9,
  limitations: "Mock D1 only; production not verified.",
  reuseInstructions: "Re-run route-specific auth tests before reuse."
};

test("caller-supplied PASS and text evidence can only create pending knowledge", () => {
  const result = normalizeVerifiedKnowledge(valid);
  assert.equal(result.ok, true);
  assert.equal(result.record.status, "pending_owner_verification");
  assert.equal(result.record.verified, false);
  assert.equal(normalizeVerifiedKnowledge({ ...valid, testsPassed: false }).error, "VERIFIED_TEST_EVIDENCE_REQUIRED");
  assert.equal(normalizeVerifiedKnowledge({ ...valid, testEvidence: [] }).error, "VERIFIED_TEST_EVIDENCE_REQUIRED");
  assert.equal(normalizeVerifiedKnowledge({ ...valid, sources: [{ url: "http://example.com" }] }).error, "HTTPS_SOURCE_REQUIRED");
});

test("normalization redacts credential-like text and rejects missing core fields", () => {
  const result = normalizeVerifiedKnowledge({ ...valid, solution: "Use api_key=secret-value only server-side" });
  assert.equal(result.ok, true);
  assert.match(result.record.solution, /\[REDACTED\]/);
  assert.equal(normalizeVerifiedKnowledge({ ...valid, title: "" }).error, "TITLE_PROBLEM_SOLUTION_REQUIRED");
});

function mockDb() {
  const state = { pendingInserted: null, verifiedInserted: false, promoted: false, deletedPending: false, noPending: false, schemaCalls: 0, query: null, batchCalls: 0, failDelete: false };
  return {
    state,
    async batch(statements) {
      state.batchCalls++;
      const before = { ...state };
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        return results;
      } catch (error) {
        Object.assign(state, before);
        throw error;
      }
    },
    prepare(sql) {
      return {
        bind(...args) { this.args = args; return this; },
        async run() {
          if (sql.includes("DELETE FROM pending_knowledge") && state.failDelete) throw new Error("SIMULATED_DELETE_FAILURE");
          if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) { state.schemaCalls++; return { meta: { changes: 0 } }; }
          if (sql.includes("INSERT INTO pending_knowledge")) { state.pendingInserted = this.args; return { meta: { changes: 1 } }; }
          if (sql.includes("INSERT OR IGNORE INTO verified_knowledge")) { state.verifiedInserted = true; state.promoted = true; return { meta: { changes: 1 } }; }
          if (sql.includes("DELETE FROM pending_knowledge")) { state.deletedPending = true; return { meta: { changes: 1 } }; }
          if (sql.includes("INSERT INTO verified_knowledge")) { state.verifiedInserted = true; return { meta: { changes: 1 } }; }
          throw new Error("Unexpected SQL");
        },
        async first() {
          if (state.noPending) return null;
          return { id: this.args?.[0] || "pending-1", title: valid.title, problem: valid.problem, solution: valid.solution,
            sourcesJson: JSON.stringify(valid.sources), testSummary: valid.testSummary,
            testEvidenceJson: JSON.stringify(valid.testEvidence), confidence: 0.9,
            limitations: valid.limitations, reuseInstructions: valid.reuseInstructions,
            createdAt: "2026-11-01T00:00:00.000Z" };
        },
        async all() {
          state.query = { sql, args: this.args };
          return { results: [{
            id: "saved-1", title: valid.title, problem: valid.problem, solution: valid.solution,
            sourcesJson: JSON.stringify(valid.sources), testSummary: valid.testSummary,
            testEvidenceJson: JSON.stringify(valid.testEvidence), confidence: 0.9,
            limitations: valid.limitations, reuseInstructions: valid.reuseInstructions,
            status: "verified", createdAt: "2026-10-29T00:00:00.000Z", updatedAt: "2026-10-29T00:00:00.000Z"
          }] };
        }
      };
    }
  };
}

test("save persists unverified submissions only in the pending owner queue", async () => {
  const db = mockDb();
  const result = await saveVerifiedKnowledge(db, valid);
  assert.equal(result.ok, true);
  assert.equal(result.record.status, "pending_owner_verification");
  assert.equal(db.state.pendingInserted[0].length > 0, true);
  assert.equal(db.state.pendingInserted[1], valid.title);
  assert.equal(db.state.verifiedInserted, false);
});

test("retrieval searches only owner-scoped verified records and returns evidence", async () => {
  const db = mockDb();
  const result = await searchVerifiedKnowledge(db, "Cloudflare authentication", 100);
  assert.equal(result.ok, true);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].status, "verified");
  assert.equal(result.records[0].testEvidence.length, 1);
  assert.match(db.state.query.sql, /owner_scope = 'owner' AND status = 'verified'/);
  assert.equal(db.state.query.args.at(-1), 20);
});

test("private GPT Action OpenAPI contract exposes only the protected knowledge endpoint", () => {
  const specPath = new URL("../openapi/redultron-learning-action.json", import.meta.url);
  const spec = JSON.parse(readFileSync(fileURLToPath(specPath), "utf8"));
  assert.deepEqual(spec.security, [{ BearerAuth: [] }]);
  assert.ok(spec.paths["/api/learning/knowledge"].get);
  assert.ok(spec.paths["/api/learning/knowledge"].post);
  assert.equal(spec.components.securitySchemes.BearerAuth.in, "header");
  assert.equal(spec.components.securitySchemes.BearerAuth.name, "Authorization");
  assert.equal(spec.components.schemas.KnowledgeInput.properties.testsPassed.const, true);
  assert.equal(spec.components.schemas.KnowledgeInput.properties.sources.minItems, 1);
});

test("knowledge promotion requires an explicit owner approval signal", async () => {
  const db = mockDb();
  const result = await approvePendingKnowledge(db, "pending-1", { ownerAuthenticated: false, approvalPhrase: "APPROVE_KNOWLEDGE" });
  assert.equal(result.ok, false);
  assert.equal(result.error, "OWNER_APPROVAL_REQUIRED");
  assert.equal(db.state.promoted, false);
});

test("owner approval promotes one pending record and removes it from pending queue", async () => {
  const db = mockDb();
  const result = await approvePendingKnowledge(db, "pending-1", { ownerAuthenticated: true, approvalPhrase: "APPROVE_KNOWLEDGE" });
  assert.equal(result.ok, true);
  assert.equal(result.record.status, "verified");
  assert.equal(result.record.verified, true);
  assert.equal(db.state.promoted, true);
  assert.equal(db.state.deletedPending, true);
});

test("approval refuses missing or repeated pending records", async () => {
  const db = mockDb();
  db.state.noPending = true;
  const result = await approvePendingKnowledge(db, "missing-record-0001", { ownerAuthenticated: true, approvalPhrase: "APPROVE_KNOWLEDGE" });
  assert.equal(result.ok, false);
  assert.equal(result.error, "PENDING_KNOWLEDGE_NOT_FOUND");
  assert.equal(db.state.promoted, false);
});


test("owner approval promotes and removes the pending record in one D1 batch", async () => {
  const db = mockDb();
  const result = await approvePendingKnowledge(db, "pending-1", {
    ownerAuthenticated: true,
    approvalPhrase: "APPROVE_KNOWLEDGE"
  });
  assert.equal(result.ok, true);
  assert.equal(db.state.batchCalls, 1, "promotion and pending cleanup must share one D1 batch");
  assert.equal(db.state.promoted, true);
  assert.equal(db.state.deletedPending, true);
});

test("owner approval rolls back promotion when pending cleanup fails", async () => {
  const db = mockDb();
  db.state.failDelete = true;
  const result = await approvePendingKnowledge(db, "pending-1", {
    ownerAuthenticated: true,
    approvalPhrase: "APPROVE_KNOWLEDGE"
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "LEARNING_PROMOTION_FAILED");
  assert.equal(db.state.batchCalls, 1);
  assert.equal(db.state.verifiedInserted, false, "failed cleanup must not leave a verified copy");
  assert.equal(db.state.promoted, false);
  assert.equal(db.state.deletedPending, false);
});

test("owner approval fails closed when D1 batch support is unavailable", async () => {
  const db = mockDb();
  db.batch = undefined;
  const result = await approvePendingKnowledge(db, "pending-1", {
    ownerAuthenticated: true,
    approvalPhrase: "APPROVE_KNOWLEDGE"
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "LEARNING_STORAGE_UNAVAILABLE");
  assert.equal(db.state.promoted, false);
});

test("learning operations do not execute schema DDL at request time", async () => {
  const db = mockDb();

  const saved = await saveVerifiedKnowledge(db, valid);
  const searched = await searchVerifiedKnowledge(db, "Cloudflare authentication");
  const approved = await approvePendingKnowledge(db, "pending-1", {
    ownerAuthenticated: true,
    approvalPhrase: "APPROVE_KNOWLEDGE"
  });

  assert.equal(saved.ok, true);
  assert.equal(searched.ok, true);
  assert.equal(approved.ok, true);
  assert.equal(db.state.schemaCalls, 0, "D1 schema must be provisioned only by the approved migration workflow");
});
