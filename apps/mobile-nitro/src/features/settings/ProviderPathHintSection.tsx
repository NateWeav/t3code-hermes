import { useAtomValue } from "@effect/atom-react";
import { programPathHint } from "@t3tools/client-runtime/provider-install";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, TextBlock } from "./controls.tsx";

/** After T3 Code installed a program: the line that makes it run in the user's own terminal too. */
export function ProviderPathHintSection({
  environmentId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  const installation = useAtomValue(
    serverEnvironment.providerInstallState({
      environmentId,
      input: { instanceId: provider.instanceId },
    }),
  );
  const hint = programPathHint(
    provider,
    AsyncResult.getOrElse(installation, () => null),
  );
  if (hint === null) return null;
  return (
    <GroupedSection title={m(hint.title)} separated>
      <TextBlock key="command" title={hint.command} lines={[m(hint.note)]} />
      <ActionRow
        key="copy"
        icon="doc.on.doc"
        title={copied ? m(msg("Copied")) : m(msg("Copy command"))}
        onPress={() => {
          copyText(hint.command);
          setCopied(true);
        }}
      />
    </GroupedSection>
  );
}
