-- Set on the database, not per connection, because a transaction pooler ignores session settings.
-- The timeouts stop one stuck query or abandoned transaction from holding locks during a spike.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone = ''UTC''', current_database());
  EXECUTE format('ALTER DATABASE %I SET statement_timeout = ''15s''', current_database());
  EXECUTE format('ALTER DATABASE %I SET idle_in_transaction_session_timeout = ''15s''', current_database());
END $$;
