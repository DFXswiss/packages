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
// (conditionHolds) removes it, and so does an event whose runs GitHub ends at startup (NOT_STARTING). A branch that
// does not exist in the repository, a workflow that starts only by hand (workflow_dispatch), and a workflow disabled on
// GitHub (DISABLED) have `—` in every cell.
// WORKFLOWS holds the canonical cells of every file and the digest of its triggers and job conditions; the samples of
// the runtime are in ./measurements. checkTable() fails when
// - a workflow file is linked by no row or by two, a link names no workflow file, or a row without a link is no
//   GitHub-managed workflow of DYNAMIC; also a file without a WORKFLOWS entry and an entry without a file;
// - a branch cell differs from the canonical cell of its file (a swapped, missing or extra branch included);
// - the digest of a file's `on` and the `if` of each of its jobs (digestOf) differs from WORKFLOWS: any change of an
//   event, activity type, branch, path, cron, input or job condition fails until its cells are reviewed and its
//   digest updated;
// - the canonical cells contradict the YAML by the rules above (checkEntry), a file has an event outside
//   KNOWN_EVENTS, or an automatic workflow sends a dispatch whose workflow or ref the checker cannot read;
// - a workflow cell is not exactly one link (or one DYNAMIC name), or the header is not followed by the delimiter row;
// - the runtime cell is not the mm:ss of the mean of the file's samples (rounded to the nearest second, half up), or
//   not `—` for a file without a sample; a file without an entry in MEASUREMENTS or an entry without a file fails;
// - anything but the table is in the file.
//
// Live settings, no part of the repository, read from the GitHub REST API on 2026-12-17: GET /repos/DFXswiss/packages
// (default_branch develop) and GET /repos/DFXswiss/packages/actions/workflows (storybook.yml is disabled_manually; no
// GitHub-managed workflow and no registration without a file has a run that counts). The branches main, staging and
// develop exist, staging since 2026-12-26.
import { createHash } from 'crypto';

export const NONE = '—';
export const DEFAULT_BRANCH = 'develop';
export const BRANCHES = ['main', 'staging', 'develop'] as const;
export const EXISTING_BRANCHES = new Set(['main', 'staging', 'develop']);
export const DISABLED = new Set(['storybook.yml']);
// Events whose runs GitHub ends with startup_failure (no job runs), so they start nothing that does work, per file.
// None today: the only entry was the pull_request_target of the retired a38-guard.yml.
export const NOT_STARTING: Record<string, string[]> = {};
// The A38 guard workflows this repository retired: the Hub of agent.dfx.swiss judges A38 with the check run
// agent/approval (ADR-871 section 7 phase 3 of DFXswiss/agent). Neither file may exist, and no workflow_run may list
// their names (checkRetired).
export const RETIRED = { files: ['a38-guard.yml', 'a38-pr-event.yml'], names: ['dfx pr guard', 'a38 pr event'] };
export const HEADER = ['Workflow', ...BRANCHES, 'Ø mm:ss'];
export const LABELS = ['push', 'PR', 'dispatch', 'schedule', 'comment', 'CI run'];
// The events the rules read; any other event of a workflow file fails until a rule covers it.
export const KNOWN_EVENTS = new Set([
  'push',
  'pull_request',
  'pull_request_target',
  'workflow_dispatch',
  'schedule',
  'issue_comment',
  'workflow_run',
]);

export type Branch = (typeof BRANCHES)[number];
export type Cells = Record<Branch, string>;
export type Entry = Cells & { digest: string };
export type Dynamic = Cells & { name: string };
// [run id, event, active seconds]
export type Sample = [number, string, number];
export type Step = { run?: string; uses?: string; with?: Record<string, unknown> };
export type Doc = { name?: string; on?: any; jobs?: Record<string, { if?: unknown; steps?: Step[] }> };
export type Files = Record<string, Doc>;

const cells = (main: string, staging: string, develop: string): Cells => ({ main, staging, develop });

// GitHub-managed workflows without a file that run today: none.
export const DYNAMIC: Record<string, Dynamic> = {};

// The canonical branch cells and the digest (digestOf) of every workflow file.
export const WORKFLOWS: Record<string, Entry> = {
  'auto-release-pr.yaml': { ...cells(NONE, 'push', 'push + CI run'), digest: 'c93c6f16606ade54' },
  'develop-head-ci.yml': { ...cells(NONE, NONE, 'schedule + CI run'), digest: '3b7bd78271622098' },
  'pr.yaml': { ...cells(NONE, 'push', 'push + PR + dispatch'), digest: 'b7e1ca2d52c30aaa' },
  'publish.yaml': { ...cells(NONE, NONE, 'push'), digest: '4f38274c876cde1b' },
  'release-gate.yml': { ...cells('PR', NONE, 'schedule + comment + CI run'), digest: '26c336399c28acd4' },
  'release-source.yml': { ...cells('PR', 'PR + dispatch', 'dispatch'), digest: '81d18e36306a67ed' },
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

// A GitHub filter pattern as a regular expression: `**` any text, `*` any text without `/`, `?` and `+` zero-or-one
// and one-or-more of the preceding character, `[...]` a character class; every other character stands for itself.
export function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.^${}()|\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`);
}

// Whether a list of patterns matches a branch: patterns apply in order, a `!` pattern excludes, the last match wins.
function matchesList(list: unknown[], branch: string): boolean {
  let hit = false;
  for (const raw of list) {
    const p = String(raw);
    if (p.startsWith('!')) {
      if (globToRegExp(p.slice(1)).test(branch)) hit = false;
    } else if (globToRegExp(p).test(branch)) hit = true;
  }
  return hit;
}

// Whether a push or pull request filter matches a branch (`branches`, `branches-ignore`). A filter with only `tags` or
// `tags-ignore` starts on tags alone, never on a branch.
export function matchesBranch(cfg: any, branch: string): boolean {
  if (cfg?.branches) return matchesList(cfg.branches, branch);
  if (cfg?.['branches-ignore']) return !matchesList(cfg['branches-ignore'], branch);
  if (cfg?.tags || cfg?.['tags-ignore']) return false;
  return true;
}

// Three-valued evaluation of a job condition for an event on a branch: false only when the condition is surely false.
// Known atoms: true, false, github.event_name, github.ref and github.base_ref compared with == or != to a quoted text
// (ignoring case, as GitHub does);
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
      // GitHub compares texts ignoring case.
      const equal = left.toLowerCase() === right.toLowerCase();
      return op === '==' ? equal : !equal;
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

// Splits the arguments of one shell command line into words, without quotes.
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

// The flags of `gh workflow run`: with a value, and without one (`--json` reads the inputs from stdin).
const GH_FLAGS_WITH_VALUE = new Set(['--ref', '-r', '--repo', '-R', '--field', '-f', '--raw-field', '-F']);
const GH_FLAGS_WITHOUT_VALUE = new Set(['--json']);
const unresolved = (word: string) => /[$`]/.test(word);

// The dispatches the steps of a workflow send: `gh workflow run <file or name> [--ref|-r <branch>]` (without a ref:
// the default branch), also across backslash line continuations. `workflow` or `ref` is null when the text holds a
// variable or a flag the checker does not know; a dispatch through the REST API, github-script or an action (a `uses`
// step whose name holds "dispatch" or whose `with` names a `workflow`) is reported with both null, as the checker
// cannot read it.
export function dispatchesOf(doc: Doc): { workflow: string | null; ref: string | null }[] {
  const out: { workflow: string | null; ref: string | null }[] = [];
  for (const job of Object.values(doc?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      const text = [String(step?.run ?? ''), JSON.stringify(step?.with ?? {})].join('\n');
      const joined = text.replace(/\\\r?\n/g, ' ');
      for (const m of joined.matchAll(/\bgh\s+workflow\s+run\b([^\n;&|]*)/g)) {
        const args = words(m[1]);
        let workflow: string | undefined;
        let ref: string = DEFAULT_BRANCH;
        let unknownFlag = false;
        for (let k = 0; k < args.length; k++) {
          const a = args[k];
          const eq = /^(--?[A-Za-z-]+)=(.*)$/.exec(a);
          const flag = eq ? eq[1] : a;
          const value = eq ? eq[2] : args[k + 1];
          if (flag === '--ref' || flag === '-r') ref = value ?? '';
          if (GH_FLAGS_WITH_VALUE.has(flag)) {
            if (!eq) k++;
          } else if (GH_FLAGS_WITHOUT_VALUE.has(flag)) continue;
          else if (a.startsWith('-')) unknownFlag = true;
          else if (workflow === undefined) workflow = a;
        }
        out.push({
          workflow: workflow === undefined || unresolved(workflow) || unknownFlag ? null : workflow,
          ref: unresolved(ref) || ref === '' || unknownFlag ? null : ref,
        });
      }
      const action =
        step?.uses !== undefined && (/dispatch/i.test(String(step.uses)) || 'workflow' in (step.with ?? {}));
      if (action || /actions\/workflows\/[^\s]*\/dispatches|createWorkflowDispatch/.test(text)) {
        out.push({ workflow: null, ref: null });
      }
    }
  }
  return out;
}

// The branches on which a workflow file is dispatched by another automatically started workflow of the repository.
export function dispatchedBranches(file: string, files: Files): Set<string> {
  const names = new Set([file, files[file]?.name].filter(Boolean));
  const out = new Set<string>();
  for (const [other, doc] of Object.entries(files)) {
    if (other === file || !isAutomatic(other, doc)) continue;
    for (const d of dispatchesOf(doc))
      if (d.workflow !== null && d.ref !== null && names.has(d.workflow)) out.add(d.ref);
  }
  return out;
}

// The labels the YAML gives a branch cell, by the rules at the top of this file, in the order of LABELS.
export function expectedLabels(
  file: string,
  files: Files,
  branch: string,
  notStarting: Record<string, string[]> = NOT_STARTING,
): string[] {
  const doc = files[file];
  const labels = new Set<string>();
  if (!EXISTING_BRANCHES.has(branch) || !isAutomatic(file, doc)) return [];
  const on = { ...eventsOf(doc.on) };
  for (const event of notStarting[file] ?? []) delete on[event];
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
export function checkEntry(
  file: string,
  files: Files,
  entry: Entry,
  notStarting: Record<string, string[]> = NOT_STARTING,
): string[] {
  const errors: string[] = [];
  const actual = digestOf(files[file]);
  if (entry.digest !== actual) {
    errors.push(`${file}: triggers or job conditions changed (digest ${actual}); review its cells and digest`);
  }
  for (const event of Object.keys(eventsOf(files[file].on))) {
    if (!KNOWN_EVENTS.has(event)) errors.push(`${file}: event ${event} is not covered by the rules of check.ts`);
  }
  for (const event of notStarting[file] ?? []) {
    if (!(event in eventsOf(files[file].on))) errors.push(`${file}: NOT_STARTING names ${event}, which it lacks`);
  }
  if (isAutomatic(file, files[file]) && dispatchesOf(files[file]).some((d) => d.workflow === null || d.ref === null)) {
    errors.push(`${file}: a dispatch whose workflow or ref check.ts cannot read`);
  }
  for (const branch of BRANCHES) {
    const cell = parseCell(entry[branch]);
    if (cell.error) {
      errors.push(`${file} ${branch}: ${cell.error}`);
      continue;
    }
    const want = expectedLabels(file, files, branch, notStarting).join(' + ') || NONE;
    if (want !== entry[branch]) errors.push(`${file} ${branch}: the YAML gives "${want}", the cell "${entry[branch]}"`);
  }
  return errors;
}

// The rows of the table; the file holds nothing else.
export function parseTable(md: string): { rows: { line: number; cells: string[] }[]; errors: string[] } {
  const errors: string[] = [];
  const rows: { line: number; cells: string[] }[] = [];
  let header: string[] | null = null;
  let delimiter = false;
  let blankAfterTable: number | null = null;
  md.split('\n').forEach((line, i) => {
    if (line.trim() === '') {
      // A blank line ends a Markdown table: only blank lines may follow it.
      if (header && blankAfterTable === null) blankAfterTable = i + 1;
      return;
    }
    if (blankAfterTable !== null && blankAfterTable > 0) {
      errors.push(`line ${blankAfterTable}: a blank line inside the table`);
      blankAfterTable = 0;
    }
    if (!line.startsWith('|')) {
      errors.push(`line ${i + 1}: the file holds only the table: ${line}`);
      return;
    }
    const parts = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    const isDelimiter = parts.every((c) => /^:?-+:?$/.test(c));
    if (!header) header = parts;
    else if (!delimiter) {
      if (isDelimiter && parts.length === header.length) delimiter = true;
      else errors.push(`line ${i + 1}: the delimiter row (| --- | ... |) must follow the header`);
      if (!isDelimiter) rows.push({ line: i + 1, cells: parts });
    } else if (isDelimiter) errors.push(`line ${i + 1}: a second delimiter row`);
    else rows.push({ line: i + 1, cells: parts });
  });
  if (!header || header.join('|') !== HEADER.join('|')) errors.push(`the table header must be: ${HEADER.join(' | ')}`);
  else if (!delimiter) errors.push('the table has no delimiter row');
  return { rows, errors };
}

// The file a workflow cell links, or the GitHub-managed workflow it names. The cell is exactly one link, or exactly
// the name of a GitHub-managed workflow: no second link and no other text.
function filesOf(cell: string, dynamic: Record<string, Dynamic>): { files?: string[]; error?: string } {
  const file = Object.keys(dynamic).find((f) => dynamic[f].name === cell);
  if (file) return { files: [file] };
  const links = [...cell.matchAll(/\[[^\]]*\]\(([^)]*)\)/g)];
  if (links.length === 0) return { error: `"${cell}" links no workflow file and is no GitHub-managed workflow` };
  const one = /^\[[^\]|]+\]\(([^)]*)\)$/.exec(cell);
  if (!one) return { error: `"${cell}" must be exactly one link to a workflow file, without other text` };
  if (!/^\.\.\/\.github\/workflows\/[^/)]+\.ya?ml$/.test(one[1])) {
    return { error: `link ${one[1]} is not ../.github/workflows/<file>.yml or .yaml` };
  }
  return { files: [one[1].slice('../.github/workflows/'.length)] };
}

// The errors of a retired guard workflow: a RETIRED file under .github/workflows, or a workflow_run trigger that lists
// a RETIRED workflow name.
export function checkRetired(files: Files): string[] {
  const errors: string[] = [];
  for (const file of RETIRED.files) if (file in files) errors.push(`${file} is retired and must not exist`);
  for (const [file, doc] of Object.entries(files)) {
    const listed: unknown[] = eventsOf(doc?.on).workflow_run?.workflows ?? [];
    for (const name of RETIRED.names) {
      if (listed.includes(name)) errors.push(`${file}: workflow_run lists the retired workflow "${name}"`);
    }
  }
  return errors;
}

export type Options = {
  measurements?: Record<string, Sample[]>;
  dynamic?: Record<string, Dynamic>;
  workflows?: Record<string, Entry>;
  // The files DISABLED and NOT_STARTING name (default: both lists).
  liveSettings?: string[];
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
  for (const file of opts.liveSettings ?? [...DISABLED, ...Object.keys(NOT_STARTING)]) {
    if (!(file in files)) errors.push(`DISABLED or NOT_STARTING names ${file}, which is no workflow file`);
  }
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
