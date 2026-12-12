import { describe, expect, it } from "vitest";
import { handleCaseActionWorkspace, isCaseActionsPath } from "../functions/api/_case-actions-handler";
import { onRequest as mattersOnRequest } from "../functions/api/matters/[[path]]";

const ENV = {
  FIREBASE_PROJECT_ID: "cyfsa-synthetic-test",
  STAGING_SUPABASE_URL: "https://nxfhvebzzobegubefcda.supabase.co",
  STAGING_SUPABASE_SERVICE_ROLE_KEY: "test-key-not-real",
};

const MATTER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_MATTER_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQ_ID = "33333333-3333-4333-8333-333333333333";
const ACTION_ID = "44444444-4444-4444-8444-444444444444";
const LINK_ID = "55555555-5555-4555-8555-555555555555";
const DOC_ID = "66666666-6666-4666-8666-666666666666";

const verifiedAuth = async () => ({
  status: "verified" as const,
  uid: "firebase-uid-synthetic-parent",
  email: "parent@synthetic.test",
  emailVerified: true,
});

const deniedAuth = async () => ({ status: "denied" as const });

function makeReq(path: string, method = "GET", body?: unknown) {
  return new Request("https://cyfsanavigator.com" + path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Cloudflare Pages Functions /api/matters/:matterId/case-actions/*", () => {
  it("recognizes case-actions paths and routes them through matters/[[path]].ts even when MATTER_ACCESS_ENABLED is off", async () => {
    expect(isCaseActionsPath(`/api/matters/${MATTER_ID}/case-actions/requirements`)).toBe(true);
    expect(isCaseActionsPath(`/api/matters/${MATTER_ID}/access-grants`)).toBe(false);

    // Unauthenticated call through matters/[[path]].ts returns 401 (not 404!) for case-actions
    const res = await mattersOnRequest({
      request: makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`),
      env: { ...ENV, MATTER_ACCESS_ENABLED: "false" },
    });
    expect(res.status).toBe(401);

    // Access grants remain gated to 404 when MATTER_ACCESS_ENABLED is off
    const grantRes = await mattersOnRequest({
      request: makeReq(`/api/matters/${MATTER_ID}/access-grants`, "POST", {}),
      env: { ...ENV, MATTER_ACCESS_ENABLED: "false" },
    });
    expect(grantRes.status).toBe(404);
  });

  it("fails closed with 401 when unauthenticated and 403 when caller is not a matter member", async () => {
    const unauth = await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`), ENV, {
      authenticate: deniedAuth,
    });
    expect(unauth.status).toBe(401);

    const nonMemberFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/accounts")) {
        return Response.json([{ id: ACCOUNT_ID, status: "active", primary_role: "parent" }]);
      }
      if (url.includes("/rest/v1/navigator_matter_members")) {
        return Response.json([]);
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    const forbidden = await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`), ENV, {
      authenticate: verifiedAuth,
      fetcher: nonMemberFetch,
    });
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as any).code).toBe("UNAUTHORIZED");
  });

  it("uses redirect: 'manual' and fails closed on 3xx upstream redirects", async () => {
    let seenRedirect: RequestRedirect | undefined;
    const redirectFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/leak" } });
    }) as unknown as typeof fetch;

    const res = await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`), ENV, {
      authenticate: verifiedAuth,
      fetcher: redirectFetch,
    });
    expect(seenRedirect).toBe("manual");
    expect(res.status).toBe(503);
  });

  it("lists requirements with validated filters, computes isOverdue, and strips lawyer_notes for OWNER but keeps them for REVIEWER", async () => {
    const seenUrls: string[] = [];
    const buildFetcher = (role: "OWNER" | "REVIEWER") =>
      (async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("/rest/v1/accounts")) {
          return Response.json([{ id: ACCOUNT_ID, status: "active", primary_role: "parent" }]);
        }
        if (url.includes("/rest/v1/navigator_matter_members")) {
          return Response.json([{ role }]);
        }
        if (url.includes("/rest/v1/navigator_case_requirements")) {
          return Response.json([
            {
              id: REQ_ID,
              matter_id: MATTER_ID,
              title: "Complete parenting course",
              authority_type: "CAS_REQUESTED",
              review_state: "CONFIRMED",
              completion_state: "NOT_STARTED",
              due_at: "2020-01-01T00:00:00.000Z",
              lawyer_notes: "Privileged strategy note",
            },
          ]);
        }
        return Response.json([]);
      }) as unknown as typeof fetch;

    const ownerRes = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements?authorityType=CAS_REQUESTED&reviewState=CONFIRMED`),
      ENV,
      { authenticate: verifiedAuth, fetcher: buildFetcher("OWNER") },
    );
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as any[];
    expect(ownerBody).toHaveLength(1);
    expect(ownerBody[0].isOverdue).toBe(true);
    expect(ownerBody[0].lawyer_notes).toBeUndefined();
    expect(seenUrls.some(u => u.includes("authority_type=eq.CAS_REQUESTED") && u.includes("review_state=eq.CONFIRMED"))).toBe(true);

    const reviewerRes = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`),
      ENV,
      { authenticate: verifiedAuth, fetcher: buildFetcher("REVIEWER") },
    );
    expect(reviewerRes.status).toBe(200);
    const reviewerBody = (await reviewerRes.json()) as any[];
    expect(reviewerBody[0].lawyer_notes).toBe("Privileged strategy note");
  });

  it("rejects invalid UUIDs and invalid filter enum values with 400", async () => {
    const baseFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/accounts")) return Response.json([{ id: ACCOUNT_ID, status: "active", primary_role: "parent" }]);
      if (url.includes("/rest/v1/navigator_matter_members")) return Response.json([{ role: "OWNER" }]);
      return Response.json([]);
    }) as unknown as typeof fetch;

    const badMatter = await handleCaseActionWorkspace(makeReq("/api/matters/not-a-uuid/case-actions/requirements"), ENV, {
      authenticate: verifiedAuth,
      fetcher: baseFetch,
    });
    expect(badMatter.status).toBe(400);

    const badFilter = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements?authorityType=DROP_TABLE`),
      ENV,
      { authenticate: verifiedAuth, fetcher: baseFetch },
    );
    expect(badFilter.status).toBe(400);
  });

  it("supports create, inspect, confirm, dispute, actions, evidence link (with cross-matter rejection) and unlink", async () => {
    const calls: { method: string; url: string; body?: any }[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url.includes("/rest/v1/accounts")) return Response.json([{ id: ACCOUNT_ID, status: "active", primary_role: "parent" }]);
      if (url.includes("/rest/v1/navigator_matter_members")) return Response.json([{ role: "OWNER" }]);
      if (url.includes("/rest/v1/navigator_events")) return new Response(null, { status: 204 });

      if (url.includes("/rest/v1/navigator_documents")) {
        // Cross-matter document check
        return Response.json([{ id: DOC_ID, matter_id: OTHER_MATTER_ID }]);
      }
      if (url.includes("/rest/v1/navigator_case_requirements") && method === "POST") {
        return Response.json([{ id: REQ_ID, matter_id: MATTER_ID, title: body.title, authority_type: body.authority_type, review_state: body.review_state }]);
      }
      if (url.includes("/rest/v1/navigator_case_requirements") && method === "GET") {
        return Response.json([{ id: REQ_ID, matter_id: MATTER_ID, title: "Parenting class", completion_state: "NOT_STARTED", due_at: null, lawyer_notes: "hidden" }]);
      }
      if (url.includes("/rest/v1/navigator_case_requirements") && method === "PATCH") {
        return Response.json([{ id: REQ_ID, matter_id: MATTER_ID, ...body }]);
      }
      if (url.includes("/rest/v1/navigator_case_actions") && method === "POST") {
        return Response.json([{ id: ACTION_ID, matter_id: MATTER_ID, requirement_id: REQ_ID, title: body.title, status: "PENDING" }]);
      }
      if (url.includes("/rest/v1/navigator_case_actions") && method === "PATCH") {
        return Response.json([{ id: ACTION_ID, matter_id: MATTER_ID, status: body.status }]);
      }
      if (url.includes("/rest/v1/navigator_case_actions") && method === "GET") {
        return Response.json([{ id: ACTION_ID, matter_id: MATTER_ID, requirement_id: REQ_ID, status: "PENDING" }]);
      }
      if (url.includes("/rest/v1/navigator_action_evidence_links") && method === "POST") {
        return Response.json([{ id: LINK_ID, matter_id: MATTER_ID, requirement_id: REQ_ID, title: body.title }]);
      }
      if (url.includes("/rest/v1/navigator_action_evidence_links") && method === "GET") {
        return Response.json([{ id: LINK_ID, matter_id: MATTER_ID, requirement_id: REQ_ID }]);
      }
      if (url.includes("/rest/v1/navigator_action_evidence_links") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return Response.json([]);
    }) as unknown as typeof fetch;

    // Cross-matter document reference must be rejected (400 INVALID_REFERENCE)
    const crossMatter = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`, "POST", {
        title: "Cross matter test",
        authorityType: "PARENT_CREATED",
        sourceDocumentId: DOC_ID,
      }),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );
    expect(crossMatter.status).toBe(400);

    // Create requirement
    const created = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements`, "POST", {
        title: "Parenting class",
        authorityType: "PARENT_CREATED",
      }),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );
    expect(created.status).toBe(200);

    // Inspect requirement
    const inspected = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements/${REQ_ID}`),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );
    expect(inspected.status).toBe(200);
    const inspectedBody = (await inspected.json()) as any;
    expect(inspectedBody.actions).toHaveLength(1);
    expect(inspectedBody.evidenceLinks).toHaveLength(1);
    expect(inspectedBody.lawyer_notes).toBeUndefined();

    // Confirm + Dispute
    expect(
      (await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements/${REQ_ID}/confirm`, "POST"), ENV, { authenticate: verifiedAuth, fetcher })).status,
    ).toBe(200);
    expect(
      (await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements/${REQ_ID}/dispute`, "POST", { disputeType: "NO_LEGAL_AUTHORITY", disputeNote: "Not in order" }), ENV, { authenticate: verifiedAuth, fetcher })).status,
    ).toBe(200);

    // Action create + complete + reopen
    expect(
      (await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements/${REQ_ID}/actions`, "POST", { title: "Register online" }), ENV, { authenticate: verifiedAuth, fetcher })).status,
    ).toBe(200);
    expect(
      (await handleCaseActionWorkspace(makeReq(`/api/matters/${MATTER_ID}/case-actions/actions/${ACTION_ID}/complete`, "POST"), ENV, { authenticate: verifiedAuth, fetcher })).status,
    ).toBe(200);

    // Evidence attach + auto-promote NOT_STARTED -> IN_PROGRESS + unlink
    const linked = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/requirements/${REQ_ID}/evidence`, "POST", {
        title: "Certificate PDF",
        evidenceType: "COMPLETION_CERTIFICATE",
      }),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );
    expect(linked.status).toBe(200);
    expect(calls.some(c => c.method === "PATCH" && c.url.includes("navigator_case_requirements") && c.body?.completion_state === "IN_PROGRESS")).toBe(true);

    const unlinked = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/evidence/${LINK_ID}`, "DELETE"),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );
    expect(unlinked.status).toBe(200);
    expect(((await unlinked.json()) as any).success).toBe(true);
  });

  it("enforces analyzer-extract legal invariants (PROPOSED only, verified quote, CAS downgrade, deduplication)", async () => {
    const insertedRows: any[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.includes("/rest/v1/accounts")) return Response.json([{ id: ACCOUNT_ID, status: "active", primary_role: "parent" }]);
      if (url.includes("/rest/v1/navigator_matter_members")) return Response.json([{ role: "OWNER" }]);
      if (url.includes("/rest/v1/navigator_documents")) return Response.json([{ id: DOC_ID, matter_id: MATTER_ID }]);
      if (url.includes("/rest/v1/navigator_case_requirements") && method === "GET") return Response.json([]);
      if (url.includes("/rest/v1/navigator_case_requirements") && method === "POST") {
        const row = { id: REQ_ID, ...body };
        insertedRows.push(row);
        return Response.json([row]);
      }
      if (url.includes("/rest/v1/navigator_events")) return new Response(null, { status: 204 });
      return Response.json([]);
    }) as unknown as typeof fetch;

    const res = await handleCaseActionWorkspace(
      makeReq(`/api/matters/${MATTER_ID}/case-actions/analyzer-extract`, "POST", {
        documentId: DOC_ID,
        documentText: "Page 2: The CAS worker requested that the parent complete an anger management program by 2026-12-30.",
        candidates: [
          {
            title: "Complete anger management",
            proposedAuthorityType: "COURT_ORDERED",
            sourceDocumentId: DOC_ID,
            sourcePageNumber: 2,
            sourceExactQuote: "The CAS worker requested that the parent complete an anger management program",
            explicitDueDate: "2026-12-30",
          },
          {
            title: "Duplicate anger management",
            proposedAuthorityType: "CAS_REQUESTED",
            sourceDocumentId: DOC_ID,
            sourcePageNumber: 2,
            sourceExactQuote: "The CAS worker requested that the parent complete an anger management program",
          },
          {
            title: "Fabricated quote candidate",
            proposedAuthorityType: "COURT_ORDERED",
            sourceDocumentId: DOC_ID,
            sourcePageNumber: 2,
            sourceExactQuote: "This quote does not appear in the synthetic document",
          },
        ],
      }),
      ENV,
      { authenticate: verifiedAuth, fetcher },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.extractedCount).toBe(1);
    expect(body.skippedDuplicates).toBe(1);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].review_state).toBe("PROPOSED");
    expect(insertedRows[0].authority_type).toBe("CAS_REQUESTED"); // Downgraded from COURT_ORDERED
    expect(insertedRows[0].source_page_number).toBe(2);
    expect(insertedRows[0].due_at).toBe("2026-12-30T00:00:00.000Z");
  });
});
