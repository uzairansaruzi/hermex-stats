import { features } from './contract';

// The owner's private page: plain server-rendered tables with inline bars, scoped to the
// `?weeks=` calendar weeks (12 by default) up to the week just ended. Most of a week's reports
// arrive during the following week, so the week just ended is still filling; a phone opened later
// than that still sends the week it missed. Every count is "reports received"; nothing proves two
// reports came from different phones.

const groups = ['hermes', 'webui', 'mixed', 'none'] as const;
type Group = (typeof groups)[number];
const groupLabels: Record<Group, string> = { hermes: 'Hermes only', webui: 'webui only', mixed: 'Mixed', none: 'No server' };
const groupSql = `CASE WHEN servers_hermes > 0 AND servers_webui > 0 THEN 'mixed' WHEN servers_hermes > 0 THEN 'hermes'
  WHEN servers_webui > 0 THEN 'webui' ELSE 'none' END`;
const cards = ['tip', 'star'] as const;
const cardSteps = ['shown', 'dismissed', 'link_opened'] as const;
const settings = ['push_enabled', 'app_lock'] as const;
// What the app actually tallies for these, which their names overstate.
const featureLabels: Partial<Record<(typeof features)[number], string>> = {
  live_activity: 'live_activity (started, including automatic starts)',
  home_widget: 'home_widget (widget or control link opened)',
};

interface WeekRow { week: string; reports: number; first_of_month: number; responses: number; hermes: number; webui: number; mixed: number; none: number }
interface CohortRow { install_day: string; week: string; reports: number }
interface ResponsesRow { week: string; responses: number }
interface ServersRow { week: string; label: string; servers: number }
interface CountRow { label: string; reports: number }
type GroupRow = { grp: Group; reports: number } & Record<string, number>;
type CardRow = Record<string, number>;

/** Monday of an ISO week (`2026-W46`), as a UTC date. */
function mondayOf(week: string): Date {
  const [year = 0, number = 0] = week.split('-W').map(Number);
  const january4 = new Date(Date.UTC(year, 0, 4));
  const firstMonday = january4.getTime() - ((january4.getUTCDay() + 6) % 7) * 86_400_000;
  return new Date(firstMonday + (number - 1) * 7 * 86_400_000);
}

/** The ISO week (`2026-W46`) containing a `YYYY-MM-DD` day. */
export function weekOf(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const thursday = new Date(date.getTime() + (3 - ((date.getUTCDay() + 6) % 7)) * 86_400_000);
  const year = thursday.getUTCFullYear();
  const number = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * 86_400_000)) + 1;
  return `${year}-W${String(number).padStart(2, '0')}`;
}

const weeksBetween = (from: string, to: string) => Math.round((mondayOf(to).getTime() - mondayOf(from).getTime()) / (7 * 86_400_000));
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const addWeeks = (week: string, count: number) => weekOf(isoDay(new Date(mondayOf(week).getTime() + count * 7 * 86_400_000)));

function median(sorted: number[]): number {
  const middle = sorted.length >> 1;
  if (sorted.length % 2) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '–');
const bar = (value: number, max: number) => `<span class="bar" style="width:${max ? Math.round((value / max) * 240) : 0}px"></span>`;

function table(title: string, headers: string[], rows: (string | number)[][], note?: string): string {
  return `<section><h2>${escape(title)}</h2>${note ? `<p class="note">${escape(note)}</p>` : ''}<table>
<thead><tr>${headers.map(header => `<th>${escape(header)}</th>`).join('')}</tr></thead>
<tbody>${rows.map(cells => `<tr>${cells.map(cell => `<td>${typeof cell === 'number' ? escape(cell) : cell}</td>`).join('')}</tr>`).join('\n')}</tbody>
</table></section>`;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** A counted list with a bar per row, in the order given. Rows past `limit` become one last row. */
function spread(title: string, rows: CountRow[], limit = rows.length): string {
  const rest = rows.slice(limit);
  const shown = rest.length ? [...rows.slice(0, limit), { label: `${rest.length} others`, reports: sum(rest.map(row => row.reports)) }] : rows;
  const max = Math.max(0, ...shown.map(row => row.reports));
  return table(title, ['', 'Reports received', ''], shown.map(row => [escape(row.label), row.reports, bar(row.reports, max)]));
}

/** Each label's share of the Hermes servers in a week's reports, one column per week that has any. */
function weeklyShare(title: string, rows: ServersRow[], note: string): string {
  const weeks = [...new Set(rows.map(row => row.week))].sort().reverse();
  const labels = [...new Set(rows.map(row => row.label))].sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const servers = (week: string, label?: string) =>
    sum(rows.filter(row => row.week === week && (label === undefined || row.label === label)).map(row => row.servers));
  return table(title, ['', ...weeks.map(week => `${week} (${servers(week)})`)],
    labels.map(label => [escape(label), ...weeks.map(week => {
      const count = servers(week, label);
      return `${percent(count, servers(week))} <span class="dim">${count}</span>`;
    })]), note);
}

/** `0.23.4` as `0.23`; `other` and `unknown` stay as they are. */
const releaseLine = (version: string) => version.split('.').slice(0, 2).join('.');

export async function renderDashboard(db: D1Database, url: URL): Promise<Response> {
  const requested = Number.parseInt(url.searchParams.get('weeks') ?? '', 10);
  const scope = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 520) : 12;
  const current = weekOf(isoDay(new Date()));
  const latest = addWeeks(current, -1);
  const scopeWeeks = Array.from({ length: scope }, (_, index) => addWeeks(latest, -index));
  const since = addWeeks(latest, 1 - scope);
  const arrivalsEnd = isoDay(new Date(mondayOf(current).getTime() + 6 * 86_400_000));

  const hermesServersBy = (label: string) => `SELECT week, ${label} AS label, COUNT(*) AS servers
    FROM reports, json_each(reports.server_versions) AS entry WHERE week BETWEEN ? AND ? AND json_extract(entry.value, '$.kind') = 'hermes'
    GROUP BY week, label`;
  const countBy = (column: 'country' | 'language' | 'device_model' | 'days_active') =>
    `SELECT COALESCE(${column}, 'unknown') AS label, COUNT(*) AS reports FROM reports WHERE week BETWEEN ? AND ?
     GROUP BY label ORDER BY ${column === 'days_active' ? 'label' : 'reports DESC'}`;
  const query = <T>(sql: string) => db.prepare(sql).bind(since, latest).all<T>().then(result => result.results);
  const [weeklyRows, cohorts, versions, gateways, appVersions, osVersions, serverCounts, byGroup, [cardTotals], responses, countries, languages, devices, activeDays] = await Promise.all([
    query<WeekRow>(`SELECT week, COUNT(*) AS reports, SUM(first_report_of_month) AS first_of_month, SUM(completed_responses) AS responses,
      ${groups.map(group => `SUM(${groupSql} = '${group}') AS ${group}`).join(', ')}
      FROM reports WHERE week BETWEEN ? AND ? GROUP BY week ORDER BY week DESC`),
    query<CohortRow>('SELECT install_day, week, COUNT(*) AS reports FROM reports WHERE week BETWEEN ? AND ? GROUP BY install_day, week'),
    query<ServersRow>(hermesServersBy("json_extract(entry.value, '$.version')")),
    query<ServersRow>(hermesServersBy("COALESCE(json_extract(entry.value, '$.gateway'), 'not reported (format 1)')")),
    query<CountRow>(`SELECT channel || ' ' || app_version AS label, COUNT(*) AS reports FROM reports WHERE week BETWEEN ? AND ? GROUP BY label ORDER BY reports DESC`),
    query<CountRow>('SELECT os_version AS label, COUNT(*) AS reports FROM reports WHERE week BETWEEN ? AND ? GROUP BY label ORDER BY reports DESC'),
    query<CountRow>(`SELECT CASE WHEN servers_hermes + servers_webui >= 5 THEN '5 or more' ELSE CAST(servers_hermes + servers_webui AS TEXT) END AS label,
      COUNT(*) AS reports FROM reports WHERE week BETWEEN ? AND ? GROUP BY label ORDER BY label`),
    query<GroupRow>(`SELECT ${groupSql} AS grp, COUNT(*) AS reports,
      ${[...features.map(name => `feature_${name}`), ...settings.map(name => `setting_${name}`)].map(column => `SUM(${column}) AS ${column}`).join(', ')}
      FROM reports WHERE week BETWEEN ? AND ? GROUP BY grp`),
    query<CardRow>(`SELECT ${cards.flatMap(card => cardSteps.map(step => `SUM(card_${card}_${step}) AS card_${card}_${step}`)).join(', ')}
      FROM reports WHERE week BETWEEN ? AND ?`),
    query<ResponsesRow>('SELECT week, completed_responses AS responses FROM reports WHERE week BETWEEN ? AND ? ORDER BY completed_responses'),
    query<CountRow>(countBy('country')),
    query<CountRow>(countBy('language')),
    query<CountRow>(countBy('device_model')),
    query<CountRow>(countBy('days_active')),
  ]);

  const reported = new Map(weeklyRows.map(row => [row.week, row]));
  const weekly = scopeWeeks.map(week => reported.get(week) ?? { week, reports: 0, first_of_month: 0, responses: 0, hermes: 0, webui: 0, mixed: 0, none: 0 });
  const weekLabel = (week: string) => week === latest ? `${escape(week)} <span class="dim">mostly arriving until ${arrivalsEnd}</span>` : escape(week);
  const responsesByWeek = new Map<string, number[]>();
  for (const row of responses) {
    const sorted = responsesByWeek.get(row.week) ?? [];
    sorted.push(row.responses);
    responsesByWeek.set(row.week, sorted);
  }

  const sections: string[] = [];
  const maxWeekly = Math.max(0, ...weekly.map(row => row.reports));
  sections.push(table('Reports received per week', ['Week', 'Reports received', ''],
    weekly.map(row => [weekLabel(row.week), row.reports, bar(row.reports, maxWeekly)]),
    'Most of a week\'s reports arrive during the week after it, so the latest week is still filling. A phone opened later still sends the last week it was used, so older weeks can grow too.'));

  const months = new Map<string, number>();
  for (const row of weekly) {
    const month = mondayOf(row.week).toISOString().slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + row.first_of_month);
  }
  sections.push(table('Reports received per month', ['Month', 'First reports of the month'], [...months].map(([month, reports]) => [escape(month), reports]),
    'Reports marked first of their month, grouped by the month of the report week\'s Monday. The oldest month in scope can be partial.'));

  const cohortCells = new Map<string, number[]>();
  for (const row of cohorts) {
    const cohort = weekOf(row.install_day);
    const offset = weeksBetween(cohort, row.week);
    if (offset < 0) continue;
    const cells = cohortCells.get(cohort) ?? [];
    cells[offset] = (cells[offset] ?? 0) + row.reports;
    cohortCells.set(cohort, cells);
  }
  const span = Math.max(0, ...[...cohortCells.values()].map(cells => cells.length - 1));
  const cohortRow = (cohort: string, cells: number[]) => {
    const peak = Math.max(...cells.filter(Boolean));
    return Array.from({ length: span + 1 }, (_, offset) => {
      const reports = cells[offset];
      if (reports === undefined) return '';
      return offset === weeksBetween(cohort, latest) ? `${reports} <span class="dim">…</span>` : `${reports} <span class="dim">${percent(reports, peak)}</span>`;
    });
  };
  sections.push(table('Reports by install week', ['Install week', ...Array.from({ length: span + 1 }, (_, week) => `+${week}`)],
    [...cohortCells].sort(([a], [b]) => (a < b ? 1 : -1)).map(([cohort, cells]) => [escape(cohort), ...cohortRow(cohort, cells)]),
    'Reports received for each install week, by weeks since install, as a share of that install week\'s best week: people allow reports over several weeks, so the first is no baseline. … is the week still filling. Hermex 1.7 (2026-W39) first recorded the install day, so earlier installs count from their first launch of 1.7 or later. Install day resets on reinstall.'));

  sections.push(table('Hermes and webui per week', ['Week', ...groups.map(group => groupLabels[group])],
    weekly.map(row => [weekLabel(row.week), ...groups.map(group => `${row[group]} <span class="dim">${percent(row[group], row.reports)}</span>`)])));

  sections.push(weeklyShare('Hermes server versions per week', versions.map(row => ({ ...row, label: releaseLine(row.label) })),
    'Share of the Hermes servers in each week\'s reports, by release line.'));
  sections.push(weeklyShare('Hermes server gateways per week', gateways, 'Share of the Hermes servers in each week\'s reports.'));

  const groupTotals = new Map(byGroup.map(row => [row.grp, row]));
  const shownGroups = groups.filter(group => groupTotals.has(group));
  const usageRow = (label: string, column: string) => [escape(label), ...shownGroups.map(group => {
    const row = groupTotals.get(group);
    return row ? `${row[column] ?? 0} <span class="dim">${percent(row[column] ?? 0, row.reports)}</span>` : '';
  })];
  sections.push(table('Feature usage by server mix', ['Feature', ...shownGroups.map(group => `${groupLabels[group]} (${groupTotals.get(group)?.reports ?? 0})`)],
    [...features.map(name => usageRow(featureLabels[name] ?? name, `feature_${name}`)), ...settings.map(name => usageRow(`setting: ${name}`, `setting_${name}`))],
    'Reports in which the feature was used that week (features) or the setting was on when the report was built (settings).'));

  sections.push(table('Card funnel', ['Card', 'Shown', 'Dismissed', 'Link opened'], cards.map(card => {
    const shown = cardTotals?.[`card_${card}_shown`] ?? 0;
    return [escape(card), shown, ...(['dismissed', 'link_opened'] as const).map(step => {
      const value = cardTotals?.[`card_${card}_${step}`] ?? 0;
      return `${value} <span class="dim">${percent(value, shown)}</span>`;
    })];
  })));

  sections.push(spread('App versions at send', appVersions), spread('iOS versions at send', osVersions));

  sections.push(table('Completed responses per week', ['Week', 'Total', 'Mean per report', 'Median per report'],
    weekly.map(row => [weekLabel(row.week), row.responses, row.reports ? Math.round(row.responses / row.reports) : 0, median(responsesByWeek.get(row.week) ?? [])])));
  sections.push(spread('Days active in the week', activeDays), spread('Servers configured at send', serverCounts),
    spread('Countries', countries, 15), spread('Languages', languages), spread('Device models', devices, 15));

  return page(scope, `<p class="note">${scope} week${scope === 1 ? '' : 's'}, ${escape(since)} to ${escape(latest)}. Server, setting and version counts are read when a report is sent, the week after the one it covers.
Every count is reports received: nothing proves two reports came from different phones.</p>${sections.join('\n')}`);
}

function page(scope: number, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hermex usage reports</title><style>
:root { color-scheme: light dark; font: 14px/1.4 -apple-system, system-ui, sans-serif; }
body { max-width: 960px; margin: 2rem auto; padding: 0 1rem; }
h1 { font-size: 1.4rem; } h2 { font-size: 1.05rem; margin: 2rem 0 .4rem; }
section { overflow-x: auto; } table { border-collapse: collapse; width: 100%; } th, td { text-align: left; padding: .25rem .6rem .25rem 0; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
td { white-space: nowrap; } .bar { display: inline-block; height: .7rem; background: #4f7cff; border-radius: 2px; }
.dim, .note { opacity: .6; } form { margin: 1rem 0; }
</style></head><body><h1>Hermex usage reports</h1>
<form><label>Report weeks <input name="weeks" type="number" min="1" max="520" value="${scope}"></label> <button>Show</button></form>
${body}</body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
