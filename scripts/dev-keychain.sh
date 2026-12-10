#!/bin/sh
# Run the Worker locally with Kroger credentials read from the macOS keychain, so they never
# touch disk (no .dev.vars). wrangler dev picks up only the declared secrets from the environment.
#
#   scripts/dev-keychain.sh            # http://localhost:8000
#
# Settings (environment, optional):
#   PORT                 default 8000; your Kroger app's redirect URI must be http://localhost:$PORT/callback
#   KEYCHAIN_ACCOUNT     default $USER
#   KEYCHAIN_ID_ITEM     default kroger-api-client-id
#   KEYCHAIN_SECRET_ITEM default kroger-api-client-secret
set -eu
cd "$(dirname "$0")/.."

PORT="${PORT:-8000}"
ACCOUNT="${KEYCHAIN_ACCOUNT:-$USER}"

if [ -e .dev.vars ]; then
	echo "Remove .dev.vars first: wrangler prefers it over the environment." >&2
	exit 1
fi

KROGER_CLIENT_ID="$(security find-generic-password -a "$ACCOUNT" -s "${KEYCHAIN_ID_ITEM:-kroger-api-client-id}" -w)"
KROGER_CLIENT_SECRET="$(security find-generic-password -a "$ACCOUNT" -s "${KEYCHAIN_SECRET_ITEM:-kroger-api-client-secret}" -w)"
export KROGER_CLIENT_ID KROGER_CLIENT_SECRET

exec npx wrangler dev \
	--port "$PORT" \
	--infer-origin-from-routes=false \
	--persist-to .wrangler/local-state \
	--var "PUBLIC_ORIGIN:http://localhost:$PORT" \
	--show-interactive-dev-session=false
