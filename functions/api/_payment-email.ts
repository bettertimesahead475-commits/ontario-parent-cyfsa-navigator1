// Where customers send Interac e-Transfers. Autodeposit is registered for this Gmail address, and the payment-check
// Worker reads this same inbox, so the notifications arrive directly with no forwarding. env.PAYMENT_EMAIL overrides it.
// Support and business contact stays on chris@cyfsanavigator.com (CONTACT_EMAIL).
export const DEFAULT_PAYMENT_EMAIL = "donations.ontarioparentassist@gmail.com";
export const CONTACT_EMAIL = "chris@cyfsanavigator.com";

export function resolvePaymentEmail(configured: string | undefined | null): string {
  const value = (configured ?? "").trim().toLowerCase();
  return value || DEFAULT_PAYMENT_EMAIL;
}
