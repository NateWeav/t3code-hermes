import { describe, expect, it } from "vite-plus/test";

import { markdownUrlTransform } from "./chat/markdownUrlTransform";

describe("Hermes markdown images", () => {
  it("allows inline raster images only for image sources", () => {
    const png = "data:image/png;base64,AQID";
    expect(markdownUrlTransform(png, "src")).toBe(png);
    expect(markdownUrlTransform(png, "href")).toBe("");
    expect(
      markdownUrlTransform("data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+", "src"),
    ).toBe("");
  });

  it("rewrites file URLs before the browser tries to load them", () => {
    expect(markdownUrlTransform("file:///tmp/pairing%20qr.png", "src")).toBe(
      "/tmp/pairing%20qr.png",
    );
  });

  it("keeps in-app thread links", () => {
    const threadHref = "t3-thread://v1/env-1/thread-1";
    expect(markdownUrlTransform(threadHref, "href")).toBe(threadHref);
  });
});
