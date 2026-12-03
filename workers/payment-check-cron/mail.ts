// Admin alerts through a generic HTTP mail API. The provider is not chosen yet (see the PR), so this
// posts a small JSON payload to MAIL_API_URL. Swap the body or headers here if the provider differs.
import type { AlertPort } from "./types";

export interface MailConfig {
  apiUrl?: string;
  apiKey?: string;
  from?: string;
  to: string;
}

export function createAlertPort(cfg: MailConfig, fetchFn: typeof fetch = fetch): AlertPort {
  return {
    async send(subject, text) {
      if (!cfg.apiUrl || !cfg.apiKey || !cfg.from) {
        console.error("[payment-check alert] mail API not configured - alert NOT sent:", subject);
        return false;
      }
      try {
        const res = await fetchFn(cfg.apiUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: cfg.from, to: cfg.to, subject, text }),
        });
        if (!res.ok) {
          console.error(`[payment-check alert] mail API returned HTTP ${res.status} - alert NOT sent:`, subject);
          return false;
        }
        return true;
      } catch (mailErr) {
        console.error("[payment-check alert] email send failed", mailErr);
        return false;
      }
    },
  };
}
