import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../shared/sha256";

const node = (s: string) => createHash("sha256").update(s).digest("hex");

describe("pure-JS sha256Hex (Pages Functions have no Node crypto)", () => {
  it("matches the FIPS 180-4 test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  it("is byte-identical to node:crypto across lengths (padding boundaries) and non-ASCII text", () => {
    const samples = ["é", "Ontario — CYFSA s. 74(2)", "‘quoted’ “text” 🙂", "a".repeat(1000)];
    for (let n = 0; n <= 200; n++) samples.push("x".repeat(n));
    for (const s of samples) expect(sha256Hex(s)).toBe(node(s));
  });

  it("matches node:crypto on a realistic fingerprint payload", () => {
    const payload = JSON.stringify({ dependencies: [{ id: "doc-1", version: 3 }], data: { chronology: [{ date: "2026-03-04", event: "Visit." }] } });
    expect(sha256Hex(payload)).toBe(node(payload));
  });

  it("m2a-deterministic no longer imports Node's crypto (bare or node: prefixed)", () => {
    const src = readFileSync("shared/m2a-deterministic.ts", "utf8");
    expect(src).not.toMatch(/from ['"](node:)?crypto['"]/);
  });
});
