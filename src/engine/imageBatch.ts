import type { ProgressInfo, TargetResolution } from '../types/mockup';

export type BatchDecision = 'retry' | 'skip' | 'open' | 'cancel';

export interface BatchIssue {
  index: number;
  total: number;
  completed: number;
  canSkip: boolean;
  message: string;
}

/** Each image reports its own milestones. A retry must not roll the batch back. */
export function createBatchProgress(total: number, resolution: TargetResolution) {
  const percentages = Array<number>(total).fill(0);
  const stages = Array<ProgressInfo | undefined>(total);
  let skipped = 0;
  return (index: number, info?: ProgressInfo): ProgressInfo => {
    if (info) stages[index] = info;
    else skipped++;
    percentages[index] = Math.max(percentages[index], info?.percent ?? 100);
    const sum = percentages.reduce((a, b) => a + b, 0);
    const ready = percentages.filter(p => p === 100).length - skipped;
    // Follow the least advanced image instead of flashing each arriving label.
    const lowest = Math.min(...percentages);
    const stage = stages[percentages.indexOf(lowest)];
    return {
      percent: Math.max(1, Math.min(99, Math.floor(sum / total))),
      label: lowest === 100 ? 'Ready' : stage?.label ?? 'Preparing\nyour images',
      subject: lowest === 100 ? undefined : stage?.subject,
      detail: `${ready} of ${total} ready${skipped ? ` · ${skipped} skipped` : ''} · ${resolution}`,
    };
  };
}

export async function processBatch<Input, Master, Output>(options: {
  inputs: Input[];
  active: () => boolean;
  prepare: (input: Input, index: number) => Promise<Master>;
  process: (master: Master, index: number) => Promise<Output>;
  decide: (issue: BatchIssue, master?: Master) => Promise<BatchDecision>;
  onSkip?: (index: number) => void;
  release: (result: Output) => void;
}): Promise<Output[]> {
  const { inputs, active, prepare, process, decide, release } = options;
  const results = new Map<number, Output>();
  let transferred = false;

  type Failure = { index: number; master?: Master; message: string };
  async function attempt(index: number, master?: Master): Promise<Failure | undefined> {
    try {
      master ??= await prepare(inputs[index], index);
      if (active()) results.set(index, await process(master, index));
    } catch (error) {
      return { index, master, message: error instanceof Error ? error.message : 'Could not process this image.' };
    }
  }

  try {
    if (!active()) return [];
    // Start every image immediately. Settle independently so a failure never
    // discards a sibling or opens a second pause dialog on top of the first.
    const failures = (await Promise.all(inputs.map((_, index) => attempt(index))))
      .filter(failure => failure !== undefined);
    while (active() && failures.length) {
      const { index, master, message } = failures[0];
      const decision = await decide({
        index, total: inputs.length, completed: results.size, message,
        canSkip: failures.length > 1,
      }, master);
      if (!active() || decision === 'cancel') return [];
      if (decision === 'open') break;
      if (decision === 'skip') {
        options.onSkip?.(index);
      } else {
        const failure = await attempt(index, master);
        if (failure) {
          failures[0] = failure;
          continue;
        }
      }
      failures.shift();
    }
    if (!active()) return [];
    transferred = true;
    return [...results].sort(([a], [b]) => a - b).map(([, result]) => result);
  } finally {
    if (!transferred) results.forEach(result => release(result));
  }
}
