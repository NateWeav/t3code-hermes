import { describe, expect, it } from "vite-plus/test";

import {
  newX86SimDeviceHost,
  parseX86SimShareUrl,
  updateX86SimDeviceHosts,
  x86simDeviceHostProblem,
} from "./x86simDeviceHostsSettings.logic";

describe("x86simDeviceHostsSettings.logic", () => {
  it("splits pasted x86sim share links into hub origin and token", () => {
    expect(parseX86SimShareUrl("http://127.0.0.1:7380/?t=abc123")).toEqual({
      hubUrl: "http://127.0.0.1:7380",
      token: "abc123",
    });
    expect(parseX86SimShareUrl("https://triton.tailnet.ts.net/devices#t=xyz789")).toEqual({
      hubUrl: "https://triton.tailnet.ts.net",
      token: "xyz789",
    });
    expect(parseX86SimShareUrl("http://127.0.0.1:7380")).toBeNull();
    expect(parseX86SimShareUrl("not a url")).toBeNull();
  });

  it("validates label and hub origin", () => {
    const valid = { ...newX86SimDeviceHost("triton"), hubUrl: "http://127.0.0.1:7380" };
    expect(x86simDeviceHostProblem(valid)).toBeNull();
    expect(x86simDeviceHostProblem({ ...valid, label: "   " })).toContain("label");
    expect(x86simDeviceHostProblem({ ...valid, hubUrl: "http://127.0.0.1:7380/extra" })).toContain(
      "origin",
    );
  });

  it("preserves each environment's saved token when keepToken is set", () => {
    const existing = {
      ...newX86SimDeviceHost("triton"),
      hubUrl: "http://127.0.0.1:7380",
      token: "saved-token",
    };
    const edited = { ...existing, label: "Triton Linux", token: "••••••" };
    expect(updateX86SimDeviceHosts([existing], edited, false, true)).toEqual([
      { ...edited, token: "saved-token" },
    ]);
    expect(updateX86SimDeviceHosts([], edited, false, true)).toEqual([{ ...edited, token: "" }]);
    expect(updateX86SimDeviceHosts([existing], edited, true)).toEqual([]);
  });
});
