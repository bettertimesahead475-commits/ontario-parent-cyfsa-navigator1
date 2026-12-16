import { handleCaseAssistant, type CaseAssistantEnv } from './_case-assistant';

/** POST /api/case-assistant — answers from the parent's own analysed documents and case workspace. Writes nothing. */
export const onRequestPost = ({ request, env }: { request: Request; env: CaseAssistantEnv }) =>
  handleCaseAssistant(request, env);
