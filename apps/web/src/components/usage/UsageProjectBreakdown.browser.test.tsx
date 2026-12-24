import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION } from "@t3tools/contracts/usage";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () =>
    (
      [
        ["a", "Alpha"],
        ["b", "Beta"],
      ] as const
    ).map(([id, title]) => ({
      environmentId: EnvironmentId.make("desktop"),
      id: ProjectId.make(id),
      title,
      workspaceRoot: `/workspace/${id}`,
      createdAt: "2026-08-07T00:00:00.000Z",
      updatedAt: "2026-08-07T00:00:00.000Z",
      defaultModelSelection: null,
      scripts: [],
    })),
}));

import { UsageProjectBreakdown } from "./UsagePage";

it("ranks the named projects by the selected metric and keeps the unattributed row", async () => {
  const environmentId = EnvironmentId.make("desktop");
  const merged = {
    ...mergeUsage([], USAGE_CONTRACT_VERSION),
    projects: [
      {
        environmentId,
        projectId: "a",
        records: 1,
        unpricedRecords: 0,
        costUsd: 9,
        totalTokens: 150,
      },
      {
        environmentId,
        projectId: "b",
        records: 1,
        unpricedRecords: 0,
        costUsd: 3,
        totalTokens: 2000,
      },
      {
        environmentId: null,
        projectId: null,
        records: 1,
        unpricedRecords: 1,
        costUsd: 0,
        totalTokens: 1,
      },
    ],
  };
  await using screen = await render(<UsageProjectBreakdown merged={merged} metric="cost" />);
  await expect.element(screen.getByRole("rowheader").nth(0)).toHaveTextContent("Alpha");
  await expect.element(screen.getByRole("cell", { name: "$9.00" })).toBeVisible();
  await expect.element(screen.getByRole("rowheader").nth(2)).toHaveTextContent("Unattributed");
  await screen.rerender(<UsageProjectBreakdown merged={merged} metric="tokens" />);
  await expect.element(screen.getByRole("rowheader").nth(0)).toHaveTextContent("Beta");
  await expect
    .element(screen.getByRole("columnheader", { name: "Tokens" }))
    .toHaveAttribute("aria-sort", "descending");
});
