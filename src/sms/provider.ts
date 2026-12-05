/** SMS provider adapter interface (section 6). */

export interface OutboundSms {
  messageId: number; // our id
  to: string; // E.164
  from: string; // sender id, ≤ 11 chars
  text: string;
}

export type ErrorClass = 'transient' | 'permanent' | 'fatal';

export type SendResult =
  | { messageId: number; ok: true; providerMessageId: string }
  | { messageId: number; ok: false; errorClass: ErrorClass; error: string };

export interface DeliveryReport {
  providerMessageId: string;
  status: 'delivered' | 'failed';
  error?: string;
}

export interface InboundSms {
  from: string;
  text: string;
}

export interface SmsProvider {
  readonly name: string;
  readonly supportsBulk: boolean;
  send(batch: OutboundSms[]): Promise<SendResult[]>;
  parseWebhook(req: Request): Promise<{ reports: DeliveryReport[]; inbound: InboundSms[] }>;
}

/** Misconfiguration of SEND_MODE / SMS_PROVIDER. Shown in the admin banner; nothing is sent. */
export class ProviderConfigError extends Error {}
