import { useState, type FormEvent } from 'react';
import { useAppStore } from '../state/use-app-store.js';

export function WorkPage() {
  const goals = useAppStore((s) => s.goals);
  const schedules = useAppStore((s) => s.schedules);
  const createGoal = useAppStore((s) => s.createGoal);
  const pauseGoal = useAppStore((s) => s.pauseGoal);
  const cancelGoal = useAppStore((s) => s.cancelGoal);
  const createSchedule = useAppStore((s) => s.createSchedule);

  const [objective, setObjective] = useState('');
  const [budget, setBudget] = useState('5');
  const [schSpec, setSchSpec] = useState('0 9 * * *');
  const [schPrompt, setSchPrompt] = useState('');

  async function onCreateGoal(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const maxRuns = Math.max(1, Number.parseInt(budget, 10) || 1);
    const ok = await createGoal({ objective: objective.trim(), criteria: [], budgetMaxRuns: maxRuns });
    if (ok) setObjective('');
  }

  async function onCreateSchedule(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const ok = await createSchedule({ kind: 'cron', spec: schSpec.trim(), prompt: schPrompt.trim() });
    if (ok) setSchPrompt('');
  }

  return (
    <div className="mx-auto max-w-4xl space-y-10 px-6 py-8">
      <section>
        <h1 className="text-xl font-semibold tracking-tight text-ink">Goals</h1>
        <form className="mt-4 flex flex-col gap-2 border border-hairline p-4 sm:flex-row" onSubmit={(e) => void onCreateGoal(e)}>
          <input
            type="text"
            required
            placeholder="Goal objective"
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            className="flex-1 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
          />
          <input
            type="number"
            min={1}
            max={100}
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
            aria-label="Run budget"
            className="tabular-nums w-24 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
          />
          <button type="submit" className="min-h-10 bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover">
            Add goal
          </button>
        </form>

        <div className="mt-4 divide-y divide-hairline border border-hairline">
          {goals.length === 0 ? (
            <p className="p-4 text-sm text-ink-muted">No active goals yet.</p>
          ) : (
            goals.map((goal) => (
              <div key={goal.goalId} className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <p className="text-sm font-medium text-ink">{goal.objective}</p>
                  <p className="tabular-nums mt-0.5 text-xs text-ink-muted">
                    {goal.state} · {goal.runsUsed} / {goal.budgetMaxRuns} runs · rev {goal.revision}
                  </p>
                </div>
                {goal.state === 'active' && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void pauseGoal(goal.goalId, goal.revision)}
                      className="border border-hairline px-3 py-1.5 text-xs font-medium text-ink hover:border-ink"
                    >
                      Pause
                    </button>
                    <button
                      type="button"
                      onClick={() => void cancelGoal(goal.goalId, goal.revision)}
                      className="border border-danger px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger hover:text-white"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      <section>
        <h2 className="text-xl font-semibold tracking-tight text-ink">Schedules</h2>
        <form className="mt-4 flex flex-col gap-2 border border-hairline p-4 sm:flex-row" onSubmit={(e) => void onCreateSchedule(e)}>
          <input
            type="text"
            required
            placeholder="0 9 * * *"
            value={schSpec}
            onChange={(e) => setSchSpec(e.target.value)}
            aria-label="Cron expression"
            className="w-36 border border-hairline px-3 py-2 font-mono text-sm text-ink focus:border-accent"
          />
          <input
            type="text"
            required
            placeholder="Prompt to run"
            value={schPrompt}
            onChange={(e) => setSchPrompt(e.target.value)}
            className="flex-1 border border-hairline px-3 py-2 text-sm text-ink focus:border-accent"
          />
          <button type="submit" className="min-h-10 bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover">
            Add schedule
          </button>
        </form>

        <div className="mt-4 divide-y divide-hairline border border-hairline">
          {schedules.length === 0 ? (
            <p className="p-4 text-sm text-ink-muted">No schedules configured.</p>
          ) : (
            schedules.map((sch) => (
              <div key={sch.scheduleId} className="flex flex-wrap items-center justify-between gap-2 p-4">
                <div>
                  <p className="text-sm font-medium text-ink">{sch.prompt}</p>
                  <p className="tabular-nums mt-0.5 font-mono text-xs text-ink-muted">
                    {sch.kind}: {sch.spec} · {sch.status}
                  </p>
                </div>
                <span className="tabular-nums text-xs text-ink-muted">
                  Next: {sch.nextRunAt !== null ? sch.nextRunAt.slice(0, 16).replace('T', ' ') : '—'}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
