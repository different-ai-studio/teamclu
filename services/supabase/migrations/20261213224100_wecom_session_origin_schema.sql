-- user_id + linked_at remain the binding generation, including for a
-- session minted for another of the same person's Auth identities.
alter table amux.wecom_account_sessions add column derived_user_id uuid;
