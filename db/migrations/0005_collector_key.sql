-- The bundled collector's key comes from the installation's secrets; when an operator rotates it there, the app
-- stores the new hash at start (audited). Only the hash, never the key.
grant update (key_hash) on collectors to historian_app;
