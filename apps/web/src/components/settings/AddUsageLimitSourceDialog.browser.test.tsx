import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { UsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("UsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    const saveHub = vi.fn(async () => true);
    const onClose = vi.fn();
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: "cliproxy", saved: null }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="Local"
        sources={{}}
        saveHub={saveHub}
        onClose={onClose}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(saveHub).toHaveBeenCalledExactlyOnceWith({
      url: "https://hub.example.ts.net:8318",
      managementKey: "secret-key",
      label: "",
      enabled: true,
    });
  });

  it("leaves the key out when only a hub's name changes", async () => {
    const id = UsageLimitSourceId.make("https://hub.test");
    const source = {
      kind: "cliproxy" as const,
      url: "https://hub.test",
      managementKey: "stored-marker",
      enabled: true,
    };
    const saveHub = vi.fn(async () => true);
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: "cliproxy", saved: { id, source } }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="Local"
        sources={{ [id]: source }}
        saveHub={saveHub}
        onClose={vi.fn()}
      />,
    );

    await userEvent.type(page.getByLabelText("Name (optional)"), "Pool{Enter}");

    await vi.waitFor(() =>
      expect(saveHub).toHaveBeenCalledExactlyOnceWith({
        url: "https://hub.test",
        managementKey: "",
        label: "Pool",
        enabled: true,
      }),
    );
  });
});
