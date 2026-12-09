import type { WorkflowRun } from "./runs.js";

export interface RunFilter {
  /** Workflow file names ("ci.yml"), paths (".github/workflows/ci.yml") or names ("CI"). */
  workflows?: string[];
  branches?: string[];
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const stem = (name: string) => name.replace(/\.ya?ml$/i, "");

/**
 * Whether a run belongs to the workflow given by file name, path or name.
 * Names ignore case, and ".yml" and ".yaml" are the same, so "ci.yml" finds
 * "ci.yaml".
 */
export function matchesWorkflow(run: WorkflowRun, value: string): boolean {
  const v = value.trim();
  return (
    stem(run.path) === stem(v) ||
    stem(fileName(run.path)) === stem(v) ||
    run.name.toLowerCase() === v.toLowerCase()
  );
}

/**
 * Keeps the runs that match every given filter. Runs are always fetched in
 * full, so the cache is shared between filters.
 */
export function filterRuns(runs: WorkflowRun[], filter: RunFilter): WorkflowRun[] {
  const { workflows = [], branches = [] } = filter;
  return runs.filter(
    (r) =>
      (workflows.length === 0 || workflows.some((w) => matchesWorkflow(r, w))) &&
      (branches.length === 0 || (r.headBranch !== null && branches.includes(r.headBranch))),
  );
}

/** "ci.yml (CI), release.yml (Release)" for the workflows that have runs, to help with a typo. */
export function listWorkflows(runs: WorkflowRun[]): string {
  const seen = new Map<string, string>();
  for (const r of runs) if (!seen.has(r.path)) seen.set(r.path, `${fileName(r.path)} (${r.name})`);
  return [...seen.values()].sort().join(", ");
}
