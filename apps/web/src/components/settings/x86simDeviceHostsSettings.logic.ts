import {
  X86SimDeviceHostConfig,
  type X86SimDeviceHostConfig as X86SimDeviceHostConfigType,
} from "@t3tools/contracts/device";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const parseX86SimDeviceHostDraft = Schema.decodeUnknownOption(X86SimDeviceHostConfig);

export const newX86SimDeviceHost = (id: string): X86SimDeviceHostConfigType => ({
  kind: "x86sim",
  id,
  label: "x86Sim",
  hubUrl: "",
  token: "",
});

/**
 * Splits a pasted x86Sim share link (`https://host/?t=<token>` or `#t=<token>`) into its hub
 * origin and token so pasting the link from `x86sim serve status` fills both fields at once.
 */
export function parseX86SimShareUrl(
  value: string,
): { readonly hubUrl: string; readonly token: string } | null {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const queryToken = url.searchParams.get("t")?.trim();
    const hashToken = url.hash
      ? new URLSearchParams(url.hash.replace(/^#/, "")).get("t")?.trim()
      : undefined;
    const token = queryToken || hashToken;
    if (!token) return null;
    return { hubUrl: url.origin, token };
  } catch {
    return null;
  }
}

/**
 * Adds, replaces, or removes one x86Sim host. With `keepToken`, each environment keeps its own
 * saved token (which arrives redacted), unless `hubUrl` changed.
 */
export function updateX86SimDeviceHosts(
  hosts: ReadonlyArray<X86SimDeviceHostConfigType>,
  host: X86SimDeviceHostConfigType,
  remove: boolean,
  keepToken = false,
): ReadonlyArray<X86SimDeviceHostConfigType> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  const existing = hosts.find((candidate) => candidate.id === host.id);
  const next = keepToken ? { ...host, token: existing?.token ?? "" } : host;
  return existing
    ? hosts.map((candidate) => (candidate.id === host.id ? next : candidate))
    : [...hosts, next];
}

/** True once no loaded environment lists the host, so saving it would add it back. */
export function x86simDeviceHostRemoved(
  lists: ReadonlyArray<ReadonlyArray<X86SimDeviceHostConfigType>>,
  id: string,
) {
  return lists.length > 0 && !lists.some((hosts) => hosts.some((host) => host.id === id));
}

export function x86simDeviceHostProblem(
  host: X86SimDeviceHostConfigType,
  resolve: MessageResolver = mSource,
): string | null {
  const withToken = { ...host, token: "" };
  if (Option.isSome(parseX86SimDeviceHostDraft(withToken))) return null;
  if (!host.label.trim()) return resolve(msg("Give the host a label."));
  return resolve(
    msg("Enter the hub's origin, such as http://127.0.0.1:7380 or https://triton.example.ts.net."),
  );
}
