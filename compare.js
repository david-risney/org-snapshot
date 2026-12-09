import { agentUserType, personFields } from './directory-profile.js';
import { renderTerminalReport } from './terminal-report.js';
import { resolveReportFormat } from './config.js';

const byName = (a, b) => (a.displayName ?? '').localeCompare(b.displayName ?? '') || a.id.localeCompare(b.id);
const fields = { displayName: 'Name', jobTitle: 'Job title', department: 'Department', email: 'Email', type: 'Graph type' };
const profileFields = [...personFields, 'email'];
const objectFields = [...profileFields, 'type'];
// An absent email field means the snapshot predates email capture.
function appendFieldChanges(updated, fields, old, current, key) {
  for (const field of fields) {
    const from = old[field];
    const to = current[field];
    if (from !== undefined && to !== undefined && from !== to) {
      updated.push({ [key]: current, field, from, to });
    }
  }
}

function compareDirectoryObjects(before, after) {
  if (!before || !after) return null;
  const oldById = new Map(before.map((object) => [object.id, object]));
  const newIds = new Set(after.map((object) => object.id));
  const removed = before.filter((object) => !newIds.has(object.id)).sort(byName);
  const added = [];
  const moved = [];
  const updated = [];
  for (const object of [...after].sort(byName)) {
    const old = oldById.get(object.id);
    if (!old) {
      added.push(object);
      continue;
    }
    if (old.managerId !== object.managerId) moved.push({ old, object });
    appendFieldChanges(updated, objectFields, old, object, 'object');
  }
  return { added, removed, moved, updated };
}

export function compareSnapshots(before, after, groupChanges) {
  if (before.config.snapshot.tenantId !== after.config.snapshot.tenantId
      || before.config.snapshot.rootUserId !== after.config.snapshot.rootUserId) {
    throw new Error('Snapshots must cover the same tenant and root user.');
  }
  if (before.capturedAt === after.capturedAt) {
    throw new Error('Both snapshots have the same capture time. Choose snapshots from two different capture times.');
  }
  if (before.capturedAt > after.capturedAt) {
    throw new Error('Provide the older snapshot first and the newer snapshot second.');
  }
  const added = new Map();
  const removed = new Map();
  const moved = new Map();
  const updated = [];
  for (const person of [...after.people.values()].sort(byName)) {
    const old = before.people.get(person.id);
    if (!old) {
      added.set(person.id, person);
      continue;
    }
    if (old.managerId !== person.managerId) moved.set(person.id, { old, person });
    appendFieldChanges(updated, profileFields, old, person, 'person');
  }
  for (const person of [...before.people.values()].sort(byName)) {
    if (!after.people.has(person.id)) removed.set(person.id, person);
  }

  const grouped = [];
  if (groupChanges) {
    for (const old of removed.values()) {
      if (!old.managerId || !after.people.has(old.managerId)) continue;
      const children = before.children.get(old.id) ?? [];
      if (!children.length || !children.every((id) => moved.get(id)?.old.managerId === old.id)) continue;
      const successorId = moved.get(children[0]).person.managerId;
      if (!children.every((id) => moved.get(id).person.managerId === successorId)) continue;

      const successor = added.get(successorId);
      const successorChildren = after.children.get(successorId) ?? [];
      if (successor?.managerId === old.managerId && successorChildren.length === children.length) {
        // All old reports moved to the same newcomer, who has no extra direct reports.
        grouped.push({ kind: 'replacement', old, successor, children });
        added.delete(successorId);
      } else if (successorId === old.managerId) {
        grouped.push({ kind: 'managerDeparture', old, children });
      } else {
        continue;
      }
      removed.delete(old.id);
      for (const id of children) moved.delete(id);
    }
  }
  return {
    grouped, added: [...added.values()], removed: [...removed.values()], moved: [...moved.values()], updated,
    directoryObjects: compareDirectoryObjects(before.directoryObjects, after.directoryObjects),
  };
}

function plain(value) {
  if (value === null) return '(not set)';
  if (value === '') return '(empty)';
  return value.replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '');
}

const reportIdentity = ({ displayName, email }) => ({ displayName, email: email ?? null });

function reportChanges(before, after, changes) {
  const identity = (snapshot, id) => reportIdentity(snapshot.people.get(id));
  const profile = (snapshot, { id, managerId, email, ...fields }) => ({
    ...fields, email: email ?? null, manager: managerId === null ? null : identity(snapshot, managerId),
  });
  const diff = (entries, key) => ({
    added: entries.added.map((entry) => profile(after, entry)),
    removed: entries.removed.map((entry) => profile(before, entry)),
    moved: entries.moved.map(({ old, [key]: entry }) => ({ old: profile(before, old), [key]: profile(after, entry) })),
    updated: entries.updated.map(({ [key]: entry, ...change }) => ({ ...change, [key]: profile(after, entry) })),
  });
  return {
    grouped: changes.grouped.map(({ kind, old, successor, children }) => ({
      kind, old: profile(before, old),
      ...(successor ? { successor: profile(after, successor) } : {}),
      children: children.map((id) => identity(after, id)),
    })),
    ...diff(changes, 'person'),
    directoryObjects: changes.directoryObjects === null ? null : diff(changes.directoryObjects, 'object'),
  };
}

export function renderReport(before, after, changes, version, grouping, format) {
  format = resolveReportFormat(format);
  const scope = after.config.snapshot;
  const root = after.people.get(scope.rootUserId);
  if (format === 'json') {
    const describeSnapshot = ({ capturedAt, toolVersion, people, directoryObjects }) => ({
      capturedAt, toolVersion, peopleCount: people.size, directoryObjectCount: directoryObjects?.length ?? null,
    });
    return `${JSON.stringify({
      schemaVersion: 2, toolVersion: version,
      scope: { tenantId: scope.tenantId, rootUser: reportIdentity(root) },
      before: describeSnapshot(before), after: describeSnapshot(after), groupChanges: grouping,
      changes: reportChanges(before, after, changes),
    }, null, 2)}\n`;
  }
  const markdown = format === 'md';
  const text = markdown ? (value) => plain(value).replace(/[\\`*_{}\[\]()<>#+!|&~:]/g, '\\$&') : plain;
  const identifier = (value) => markdown ? `\`${value}\`` : value;
  const arrow = format === 'ascii' ? '->' : '→';
  const label = ({ displayName, email }) => displayName
    ? `${text(displayName)}${email ? ` (${text(email)})` : ''}` : text(email || '(unnamed)');
  const manager = (snapshot, id) => label(snapshot.people.get(id));
  const metadata = [
    `Scope: ${label(root)}; tenant ${identifier(after.config.snapshot.tenantId)}`,
    `Before: ${before.capturedAt} (${before.people.size} people; collector ${text(before.toolVersion)})`,
    `After: ${after.capturedAt} (${after.people.size} people; collector ${text(after.toolVersion)})`,
    `Report tool: ${version}; grouping: ${grouping ? 'on' : 'off'}`,
  ];
  const caveat = 'Additions and departures are relative to this org subtree, not necessarily hires or exits. Grouped changes are inferred from the two snapshots.';
  const reports = (ids) => ids.map((id) => after.people.get(id)).sort(byName).map(label).join(', ');
  const sections = [
    ['Grouped changes', changes.grouped.map(({ kind, old, successor, children }) => kind === 'replacement'
      ? `${label(successor)} appears to have replaced ${label(old)} under ${manager(after, old.managerId)}, inheriting: ${reports(children)}.`
      : `${label(old)} left the tracked org; the following direct reports moved up to ${manager(after, old.managerId)}: ${reports(children)}.`)],
    ['Added to the tracked org', changes.added.map((person) =>
      `${label(person)} joined under ${manager(after, person.managerId)}; title: ${text(person.jobTitle)}.`)],
    ['Left the tracked org', changes.removed.map((person) =>
      `${label(person)} left; previously reported to ${manager(before, person.managerId)}.`)],
    ['Manager changes', changes.moved.map(({ old, person }) =>
      `${label(person)} moved from ${manager(before, old.managerId)} to ${manager(after, person.managerId)}.`)],
    ['Profile changes', changes.updated.map(({ person, field, from, to }) =>
      `${label(person)} ${format === 'ascii' ? '-' : '—'} ${fields[field]}: ${text(from)} ${arrow} ${text(to)}.`)],
  ];
  const objects = changes.directoryObjects;
  const notices = [caveat];
  if (objects) {
    const objectLabel = (object) => `${label(object)} [${object.type === agentUserType ? 'Agent user' : 'Organizational contact'}]`;
    sections.push(['Directory object changes', [
      ...objects.added.map((object) => `Added: ${objectLabel(object)} under ${manager(after, object.managerId)}.`),
      ...objects.removed.map((object) => `Removed: ${objectLabel(object)} from under ${manager(before, object.managerId)}.`),
      ...objects.moved.map(({ old, object }) =>
        `${objectLabel(object)} moved from ${manager(before, old.managerId)} to ${manager(after, object.managerId)}.`),
      ...objects.updated.map(({ object, field, from, to }) =>
        `${objectLabel(object)}: ${fields[field]}: ${text(from)} ${arrow} ${text(to)}.`),
    ]]);
  } else {
    notices.push('Directory objects were not recorded in one or both snapshots; their changes could not be compared.');
  }
  if (!markdown) return renderTerminalReport([...metadata, ...notices], sections, format, process.stdout.columns);
  const lines = ['# Org change report', '', ...metadata.map((value) => `- ${value}`), '', notices.join('\n\n'), ''];
  for (const [heading, entries] of sections) {
    if (entries.length) lines.push(`## ${heading} (${entries.length})`, '', ...entries.map((line) => `- ${line}`), '');
  }
  if (sections.every(([, entries]) => !entries.length)) lines.push('No changes detected.', '');
  return lines.join('\n');
}
