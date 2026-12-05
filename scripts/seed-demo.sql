-- Local DEMO data (fake people, fake +3069 numbers). Run: npm run db:seed
-- Never run this against production.

INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (1, 'Ελένη Παπαδοπούλου', 'Ελένη', '+306990000010', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (1, 'Μαρία Παπαδοπούλου', 'Μαρία', 'B2', 1);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (2, 'Νίκος Παπαδόπουλος', 'Νίκο', 'C1', 1);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (2, 'Κώστας Ιωάννου', 'Κώστας', '+306990000020', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (3, 'Γιώργος Ιωάννου', 'Γιώργο', 'B2', 2);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (3, 'Σοφία Νικολάου', 'Σοφία', '+306990000030', 'unknown', NULL, NULL, NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (4, 'Άννα Νικολάου', 'Άννα', 'B2', 3);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (4, 'Δημήτρης Γεωργίου', 'Δημήτρη', '+306990000040', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (5, 'Ελένη Γεωργίου', 'Ελένη', 'C2', 4);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (6, 'Κατερίνα Γεωργίου', 'Κατερίνα', 'B1', 4);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (7, 'Παναγιώτης Γεωργίου', 'Παναγιώτη', 'A2', 4);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (5, 'Μαρία Αντωνίου', 'Μαρία', '+306990000050', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (8, 'Χρήστος Αντωνίου', 'Χρήστο', 'C2', 5);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (6, 'Αθηνά Βασιλείου', 'Αθηνά', '+306990000060', 'revoked', NULL, NULL, NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (9, 'Δέσποινα Βασιλείου', 'Δέσποινα', 'B2', 6);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (7, 'Γιάννης Μακρής', 'Γιάννη', '+306990000070', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', '2026-11-20T09:00:00.000Z');
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (10, 'Ειρήνη Μακρή', 'Ειρήνη', 'C1', 7);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (8, 'Βασιλική Οικονόμου', 'Βασιλική', '+306990000080', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (11, 'Θανάσης Οικονόμου', 'Θανάση', 'B2', 8);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (12, 'Λευτέρης Οικονόμου', 'Λευτέρη', 'A2', 8);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (9, 'Νικόλαος Κωνσταντίνου', 'Νίκο', '+306990000090', 'unknown', NULL, NULL, NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (13, 'Σταυρούλα Κωνσταντίνου', 'Σταυρούλα', 'C2', 9);
INSERT INTO guardians (id, full_name, first_name, phone_e164, consent_status, consent_at, consent_source, opted_out_at) VALUES (10, 'Ευαγγελία Δημητρίου', 'Λίτσα', '+306990000100', 'granted', '2026-09-15T08:00:00.000Z', 'enrollment_form', NULL);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (14, 'Αλέξανδρος Δημητρίου', 'Αλέξανδρο', 'C2', 10);
INSERT INTO students (id, full_name, first_name, level, guardian_id) VALUES (15, 'Ιωάννα Δημητρίου', 'Ιωάννα', 'B1', 10);

INSERT INTO events (id, type, title, exam_name, teacher, event_date, created_by) VALUES (1, 'exam_results', 'Cambridge C2 Proficiency, αποτελέσματα Δεκ 2026', 'Proficiency', 'κα Κατερίνα', '2026-12-04', 'seed');
INSERT INTO event_participants (event_id, student_id) SELECT 1, id FROM students WHERE level = 'C2';
INSERT INTO review_snapshots (taken_at, review_count, rating, source) VALUES ('2026-11-01T10:00:00.000Z', 41, 4.8, 'manual'), ('2026-12-01T10:00:00.000Z', 44, 4.8, 'manual');
UPDATE settings SET value = 'Smart English' WHERE key = 'school_name';
UPDATE settings SET value = 'ChIJ_DEMO_PLACE_ID' WHERE key = 'place_id';
UPDATE settings SET value = '0.045' WHERE key = 'price_per_segment_eur';
