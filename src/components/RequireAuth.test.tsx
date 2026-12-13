/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RequireAuth from "./RequireAuth";

const { auth, signInMinimal, onAuthStateChanged } = vi.hoisted(() => ({
  auth: { currentUser: null as { uid: string } | null, app: { options: { projectId: "live" } } },
  signInMinimal: vi.fn(),
  onAuthStateChanged: vi.fn(),
}));

vi.mock("../utils/firebase", () => ({ auth, signInMinimal }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged, signInWithEmailAndPassword: vi.fn() }));

let publish: (user: { uid: string } | null) => void;
beforeEach(() => {
  vi.resetAllMocks();
  auth.currentUser = null;
  onAuthStateChanged.mockImplementation((_auth, next) => {
    publish = next;
    return () => {};
  });
});
afterEach(cleanup);

function openGate() {
  render(<RequireAuth><div>Analyzer contents</div></RequireAuth>);
  act(() => publish(null));
  return screen.getByRole("button", { name: "Sign in with Google" });
}

describe("protected route sign-in recovery", () => {
  it("opens with the confirmed Google session even when the auth observer is delayed", async () => {
    signInMinimal.mockImplementation(async () => (auth.currentUser = { uid: "account-a" }));
    fireEvent.click(openGate());
    expect(await screen.findByText("Analyzer contents")).toBeTruthy();
    auth.currentUser = null;
    act(() => publish(null));
    expect(screen.queryByText("Analyzer contents")).toBeNull();
  });

  it("does not mount private content for a returned credential Firebase has already cleared", async () => {
    signInMinimal.mockResolvedValue({ uid: "signed-out-account" });
    fireEvent.click(openGate());
    expect((await screen.findByRole("alert")).textContent).toMatch(/active session/i);
    expect(screen.queryByText("Analyzer contents")).toBeNull();
  });

  it("helps recover from browser storage errors without echoing the error payload", async () => {
    signInMinimal.mockRejectedValue({ code: "auth/web-storage-unsupported", message: "private diagnostic detail" });
    fireEvent.click(openGate());
    expect((await screen.findByRole("alert")).textContent).toMatch(/blocking the storage/i);
    expect(screen.queryByText(/private diagnostic detail/)).toBeNull();
  });

  it("does not wait for the observer when Firebase already has a signed-in user", () => {
    auth.currentUser = { uid: "account-a" };
    render(<RequireAuth><div>Analyzer contents</div></RequireAuth>);
    expect(screen.getByText("Analyzer contents")).toBeTruthy();
  });

  it("re-verifies auth on persisted bfcache pageshow so back navigation never exposes a signed-out user's view", () => {
    auth.currentUser = { uid: "account-a" };
    render(<RequireAuth><div>Analyzer contents</div></RequireAuth>);
    expect(screen.getByText("Analyzer contents")).toBeTruthy();
    auth.currentUser = null;
    const pageShow = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(pageShow, "persisted", { value: true });
    act(() => { window.dispatchEvent(pageShow); });
    expect(screen.queryByText("Analyzer contents")).toBeNull();
    expect(screen.getByRole("heading", { name: "Sign in to continue" })).toBeTruthy();
  });
});
