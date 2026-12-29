import { afterEach, expect, it, vi } from "vitest";
import { warmUp } from "../src/warm";

afterEach(() => {
  vi.restoreAllMocks();
});

// A broken warm-up only makes the connector slower, so nothing else would notice.
it("gets an answer from every tool without anything Cloudflare blocks at startup", async () => {
  const blocked = () => {
    throw new Error("Not allowed at startup");
  };
  vi.spyOn(globalThis, "setTimeout").mockImplementation(blocked as never);
  vi.spyOn(globalThis, "setInterval").mockImplementation(blocked as never);
  vi.spyOn(globalThis, "fetch").mockImplementation(blocked);
  vi.spyOn(crypto, "randomUUID").mockImplementation(blocked);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(blocked);
  vi.spyOn(Date, "now").mockReturnValue(0);

  const replies = await warmUp();
  vi.restoreAllMocks();
  expect(replies).toHaveLength(7);
  for (const reply of replies) {
    expect(reply).toHaveProperty("result");
    expect(reply).not.toHaveProperty("result.isError", true);
  }
});
