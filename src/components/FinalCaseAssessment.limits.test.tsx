/**
 * Source-size limit rules of the earlier assessment's upload. The upload control was retired when the Case Workspace
 * became the only assessment path (its own limits apply there); these pure rules are kept and still tested.
 */
import { describe, expect, it } from "vitest";
import { ASSESSMENT_REQUEST_MAX_BYTES, SOURCE_SET_LIMIT_MESSAGE, SOURCE_SET_NOTICE, sourceRequestBody, sourceUploadProblem, utf8ByteLength } from "../../shared/assessmentLimits";

/** Text whose serialized source request is exactly `bytes` UTF-8 bytes, using 2-byte characters. */
function textForBodyBytes(filename: string, bytes: number): string {
  const overhead = utf8ByteLength(sourceRequestBody(filename, ""));
  const room = bytes - overhead;
  return "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
}

describe("earlier assessment source size limits (pure rules)", () => {
  it("accepts a request of exactly the server's byte limit and rejects one byte more", () => {
    const atLimit = textForBodyBytes("a.txt", ASSESSMENT_REQUEST_MAX_BYTES);
    expect(utf8ByteLength(sourceRequestBody("a.txt", atLimit))).toBe(150000);
    expect(sourceUploadProblem("a.txt", atLimit)).toBeNull();
    const over = atLimit + "a";
    expect(sourceUploadProblem("a.txt", over)).toBe(
      "This document is 150,001 bytes as sent (file name and text); the limit is 150,000 bytes per document. Split the document into several .txt files and add each one to this matter"
    );
  });

  it("counts multi-byte Unicode as UTF-8 bytes, not characters", () => {
    const emoji = "😀".repeat(37500); // 75,000 UTF-16 units, 150,000 bytes
    expect(sourceUploadProblem("a.txt", emoji)).toContain("bytes as sent");
  });

  it("for the character limit, says the matter's total is the limit and does not suggest splitting", () => {
    const message = sourceUploadProblem("a.txt", "a".repeat(75001));
    expect(message).toBe(
      "This document has 75,001 characters. One assessment reads about 75,000 characters in total across all of a matter's documents, so splitting it will not help. Remove pages that are not evidence for this matter, or move them to a separate matter, then add it again"
    );
  });

  it("gives the character message, not split advice, when both limits are exceeded", () => {
    const message = sourceUploadProblem("a.txt", "é".repeat(80000));
    expect(message).toContain("splitting it will not help");
    expect(message).not.toContain("Split the document");
  });

  it("suggests splitting only when the byte limit is the cause", () => {
    const message = sourceUploadProblem("a.txt", "😀".repeat(37500)); // 75,000 characters, 150,000+ bytes
    expect(message).toContain("bytes as sent");
    expect(message).toContain("Split the document into several .txt files and add each one to this matter");
  });

  it("explains the matter-wide limit when the server reports SOURCE_SET_TOO_LARGE", () => {
    expect(SOURCE_SET_LIMIT_MESSAGE).toBe(
      "This matter has more source text than one assessment can read: about 75,000 characters in total, including each document's name, across up to 20 documents. Remove pages that are not evidence for this matter, or move them to a separate matter"
    );
    expect(SOURCE_SET_NOTICE).toBe("One assessment reads about 75,000 characters in total across up to 20 documents in a matter.");
  });

  it("rejects a file name over 255 characters before sending", () => {
    expect(sourceUploadProblem("n".repeat(252) + ".txt", "text")).toContain("256 characters; the limit is 255");
  });

  it("only ever suggests removing pages that are not evidence", () => {
    for (const msg of [sourceUploadProblem("a.txt", "a".repeat(75001)), sourceUploadProblem("a.txt", "😀".repeat(37500)), SOURCE_SET_LIMIT_MESSAGE]) {
      expect(msg).not.toMatch(/shorten|cut|delete/i);
      if (/remove/i.test(msg!)) expect(msg).toContain("Remove pages that are not evidence for this matter");
    }
  });
});
