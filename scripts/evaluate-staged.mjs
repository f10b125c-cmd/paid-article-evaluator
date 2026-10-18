import { evaluateStaged, saveEvaluated } from '../src/pipeline/evaluate.mjs';
try {
  if (process.argv.length !== 3) throw new Error('STAGED_ARTICLE_PATH_REQUIRED');
  const evaluation = await evaluateStaged({ stagedPath: process.argv[2] });
  const saved = await saveEvaluated({ evaluation });
  console.log(JSON.stringify({ ...saved, metrics: evaluation.metrics }));
} catch (error) {
  const value = error.code ?? error.message;
  const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(value ?? '') ? value : 'EVALUATION_STEP_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
