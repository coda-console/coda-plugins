#!/usr/bin/env bash
# Run from the plugin repo. Only read the host object database and matching installed dependencies.
set -euo pipefail
host=${1:?supply a coda checkout}
rev=bb6c1088ce1e74424493aa435bab5f3de1479515
tmp=$(mktemp -d /tmp/browser.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
git -C "$host" archive "$rev" backend | tar -x -C "$tmp"
backend=$tmp/backend
deps=${2:-$host/backend}
cmp "$deps/package-lock.json" "$backend/package-lock.json"
cp -R "$deps/node_modules" "$backend/"
cp -R plugins/browser "$backend/candidate"
# Reuse the pinned session socket, admin anchor, real device pairing, signatures and HTTP helpers.
# Replace only the test catalog entry and discovery fixture. No synthetic executor or probe.
sourceTest=$backend/test/session-tool-identity.test.mjs
{
  sed -n '1,162p' "$sourceTest" | sed -e '/if (execution) await plugin/d' -e 's/\.\.\.builtinPlugins(plugins)/...builtinPlugins(plugins), [candidate.id, candidate]/'
  cat <<'JS'
import { readPlugin } from '../src/components/plugins/plugin-rules.mjs';
const candidate = readPlugin(join(process.cwd(), 'candidate'), { kind: 'builtin' });
JS
  sed -n '477,478p;480,481p;483,488p' "$sourceTest"
  cat <<'JS'
    return list.resources.find(row => row.local && row.owner === list.self && row.kind === 'agent-0browser-1task-21');
  };
  const record = { kind: 'agent-browser/task@1', id: (await until(locate, 'candidate record')).id };
  const scope = { site: 'https://example.invalid' };
  let call;
JS
  sed -n '495,499p;509,537p' "$sourceTest"
  cat <<'JS'
  return { w, service, thread, record, locate, scope, instance, phone, other, grant, envelope, send, denied };
}
JS
  printf "import { check } from '%s/test/plugins/browser/host-case.mjs';\n" "$PWD"
  cat <<'JS'
test.process('browser candidate through session act and native exchange', async t => {
  await check(t, await nativeWorld(t), { ticketDigest, derivedUUID, exchange, until });
});
JS
} > "$backend/test/browser-candidate.test.mjs"
echo "host $rev"
cd "$backend"
TMPDIR=/tmp CODA_OWNERS_STRICT=throw CODA_WAITS_STRICT=throw CODA_QUERY_PLAN_STRICT=throw CODA_KERNEL_STRICT=throw \
  node test/runner.mjs test/browser-candidate.test.mjs
