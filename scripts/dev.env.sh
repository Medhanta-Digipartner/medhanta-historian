# source this: dev settings (passwords from .secrets, never printed)
D=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export MIGRATION_DATABASE_URL="postgres://historian_owner:$(cat $D/.secrets/historian_owner)@127.0.0.1:8134/historian"
export DATABASE_URL="postgres://historian_app:$(cat $D/.secrets/historian_app)@127.0.0.1:8134/historian"
export MASTER_DATA_DATABASE_URL="postgres://historian_app:$(cat $D/.secrets/historian_app)@127.0.0.1:8134/master_data_dev"
export TEST_DATABASE_URL="postgres://historian_owner:$(cat $D/.secrets/historian_owner)@127.0.0.1:8134/historian_test"
export ML_URL=http://127.0.0.1:8133
export PORT=8131
export WEB_ROOT=$D/dist/web
