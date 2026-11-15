#!/bin/sh
# Stage only the runnable API and its shared, standard-library lap codec.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
context=$(mktemp -d "${TMPDIR:-/tmp}/phasta-api.XXXXXXXX")
trap 'rm -rf "$context"' EXIT
for file in Dockerfile requirements.txt api.py auth.py database.py storage.py; do
  cp "$root/cloud/$file" "$context/$file"
done
mkdir "$context/migrations"
cp "$root"/cloud/migrations/*.sql "$context/migrations/"
cp "$root/app_core/lap_exchange.py" "$context/"
cd "$context"
railway up . --path-as-root --project 9ddf6f14-431d-4222-92e9-4106e471f50c \
  --service 9712f632-6a69-4e00-b044-5367effcfc65 --environment 0695e9d8-7df0-4aae-833c-758802fe42b4 --detach --json
