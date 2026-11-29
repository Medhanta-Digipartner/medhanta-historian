-- On the DEMO installation only, past excursions in the simulated history are acknowledged by "demo seed" (no person),
-- so that only the last few days wait for a person. A person's acknowledgement always has user_id (the app code
-- sets null only in the demo seed); the name says who.
alter table alarm_acks alter column user_id drop not null;
alter table alarm_acks add constraint alarm_acks_person_or_seed check (user_id is not null or user_name like 'demo seed%');
