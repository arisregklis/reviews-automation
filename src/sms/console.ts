/**
 * ConsoleProvider: test mode. Writes to the log, returns fake provider ids, no network calls.
 *
 * Simulation (for local testing of error paths), by the last digits of the recipient:
 *   …99  → permanent error ("simulated invalid number")
 *   …98  → transient error ("simulated timeout")
 *   …97  → fatal error ("simulated bad API key")
 * DLRs and inbound SMS can be simulated by POSTing JSON to /webhooks/sms/:secret:
 *   { "reports": [{ "providerMessageId": "console-…", "status": "delivered" }],
 *     "inbound": [{ "from": "+3069…", "text": "STOP" }] }
 */
import type { DeliveryReport, InboundSms, OutboundSms, SendResult, SmsProvider } from './provider';

export interface ConsoleProviderOptions {
  log?: (line: string) => void;
  /** Disable the …97/98/99 simulation. */
  simulateFailures?: boolean;
}

export class ConsoleProvider implements SmsProvider {
  readonly name = 'console';
  readonly supportsBulk = true;
  readonly sent: OutboundSms[] = [];
  private readonly log: (line: string) => void;
  private readonly simulate: boolean;

  constructor(opts: ConsoleProviderOptions = {}) {
    this.log = opts.log ?? ((line) => console.log(line));
    this.simulate = opts.simulateFailures ?? true;
  }

  async send(batch: OutboundSms[]): Promise<SendResult[]> {
    return batch.map((sms) => {
      if (this.simulate) {
        if (sms.to.endsWith('99')) return { messageId: sms.messageId, ok: false, errorClass: 'permanent', error: 'simulated invalid number' };
        if (sms.to.endsWith('98')) return { messageId: sms.messageId, ok: false, errorClass: 'transient', error: 'simulated timeout' };
        if (sms.to.endsWith('97')) return { messageId: sms.messageId, ok: false, errorClass: 'fatal', error: 'simulated bad API key' };
      }
      this.sent.push(sms);
      const providerMessageId = `console-${sms.messageId}-${crypto.randomUUID().slice(0, 8)}`;
      this.log(`[sms:console] #${sms.messageId} from=${sms.from} to=${sms.to} id=${providerMessageId}\n${sms.text}`);
      return { messageId: sms.messageId, ok: true, providerMessageId };
    });
  }

  async parseWebhook(req: Request): Promise<{ reports: DeliveryReport[]; inbound: InboundSms[] }> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return { reports: [], inbound: [] };
    }
    const obj = (body ?? {}) as { reports?: unknown; inbound?: unknown };
    const reports = (Array.isArray(obj.reports) ? obj.reports : []).filter(
      (r): r is DeliveryReport =>
        typeof r?.providerMessageId === 'string' && (r.status === 'delivered' || r.status === 'failed'),
    );
    const inbound = (Array.isArray(obj.inbound) ? obj.inbound : []).filter(
      (m): m is InboundSms => typeof m?.from === 'string' && typeof m?.text === 'string',
    );
    return { reports, inbound };
  }
}
