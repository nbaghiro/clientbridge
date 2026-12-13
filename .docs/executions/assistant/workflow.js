export const meta = {
  name: 'assistant-wave',
  description: 'Build one wave of the assistant plan on the assistant branch: tasks, gate, review, fixes, push and CI',
  whenToUse: 'Run with args {wave, base}: wave 1 to 5 from .docs/executions/assistant/plan.md, base the commit the wave starts from',
  phases: [
    { title: 'Build', detail: 'one agent per task, in the wave order' },
    { title: 'Gate', detail: 'make check and gen-api, fix causes' },
    { title: 'Review', detail: 'fresh review against the milestone audit and the plan' },
    { title: 'Fix', detail: 'fix High and Medium findings, gate again' },
    { title: 'CI', detail: 'push the branch and start ci.yml on it' },
  ],
}

const WORKTREE = '/Users/naib/Documents/code/clientbridge-assistant'
const PLAN = `${WORKTREE}/.docs/executions/assistant/plan.md`

const WAVES = {
  1: [['T1', 'T2'], ['T3', 'T4']],
  2: [['T5'], ['T6', 'T7']],
  3: [['T8', 'T9'], ['T10']],
  4: [['T11'], ['T12', 'T13']],
  5: [['T14', 'T16'], ['T15', 'T17']],
}

const RULES = `
Work only in the worktree ${WORKTREE} on branch \`assistant\`: start every shell command with \`cd ${WORKTREE} &&\`. Never touch /Users/naib/Documents/code/clientbridge (the main checkout, which has someone's uncommitted work) or /Users/naib/Documents/code/clientbridge-schedfix.
- The plan is ${PLAN}; research.md and tickets.md sit beside it. The Phase 0 decisions and the schema in the plan's "Schema, approved 2026-12-13" section are approved: build exactly that schema and nothing more. Any other table, column or constraint needs the user's approval, so stop and report it as an open issue instead.
- Follow CLAUDE.md: layer-first files named by concept, \`scoped()\` for every tenant query, role gates in services, copy in the catalogs, every displayed value through the formatter, no backwards-compat code, and comments only for a non-obvious why, in one line.
- Shared infrastructure: never reset the e2e test tier, never restart Docker, never use or boot a simulator, never run e2e lanes locally (CI runs them). Backend pytest, vitest and lint are fine to run here.
- Never run \`pulumi up\` or apply any cloud change. Never read secrets from gcloud.
- Copy and docs follow /Users/naib/.claude/writing-voice.md (read it before writing user-facing text or docs): plain words, no em dashes, they/them for people.
- Commit only your own files: \`git add <paths> && git commit --no-verify -m "<subject>"\` after your checks pass. The subject is one imperative line, with no body, no Co-Authored-By and no mention of Claude or AI. If git reports an index.lock, wait a few seconds and retry: other agents commit in this worktree too. Never push, rebase, reset or amend.
- If a check fails for a reason outside your task, fix the cause if it is small; otherwise report it as an open issue. Never skip or weaken a test to pass.`

const TASK_RESULT = {
  type: 'object',
  properties: {
    task: { type: 'string' },
    summary: { type: 'string', description: 'what was built, in a few sentences' },
    files: { type: 'array', items: { type: 'string' } },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { command: { type: 'string' }, passed: { type: 'boolean' } },
        required: ['command', 'passed'],
      },
    },
    commits: { type: 'array', items: { type: 'string' } },
    open_issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['task', 'summary', 'files', 'checks', 'commits', 'open_issues'],
}

const GATE_RESULT = {
  type: 'object',
  properties: {
    passed: { type: 'boolean' },
    fixes: { type: 'array', items: { type: 'string' } },
    commits: { type: 'array', items: { type: 'string' } },
    open_issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['passed', 'fixes', 'commits', 'open_issues'],
}

const FINDINGS = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['High', 'Medium', 'Low'] },
          file: { type: 'string' },
          line: { type: 'number' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'file', 'issue', 'fix'],
      },
    },
  },
  required: ['findings'],
}

const wave = args && args.wave
const base = args && args.base
if (!WAVES[wave] || !base) throw new Error('pass args {wave: 1..5, base: "<commit>", notes?: "<carried over>"}')

const done = []
const context = () =>
  done.length
    ? `\nAlready built in this wave (read their commits before you start):\n${done.map(r => `- ${r.task}: ${r.summary} Commits: ${r.commits.join(', ')}`).join('\n')}`
    : ''

phase('Build')
for (const group of WAVES[wave]) {
  const results = await parallel(group.map(task => () =>
    agent(
      `Implement ${task} of the assistant plan, wave ${wave}. Read ${PLAN} in full first, then the code it names for ${task}. Build everything the task lists, with its checks, and only that: other tasks in the wave own their own files.${group.length > 1 ? ` ${group.filter(t => t !== task).join(' and ')} run${group.length > 2 ? '' : 's'} beside you in the same worktree right now, so don't edit the files they own.` : ''}
Earlier waves are on the branch since the plan commit; \`git log --oneline\` shows them.${args.notes ? `\nCarried over from earlier waves: ${args.notes}` : ''}${context()}
${RULES}
Return the task id, what you built, the files you changed, each check you ran and whether it passed, your commit hashes, and anything left open.`,
      { label: `build:${task}`, phase: 'Build', schema: TASK_RESULT },
    )))
  for (const r of results.filter(Boolean)) done.push(r)
  const missing = group.filter(t => !results.some(r => r && r.task === t))
  if (missing.length) log(`no result from ${missing.join(', ')}; the gate will find what's missing`)
}

const gate = label => agent(
  `Run the full gate for the assistant branch: \`cd ${WORKTREE} && make gen-api\` if any route changed since ${base}, then \`make check\`. Fix the cause of every failure (never skip or weaken a test, never add an ignore comment), rerun until it passes, and commit the fixes.
${RULES}
Return whether the gate passed, what you fixed, your commits and anything you couldn't fix.`,
  { label, phase: label.startsWith('gate') ? 'Gate' : 'Fix', schema: GATE_RESULT },
)

phase('Gate')
const firstGate = await gate('gate')

phase('Review')
const review = await agent(
  `Review wave ${wave} of the assistant plan with fresh eyes. You haven't seen this work. Run \`cd ${WORKTREE} && git diff ${base}..HEAD\` and read the changed files in full where needed. Check it against:
1. ${PLAN}: the wave's tasks (${WAVES[wave].flat().join(', ')}) are built as written, the schema is exactly the approved one, and every check the plan lists for them exists and tests what it says.
2. CLAUDE.md's milestone audit: thin routers that never query, every tenant query through \`scoped()\`, the right surface for each capability, role gates in the services, the 4-part test matrix, no web and mobile duplication outside app-core, copy only in the catalogs, values only through the formatter, no stray comments.
3. Correctness: bugs, races, missed tenancy, transactions held across a route call or a model call, idempotency gaps, data sent to the model that the plan leaves out (phone numbers, email addresses, home addresses, pay).
Report only real problems, each with its severity (High: wrong behaviour, a security or tenancy gap, or a plan requirement missing; Medium: a convention broken or a check missing; Low: everything else), its file and line, and the fix. Don't edit anything.`,
  { label: 'review', phase: 'Review', schema: FINDINGS },
)
const serious = review ? review.findings.filter(f => f.severity !== 'Low') : []
log(`review: ${serious.length} High or Medium, ${review ? review.findings.length - serious.length : 0} Low`)

phase('Fix')
let fixed = null
let finalGate = firstGate
if (serious.length) {
  fixed = await agent(
    `Fix these review findings on the assistant branch, each at its cause, with a test where the finding is about behaviour:
${JSON.stringify(serious, null, 2)}
If a finding is wrong, say why instead of changing code.
${RULES}
Return the task id "fixes", what you changed, the files, the checks you ran, your commits and any finding you didn't fix with the reason.`,
    { label: 'fix', phase: 'Fix', schema: TASK_RESULT },
  )
  finalGate = await gate('fix:gate')
}

phase('CI')
let ci = null
if (finalGate && finalGate.passed) {
  ci = await agent(
    `Push the assistant branch and start CI on it. The user approved on 2026-12-13 pushing this branch and starting ci.yml on it after every wave, so this is authorised; it is not a PR. Run exactly: \`cd ${WORKTREE} && git status --short\` (it must be clean; if not, stop and report), then \`git push -u origin assistant:assistant\`, then \`gh workflow run ci.yml --ref assistant\`, then wait about 15 seconds and \`gh run list --workflow ci.yml --branch assistant --limit 1 --json databaseId,url,status\`. Don't push anywhere else, don't force-push, and don't open a PR. Return the run's URL, or the error.`,
    { label: 'ci', phase: 'CI' },
  )
} else {
  log('gate did not pass: not pushing')
}

return {
  wave,
  tasks: done,
  firstGate,
  review: review ? review.findings : null,
  fixes: fixed,
  finalGate,
  ci,
}
