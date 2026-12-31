import {
  describeHermesGateway,
  describeHermesPatchesUnavailable,
  describeHermesPatchHint,
  describeHermesPatchNeed,
  HERMES_PATCH_STATE_LABELS,
  HERMES_PATCH_STATE_TONES,
  HERMES_UPDATE_DESCRIPTION,
  HERMES_UPDATE_LABEL,
  HERMES_UPDATE_PENDING_LABEL,
  shouldOfferHermesUpdate,
} from "@t3tools/client-runtime/state/hermes-patches";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useHermesPatches } from "../../state/hermes.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, copyText } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { ActionRow, Note, SettingsPage } from "../settings/controls.tsx";
import { HermesCard, type HermesTabProps, ToneChip } from "./parts.tsx";

/** Runs one change and says why it failed. */
const run = (failedTitle: string, change: Promise<string | null>) =>
  void change.then((reason) => {
    if (reason !== null) alert(failedTitle, reason);
  });

export function HermesPatchesTab({ environmentId, offline }: HermesTabProps) {
  const theme = useTheme();
  const m = useMessages();
  const { page, error, store } = useHermesPatches(environmentId);
  const { snapshot, allowed } = page;
  const message = (content: ReactNode) => (
    <>
      <NavigationBar itemStyle="standard" />
      <SettingsPage lazy>{content}</SettingsPage>
    </>
  );
  if (snapshot === null) {
    if (offline !== null) {
      return (
        <>
          <NavigationBar itemStyle="standard" />
          {offline}
        </>
      );
    }
    return message(
      page.isPending ? (
        <ListMessage
          icon="wrench.and.screwdriver"
          title="Loading patches"
          detail="Reading the Hermes checkout…"
        />
      ) : (
        <ListMessage
          icon="exclamationmark.triangle"
          title="Patches are unavailable"
          detail={error ?? "The environment did not answer."}
          actionLabel={m(msg("Try again"))}
          onAction={store.refresh}
        />
      ),
    );
  }
  const unavailable = describeHermesPatchesUnavailable(snapshot);
  if (unavailable !== null) {
    return message(
      <ListMessage
        icon="wrench.and.screwdriver"
        title={unavailable.title}
        detail={unavailable.description}
      />,
    );
  }
  const { patches, checkoutPath } = snapshot;
  const gateway = describeHermesGateway(snapshot.gateway, snapshot.gatewayRestartFailure);
  const update = () => run("Hermes not updated", store.updateHermes(m));
  const updateLabel = page.updating ? HERMES_UPDATE_PENDING_LABEL : HERMES_UPDATE_LABEL;
  return (
    <>
      <NavigationBar itemStyle="standard" />
      <SettingsPage lazy gap={12}>
        {patches.length === 0 ? (
          <Note key="none">This T3 Code release carries no Hermes patches.</Note>
        ) : (
          <GroupedSection key="apply-all">
            <ActionRow
              icon="checkmark"
              title="Apply all"
              busyTitle="Applying…"
              busy={page.applyingAll}
              spinner
              disabled={
                page.busy ||
                !allowed.apply ||
                !patches.some((patch) => patch.state === "notApplied")
              }
              onPress={() => run("Patch not applied", store.applyAll())}
            />
          </GroupedSection>
        )}
        {shouldOfferHermesUpdate(snapshot) || page.updating ? (
          <GroupedSection key="update" footer={page.updateProgress ?? HERMES_UPDATE_DESCRIPTION}>
            <ActionRow
              icon="arrow.up.circle"
              title={HERMES_UPDATE_LABEL}
              busyTitle={HERMES_UPDATE_PENDING_LABEL}
              busy={page.updating}
              spinner
              disabled={page.busy || !allowed.updateHermes}
              onPress={update}
            />
          </GroupedSection>
        ) : null}
        {page.updateSummary === null ? null : <Note key="updated">{page.updateSummary}</Note>}
        {gateway === null ? null : (
          <HermesCard key="gateway">
            <View layout={{ gap: 12, padding: 16 }}>
              <Text
                fontSize={15}
                color={gateway.tone === "warning" ? theme.warningForeground : theme.muted}
                numberOfLines={0}
              >
                {gateway.text}
              </Text>
              {gateway.restart ? (
                <Button
                  compact
                  label={page.requestingRestart ? "Restarting…" : "Restart gateway"}
                  disabled={page.requestingRestart || page.busy || !allowed.restartGateway}
                  onPress={() => run("Gateway not restarted", store.restartGateway())}
                />
              ) : null}
            </View>
          </HermesCard>
        )}
        {patches.map((patch) => {
          const changing = page.changingPatchId === patch.id;
          return (
            <HermesCard key={patch.id}>
              <View layout={{ gap: 8, padding: 16 }}>
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text
                    fontSize={17}
                    fontWeight="semibold"
                    color={theme.foreground}
                    numberOfLines={0}
                    layout={{ flex: 1 }}
                  >
                    {patch.title}
                  </Text>
                  <ToneChip
                    tone={HERMES_PATCH_STATE_TONES[patch.state]}
                    label={HERMES_PATCH_STATE_LABELS[patch.state]}
                  />
                </View>
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {describeHermesPatchNeed(patch)}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                  {describeHermesPatchHint(patch)}
                </Text>
                {patch.state === "notApplied" ? (
                  <Button
                    compact
                    label={changing ? "Applying…" : "Apply"}
                    disabled={page.busy || !allowed.apply}
                    onPress={() => run("Patch not applied", store.change(patch.id, "apply"))}
                  />
                ) : patch.state === "applied" ? (
                  <Button
                    compact
                    label={changing ? "Removing…" : "Remove"}
                    disabled={page.busy || !allowed.remove}
                    onPress={() => run("Patch not removed", store.change(patch.id, "remove"))}
                  />
                ) : patch.reason === "hermesTooOld" && snapshot.canUpdateHermes === true ? (
                  <Button
                    compact
                    label={updateLabel}
                    disabled={page.busy || !allowed.updateHermes}
                    onPress={update}
                  />
                ) : null}
              </View>
            </HermesCard>
          );
        })}
        <GroupedSection
          key="checkout"
          {...(checkoutPath === null ? {} : { footer: `Hermes checkout: ${checkoutPath}` })}
        >
          <ActionRow
            icon="arrow.clockwise"
            title="Check again"
            disabled={page.updating}
            onPress={store.refresh}
          />
          {checkoutPath === null ? null : (
            <ActionRow
              icon="doc.on.doc"
              title="Copy checkout path"
              onPress={() => copyText(checkoutPath)}
            />
          )}
        </GroupedSection>
      </SettingsPage>
    </>
  );
}
