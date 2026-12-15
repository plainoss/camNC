import path from 'node:path';
import { listWorkflows, selectWorkflow, workflowKeys } from './registry';
import { runCadWorkflow } from './workflow';
import { writeWorkflowArtifacts } from './artifacts';

const usage = `iterate [--workflow ${workflowKeys.join('|')}] [--through checkpoint] [--out directory] [--list]`;

export async function runIterateCli(args: string[], runtime: { cwd?: string } = {}): Promise<{ code: number; stdout: string }> {
  let workflowId = 'cupboard',
    through: string | undefined,
    list = false,
    selected = false;
  const baseDirectory = runtime.cwd ?? process.env.INIT_CWD ?? process.cwd();
  let output: string | undefined;
  try {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (!flag || flag === '--') continue;
      if (flag === '--list') list = true;
      else if (['--workflow', '--through', '--out'].includes(flag)) {
        const value = args[++i];
        if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
        if (flag === '--workflow') {
          workflowId = value;
          selected = true;
        } else if (flag === '--through') through = value;
        else output = path.resolve(baseDirectory, value);
      } else throw new Error(`Unknown option ${flag}. ${usage}`);
    }
    const workflow = selectWorkflow(workflowId);
    // Preserve the cabinet's existing output path. Other workflows get their own
    // default directory so running one cannot overwrite cabinet source artifacts.
    output ??= path.resolve(baseDirectory, 'test-results/cad-iteration/core', workflowId === 'cupboard' ? '' : workflowId);
    if (list) return { code: 0, stdout: `${JSON.stringify({ workflows: listWorkflows(selected ? workflowId : undefined) })}\n` };
    const result = await runCadWorkflow(workflow, { through });
    const { report } = await writeWorkflowArtifacts(result, output);
    return {
      code: result.status === 'passed' ? 0 : result.status === 'unsupported' ? 2 : 1,
      stdout: `${JSON.stringify({ ...report, artifacts: output, checkpointManifest: path.join(output, 'checkpoints.json') })}\n`,
    };
  } catch (error) {
    return {
      code: 1,
      stdout: `${JSON.stringify({ status: 'failed', scope: 'incomplete', firstFailure: { layer: 'source', message: error instanceof Error ? error.message : String(error) } })}\n`,
    };
  }
}
