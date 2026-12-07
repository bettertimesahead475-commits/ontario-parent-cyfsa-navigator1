import { createOrchestrator, hasOrchestratorKey, OrchestratorError } from '../shared/perplexity-orchestrator.js';

async function main(): Promise<void> {
  if (!hasOrchestratorKey(process.env)) {
    console.error('PERPLEXITY_API_KEY is missing. Use https://console.perplexity.ai to create a key and export it in your own terminal.');
    process.exitCode = 2;
    return;
  }
  const model = process.argv[2] || process.env.PERPLEXITY_ORCHESTRATOR_MODEL;
  const client = createOrchestrator(process.env);
  if (model === '--list-models') {
    console.log(JSON.stringify({ models: await client.listModels() }));
    return;
  }
  if (!model || process.argv.length > 3) {
    console.error('Pass a model ID returned by --list-models.');
    process.exitCode = 2;
    return;
  }
  const response = await client.send({ model, max_tokens: 32, messages: [{ role: 'user', content: 'Reply with just OK.' }] }, undefined, 15_000);
  let body: { type?: string; content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string };
  try { body = await response.json(); } catch { throw new OrchestratorError(502); }
  const textBlock = Array.isArray(body.content) && body.content.some(block => block.type === 'text' && Boolean(block.text?.trim()));
  if (body.type !== 'message' || !textBlock || typeof body.usage?.input_tokens !== 'number' || typeof body.usage?.output_tokens !== 'number') {
    throw new OrchestratorError(502);
  }
  console.log(JSON.stringify({ httpStatus: response.status, type: 'message', content: 'text', hasUsage: true }));
}

main().catch(error => {
  const known = error instanceof OrchestratorError;
  console.error(JSON.stringify({ httpStatus: known ? error.status : 503, ...(known && error.retryAfterMs !== undefined ? { retryAfterSeconds: Math.ceil(error.retryAfterMs / 1000) } : {}) }));
  process.exitCode = 1;
});
