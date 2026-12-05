/** Event types (section 3.2). Config, not a table. */
export const EVENT_TYPES = {
  exam_results: { label: 'Exam results (Cambridge / Michigan / etc.)', timing: 'Same day or the next day, 10:00–19:00' },
  certificate_day: { label: 'Certificate ceremony', timing: 'Same evening' },
  end_of_year: { label: 'End of school year', timing: 'Last week of classes' },
  level_up: { label: 'Promotion to the next level', timing: 'Within 2 days' },
  parent_meeting: { label: 'After a parent–teacher meeting', timing: 'Next day' },
  custom: { label: 'Anything else', timing: 'Manual' },
} as const;

export type EventType = keyof typeof EVENT_TYPES;
export const EVENT_TYPE_KEYS = Object.keys(EVENT_TYPES) as EventType[];

export function isEventType(v: string): v is EventType {
  return v in EVENT_TYPES;
}

/** Settings stored in the `settings` table, with defaults (section 5.4). */
export interface Settings {
  school_name: string;
  sender_id: string;
  place_id: string;
  quiet_start: string; // HH:MM Europe/Athens: sending allowed from
  quiet_end: string; // HH:MM Europe/Athens: sending allowed until (exclusive)
  send_on_sunday: boolean;
  batch_size: number;
  max_attempts: number;
  cooldown_days: number;
  price_per_segment_eur: number | null;
}

export const DEFAULT_SETTINGS: Settings = {
  school_name: 'English School',
  sender_id: 'EnglishSch',
  place_id: '',
  quiet_start: '10:00',
  quiet_end: '20:30',
  send_on_sunday: false,
  batch_size: 25,
  max_attempts: 3,
  cooldown_days: 180,
  price_per_segment_eur: null,
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

/** Minutes a 'sending' claim may live before it is considered stale (crash mid-send). */
export const STALE_CLAIM_MINUTES = 10;
/** Live campaigns larger than this need the word SEND typed to approve. */
export const LIVE_CONFIRM_THRESHOLD = 20;
export const DEFAULT_REMINDER_AFTER_HOURS = 72;
export const SEGMENT_WARN = 2;
export const SEGMENT_MAX = 4;
