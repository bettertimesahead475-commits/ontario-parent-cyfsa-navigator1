import ParentChatBot from "./ParentChatBot";

/**
 * The Legal Assistant page (/legal-chat). It shows the same assistant as the round chat button, laid out in the page:
 * a general conversation that also reads the parent's analyzed documents and the Ontario law library when a question
 * touches them, and saves useful answers to the case workspace.
 */
export default function LegalAssistantPage() {
  return (
    <section aria-labelledby="legal-assistant-heading" className="mx-auto w-full max-w-3xl space-y-4 p-4 sm:p-6 text-slate-900">
      <header className="space-y-1.5">
        <h1 id="legal-assistant-heading" className="text-2xl font-semibold">Legal Assistant</h1>
        <p className="text-sm text-slate-700">
          Ask anything, in your own words. When your question is about your case, the assistant reads the documents you
          analyzed and the Ontario law library, shows where each point comes from, and can save it to your case workspace.
        </p>
        <p className="text-xs text-slate-500">
          This is general information, not legal advice. For advice about your case, talk to a lawyer or Legal Aid Ontario.
        </p>
      </header>
      <ParentChatBot variant="page" />
    </section>
  );
}
