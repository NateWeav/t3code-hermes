const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertCommitOnDefaultBranch,
  assertReleaseSource,
  assertNightlyOrder,
  shouldReleaseNightly,
} = require("./check-nightly-release.cjs");

const now = Date.parse("2026-09-05T12:00:00Z");
const hour = 60 * 60 * 1000;
const nightly = (hoursAgo, overrides = {}) => ({
  tagName: "v1.0.1-nightly.20260905.123",
  isDraft: false,
  publishedAt: new Date(now - hoursAgo * hour).toISOString(),
  ...overrides,
});

function releaseSourceFixture({
  comparisonStatus = "ahead",
  eventName = "workflow_dispatch",
  ref = "refs/heads/main",
  sha = "candidate",
} = {}) {
  const calls = [];
  return {
    calls,
    options: {
      context: {
        eventName,
        payload: { repository: { default_branch: "main" } },
        ref,
        repo: { owner: "example", repo: "app" },
        sha,
      },
      github: {
        rest: {
          repos: {
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
          },
        },
      },
    },
  };
}

for (const releaseChannel of ["stable", "nightly"]) {
  test(`rejects a manual ${releaseChannel} release from a feature branch`, async () => {
    const { options, calls } = releaseSourceFixture({ ref: "refs/heads/feature" });
    await assert.rejects(
      assertReleaseSource({ ...options, releaseChannel }),
      new RegExp(`${releaseChannel} releases must be dispatched from main`),
    );
    assert.equal(calls.length, 0);
  });
}

for (const comparisonStatus of ["behind", "diverged"]) {
  test(`rejects a release commit that is ${comparisonStatus} from main`, async () => {
    const { options } = releaseSourceFixture({ comparisonStatus, eventName: "push" });
    await assert.rejects(
      assertCommitOnDefaultBranch({ ...options, sha: "release-commit" }),
      new RegExp(`not contained in main \\(${comparisonStatus}\\)`),
    );
  });
}

// `pages` holds the GraphQL release pages; `releases` is shorthand for one page.
function fixture({ releases = [nightly(7)], pages = [releases], comparisonStatus = "ahead" } = {}) {
  const calls = [];
  const cursors = [];
  return {
    calls,
    cursors,
    options: {
      now,
      context: { repo: { owner: "example", repo: "app" }, sha: "new" },
      core: { info() {} },
      github: {
        rest: {
          repos: {
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
          },
        },
        async graphql(_query, { owner, repo, cursor }) {
          assert.deepEqual({ owner, repo }, { owner: "example", repo: "app" });
          cursors.push(cursor);
          const index = cursor === null ? 0 : Number(cursor);
          const hasNextPage = index + 1 < pages.length;
          return {
            repository: {
              releases: {
                nodes: pages[index],
                pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null },
              },
            },
          };
        },
      },
    },
  };
}

test("a recent retry of an older nightly still starts the six-hour gap", async () => {
  const { options } = fixture({
    releases: [nightly(10), nightly(1, { tagName: "v1.0.1-nightly.20260905.99" })],
  });
  assert.equal(await shouldReleaseNightly(options), false);
});

test("compares against the newest nightly across pages once the gap has passed", async () => {
  const { options, calls } = fixture({
    pages: [[nightly(8, { tagName: "v1.0.1-nightly.20260905.99" })], [nightly(10)]],
  });
  assert.equal(await shouldReleaseNightly(options), true);
  assert.deepEqual(
    calls.map((call) => call.basehead),
    ["v1.0.1-nightly.20260905.123...new"],
  );
});

for (const status of ["behind", "diverged"]) {
  test(`skips a candidate commit that is ${status} relative to the last nightly`, async () => {
    const { options } = fixture({ comparisonStatus: status });
    assert.equal(await shouldReleaseNightly(options), false);
  });
}

const { resolveLatestNightlyCommit } = require("./check-nightly-release.cjs");

function nightlyCommitFixture({ releases, pages, commitSha = "abc123" }) {
  const refs = [];
  const { options } = fixture({ releases, pages });
  options.github.rest.repos.getCommit = async ({ ref }) => {
    refs.push(ref);
    return { data: { sha: commitSha } };
  };
  return { options, refs };
}

test("stable releases resolve the commit of the newest published nightly", async () => {
  const { options, refs } = nightlyCommitFixture({
    releases: [
      nightly(0, { tagName: "v1.0.1-nightly.20260905.100" }),
      nightly(1, { tagName: "v1.0.1-nightly.20260905.123" }),
      nightly(0, { tagName: "v1.0.0" }),
      nightly(0, { isDraft: true, tagName: "v1.0.1-nightly.20260905.999" }),
    ],
    commitSha: "deadbeef",
  });
  assert.deepEqual(await resolveLatestNightlyCommit(options), {
    tag: "v1.0.1-nightly.20260905.123",
    sha: "deadbeef",
    version: "1.0.1",
  });
  assert.deepEqual(refs, ["v1.0.1-nightly.20260905.123"]);
});

const { shouldFollowUpstreamNightly } = require("./check-nightly-release.cjs");

const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

// `merged` and `shipped` describe containment of the sync snapshot.
// "missing" means GitHub cannot resolve it in the fork.
function followFixture({
  upstreamSha = "a".repeat(40),
  forkReleases = [nightly(8, { tagName: "v1.0.1-nightly.20260905.10" })],
  merged = "ahead",
  shipped = "behind",
} = {}) {
  const calls = [];
  const options = {
    upstreamSha,
    context: { repo: { owner: "fork", repo: "app" }, sha: "main-sha" },
    core: { info() {} },
    github: {
      rest: {
        repos: {
          async getCommit({ owner, ref }) {
            assert.equal(owner, "pingdotgg");
            assert.equal(ref, upstreamSha);
            return { data: { sha: upstreamSha } };
          },
          async compareCommitsWithBasehead(params) {
            calls.push(params);
            assert.equal(params.owner, "fork");
            const status = params.basehead.endsWith("...main-sha") ? merged : shipped;
            if (status === "missing") throw notFound();
            return { data: { status } };
          },
        },
      },
      // Only the fork's own releases decide what has shipped, never upstream's calendar.
      async graphql(_query, { owner, repo }) {
        assert.deepEqual({ owner, repo }, { owner: "fork", repo: "app" });
        return {
          repository: {
            releases: { nodes: forkReleases, pageInfo: { hasNextPage: false, endCursor: null } },
          },
        };
      },
    },
  };
  return { options, calls };
}

test("releases merged upstream commits absent from the last fork nightly", async () => {
  const { options, calls } = followFixture();
  assert.equal(await shouldFollowUpstreamNightly(options), true);
  assert.deepEqual(
    calls.map((call) => call.basehead),
    [`${"a".repeat(40)}...main-sha`, `${"a".repeat(40)}...v1.0.1-nightly.20260905.10`],
  );
});

test("releases unshipped upstream commits even without a new upstream nightly", async () => {
  const { options } = followFixture();
  assert.equal(await shouldFollowUpstreamNightly(options), true);
});

test("ignores fork previews and drafts when checking already shipped commits", async () => {
  const { options } = followFixture({
    forkReleases: [nightly(0, { tagName: "v1.0.1-preview.1" }), nightly(0, { isDraft: true })],
    shipped: "ahead",
  });
  assert.equal(await shouldFollowUpstreamNightly(options), true);
});

test("skips while the captured upstream commit is not merged into main", async () => {
  for (const merged of ["missing", "behind", "diverged"]) {
    const { options, calls } = followFixture({ merged });
    assert.equal(await shouldFollowUpstreamNightly(options), false);
    assert.equal(calls.length, 1);
  }
});

test("skips when a fork nightly already shipped the upstream commit", async () => {
  for (const shipped of ["ahead", "identical"]) {
    const { options } = followFixture({ shipped });
    assert.equal(await shouldFollowUpstreamNightly(options), false);
  }
});

test("releases when the previous nightly cannot resolve the upstream commit", async () => {
  const { options } = followFixture({ shipped: "missing" });
  assert.equal(await shouldFollowUpstreamNightly(options), true);
});

test("follows without any prior fork nightly", async () => {
  const { options, calls } = followFixture({ forkReleases: [] });
  assert.equal(await shouldFollowUpstreamNightly(options), true);
  assert.equal(calls.length, 1);
});

test("rejects missing or malformed upstream snapshots before API calls", async () => {
  for (const upstreamSha of ["", "main", "a".repeat(39), "A".repeat(40)]) {
    const { options, calls } = followFixture({ upstreamSha });
    await assert.rejects(shouldFollowUpstreamNightly(options), /requires a full lowercase/);
    assert.equal(calls.length, 0);
  }
});

test("rejects commits that do not exist upstream", async () => {
  const { options } = followFixture();
  options.github.rest.repos.getCommit = async () => {
    throw notFound();
  };
  await assert.rejects(shouldFollowUpstreamNightly(options), /Not Found/);
});

test("a queued duplicate skips after the preceding run publishes", async () => {
  const { options } = followFixture();
  assert.equal(await shouldFollowUpstreamNightly(options), true);
  options.github.rest.repos.compareCommitsWithBasehead = async () => ({
    data: { status: "ahead" },
  });
  assert.equal(await shouldFollowUpstreamNightly(options), false);
});

test("fails instead of releasing when GitHub errors for another reason", async () => {
  const { options } = followFixture();
  options.github.rest.repos.compareCommitsWithBasehead = async () => {
    throw Object.assign(new Error("Server Error"), { status: 500 });
  };
  await assert.rejects(shouldFollowUpstreamNightly(options), /Server Error/);
});

const { resolveMainNightly } = require("./check-nightly-release.cjs");

function mainFixture({ status = "ahead", forkReleases = [nightly(1)] } = {}) {
  return {
    context: {
      payload: { repository: { default_branch: "main" } },
      repo: { owner: "fork", repo: "app" },
      sha: "dispatched-sha",
    },
    core: { info() {} },
    github: {
      rest: {
        repos: {
          async getBranch({ branch }) {
            assert.equal(branch, "main");
            return { data: { commit: { sha: "head-sha" } } };
          },
          async compareCommitsWithBasehead({ basehead }) {
            assert.equal(basehead, "v1.0.1-nightly.20260905.123...head-sha");
            return { data: { status } };
          },
        },
      },
      async graphql() {
        return {
          repository: {
            releases: { nodes: forkReleases, pageInfo: { hasNextPage: false, endCursor: null } },
          },
        };
      },
    },
  };
}

test("follows main's newest commit, not the dispatched one, with no release gap", async () => {
  assert.deepEqual(await resolveMainNightly(mainFixture()), { sha: "head-sha", due: true });
  assert.deepEqual(await resolveMainNightly(mainFixture({ status: "diverged" })), {
    sha: "head-sha",
    due: true,
  });
  assert.deepEqual(await resolveMainNightly(mainFixture({ forkReleases: [] })), {
    sha: "head-sha",
    due: true,
  });
});

test("a queued run skips once a nightly already ships main", async () => {
  for (const status of ["identical", "behind"]) {
    assert.deepEqual(await resolveMainNightly(mainFixture({ status })), {
      sha: "head-sha",
      due: false,
    });
  }
});

const { readNightlyPointer, readNightlyUpdateFeed } = require("./check-nightly-release.cjs");

// GitHub percent-encodes tag names in the feed, and any tag in the repository takes a slot.
const atomEntry = (tag) =>
  `<entry><link rel="alternate" type="text/html" href="https://github.com/example/app/releases/tag/${encodeURIComponent(tag)}"/></entry>`;
const atomFeed = (tags) => new Response(`<feed>${tags.map(atomEntry).join("")}</feed>`);
const NEWEST = "v1.0.1-nightly.20260905.123";
const OLDER = "v1.0.1-nightly.20260905.100";

test("an older run cannot replace a shipped nightly, even on a different day", async () => {
  const { options } = fixture();
  await assert.rejects(
    assertNightlyOrder({ ...options, tag: "v1.0.1-nightly.20260906.100" }),
    /A newer nightly already shipped/,
  );
  await assertNightlyOrder({ ...options, tag: NEWEST });

  const inverted = fixture({
    releases: [
      nightly(2, { tagName: NEWEST }),
      nightly(1, { tagName: "v1.0.1-nightly.20260906.100" }),
    ],
  });
  await assert.rejects(
    assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.110" }),
    new RegExp(`A newer nightly already shipped: ${NEWEST}`),
  );
  await assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.124" });
});

function updateFeedFixture({ feed, pointer }) {
  const { options } = fixture({
    releases: [
      nightly(1),
      nightly(0, { tagName: OLDER }),
      nightly(0, { tagName: "v1.0.2-preview.1" }),
    ],
  });
  const pointers = [pointer].flat();
  options.fetch = async (url) => {
    if (url === "https://github.com/example/app/releases.atom") return feed;
    assert.equal(url, "https://github.com/example/app/releases/download/update-feed/nightly.json");
    const response = pointers.length > 1 ? pointers.shift() : pointers[0];
    return response instanceof Response ? response.clone() : response;
  };
  options.sleeps = [];
  options.sleep = async (ms) => void options.sleeps.push(ms);
  return options;
}

test("update feed check reads the pointer again after a stray error status", async () => {
  const options = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // `Response` refuses a status above 599, which GitHub has sent.
    pointer: [{ ok: false, status: 618 }, Response.json({ tag_name: NEWEST })],
  });
  const { pointerTag } = await readNightlyUpdateFeed(options);
  assert.equal(pointerTag, NEWEST);
  assert.deepEqual(options.sleeps, [10_000]);
});

test("pointer verification retries until the repaired tag is served and fails if it stays stale", async () => {
  const recovered = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // Release 6055 still served the replaced asset 20s after the upload.
    pointer: [
      ...Array(5).fill(Response.json({ tag_name: OLDER })),
      Response.json({ tag_name: NEWEST }),
    ],
  });
  assert.equal(await readNightlyPointer({ ...recovered, expectedTag: NEWEST }), NEWEST);
  assert.deepEqual(recovered.sleeps, Array(5).fill(10_000));

  const stuck = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    pointer: Response.json({ tag_name: OLDER }),
  });
  await assert.rejects(
    readNightlyPointer({ ...stuck, expectedTag: NEWEST }),
    new RegExp(`Expected nightly\\.json to offer ${NEWEST}, got ${OLDER}`),
  );
  assert.deepEqual(stuck.sleeps, Array(17).fill(10_000));
});

const missing = () => new Response("Not Found", { status: 404 });
// HTTP 200, then the connection drops before the body arrives.
const brokenBody = () =>
  new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) }));
for (const [name, { feed, pointer }, expected] of [
  [
    "a nightly crowded out of the feed and a missing pointer",
    { feed: atomFeed(["v1.0.2-preview.1", "mobile-android-build/2.3.0/abc"]), pointer: missing() },
    { pointerTag: undefined, feedNightly: undefined },
  ],
  [
    "the first nightly in the feed, which is the one older installs take",
    { feed: atomFeed(["update-feed", OLDER, NEWEST]), pointer: Response.json({ tag_name: OLDER }) },
    { pointerTag: OLDER, feedNightly: OLDER },
  ],
  [
    "a malformed pointer as stale and an unreadable feed as naming nothing",
    { feed: new Response("", { status: 503 }), pointer: Response.json(null) },
    { pointerTag: undefined, feedNightly: undefined, unreadable: true },
  ],
  [
    "an HTML page with release links as an unreadable feed",
    {
      feed: new Response(
        `<html><feedback-form></feedback-form><a href="/example/app/releases/tag/${OLDER}">x</a></html>`,
      ),
      pointer: Response.json({ tag_name: NEWEST }),
    },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
  [
    "the pointer when the feed's body fails to arrive",
    { feed: brokenBody(), pointer: Response.json({ tag_name: NEWEST }) },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
]) {
  test(`update feed check reports ${name}`, async () => {
    const { tag, pointerTag, feedNightly, feedTags } = await readNightlyUpdateFeed(
      updateFeedFixture({ feed, pointer }),
    );
    const { unreadable = false, ...named } = expected;
    assert.deepEqual({ tag, pointerTag, feedNightly }, { tag: NEWEST, ...named });
    assert.equal(feedTags === undefined, unreadable);
  });
}

for (const [name, pointer, error] of [
  ["answers with an error", () => new Response("", { status: 503 }), /pointer answered HTTP 503/],
  ["drops the connection", brokenBody, /reset/],
]) {
  test(`update feed check does not call a pointer stale when GitHub ${name}`, async () => {
    const options = updateFeedFixture({ feed: atomFeed([NEWEST]), pointer: pointer() });
    await assert.rejects(readNightlyUpdateFeed(options), error);
  });
}
