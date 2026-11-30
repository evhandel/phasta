#!/bin/bash
# Open in Terminal from Finder. Everything required is already local.
set -u
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_dir" || exit 1
if [ -x "$project_dir/.venv/bin/python" ]; then
  "$project_dir/.venv/bin/python" "$project_dir/scripts/offline-mychron-test.py" "$@"
  result=$?
else
  echo 'Не найден подготовленный Python. Вернитесь в чат, не меняя сеть.'
  result=1
fi
echo
read -r -p 'Нажмите Enter, чтобы закрыть это окно. ' unused
exit "$result"
