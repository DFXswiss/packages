// The CI workflow table (docs/ci-workflows.md) against the workflow files (.github/workflows/*.yml and *.yaml).
//
// The file is one table and nothing else, of five columns: the workflow (a short name linked to its YAML; a
// GitHub-managed workflow without a file is named by its DYNAMIC name), what starts it automatically for each of the
// branches main, staging and develop, and its mean active runtime. A branch cell names only automatic starts that do
// work, as labels joined by ` + ` in the order of LABELS, or is `—`:
// - `push`: a push to that branch (push filter `branches` / `branches-ignore`);
// - `PR`: a pull request into that branch (pull_request or pull_request_target, filtered by the target branch);
// - `dispatch`: a workflow_dispatch on that branch that another automatically started workflow of the repository
//   sends itself (`gh workflow run <file> --ref <branch>` in a step);
// - `schedule`, `comment`, `CI run`: schedule, issue_comment and workflow_run, which GitHub takes from the default
//   branch's file only, so they belong to the default branch's cell.
// An event counts only when at least one job can run on it: a job `if` that is false for the event and branch
// (conditionHolds) removes it. A branch that does not exist in the repository, a workflow that starts only by hand
// (workflow_dispatch), and a workflow disabled on GitHub (DISABLED) have `—` in every cell.
// WORKFLOWS holds the canonical cells of every file and the digest of its triggers and job conditions; the samples of
// the runtime are in ./measurements. checkTable() fails when
// - a workflow file is linked by no row or by two, a link names no workflow file, or a row without a link is no
//   GitHub-managed workflow of DYNAMIC; also a file without a WORKFLOWS entry and an entry without a file;
// - a branch cell differs from the canonical cell of its file (a swapped, missing or extra branch included);
// - the digest of a file's `on` and the `if` of each of its jobs (digestOf) differs from WORKFLOWS: any change of an
//   event, activity type, branch, path, cron, input or job condition fails until its cells are reviewed and its
//   digest updated;
// - the canonical cells contradict the YAML by the rules above (checkEntry);
// - the runtime cell is not the mm:ss of the mean of the file's samples (rounded to the nearest second, half up), or
//   not `—` for a file without a sample; a file without an entry in MEASUREMENTS or an entry without a file fails;
// - anything but the table is in the file.
//
// Live settings, no part of the repository, read from the GitHub REST API on 2026-12-17: GET /repos/DFXswiss/packages
// (default_branch develop), GET /repos/DFXswiss/packages/branches (main and develop exist, staging does not) and
// GET /repos/DFXswiss/packages/actions/workflows (storybook.yml is disabled_manually; no GitHub-managed workflow and no
// registration without a file has a run that counts).
import { createHash } from 'crypto';

export const NONE = '—';
export const DEFAULT_BRANCH = 'develop';
export const BRANCHES = ['main', 'staging', 'develop'] as const;
export const EXISTING_BRANCHES = new Set(['main', 'develop']);
export const DISABLED = new Set(['storybook.yml']);
export const HEADER = ['Workflow', ...BRANCHES, 'Ø mm:ss'];
export const LABELS = ['push', 'PR', 'dispatch', 'schedule', 'comment', 'CI run'];

export type Branch = (typeof BRANCHES)[number];
export type Cells = Record<Branch, string>;
export type Entry = Cells & { digest: string };
export type Dynamic = Cells & { name: string };
// [run id, event, active seconds]
export type Sample = [number, string, number];
export type Doc = { name?: string; on?: any; jobs?: Record<string, { if?: unknown; steps?: { run?: string }[] }> };
export type Files = Record<string, Doc>;

const cells = (main: string, staging: string, develop: string): Cells => ({ main, staging, develop });

// GitHub-managed workflows without a file that run today: none.
export const DYNAMIC: Record<string, Dynamic> = {};

// The canonical branch cells and the digest (digestOf) of every workflow file.
export const WORKFLOWS: Record<string, Entry> = {
  'a38-guard.yml': { ...cells('PR', NONE, 'PR + schedule + comment + CI run'), digest: '5cc5c813dbd6efae' },
  'auto-release-pr.yaml': { ...cells(NONE, NONE, 'push'), digest: 'a26eddee81b7a363' },
  'develop-head-ci.yml': { ...cells(NONE, NONE, 'schedule'), digest: '914bb6731c737d57' },
  'main-from-develop.yml': { ...cells('PR', NONE, NONE), digest: '839d69e54206e107' },
  'pr.yaml': { ...cells('PR', NONE, 'push + PR + dispatch'), digest: '0418aea6a74fdf00' },
  'publish.yaml': { ...cells(NONE, NONE, 'push'), digest: '4f38274c876cde1b' },
  'storybook.yml': { ...cells(NONE, NONE, NONE), digest: '3b9c38c5a776e03a' },
};

export function formatMean(seconds: number): string {
  const s = Math.round(seconds);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function meanOf(samples: Sample[]): number {
  return samples.reduce((sum, [, , s]) => sum + s, 0) / samples.length;
}

// The runtime cell of a file: the mean of its samples as mm:ss, or `—` without a sample.
export function runtimeCell(samples: Sample[]): string {
  return samples.length ? formatMean(meanOf(samples)) : NONE;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value ?? null;
}

// SHA-256 (first 16 hex digits) of the canonical JSON of `on` and the `if` of every job (null without one).
export function digestOf(doc: Doc): string {
  const ifs = Object.fromEntries(Object.entries(doc.jobs ?? {}).map(([id, j]) => [id, j?.if ?? null]));
  const text = JSON.stringify(canonical({ on: doc.on, ifs }));
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function eventsOf(on: unknown): Record<string, any> {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
  return (on as Record<string, any>) ?? {};
}

export function isManualOnly(doc: Doc): boolean {
  const events = Object.keys(eventsOf(doc.on));
  return events.length > 0 && events.every((e) => e === 'workflow_dispatch');
}

function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`);
}

// Whether a push or pull request filter matches a branch (`branches`, `branches-ignore`, glob patterns).
export function matchesBranch(cfg: any, branch: string): boolean {
  const hit = (list: string[]) => list.some((p) => globToRegExp(String(p)).test(branch));
  if (cfg?.branches) return hit(cfg.branches);
  if (cfg?.['branches-ignore']) return !hit(cfg['branches-ignore']);
  return true;
}

// Three-valued evaluation of a job condition for an event on a branch: false only when the condition is surely false.
// Known atoms: true, false, github.event_name, github.ref and github.base_ref compared with == or != to a quoted text;
// every other atom may be true or false. Supports !, &&, || and parentheses; anything else counts as unknown.
type Tri = boolean | null;
export function conditionHolds(cond: unknown, event: string, branch: string): boolean {
  if (cond === undefined || cond === null) return true;
  if (typeof cond === 'boolean') return cond;
  let text = String(cond).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  if (wrapped) text = wrapped[1].trim();
  const isPr = event === 'pull_request' || event === 'pull_request_target';
  const ctx: Record<string, string | null> = {
    'github.event_name': event,
    'github.ref': isPr ? null : `refs/heads/${branch}`,
    'github.base_ref': isPr ? branch : '',
  };
  const tokens = text.match(/'(?:[^']|'')*'|&&|\|\||==|!=|!|\(|\)|[^\s()!=&|']+/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const literal = (t: string) => (t.startsWith("'") ? t.slice(1, -1).replace(/''/g, "'") : undefined);
  function primary(): Tri {
    const t = tokens[i++];
    if (t === undefined) return null;
    if (t === '(') {
      const v = or();
      if (tokens[i] === ')') i++;
      return v;
    }
    if (t === '!') {
      const v = primary();
      return v === null ? null : !v;
    }
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (peek() === '==' || peek() === '!=') {
      const op = tokens[i++];
      const rhs = tokens[i++];
      const left = t in ctx ? ctx[t] : null;
      const right = rhs === undefined ? undefined : literal(rhs);
      if (left === null || right === undefined) return null;
      return op === '==' ? left === right : left !== right;
    }
    return null;
  }
  function and(): Tri {
    let v = primary();
    while (peek() === '&&') {
      i++;
      const r = primary();
      v = v === false || r === false ? false : v === null || r === null ? null : true;
    }
    return v;
  }
  function or(): Tri {
    let v = and();
    while (peek() === '||') {
      i++;
      const r = and();
      v = v === true || r === true ? true : v === null || r === null ? null : false;
    }
    return v;
  }
  const result = or();
  if (i < tokens.length) return true;
  return result !== false;
}

function anyJobRuns(doc: Doc, event: string, branch: string): boolean {
  const jobs = Object.values(doc.jobs ?? {});
  return jobs.length > 0 && jobs.some((j) => conditionHolds(j?.if, event, branch));
}

export function isAutomatic(file: string, doc: Doc): boolean {
  return !isManualOnly(doc) && !DISABLED.has(file) && Object.keys(eventsOf(doc.on)).length > 0;
}

// The branches on which a workflow file is dispatched by another automatically started workflow of the repository
// (`gh workflow run <file or name> ... --ref <branch>`).
export function dispatchedBranches(file: string, files: Files): Set<string> {
  const target = files[file];
  const names = new Set([file, target?.name].filter(Boolean));
  const out = new Set<string>();
  for (const [other, doc] of Object.entries(files)) {
    if (other === file || !isAutomatic(other, doc)) continue;
    for (const job of Object.values(doc.jobs ?? {})) {
      for (const step of job?.steps ?? []) {
        for (const m of String(step?.run ?? '').matchAll(/gh\s+workflow\s+run\s+("[^"]+"|'[^']+'|\S+)([^\n]*)/g)) {
          const name = m[1].replace(/^["']|["']$/g, '');
          const ref = /--ref[\s=]+("[^"]+"|'[^']+'|\S+)/.exec(m[2]);
          if (names.has(name) && ref) out.add(ref[1].replace(/^["']|["']$/g, ''));
        }
      }
    }
  }
  return out;
}

// The labels the YAML gives a branch cell, by the rules at the top of this file, in the order of LABELS.
export function expectedLabels(file: string, files: Files, branch: string): string[] {
  const doc = files[file];
  const labels = new Set<string>();
  if (!EXISTING_BRANCHES.has(branch) || !isAutomatic(file, doc)) return [];
  const on = eventsOf(doc.on);
  if ('push' in on && matchesBranch(on.push, branch) && anyJobRuns(doc, 'push', branch)) labels.add('push');
  for (const event of ['pull_request', 'pull_request_target']) {
    if (event in on && matchesBranch(on[event], branch) && anyJobRuns(doc, event, branch)) labels.add('PR');
  }
  if (
    'workflow_dispatch' in on &&
    dispatchedBranches(file, files).has(branch) &&
    anyJobRuns(doc, 'workflow_dispatch', branch)
  ) {
    labels.add('dispatch');
  }
  if (branch === DEFAULT_BRANCH) {
    if ('schedule' in on && anyJobRuns(doc, 'schedule', branch)) labels.add('schedule');
    if ('issue_comment' in on && anyJobRuns(doc, 'issue_comment', branch)) labels.add('comment');
    if ('workflow_run' in on && anyJobRuns(doc, 'workflow_run', branch)) labels.add('CI run');
  }
  return LABELS.filter((l) => labels.has(l));
}

export function parseCell(cell: string): { labels?: string[]; error?: string } {
  if (cell === NONE) return { labels: [] };
  const parts = cell.split(' + ');
  const bad = parts.find((p) => !LABELS.includes(p));
  if (bad !== undefined) return { error: `unknown label "${bad}" (allowed: ${LABELS.join(', ')}, ${NONE})` };
  if (new Set(parts).size !== parts.length) return { error: `a label repeats in "${cell}"` };
  const ordered = LABELS.filter((l) => parts.includes(l));
  if (ordered.join(' + ') !== cell) return { error: `labels out of order in "${cell}" (order: ${LABELS.join(', ')})` };
  return { labels: parts };
}

// The errors of a WORKFLOWS entry against its YAML.
export function checkEntry(file: string, files: Files, entry: Entry): string[] {
  const errors: string[] = [];
  const actual = digestOf(files[file]);
  if (entry.digest !== actual) {
    errors.push(`${file}: triggers or job conditions changed (digest ${actual}); review its cells and digest`);
  }
  for (const branch of BRANCHES) {
    const cell = parseCell(entry[branch]);
    if (cell.error) {
      errors.push(`${file} ${branch}: ${cell.error}`);
      continue;
    }
    const want = expectedLabels(file, files, branch).join(' + ') || NONE;
    if (want !== entry[branch]) errors.push(`${file} ${branch}: the YAML gives "${want}", the cell "${entry[branch]}"`);
  }
  return errors;
}

// The rows of the table; the file holds nothing else.
export function parseTable(md: string): { rows: { line: number; cells: string[] }[]; errors: string[] } {
  const errors: string[] = [];
  const rows: { line: number; cells: string[] }[] = [];
  let header: string[] | null = null;
  md.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    if (!line.startsWith('|')) {
      errors.push(`line ${i + 1}: the file holds only the table: ${line}`);
      return;
    }
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    if (!header) header = parts;
    else if (parts.every((c) => /^:?-+:?$/.test(c))) return;
    else rows.push({ line: i + 1, cells: parts });
  });
  if (!header || header.join('|') !== HEADER.join('|')) errors.push(`the table header must be: ${HEADER.join(' | ')}`);
  return { rows, errors };
}

// The files a workflow cell links, or the GitHub-managed workflow it names.
function filesOf(cell: string, dynamic: Record<string, Dynamic>): { files?: string[]; error?: string } {
  const links = [...cell.matchAll(/\[[^\]]+\]\(([^)]*)\)/g)].map((m) => m[1]);
  if (links.length === 0) {
    const file = Object.keys(dynamic).find((f) => dynamic[f].name === cell);
    return file ? { files: [file] } : { error: `"${cell}" links no workflow file and is no GitHub-managed workflow` };
  }
  const bad = links.find((l) => !/^\.\.\/\.github\/workflows\/[^/]+\.ya?ml$/.test(l));
  if (bad) return { error: `link ${bad} is not ../.github/workflows/<file>.yml or .yaml` };
  return { files: links.map((l) => l.slice('../.github/workflows/'.length)) };
}

export type Options = {
  measurements?: Record<string, Sample[]>;
  dynamic?: Record<string, Dynamic>;
  workflows?: Record<string, Entry>;
};

// files: { '<file name>': <parsed YAML> } of every *.yml and *.yaml under .github/workflows.
export function checkTable(md: string, files: Files, measurements: Record<string, Sample[]>, opts: Options = {}) {
  const dynamic = opts.dynamic ?? DYNAMIC;
  const workflows = opts.workflows ?? WORKFLOWS;
  const { rows, errors } = parseTable(md);
  const seen = new Set<string>();
  for (const { line, cells: row } of rows) {
    const at = `line ${line}`;
    if (row.length !== HEADER.length) {
      errors.push(`${at}: ${row.length} cells, expected ${HEADER.length}`);
      continue;
    }
    const [wfCell, ...rest] = row;
    const runtime = rest[BRANCHES.length];
    const linked = filesOf(wfCell, dynamic);
    if (linked.error) {
      errors.push(`${at}: ${linked.error}`);
      continue;
    }
    for (const file of linked.files) {
      if (seen.has(file)) {
        errors.push(`${at}: ${file} is in two rows`);
        continue;
      }
      seen.add(file);
      const isDynamic = file in dynamic;
      if (!isDynamic && !files[file]) {
        errors.push(`${at}: ${file} is no file under .github/workflows`);
        continue;
      }
      const entry = isDynamic ? dynamic[file] : workflows[file];
      if (!entry) errors.push(`${at}: WORKFLOWS has no entry for ${file}`);
      else {
        BRANCHES.forEach((branch, i) => {
          if (rest[i] !== entry[branch]) errors.push(`${at}: ${branch} of ${file} must be: ${entry[branch]}`);
        });
      }
      const samples = measurements[file];
      if (!samples) errors.push(`${at}: no measurement entry for ${file}`);
      else if (runtime !== runtimeCell(samples)) {
        errors.push(`${at}: ${file} must show ${runtimeCell(samples)} as measured, not ${runtime}`);
      }
    }
  }
  for (const file of Object.keys(files)) {
    if (!seen.has(file)) errors.push(`missing row for ${file}`);
    if (workflows[file]) errors.push(...checkEntry(file, files, workflows[file]));
  }
  for (const file of Object.keys(dynamic)) if (!seen.has(file)) errors.push(`missing row for ${file}`);
  for (const file of Object.keys(workflows)) if (!(file in files)) errors.push(`WORKFLOWS entry ${file} has no file`);
  for (const [file, samples] of Object.entries(measurements)) {
    if (!(file in files) && !(file in dynamic)) errors.push(`measurement for ${file}, which is no workflow`);
    errors.push(...checkSamples(file, samples));
  }
  return errors;
}

// A sample list holds at most 20 first-attempt runs, each with a positive active time and a unique run id.
export function checkSamples(file: string, samples: Sample[]): string[] {
  const errors: string[] = [];
  if (!Array.isArray(samples) || samples.length > 20) return [`invalid measurement for ${file}: 0 to 20 samples`];
  const ids = new Set<number>();
  for (const s of samples) {
    const ok =
      Array.isArray(s) &&
      s.length === 3 &&
      Number.isInteger(s[0]) &&
      s[0] > 0 &&
      typeof s[1] === 'string' &&
      s[1] !== '' &&
      typeof s[2] === 'number' &&
      s[2] > 0;
    if (!ok) errors.push(`invalid measurement for ${file}: sample ${JSON.stringify(s)}`);
    else if (ids.has(s[0])) errors.push(`invalid measurement for ${file}: run ${s[0]} twice`);
    else ids.add(s[0]);
  }
  return errors;
}
