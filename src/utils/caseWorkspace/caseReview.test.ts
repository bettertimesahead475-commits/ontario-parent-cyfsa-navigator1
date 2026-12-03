import { describe, expect, it } from "vitest";
import { deriveOpenItems, detectPossibleInconsistencies, topicOf, INCONSISTENCY_LABEL, DATE_LABEL, type ReviewItem } from "./caseReview";

const names = new Map([["doc-a", "Synthetic affidavit.txt"], ["doc-b", "Synthetic letter.txt"], ["doc-c", "Synthetic order.txt"]]);
const at = (page: number, paragraph: number | null = null) => ({ page, paragraph });

function item(p: Partial<ReviewItem> & { id: string }): ReviewItem {
  return { kind: "EVENT", title: "", description: "", quote: null, verification: "ANALYZER_ASSERTION", date: null, location: at(1), documentId: "doc-a", ...p };
}

describe("detectPossibleInconsistencies", () => {
  it("flags the same event given different dates in two documents, with both sources and quotes", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Child A taken to place of safety", description: "Child A was taken to a place of safety", date: "2026-03-05", documentId: "doc-a", location: at(3, 2), verification: "VERBATIM_IN_DOCUMENT", quote: "taken to a place of safety on March 5" }),
      item({ id: "2", kind: "EVENT", title: "Child A taken to place of safety", description: "Child A was taken to a place of safety", date: "2026-03-07", documentId: "doc-b", location: at(1, 4), verification: "VERBATIM_IN_DOCUMENT", quote: "taken to a place of safety on March 7" }),
    ];
    const [found] = detectPossibleInconsistencies(items, names);
    expect(found.label).toBe(DATE_LABEL);
    expect(found.topic).toBe("dates");
    expect(found.sides[0]).toMatchObject({ documentName: "Synthetic affidavit.txt", page: 3, paragraph: 2, quote: "taken to a place of safety on March 5" });
    expect(found.sides[1]).toMatchObject({ documentName: "Synthetic letter.txt", page: 1, paragraph: 4, quote: "taken to a place of safety on March 7" });
  });

  it("never labels a difference as a proven contradiction", () => {
    const items = [
      item({ id: "1", kind: "PARTY", title: "Visit with the child", description: "The worker says the parent missed a supervised visit", documentId: "doc-a" }),
      item({ id: "2", kind: "DISPUTED_STATEMENT", title: "Missed supervised visit", description: "The worker says the parent missed the supervised visit", documentId: "doc-b" }),
    ];
    const found = detectPossibleInconsistencies(items, names);
    expect(found.length).toBeGreaterThan(0);
    for (const f of found) {
      expect(f.label).toBe(INCONSISTENCY_LABEL);
      expect(f.label.toLowerCase()).not.toContain("proven");
      expect(f.label.toLowerCase()).not.toContain("contradict");
    }
  });

  it("does not compare two points from the same document", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Child A taken", description: "Child A was taken to a place of safety", date: "2026-03-05", documentId: "doc-a" }),
      item({ id: "2", kind: "EVENT", title: "Child A taken", description: "Child A was taken to a place of safety", date: "2026-03-07", documentId: "doc-a" }),
    ];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("does not flag points that agree on date and quotation", () => {
    const same = { kind: "EVENT", title: "Court hearing held", description: "A court hearing was held on the temporary order", date: "2026-02-10", verification: "VERBATIM_IN_DOCUMENT" as const, quote: "court hearing was held" };
    const items = [item({ id: "1", ...same, documentId: "doc-a" }), item({ id: "2", ...same, documentId: "doc-b" })];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("does not compare points on unrelated topics or with little overlapping wording", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Dentist appointment", description: "Dentist appointment for the child", date: "2026-01-02", documentId: "doc-a" }),
      item({ id: "2", kind: "EVENT", title: "Bus route change", description: "School bus route changed in the spring", date: "2026-05-02", documentId: "doc-b" }),
    ];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("does not compare the same topic about two different named people", () => {
    const items = [
      item({ id: "1", kind: "PARTY", title: "Supervised visit", description: "Joseph was given a supervised visit on Monday", documentId: "doc-a" }),
      item({ id: "2", kind: "PARTY", title: "Supervised visit", description: "Mira was given a supervised visit on Monday", documentId: "doc-b" }),
    ];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("does not treat two different hearings for the same person as one event with conflicting dates", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Court hearing", description: "Court hearing held for Joseph", date: "2026-02-10", documentId: "doc-a" }),
      item({ id: "2", kind: "EVENT", title: "Court hearing", description: "Court hearing adjourned for Joseph to a later date", date: "2026-04-01", documentId: "doc-b" }),
    ];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("finds a date conflict when the same event is dated in different formats in the text", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Joseph placed", description: "Joseph was placed in foster care on 2026-03-05", documentId: "doc-a" }),
      item({ id: "2", kind: "EVENT", title: "Joseph placed", description: "Joseph was placed in foster care on March 7, 2026", documentId: "doc-b" }),
    ];
    const [found] = detectPossibleInconsistencies(items, names);
    expect(found?.label).toBe(DATE_LABEL);
  });

  it("does not flag when only one side states a date", () => {
    const items = [
      item({ id: "1", kind: "EVENT", title: "Joseph placed", description: "Joseph was placed in foster care", documentId: "doc-a" }),
      item({ id: "2", kind: "EVENT", title: "Joseph placed", description: "Joseph was placed in foster care on 2026-03-07", documentId: "doc-b" }),
    ];
    expect(detectPossibleInconsistencies(items, names)).toEqual([]);
  });

  it("gives a stable key for the same pair, however the items are ordered", () => {
    const a = item({ id: "1", kind: "EVENT", title: "Child A taken", description: "Child A was taken to a place of safety", date: "2026-03-05", documentId: "doc-a" });
    const b = item({ id: "2", kind: "EVENT", title: "Child A taken", description: "Child A was taken to a place of safety", date: "2026-03-07", documentId: "doc-b" });
    const k1 = detectPossibleInconsistencies([a, b], names)[0].key;
    const k2 = detectPossibleInconsistencies([b, a], names)[0].key;
    expect(k1).toBe(k2);
  });
});

describe("topicOf", () => {
  it("classifies court orders, supervision and visitation from wording", () => {
    expect(topicOf(item({ id: "1", kind: "PROCEDURAL_CONCERN", title: "Temporary order", description: "The temporary order says the parent shall attend" }))).toBe("court_order");
    expect(topicOf(item({ id: "2", kind: "PROCEDURAL_CONCERN", title: "Supervision", description: "Visits are supervised" }))).toBe("supervision");
    expect(topicOf(item({ id: "3", kind: "PROCEDURAL_CONCERN", title: "Visits", description: "Weekly visit schedule" }))).toBe("visitation");
  });
});

describe("deriveOpenItems", () => {
  const today = "2026-12-01";

  it("keeps court requirements, Society requests and suggested actions visibly separate", () => {
    const items = [
      item({ id: "o", kind: "PROCEDURAL_CONCERN", title: "Temporary order", description: "The temporary order says the parent shall attend parenting classes", documentId: "doc-c" }),
      item({ id: "s", kind: "PROCEDURAL_CONCERN", title: "Request", description: "The CAS worker requested the parent provide the school records", documentId: "doc-b" }),
      item({ id: "g", kind: "SUGGESTED_ACTION", title: "Check", description: "Ask for the full file", documentId: "doc-a" }),
    ];
    const open = deriveOpenItems(items, names, today);
    const byId = Object.fromEntries(open.map(o => [o.itemId, o.source]));
    expect(byId.o).toBe("court_order");
    expect(byId.s).toBe("society_request");
    expect(byId.g).toBe("suggested_action");
  });

  it("marks a deadline as upcoming only when it is on or after today", () => {
    const items = [
      item({ id: "f", kind: "EVIDENCE_TO_GATHER", title: "Records", description: "The report is due on 2027-01-15", documentId: "doc-a" }),
      item({ id: "p", kind: "EVIDENCE_TO_GATHER", title: "Records", description: "The report was due on 2026-02-01", documentId: "doc-a" }),
    ];
    const open = deriveOpenItems(items, names, today);
    expect(open.find(o => o.itemId === "f")).toMatchObject({ dueDate: "2027-01-15", upcoming: true });
    expect(open.find(o => o.itemId === "p")).toMatchObject({ dueDate: "2026-02-01", upcoming: false });
  });

  it("never adds an open item because a later document is silent on a matter", () => {
    const earlier = item({ id: "e", kind: "PROCEDURAL_CONCERN", title: "Records", description: "The worker requested the parent provide the medical records", documentId: "doc-a" });
    const laterSilent = item({ id: "l", kind: "EVENT", title: "Hearing", description: "A hearing was held", date: "2026-06-01", documentId: "doc-c" });
    const withoutLater = deriveOpenItems([earlier], names, today).map(o => o.itemId);
    const withLater = deriveOpenItems([earlier, laterSilent], names, today).map(o => o.itemId);
    expect(withLater).toEqual(withoutLater);
  });

  it("keeps the parent's status with the point, and defaults to none", () => {
    const items = [
      item({ id: "x", kind: "QUESTION_FOR_LAWYER", title: "Q", description: "Can the order be varied?", documentId: "doc-a", parentStatus: "disputed" }),
      item({ id: "y", kind: "QUESTION_FOR_LAWYER", title: "Q2", description: "What is the deadline to respond?", documentId: "doc-a" }),
    ];
    const open = deriveOpenItems(items, names, today);
    expect(open.find(o => o.itemId === "x")?.parentStatus).toBe("disputed");
    expect(open.find(o => o.itemId === "y")?.parentStatus).toBeNull();
  });
});
