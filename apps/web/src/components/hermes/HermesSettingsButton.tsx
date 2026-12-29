import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Link, type LinkProps } from "@tanstack/react-router";
import { T } from "gt-react";

import { Button } from "../ui/button";

/** Hermes's own page in Settings → Providers, where it is turned on and set up. */
export const hermesSettingsLink = (environmentId: EnvironmentId) =>
  ({
    to: "/settings/providers",
    search: { environmentId, instanceId: ProviderInstanceId.make("hermes") },
  }) satisfies LinkProps;

export function HermesSettingsButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return (
    <Button size="sm" variant="outline" render={<Link {...hermesSettingsLink(environmentId)} />}>
      <T>Open Hermes settings</T>
    </Button>
  );
}
