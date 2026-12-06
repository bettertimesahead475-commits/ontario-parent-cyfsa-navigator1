/**
 * Cloudflare Pages Functions - Lawyer intake (POST /api/lawyer-intake).
 *
 * Port of the public Express route in api/_server.ts (no session, same as before). Validation, the reference number,
 * the header-safe fields and the response shape match the Express route.
 *
 * Email delivery differs by design: Express sent through SMTP (nodemailer), which cannot run on Workers. This port uses
 * the transactional Gmail mailer, which only sends when TRANSACTIONAL_EMAIL_ENABLED is true and LAWYER_INTAKE_TO passes
 * the recipient allowlist. Until that is configured, emailSent is false and the intake is still recorded and logged.
 * The mailer's send() has no reply-to argument, so the parent's address is written into the body instead.
 */
import { SIMPLE_EMAIL_SHAPE } from '../../shared/linearText';
import { gmailMailer, isValidRecipient, recipientAllowed, transactionalEmailEnabled, type TransactionalEmailEnv, type TransactionalMailer } from './_mailer';

export interface LawyerIntakeEnv extends TransactionalEmailEnv {
  LAWYER_INTAKE_TO?: string;
}

export interface LawyerIntakeDeps {
  fetcher?: typeof fetch;
  mailer?: TransactionalMailer | null;
  now?: () => number;
  randomUUID?: () => string;
  log?: (line: string) => void;
}

const stripHeaderChars = (value: string): string => value.replace(/[\r\n]+/g, ' ').trim();

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

export async function handleLawyerIntake(request: Request, env: LawyerIntakeEnv, deps: LawyerIntakeDeps = {}): Promise<Response> {
  const fetcher = deps.fetcher || fetch;
  const log = deps.log || ((line: string) => console.log(line));
  try {
    let input: Record<string, unknown>;
    try {
      input = ((await request.json()) || {}) as Record<string, unknown>;
    } catch {
      return json({ error: 'Invalid JSON request body.', code: 'INVALID_REQUEST_BODY' }, 400);
    }
    const { parentName, lawyerId, email, city, details, consentGiven } = input;

    if (!parentName || typeof parentName !== 'string') {
      return json({ error: '`parentName` is required.' }, 400);
    }
    if (!email || typeof email !== 'string' || !SIMPLE_EMAIL_SHAPE.test(email)) {
      return json({ error: 'A valid `email` is required.' }, 400);
    }
    if (!lawyerId) {
      return json({ error: '`lawyerId` is required.' }, 400);
    }
    if (consentGiven !== true) {
      return json({ error: 'Consent to share your details with the selected lawyer is required.' }, 400);
    }

    const now = deps.now ? deps.now() : Date.now();
    const uuid = deps.randomUUID ? deps.randomUUID() : crypto.randomUUID();
    const referenceNum = 'LI-' + now.toString(36).toUpperCase() + '-' + uuid.replace(/-/g, '').slice(0, 6).toUpperCase();
    const safeEmail = stripHeaderChars(email);

    const intakeRecord = {
      referenceNum,
      parentName: stripHeaderChars(String(parentName).slice(0, 200)),
      lawyerId: String(lawyerId).slice(0, 100),
      email: safeEmail,
      city: city ? stripHeaderChars(String(city).slice(0, 100)) : '',
      details: details ? String(details).slice(0, 5000) : '',
      receivedAt: new Date(now).toISOString(),
    };

    // Always log server-side so nothing is lost when email sending fails or is not configured. Details are not logged.
    log('[lawyer-intake] ' + JSON.stringify({ ...intakeRecord, details: `${intakeRecord.details.length} chars` }));

    let emailSent = false;
    const to = env.LAWYER_INTAKE_TO;
    const canSend = Boolean(to) && transactionalEmailEnabled(env) && isValidRecipient(to as string) && recipientAllowed(env, to as string);
    if (canSend) {
      try {
        const mailer = deps.mailer ?? gmailMailer(env, fetcher);
        if (mailer) {
          await mailer.send({
            to: to as string,
            subject: `New lawyer intake [${referenceNum}] — ${intakeRecord.city || 'Ontario'}`,
            text: `Reference: ${referenceNum}\nParent: ${intakeRecord.parentName}\nParent email (reply to this address): ${safeEmail}\nLawyer requested: ${intakeRecord.lawyerId}\nCity: ${intakeRecord.city}\n\nDetails:\n${intakeRecord.details}`,
          });
          emailSent = true;
        }
      } catch {
        // Do not log the error body: it can echo recipient or payload details.
        log('[lawyer-intake] email send failed');
      }
    }

    return json({
      success: true,
      referenceNum,
      message: emailSent
        ? 'Your inquiry has been emailed to the directory team. This is not a retainer and does not create a lawyer-client relationship until confirmed directly with the lawyer.'
        : "Your inquiry has been recorded. Automatic email delivery isn't configured on this server yet, so please also reach out to the lawyer directly if this is urgent. This is not a retainer.",
      emailSent,
    });
  } catch {
    return json({ error: 'Your inquiry could not be sent. Please try again, or contact the lawyer directly.' }, 500);
  }
}

export const onRequestPost = async (context: { request: Request; env: LawyerIntakeEnv }): Promise<Response> =>
  handleLawyerIntake(context.request, context.env);
