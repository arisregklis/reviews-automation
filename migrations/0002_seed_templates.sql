-- Default settings and example Greek templates (initial + reminder) per event type.
-- Edit them in the admin UI (/admin/settings, /admin/templates).

INSERT INTO settings (key, value) VALUES
  ('school_name', 'English School'),
  ('sender_id', 'EnglishSch'),
  ('place_id', ''),
  ('quiet_start', '10:00'),
  ('quiet_end', '20:30'),
  ('send_on_sunday', 'false'),
  ('batch_size', '25'),
  ('max_attempts', '3'),
  ('cooldown_days', '180'),
  ('price_per_segment_eur', '');

INSERT INTO templates (event_type, kind, name, body) VALUES
  ('exam_results', 'initial', 'Exam results: initial', 'Μπράβο {student_names} για το {exam}! Μια κριτική σας στο Google θα μας βοηθούσε πολύ: {review_link}' || char(10) || '{school} · Διαγραφή: {optout_link}'),
  ('exam_results', 'reminder', 'Exam results: reminder', 'Υπενθύμιση από {school}: αν έχετε ένα λεπτό, η κριτική σας στο Google μετράει πολύ για εμάς: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('certificate_day', 'initial', 'Certificate day: initial', 'Συγχαρητήρια για το πτυχίο, {student_names}! Ευχαριστούμε για την εμπιστοσύνη. Μια κριτική σας στο Google θα μας βοηθούσε: {review_link}' || char(10) || '{school} · Διαγραφή: {optout_link}'),
  ('certificate_day', 'reminder', 'Certificate day: reminder', 'Ευχαριστούμε και πάλι από {school}! Αν δεν προλάβατε, μια σύντομη κριτική στο Google μάς βοηθά πολύ: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('end_of_year', 'initial', 'End of year: initial', 'Καλό καλοκαίρι από {school}! Ευχαριστούμε που ήσασταν μαζί μας φέτος. Πείτε μας τη γνώμη σας στο Google: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('end_of_year', 'reminder', 'End of year: reminder', 'Υπενθύμιση από {school}: η γνώμη σας για τη χρονιά μετράει πολύ για εμάς: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('level_up', 'initial', 'Level up: initial', 'Μπράβο {student_names} για το νέο επίπεδο! Μια κριτική σας στο Google θα μας βοηθούσε πολύ: {review_link}' || char(10) || '{school} · Διαγραφή: {optout_link}'),
  ('level_up', 'reminder', 'Level up: reminder', 'Υπενθύμιση από {school}: αν έχετε ένα λεπτό, μια κριτική σας στο Google μετράει πολύ: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('parent_meeting', 'initial', 'Parent meeting: initial', 'Ευχαριστούμε για τη συνάντηση, {parent_first_name}! Αν θέλετε, γράψτε μας μια κριτική στο Google: {review_link}' || char(10) || '{school} · Διαγραφή: {optout_link}'),
  ('parent_meeting', 'reminder', 'Parent meeting: reminder', 'Υπενθύμιση από {school}: η κριτική σας στο Google μάς βοηθά πολύ: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('custom', 'initial', 'Custom: initial', 'Γεια σας {parent_first_name}! Μια κριτική σας για {school} στο Google θα μας βοηθούσε πολύ: {review_link}' || char(10) || 'Διαγραφή: {optout_link}'),
  ('custom', 'reminder', 'Custom: reminder', 'Υπενθύμιση από {school}: μια κριτική σας στο Google μετράει πολύ για εμάς: {review_link}' || char(10) || 'Διαγραφή: {optout_link}');
