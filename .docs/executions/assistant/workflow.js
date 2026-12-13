export const meta = {
  name: 'assistant-build',
  description: 'Build the assistant plan end to end on the assistant branch: waves 2 to 5, e2e coverage, gates, reviews, CI and the PR',
  whenToUse: 'Run with args {fromWave, wave1Run?, notes?} to build .docs/executions/assistant/plan.md from that wave to the PR',
  phases: [
    { title: 'CI', detail: 'push, watch ci.yml, fix causes until green' },
    { title: 'Coverage', detail: 'map every surface to an e2e case before the e2e wave' },
    { title: 'Build', detail: 'one agent per task, in the wave order' },
    { title: 'Gate', detail: 'make check and gen-api, fix causes' },
    { title: 'Review', detail: 'fresh review of each wave, then of the whole branch' },
    { title: 'Fix', detail: 'fix High and Medium findings, gate again' },
    { title: 'PR', detail: 'open the one PR for the branch' },
  ],
}

const WORKTREE = '/Users/naib/Documents/code/clientbridge-assistant'
const DIR = `${WORKTREE}/.docs/executions/assistant`
const PLAN = `${DIR}/plan.md`

const WAVES = {
  2: [['T5'], ['T6', 'T7']],
  3: [['T8', 'T9'], ['T10']],
  4: [['T11'], ['T12', 'T13']],
  5: [['T14', 'T16'], ['T15', 'T17']],
}

const RULES = `
Work only in the worktree ${WORKTREE} on branch \`assistant\`: start every shell command with \`cd ${WORKTREE} &&\`. Never touch /Users/naib/Documents/code/clientbridge (the main checkout, which has someone's uncommitted work) or /Users/naib/Documents/code/clientbridge-schedfix.
- The plan is ${PLAN}; research.md and tickets.md sit beside it. The Phase 0 decisions and the schema in the plan's "Schema, approved 2026-12-13" section are approved: build exactly that schema and nothing more. Any other table, column or constraint needs the user's approval, so stop and report it as an open issue instead.
- Follow CLAUDE.md: layer-first files named by concept, \`scoped()\` for every tenant query, role gates in services, copy in the catalogs, every displayed value through the formatter, shared components from @clientbridge/ui, no backwards-compat code, and comments only for a non-obvious why, in one line.
- Shared infrastructure: never reset the e2e test tier, never restart Docker, never use or boot a simulator, never run e2e lanes locally (CI runs them). Backend pytest, vitest, lint and builds are fine to run here.
- Never run \`pulumi up\` or apply any cloud change. Never read secrets from gcloud.
- Copy and docs follow /Users/naib/.claude/writing-voice.md (read it before writing user-facing text or docs): plain words, no em dashes, they/them for people.
- Commit only your own files: \`git add <paths> && git commit --no-verify -m "<subject>"\` after your checks pass. The subject is one imperative line, with no body, no Co-Authored-By and no mention of Claude or AI. If git reports an index.lock, wait a few seconds and retry: other agents commit in this worktree too. Never rebase, reset, amend or force-push.
- If a check fails for a reason outside your task, fix the cause if it is small; otherwise report it as an open issue. Never skip, weaken or quarantine a test to pass, and never just rerun a failure.`

const STEPS = { type: 'array', items: { type: 'string' } }
const TASK_RESULT = {
  type: 'object',
  properties: {
    task: { type: 'string' },
    summary: { type: 'string', description: 'what was built, in a few sentences' },
    files: STEPS,
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { command: { type: 'string' }, passed: { type: 'boolean' } },
        required: ['command', 'passed'],
      },
    },
    commits: STEPS,
    open_issues: STEPS,
  },
  required: ['task', 'summary', 'files', 'checks', 'commits', 'open_issues'],
}
const GATE_RESULT = {
  type: 'object',
  properties: { passed: { type: 'boolean' }, fixes: STEPS, commits: STEPS, open_issues: STEPS },
  required: ['passed', 'fixes', 'commits', 'open_issues'],
}
const CI_RESULT = {
  type: 'object',
  properties: { green: { type: 'boolean' }, runs: STEPS, fixes: STEPS, commits: STEPS, open_issues: STEPS },
  required: ['green', 'runs', 'fixes', 'commits', 'open_issues'],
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
const COVERAGE = {
  type: 'object',
  properties: { added: STEPS, already_covered: STEPS, commits: STEPS },
  required: ['added', 'already_covered', 'commits'],
}

const fromWave = (args && args.fromWave) || 2
let carried = (args && args.notes) || ''
const report = { waves: [], openIssues: [] }

const ci = (tag, label, firstRun) => agent(
  `Get CI green on the assistant branch${firstRun ? `, starting with run ${firstRun}, which is already running` : ''}. The user approved on 2026-12-13 pushing this branch and starting ci.yml on it after every wave; it is not a PR.
1. ${firstRun ? `Watch run ${firstRun} first.` : `\`git status --short\` must be clean (if not, stop and report). \`git push origin assistant:assistant\`, then \`gh workflow run ci.yml --ref assistant\`, then find the new run with \`gh run list --workflow ci.yml --branch assistant --limit 3 --json databaseId,url,status,headSha\` whose headSha is \`git rev-parse HEAD\`.`}
2. Wait for it with \`gh run watch <id> --exit-status --interval 60\` in Bash calls with a 590000 ms timeout, repeating until the run has finished.
3. If any job failed, read \`gh run view <id> --log-failed\` and the uploaded artifacts if needed, find the cause and fix it in the code or the test, never by rerunning, skipping or loosening a test. Run the matching local checks (not e2e), commit, push and start ci.yml again. Repeat up to 4 rounds.
4. When the run is green, \`git tag -f ${tag}\` (a local tag; don't push tags).
${RULES}
Return whether CI is green, every run URL, what you fixed, your commits and anything left open.`,
  { label, phase: 'CI', schema: CI_RESULT },
)

const gate = (label, since, phaseName) => agent(
  `Run the full gate for the assistant branch: \`cd ${WORKTREE} && make gen-api\` if any route changed since ${since}, \`make gen-strings\` if a catalog changed, \`make gen-sync-schema\` if a model or sync rule changed, then \`make check\`. Fix the cause of every failure (never skip or weaken a test, never add an ignore comment), rerun until it passes, and commit the fixes.
${RULES}
Return whether the gate passed, what you fixed, your commits and anything you couldn't fix.`,
  { label, phase: phaseName, schema: GATE_RESULT },
)

const reviewAndFix = async (name, since, scope) => {
  const review = await agent(
    `Review ${scope} of the assistant plan with fresh eyes. You haven't seen this work. Run \`cd ${WORKTREE} && git diff ${since}..HEAD\` and read the changed files in full where needed. Check it against:
1. ${PLAN}: the tasks are built as written, the schema is exactly the approved one, and every check and e2e case the plan lists for them exists and tests what it says through the UI, with its effect checked independently.
2. CLAUDE.md's milestone audit: thin routers that never query, every tenant query through \`scoped()\`, the right surface for each capability, role gates in the services, the 4-part test matrix, no web and mobile duplication outside app-core, copy only in the catalogs, values only through the formatter, shared components instead of hand-styled controls, no stray comments.
3. Correctness: bugs, races, missed tenancy, transactions held across a route call or a model call, idempotency gaps, data sent to the model that the plan leaves out (phone numbers, email addresses, home addresses, pay), surfaces shown when the assistant is off or unavailable.
Report only real problems, each with its severity (High: wrong behaviour, a security or tenancy gap, or a plan requirement missing; Medium: a convention broken or a check missing; Low: everything else), its file and line, and the fix. Don't edit anything.`,
    { label: `review:${name}`, phase: 'Review', schema: FINDINGS },
  )
  const serious = review ? review.findings.filter(f => f.severity !== 'Low') : []
  log(`${name} review: ${serious.length} High or Medium, ${review ? review.findings.length - serious.length : 0} Low`)
  let fixes = null
  let fixGate = null
  if (serious.length) {
    fixes = await agent(
      `Fix these review findings on the assistant branch, each at its cause, with a test where the finding is about behaviour:
${JSON.stringify(serious, null, 2)}
If a finding is wrong, say why instead of changing code.
${RULES}
Return the task id "fixes", what you changed, the files, the checks you ran, your commits and any finding you didn't fix with the reason.`,
      { label: `fix:${name}`, phase: 'Fix', schema: TASK_RESULT },
    )
    fixGate = await gate(`fix:gate:${name}`, since, 'Fix')
  }
  return { review: review ? review.findings : null, fixes, fixGate }
}

if (fromWave <= 2 && args && args.wave1Run) {
  phase('CI')
  const wave1 = await ci('assistant-wave-1', 'ci:wave-1', args.wave1Run)
  report.waves.push({ wave: 1, ci: wave1 })
  if (!wave1 || !wave1.green) return { ...report, stopped: 'wave 1 CI is not green' }
}

for (const wave of [2, 3, 4, 5].filter(w => w >= fromWave)) {
  const since = `assistant-wave-${wave - 1}`
  const done = []
  let coverage = null

  if (wave === 5) {
    phase('Coverage')
    coverage = await agent(
      `Before the e2e wave, make sure the e2e suites cover every new product surface and capability of the assistant, on web and on mobile. Read ${PLAN} (the Goal table, "How it works", the Tests section) and ${DIR}/tickets.md (CB-71 to CB-79), then read what waves 1 to 4 built (\`git log --oneline assistant-wave-1..HEAD\`, the web and mobile components and the routes).
Map each item to the e2e case that proves it through the UI: each Goal row on web and mobile (Today, the review drawer and sheet, Inbox's suggested reply and "Use reply", the record line, "Approved by" and "Ask about this", the chat from ⌘K and from Search with streaming, links, change cards, history, stop and resume, assistant settings with turning it on and its summary, the spend meter and memories, wrap-up), each playbook (reply, follow-up, dispute evidence, questions), each refusal (staff, off, spend limit, stale, STOP, model faults) and each ticket's steps.
Where something has no case, add one to the plan's Tests tables (next free AI-E2E or NATIVE-AI number, its file and what it proves) and change the ticket's "Automated by" or "To automate" lines in tickets.md to match. Web cases go in apps/web/e2e/proposals.e2e.ts, assistant.e2e.ts or the journeys; mobile ones in the apps/mobile/e2e flows; Connect only for the Stripe dispute lane. Follow "Where an e2e test goes" in .docs/engineering.md. Don't write test code: T14 and T15 build every case in the tables.
${RULES}
Return the cases you added, the items already covered (item: case), and your commits.`,
      { label: 'coverage', phase: 'Coverage', schema: COVERAGE },
    )
    if (coverage) log(`coverage: ${coverage.added.length} cases added`)
  }

  phase('Build')
  for (const group of WAVES[wave]) {
    const prior = done.length
      ? `\nAlready built in this wave (read their commits first):\n${done.map(r => `- ${r.task}: ${r.summary} Commits: ${r.commits.join(', ')}`).join('\n')}`
      : ''
    const results = await parallel(group.map(task => () =>
      agent(
        `Implement ${task} of the assistant plan, wave ${wave}. Read ${PLAN} in full first, then the code it names for ${task}. Build everything the task lists, with its checks, and only that: other tasks own their own files.${group.length > 1 ? ` ${group.filter(t => t !== task).join(' and ')} run${group.length > 2 ? '' : 's'} beside you in the same worktree right now, so don't edit the files they own.` : ''}${task === 'T14' || task === 'T15' ? ` Build every case in the plan's ${task === 'T14' ? 'web e2e' : 'mobile flows'} table, including any added by the coverage pass, each acting through the UI and checking its effect independently (read-only SQL, Mailpit, the Stripe sandbox). Register each in backend/e2e/cases.json. You can't run the lanes locally: make them correct by reading the existing suites and helpers closely, typecheck and lint them, and CI runs them after this wave.` : ''}
Earlier waves are on the branch: \`git log --oneline\` shows them.${carried ? `\nCarried over from earlier waves: ${carried}` : ''}${prior}
${RULES}
Return the task id, what you built, the files you changed, each check you ran and whether it passed, your commit hashes, and anything left open.`,
        { label: `build:${task}`, phase: 'Build', schema: TASK_RESULT },
      )))
    for (const r of results.filter(Boolean)) done.push(r)
    const missing = group.filter(t => !results.some(r => r && r.task === t))
    if (missing.length) log(`wave ${wave}: no result from ${missing.join(', ')}; the gate and review will find what's missing`)
  }

  phase('Gate')
  const firstGate = await gate(`gate:wave-${wave}`, since, 'Gate')
  phase('Review')
  const reviewed = await reviewAndFix(`wave-${wave}`, since, `wave ${wave} (${WAVES[wave].flat().join(', ')})`)
  const finalGate = reviewed.fixGate || firstGate
  if (!finalGate || !finalGate.passed) {
    report.waves.push({ wave, coverage, tasks: done, firstGate, ...reviewed })
    return { ...report, stopped: `wave ${wave} gate did not pass` }
  }

  phase('CI')
  const waveCi = await ci(`assistant-wave-${wave}`, `ci:wave-${wave}`)
  report.waves.push({ wave, coverage, tasks: done, firstGate, ...reviewed, ci: waveCi })
  const open = done.flatMap(r => r.open_issues.map(o => `${r.task}: ${o}`))
  report.openIssues.push(...open)
  carried = [carried, ...open].filter(Boolean).join('\n')
  if (!waveCi || !waveCi.green) return { ...report, stopped: `wave ${wave} CI is not green` }
}

phase('Review')
const whole = await reviewAndFix('branch', 'origin/main', 'the whole assistant branch (T1 to T17)')
report.branchReview = whole
if (whole.fixGate && !whole.fixGate.passed) return { ...report, stopped: 'branch review fixes did not pass the gate' }
if (whole.fixes) {
  phase('CI')
  const finalCi = await ci('assistant-done', 'ci:final')
  report.finalCi = finalCi
  if (!finalCi || !finalCi.green) return { ...report, stopped: 'final CI is not green' }
}

phase('PR')
report.pr = await agent(
  `Open the one PR for the assistant branch. The user asked on 2026-12-13 for a single PR at the end with everything built and the plan docs included. \`git status --short\` must be clean and \`git push origin assistant:assistant\` must be up to date. Then \`gh pr create --base main --head assistant\` with:
- Title: one short line, "Add the assistant: prepared work, chat and voice wrap-up".
- Body, written to /Users/naib/.claude/writing-voice.md (read it first; no em dashes): first line the Linear project link https://linear.app/clientbridgeca/project/assistant-6877e27044f8; then a short summary of what the branch adds (from ${PLAN} and \`git log --oneline origin/main..HEAD\`), the e2e cases that cover it, what stays off in production (assistant_provider unset until the pilot), and what is left for the user: the cloud stack apply by an administrator, the store build with the voice module, the staging QA on CB-71 to CB-79 and the pilot. No mention of Claude or AI tooling, no attribution lines.
Don't merge, approve or mark it ready beyond creating it. Return the PR URL.`,
  { label: 'pr', phase: 'PR' },
)
return report
