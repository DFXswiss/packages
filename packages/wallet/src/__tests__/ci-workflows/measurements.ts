// The record docs/ci-workflow-runs.json and the table docs/ci-workflows.md it gives. Record and table have the form of
// scripts/ci_workflow_table.py of DFXswiss/agent, which every repository that adopts A38 uses: `measure` there renews the
// times from recorded runs, `render` makes the table and `check` compares both and applies the limits. render() here
// gives the same text, so a table that no longer matches its record fails in PR CI as well.
//
// A cell holds the mean time of a run from its start to its end in minutes, as a person waits for it: the wait for a
// runner counts, and jobs that run at the same time count once. `mean` is a reading without recorded runs (`reading`
// says where it is from), `runs` the recorded runs as [run ID, event, start, end]; with neither the cell says
// `not measured`. Never write a time that was not measured. `deploy` holds the same for the jobs that carry out a
// deployment (`deploy_jobs`): their time stands in brackets and counts in no total.

export const COLUMNS = ['PR', 'develop', 'staging', 'main'] as const;
export type Column = (typeof COLUMNS)[number];
export type Run = [id: number, event: string, start: string, end: string];
export type Part = { runs?: Run[]; mean?: string };
export type Cell = Part & { deploy?: Part };
export type Row = {
  name: string;
  files: string[];
  note?: string;
  // a workflow that checks a release pull request: its run stands in the column of the branch the release goes into
  release?: boolean;
  deploy_jobs?: string[];
  cells: Partial<Record<Column, Cell>>;
};
export type TimesRecord = {
  release: Record<string, string>;
  reading?: { read_at: string; basis: string };
  rows: Row[];
  // the workflow files that start nothing by themselves
  others: string[];
};

const NONE = '–';
const NOT_MEASURED = 'not measured';

// The mean of a part in tenths of a minute, so that no rounding error of a sum shows; null: not measured.
function tenths(part: Part): number | null {
  const runs = part.runs ?? [];
  if (runs.length === 0) return part.mean === undefined ? null : Math.round(Number(part.mean) * 10);
  const seconds = runs.reduce((sum, [, , start, end]) => sum + (Date.parse(end) - Date.parse(start)) / 1000, 0);
  return Math.round(seconds / (6 * runs.length));
}

const shown = (value: number | null) => (value === null ? NOT_MEASURED : `${(value / 10).toFixed(1)} min`);

// Every cell shows a time that counts, but one that holds a deployment alone.
const hasCheck = (cell: Cell) => !cell.deploy || cell.runs !== undefined || cell.mean !== undefined;

function cellText(cell: Cell | undefined): string {
  if (!cell) return NONE;
  const parts = hasCheck(cell) ? [shown(tenths(cell))] : [];
  if (cell.deploy) parts.push(`(${shown(tenths(cell.deploy))})`);
  return parts.join(' ');
}

function totalText(rows: Row[], column: Column): string {
  const cells = rows.flatMap((row) => row.cells[column] ?? []).filter(hasCheck);
  const values = cells.map(tenths);
  const measured = values.filter((value): value is number => value !== null);
  if (values.length === 0) return NONE;
  if (measured.length === 0) return NOT_MEASURED;
  const sum = shown(measured.reduce((a, b) => a + b, 0));
  return measured.length < values.length ? `≥ ${sum}` : sum;
}

const link = (file: string, text: string) => `[${text}](../.github/workflows/${file})`;

// The text of docs/ci-workflows.md.
export function render({ rows, others }: TimesRecord): string {
  const named = ({ name, files: [first, ...rest], note }: Row) =>
    [link(first, name), ...rest.map((file) => link(file, file))].join(', ') + (note ? ` (${note})` : '');
  const lines = [
    ['Workflow', ...COLUMNS],
    ['---', ...COLUMNS.map(() => '---')],
    ...rows.map((row) => [named(row), ...COLUMNS.map((column) => cellText(row.cells[column]))]),
    ['Total', ...COLUMNS.map((column) => totalText(rows, column))],
  ];
  const table = lines.map((line) => `| ${line.join(' | ')} |\n`).join('');
  return others.length === 0
    ? table
    : `${table}\nStarts nothing by itself: ${others.map((f) => `\`${f}\``).join(', ')}.\n`;
}
