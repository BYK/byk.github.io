/**
 * Posts on GitHub. A post with unpublished changes is a branch of its own, and publishing merges
 * that branch through a pull request, so a post that breaks the build never reaches the site.
 */
import config from "../../config.mjs";
import { ASSETS, POSTS } from "./post.ts";
import { TOKEN_KEY } from "./token.ts";

const { owner, name, branch: main } = config.repo;
const API = "https://api.github.com";
const PREFIX = "write/";

export const site = `https://github.com/${owner}/${name}`;
/** GitHub's form for a token, filled in as far as it allows. The repository has to be picked there. */
export const newTokenUrl = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
  name: `Write on ${new URL(config.url).host}`,
  description: `Write and publish posts at ${config.url}/write/`,
  target_name: owner,
  expires_in: "366",
  contents: "write",
  pull_requests: "write",
})}`;

/** The token is missing, wrong or expired. */
export class SignedOut extends Error {}
/** The post changed on GitHub since it was opened here. */
export class Changed extends Error {
  now: { published?: string; branch?: string };
  constructor(now: { published?: string; branch?: string }) {
    super("This post changed on GitHub after you opened it.");
    this.now = now;
  }
}

export interface PullRequest {
  id: string;
  number: number;
  url: string;
  /** GitHub merges it by itself once the check passes. */
  automatic: boolean;
}

export interface RemotePost {
  file: string;
  /** The newest version: from the branch if there is one. */
  source: string;
  /** What the published version has, if the post is published. */
  published?: string;
  /** The commit with unpublished changes. */
  branch?: { commit: string; refId: string; savedAt: string; pullRequest?: PullRequest };
}

export interface Overview {
  commit: string;
  posts: RemotePost[];
  assets: string[];
}

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const signOut = () => localStorage.removeItem(TOKEN_KEY);

async function call(path: string, init: RequestInit = {}, token = getToken()) {
  if (!token) throw new SignedOut("Sign in first.");
  let response: Response;
  try {
    response = await fetch(API + path, {
      ...init,
      cache: "no-store",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
  } catch {
    throw new Error("Couldn't reach GitHub.");
  }
  if (response.status === 401) throw new SignedOut("GitHub doesn't accept this token. It may have expired.");
  return response;
}

async function graphql<T>(query: string, variables: Record<string, unknown> = {}, token?: string): Promise<T> {
  const response = await call("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) }, token);
  const answer = await response.json().catch(() => ({}));
  const problem = answer.errors?.[0]?.message ?? (response.ok ? null : answer.message ?? `error ${response.status}`);
  if (problem) throw new Error(`GitHub said: ${problem}`);
  return answer.data;
}

/** Keeps the token if it can do everything that this page needs. */
export async function signIn(token: string) {
  const { repository } = await graphql<any>(
    `query ($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { viewerPermission }
    }`,
    { owner, name },
    token,
  );
  if (!["ADMIN", "MAINTAIN", "WRITE"].includes(repository.viewerPermission)) {
    throw new Error(`This account can't write to ${owner}/${name}.`);
  }
  // A token can have less than its account. Both of these are refused as invalid if it is allowed to
  // ask, since there is no such commit or branch, so nothing is ever made.
  const ask = (path: string, body: object) =>
    call(`/repos/${owner}/${name}/${path}`, { method: "POST", body: JSON.stringify(body) }, token);
  const [contents, pulls] = await Promise.all([
    ask("git/refs", { ref: `refs/heads/${PREFIX}check`, sha: "0".repeat(40) }),
    ask("pulls", { title: "Check", head: `${PREFIX}check`, base: main }),
  ]);
  const lacks = [contents.status === 403 && "Contents", pulls.status === 403 && "Pull requests"].filter(Boolean);
  if (lacks.length) {
    throw new Error(`The token needs “Read and write” for ${lacks.join(" and ")} on ${owner}/${name}.`);
  }
  localStorage.setItem(TOKEN_KEY, token);
}

const PULL_REQUEST = `id number url autoMergeRequest { enabledAt }`;
const readPullRequest = (node: any): PullRequest => ({
  id: node.id,
  number: node.number,
  url: node.url,
  automatic: Boolean(node.autoMergeRequest),
});

export async function getOverview(): Promise<Overview> {
  const { repository } = await graphql<any>(
    `query ($owner: String!, $name: String!, $main: String!, $posts: String!, $assets: String!, $prefix: String!) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: $main) { target { oid } }
        posts: object(expression: $posts) {
          ... on Tree { entries { name object { oid ... on Blob { text } } } }
        }
        assets: object(expression: $assets) { ... on Tree { entries { name } } }
        refs(refPrefix: $prefix, first: 50) {
          nodes {
            id name prefix
            target { oid ... on Commit { committedDate } }
            associatedPullRequests(first: 1, states: [OPEN]) { nodes { ${PULL_REQUEST} } }
          }
        }
      }
    }`,
    {
      owner,
      name,
      main: `refs/heads/${main}`,
      posts: `${main}:${POSTS}`,
      assets: `${main}:${ASSETS}`,
      prefix: `refs/heads/${PREFIX}`,
    },
  );
  const posts = new Map<string, RemotePost>();
  for (const { name: file, object } of repository.posts.entries) {
    if (/\.mdx?$/.test(file)) posts.set(file, { file, source: object.text, published: object.oid });
  }
  const branches: any[] = repository.refs.nodes;
  if (branches.length) {
    const fileOf = (ref: any) => `${ref.prefix}${ref.name}`.slice(`refs/heads/${PREFIX}`.length);
    // Their texts, in one request.
    const texts = (
      await graphql<any>(
        `query ($owner: String!, $name: String!, ${branches.map((_, i) => `$b${i}: String!`).join(", ")}) {
          repository(owner: $owner, name: $name) {
            ${branches.map((_, i) => `b${i}: object(expression: $b${i}) { ... on Blob { text } }`).join("\n")}
          }
        }`,
        {
          owner,
          name,
          ...Object.fromEntries(
            branches.map((ref, i) => [`b${i}`, `${ref.target.oid}:${POSTS}/${fileOf(ref)}`]),
          ),
        },
      )
    ).repository;
    branches.forEach((ref, i) => {
      const source = texts[`b${i}`]?.text;
      if (source == null) return;
      const file = fileOf(ref);
      const [pullRequest] = ref.associatedPullRequests.nodes;
      posts.set(file, {
        file,
        source,
        published: posts.get(file)?.published,
        branch: {
          commit: ref.target.oid,
          refId: ref.id,
          savedAt: ref.target.committedDate,
          pullRequest: pullRequest && readPullRequest(pullRequest),
        },
      });
    });
  }
  return {
    commit: repository.ref.target.oid,
    posts: [...posts.values()],
    assets: repository.assets.entries.map((entry: any) => entry.name),
  };
}

export const rawAsset = (commit: string, file: string) =>
  `https://raw.githubusercontent.com/${owner}/${name}/${commit}/${ASSETS}/${encodeURIComponent(file)}`;

const base64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

export interface Change {
  file: string;
  title: string;
  source: string;
  images: Record<string, Blob>;
  /** What the change was made to. Anything else there now raises Changed. */
  published?: string;
  branch?: string;
}

/** Saves to the post's branch and returns the commit there. */
export async function save(change: Change): Promise<string> {
  const { file, title, source, images } = change;
  const path = `${POSTS}/${file}`;
  const ref = `refs/heads/${PREFIX}${file}`;
  const { repository } = await graphql<any>(
    `query ($owner: String!, $name: String!, $main: String!, $ref: String!, $published: String!, $saved: String!) {
      repository(owner: $owner, name: $name) {
        id
        main: ref(qualifiedName: $main) { target { oid } }
        branch: ref(qualifiedName: $ref) { target { oid } }
        published: object(expression: $published) { oid }
        saved: object(expression: $saved) { ... on Blob { text } }
      }
    }`,
    { owner, name, main: `refs/heads/${main}`, ref, published: `${main}:${path}`, saved: `${ref}:${path}` },
  );
  const now = {
    published: repository.published?.oid as string | undefined,
    branch: repository.branch?.target.oid as string | undefined,
  };
  if (now.published !== change.published || now.branch !== change.branch) throw new Changed(now);

  const pictures = Object.entries(images);
  if (now.branch && !pictures.length && repository.saved?.text === source) return now.branch;

  let refId: string | undefined;
  if (!now.branch) {
    const made = await graphql<any>(
      `mutation ($input: CreateRefInput!) { createRef(input: $input) { ref { id } } }`,
      { input: { repositoryId: repository.id, name: ref, oid: repository.main.target.oid } },
    );
    refId = made.createRef.ref.id;
  }
  try {
    const additions = await Promise.all(
      [[path, new Blob([source])] as const, ...pictures.map(([image, blob]) => [`${ASSETS}/${image}`, blob] as const)].map(
        async ([at, blob]) => ({ path: at, contents: await base64(blob) }),
      ),
    );
    const { createCommitOnBranch } = await graphql<any>(
      `mutation ($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { oid } }
      }`,
      {
        input: {
          branch: { repositoryNameWithOwner: `${owner}/${name}`, branchName: PREFIX + file },
          expectedHeadOid: now.branch ?? repository.main.target.oid,
          message: { headline: headline(title, change.published) },
          fileChanges: { additions },
        },
      },
    );
    return createCommitOnBranch.commit.oid;
  } catch (error) {
    // Without this, an empty branch would be in the way of trying again.
    if (refId) await deleteBranch(refId).catch(() => {});
    throw error;
  }
}

const headline = (title: string, published?: string) => `${published ? "Edit" : "Add"} post: ${title}`;

/** Asks GitHub to merge the post's branch once the check passes. */
export async function publish(change: Change): Promise<PullRequest> {
  const { repository } = await graphql<any>(
    `query ($owner: String!, $name: String!, $head: String!) {
      repository(owner: $owner, name: $name) {
        id
        pullRequests(headRefName: $head, states: [OPEN], first: 1) { nodes { ${PULL_REQUEST} } }
      }
    }`,
    { owner, name, head: PREFIX + change.file },
  );
  let [node] = repository.pullRequests.nodes;
  if (!node) {
    const { createPullRequest } = await graphql<any>(
      `mutation ($input: CreatePullRequestInput!) {
        createPullRequest(input: $input) { pullRequest { ${PULL_REQUEST} } }
      }`,
      {
        input: {
          repositoryId: repository.id,
          baseRefName: main,
          headRefName: PREFIX + change.file,
          title: headline(change.title, change.published),
          body: `Written at ${config.url}/write/.`,
        },
      },
    );
    node = createPullRequest.pullRequest;
  }
  const pullRequest = readPullRequest(node);
  if (!pullRequest.automatic) {
    // If this fails, whoever shows the progress merges it instead. See getProgress.
    pullRequest.automatic = await graphql(
      `mutation ($input: EnablePullRequestAutoMergeInput!) {
        enablePullRequestAutoMerge(input: $input) { clientMutationId }
      }`,
      { input: { pullRequestId: pullRequest.id, mergeMethod: "SQUASH" } },
    ).then(
      () => true,
      (error) => {
        console.warn("auto-merge", error);
        return false;
      },
    );
  }
  return pullRequest;
}

export type Progress = "checking" | "failed" | "conflict" | "merged" | "closed";

/** How far publishing is. Merges a pull request that passed if GitHub isn't going to. */
export async function getProgress({ number, id, automatic }: PullRequest): Promise<Progress> {
  const { repository } = await graphql<any>(
    `query ($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { state mergeable headRefOid }
      }
    }`,
    { owner, name, number },
  );
  const { state, mergeable, headRefOid } = repository.pullRequest;
  if (state !== "OPEN") return state === "MERGED" ? "merged" : "closed";
  if (mergeable === "CONFLICTING") return "conflict";
  // Over REST, because there it needs no further permission in a public repository.
  const response = await call(`/repos/${owner}/${name}/commits/${headRefOid}/check-runs?check_name=check`);
  const runs: any[] = (await response.json().catch(() => ({}))).check_runs ?? [];
  if (!runs.length || runs.some((run) => run.status !== "completed")) return "checking";
  if (runs.some((run) => run.conclusion !== "success")) return "failed";
  if (automatic) return "checking";
  await graphql(
    `mutation ($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }`,
    { input: { pullRequestId: id, mergeMethod: "SQUASH", expectedHeadOid: headRefOid } },
  );
  return "merged";
}

/** Throws away what is saved on a post's branch. GitHub closes its pull request by itself. */
export const deleteBranch = (refId: string) =>
  graphql(`mutation ($input: DeleteRefInput!) { deleteRef(input: $input) { clientMutationId } }`, {
    input: { refId },
  });
